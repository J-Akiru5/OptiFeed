import { type LiveCount, deriveLiveCount } from "@/lib/growth/live-count";
import { ADJUSTMENT_INTERVAL_DAYS, MAX_ADJUSTMENT_PCT } from "@/lib/growth-plan";
import { loadGrowthPlanForPond } from "@/lib/growth-plan-loader";
import { FEEDING_RATE_PCT_MAX, FEEDING_RATE_PCT_MIN, feedGramsSchema } from "@/lib/limits";
import prisma from "@/lib/prisma";
import { resolveDispensingLimits } from "@/lib/settings/dispensing-limits";
import { getFeedingLimits } from "@/lib/settings/feeding-caps";
import { getFirmwareGates } from "@/lib/settings/firmware-gates";
import { maxDosePerMealG } from "@/lib/settings/pond-conflicts";
import { calculateNextFeeding } from "@/lib/volumeCalc";
import type { PrismaClient } from "@prisma/client";
import { revalidatePath } from "next/cache";

/**
 * Deliberately NOT a "use server" module. Every export of a "use server" file
 * is a callable server action, and this function trusts its `ownerId` /
 * `actorId` parameters without any auth check. Keeping it here means only
 * server code (the guarded `applyGrowthPlan` action and the biomass action)
 * can reach it, never a browser.
 */

export interface ApplyGrowthPlanResult {
	success: boolean;
	error?: string;
	previousGrams?: number;
	newGrams?: number;
	appliedAt?: string;
}

/**
 * The delegates the live-count derivation reads. The singleton client and a
 * `Prisma.TransactionClient` both satisfy it, so a caller inside an interactive
 * transaction keeps the read on the transaction's connection.
 */
export type LiveCountClient = Pick<PrismaClient, "cropCycle" | "mortalityLog">;

/**
 * Live fish count for the dose, derived inside the caller's transaction so the
 * read and the write see the same rows (issue #709 / Objective 3).
 *
 * Same precedence as `getLiveCountForPond`: the ACTIVE cycle's `stockingCount`
 * is authoritative and its stocking date bounds the mortality that belongs to
 * this grow-out; `Pond.population` is the fallback for a pond with no cycle.
 */
export async function deriveLiveCountInTransaction(
	client: LiveCountClient,
	pondId: string,
	fallbackPopulation: number | null,
): Promise<LiveCount> {
	const cycle = await client.cropCycle.findFirst({
		where: { pondId, status: "ACTIVE" },
		select: { stockingCount: true, stockingDate: true },
	});
	const mortality = await client.mortalityLog.aggregate({
		where: cycle ? { pondId, recordedAt: { gte: cycle.stockingDate } } : { pondId },
		_sum: { count: true },
	});
	const stocked = cycle ? cycle.stockingCount : fallbackPopulation;
	const source: LiveCount["source"] = cycle
		? "crop_cycle"
		: stocked !== null
			? "legacy_population"
			: "none";
	return deriveLiveCount(stocked, mortality._sum.count ?? 0, source);
}

const DAY_MS = 86_400_000;

/**
 * Core apply path. Callers must already have checked write access and
 * permission; the biomass action calls this after saving a sample so the
 * target plan, not the generic biomass formula, owns the adjustment.
 */
export async function applyGrowthPlanForPond(params: {
	pondId: string;
	ownerId: string;
	actorId: string;
	grams?: number;
	note?: string;
	initialize?: boolean;
	/** Initialize automatically when this cycle has no prior plan adjustment. */
	initializeIfFirst?: boolean;
	/**
	 * Objective 3: a staff-validated biomass sample may recalculate the dose
	 * immediately, even inside the 15-day interval. Only the interval is
	 * overridden — the 10% one-step cap, the daily/relay ceilings, the sanity
	 * bound and the caller's own deviation gate still apply below.
	 */
	overrideAdjustmentWindow?: boolean;
}): Promise<ApplyGrowthPlanResult> {
	try {
		const loaded = await loadGrowthPlanForPond(params.pondId, { ownerId: params.ownerId });
		if (!loaded) return { success: false, error: "Pond not found." };
		if (!loaded.deviceId) return { success: false, error: "No feeder is linked to this pond." };
		if (!loaded.cycleId) return { success: false, error: "Start a grow-out cycle first." };

		const plan = loaded.plan;
		const initialize =
			params.initialize === true || (params.initializeIfFirst === true && !plan.hasPriorAdjustment);

		if (initialize) {
			if (plan.hasPriorAdjustment) {
				return {
					success: false,
					error:
						"This cycle already has a feeding adjustment. Use the normal 10% adjustment instead.",
				};
			}
			if (plan.recommendedGramsPerFeeding === null) {
				return { success: false, error: "No starting feeding amount is available yet." };
			}
			if (!plan.device.feasible) {
				return {
					success: false,
					error:
						"This target needs more feed per meal than the feeder supports. Add meals or a second feeder.",
				};
			}
		} else if (!plan.adjustmentAllowed) {
			// A validated sample re-opens a closed interval, nothing else. When the
			// only blocker is the interval we continue; every other block (no
			// sample, device cap, no device, no target) still refuses.
			const intervalOverridden =
				params.overrideAdjustmentWindow === true && plan.adjustmentBlock === "adjustmentWindow";
			if (!intervalOverridden) {
				if (plan.adjustmentBlock === "adjustmentWindow" && plan.nextAdjustmentDate) {
					return {
						success: false,
						error: `The last adjustment was too recent. The next one is available on ${plan.nextAdjustmentDate}.`,
					};
				}
				if (plan.adjustmentBlock === "deviceCap") {
					return {
						success: false,
						error:
							"This target needs more feed per meal than the feeder supports. Add meals or a second feeder.",
					};
				}
				return { success: false, error: "The plan is not ready for an adjustment yet." };
			}
		}

		const requested = initialize
			? plan.recommendedGramsPerFeeding
			: params.grams !== undefined
				? Math.round(params.grams * 10) / 10
				: plan.applicableGramsPerFeeding;
		if (requested === null) {
			return { success: false, error: "No feeding amount is available." };
		}
		if (requested > plan.device.maxGramsPerFeeding) {
			return {
				success: false,
				error: `The feeder limit is ${plan.device.maxGramsPerFeeding.toFixed(1)}g per meal.`,
			};
		}

		const gramsCheck = feedGramsSchema.safeParse(requested);
		if (!gramsCheck.success) {
			return { success: false, error: gramsCheck.error.issues[0]?.message ?? "Invalid amount." };
		}

		const result = await prisma.$transaction(async (tx) => {
			const device = await tx.energyDevice.findFirst({
				where: {
					id: loaded.deviceId as string,
					pondId: params.pondId,
					pond: { ownerId: params.ownerId },
				},
				select: {
					id: true,
					gramsPerFeeding: true,
					gramsPerSecond: true,
					dailyCapG: true,
					hopperCapacityG: true,
					maxDispensesPerHour: true,
					minDispenseGapS: true,
					maxDispenseMs: true,
					motorMinPulseMs: true,
				},
			});
			if (!device) return { kind: "error" as const, message: "Feeder not found." };

			const recent =
				initialize || params.overrideAdjustmentWindow
					? null
					: await tx.deviceStateEvent.findFirst({
							where: {
								deviceId: device.id,
								eventType: "growth_plan_applied",
								createdAt: {
									gte: new Date(Date.now() - ADJUSTMENT_INTERVAL_DAYS * DAY_MS),
								},
							},
							select: { id: true },
						});
			if (recent) {
				return {
					kind: "error" as const,
					message: `The previous adjustment is still inside the ${ADJUSTMENT_INTERVAL_DAYS}-day window.`,
				};
			}

			if (initialize) {
				const priorEvents = await tx.deviceStateEvent.findMany({
					where: { deviceId: device.id, eventType: "growth_plan_applied" },
					orderBy: { createdAt: "desc" },
					take: 20,
					select: { metadata: true },
				});
				const prior = priorEvents.find((event) => {
					const metadata = event.metadata;
					return (
						metadata !== null &&
						typeof metadata === "object" &&
						!Array.isArray(metadata) &&
						(metadata as Record<string, unknown>).cycleId === loaded.cycleId
					);
				});
				if (prior) {
					return {
						kind: "error" as const,
						message:
							"This cycle already has a feeding adjustment. Use the normal 10% adjustment instead.",
					};
				}
			}

			const previous = device.gramsPerFeeding;
			const currentValid = Number.isFinite(previous) && previous > 0;
			const deviation = currentValid ? Math.abs(requested - previous) / previous : 0;
			if (!initialize && currentValid && deviation > MAX_ADJUSTMENT_PCT + 1e-9) {
				return {
					kind: "error" as const,
					message: `A single adjustment is limited to ${MAX_ADJUSTMENT_PCT * 100}%.`,
				};
			}

			// The rate is the setting; the device dose is derived from it so the
			// website and the feeder cannot diverge (Amendment A-001, D5/D6).
			const pond = await tx.pond.findUnique({
				where: { id: params.pondId },
				select: { feedingRatePct: true, feedsPerDay: true, population: true },
			});
			if (!pond) return { kind: "error" as const, message: "Pond not found." };
			// The dose follows the live count (stocked − mortality), not the
			// stocked count alone (#709 / Objective 3), so a validated sample on a
			// pond that has lost fish is not over-fed.
			const liveCount = await deriveLiveCountInTransaction(tx, params.pondId, pond.population);
			const population = liveCount.live;
			if (population === null || population <= 0) {
				return {
					kind: "error" as const,
					message: "Set the pond's fish count before applying a feeding plan.",
				};
			}
			const latestBiomass = await tx.biomassLog.findFirst({
				where: { pondId: params.pondId },
				orderBy: { recordedAt: "desc" },
				select: { avgWeightKg: true },
			});
			if (!latestBiomass) {
				return {
					kind: "error" as const,
					message: "Log a biomass sample before applying a feeding plan.",
				};
			}

			const currentRate = pond.feedingRatePct;
			const proportionalRate =
				initialize || !currentValid ? null : currentRate * (requested / previous);
			const nextRate = Math.min(
				Math.max(
					proportionalRate ?? plan.requiredFeedingRatePct ?? currentRate,
					FEEDING_RATE_PCT_MIN,
				),
				FEEDING_RATE_PCT_MAX,
			);
			const derivedGrams = calculateNextFeeding(
				latestBiomass.avgWeightKg,
				nextRate,
				pond.feedsPerDay,
				population,
			);
			if (derivedGrams === null) {
				return {
					kind: "error" as const,
					message:
						"The feeding plan could not produce a valid dose. Check the fish count and sample.",
				};
			}
			const derivedCheck = feedGramsSchema.safeParse(derivedGrams);
			if (!derivedCheck.success) {
				return {
					kind: "error" as const,
					message: "The feeding plan produced a dose outside the feeder limits.",
				};
			}
			// feedGramsSchema is only the 5,000 g sanity bound. The plan's device
			// ceiling is the daily ceiling shared over the meals, and the derived
			// dose must still fit it (the only gram cap).
			if (derivedGrams > plan.device.maxGramsPerFeeding + 0.05) {
				return {
					kind: "error" as const,
					message: "The feeding plan produced a dose outside the feeder limits.",
				};
			}

			// The relay-time window (#430): the plan's device ceiling is the daily
			// share, so the plan also has to fit the dose the feeder can run in one
			// relay window, using the resolved per-device maxDispenseMs (#1049).
			const [feedingLimits, firmwareGates] = await Promise.all([
				getFeedingLimits(),
				getFirmwareGates(),
			]);
			const resolved = resolveDispensingLimits({
				device,
				feedingCaps: feedingLimits,
				gates: firmwareGates,
			});
			const maxDoseG = maxDosePerMealG({
				gramsPerSecond: device.gramsPerSecond,
				maxDispenseMs: resolved.maxDispenseMs,
			});
			if (maxDoseG !== null && derivedGrams > maxDoseG + 0.05) {
				return {
					kind: "error" as const,
					message: `The feeding plan needs ${Math.round(derivedGrams)} g per meal, more than the ${Math.round(maxDoseG)} g the feeder can run in one relay window. Add meals or use a faster feeder.`,
				};
			}

			const updated = await tx.energyDevice.updateMany({
				where: { id: device.id, gramsPerFeeding: previous },
				data: { gramsPerFeeding: derivedGrams },
			});
			if (updated.count !== 1) {
				return {
					kind: "error" as const,
					message: "The schedule changed while you were reviewing. Refresh and try again.",
				};
			}

			await tx.pond.update({
				where: { id: params.pondId },
				data: { feedingRatePct: nextRate },
			});

			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "growth_plan_applied",
					source: "user",
					actorId: params.actorId,
					metadata: {
						cycleId: loaded.cycleId,
						targetWeightG: plan.targetWeightG,
						targetDate: plan.targetDate,
						targetSource: plan.targetSource,
						sampleDate: plan.currentSampleDate,
						recommendedGrams: plan.recommendedGramsPerFeeding,
						applicableGrams: plan.applicableGramsPerFeeding,
						gramsRequested: requested,
						gramsApplied: derivedGrams,
						gramsPrevious: previous,
						ratePrevious: currentRate,
						rateApplied: nextRate,
						adjustmentPct: plan.adjustmentPct,
						confidence: plan.confidence,
						fcrAssumption: plan.feed.fcrAssumption,
						initialized: initialize,
						note: params.note ?? null,
						// Objective 3: why the interval did not gate this
						// adjustment, and the count the dose was derived from.
						adjustmentWindowOverridden: params.overrideAdjustmentWindow === true,
						livePopulation: population,
						populationSource: liveCount.source,
						deadFish: liveCount.dead,
					},
				},
			});

			return { kind: "ok" as const, previous, requested: derivedGrams };
		});

		if (result.kind === "error") {
			return { success: false, error: result.message };
		}

		revalidatePath("/[locale]/(dashboard)/dashboard/growth", "page");
		revalidatePath("/[locale]/(dashboard)/dashboard/calendar", "page");
		revalidatePath("/[locale]/(dashboard)/dashboard", "page");
		return {
			success: true,
			previousGrams: result.previous,
			newGrams: result.requested,
			appliedAt: new Date().toISOString(),
		};
	} catch (error) {
		console.error("[growth-plan] apply failed:", error);
		return { success: false, error: "Could not apply the growth plan. Try again." };
	}
}
