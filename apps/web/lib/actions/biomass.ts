"use server";

import { getCurrentPondOwnerId, requireWriteAccess } from "@/lib/auth/session";
import { dateOnlyToUtcDate, isValidDateOnly } from "@/lib/crop-cycle/dates";
import { isDeviceUnreachable } from "@/lib/device-status";
import { aggregateFishSamples } from "@/lib/growth/fish-sample-aggregate";
import type { LiveCount } from "@/lib/growth/live-count";
import { applyGrowthPlanForPond, deriveLiveCountInTransaction } from "@/lib/growth-plan-apply";
import {
	biomassLogSchema,
	feedGramsSchema,
	fishSampleRowSchema,
	fishSamplesSchema,
	formatZodError,
} from "@/lib/limits";
import prisma from "@/lib/prisma";
import { getDeviceStatusPolicy } from "@/lib/settings/device-status";
import { resolveDispensingLimits } from "@/lib/settings/dispensing-limits";
import { getFeedingLimits } from "@/lib/settings/feeding-caps";
import { getFirmwareGates } from "@/lib/settings/firmware-gates";
import { maxDosePerMealG } from "@/lib/settings/pond-conflicts";
import { calculateNextFeeding } from "@/lib/volumeCalc";
import { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";

const DEVIATION_THRESHOLD = 0.5; // 50% — reject if new value differs this much from current

/** What triggered a recalculation. Recorded on every event so the audit trail explains it. */
type SampleTrigger = "sample_saved" | "sample_edited" | "sample_deleted";

type BiomassEventType = "biomass_logged" | "biomass_log_edited" | "biomass_log_deleted";

interface FishSampleInput {
	weightGrams: number;
	lengthCm: number;
}

export type FeedScheduleStatus =
	| "updated"
	| "unchanged"
	| "rejected_deviation"
	| "rejected_out_of_range"
	| "skipped_config"
	| "skipped_no_device"
	| "skipped_no_population"
	| "skipped_target_plan";

export interface FeedCalculationResult {
	/** Recommendation computed from this sample (null when not computable). */
	calculatedGrams: number | null;
	/** What the device will actually dispense per feeding after this save. */
	effectiveGrams: number | null;
	/** Scheduled amount before this save (null when no device is linked). */
	previousGrams: number | null;
	/** calculatedGrams × feedsPerDay (null when not computable). */
	dailyFeedG: number | null;
	feedsPerDay: number;
	feedingRatePct: number;
	/** Live fish count (stocked − mortality) the dose was derived from. */
	population: number;
	status: FeedScheduleStatus;
	deviceOffline: boolean;
	batchLabel: string | null;
	/** Why the dose did or did not move — the same string the device event carries. */
	reason: string;
}

/**
 * The UI contract for Objective 3: `applied` says whether the feeder dose
 * actually changed, and the optional fields carry the resulting schedule. The
 * full `feed` breakdown stays for the existing result panel and the assistant.
 */
export type SaveBiomassResult =
	| {
			success: true;
			applied: boolean;
			gramsPerFeeding?: number;
			dailyFeedG?: number;
			skippedReason?: string;
			feed: FeedCalculationResult;
	  }
	| { success: false; error: string };

interface PondDoseSettings {
	feedingRatePct: number;
	feedsPerDay: number;
	population: number | null;
}

interface DoseDevice {
	id: string;
	gramsPerFeeding: number;
	gramsPerSecond: number;
	dailyCapG: number | null;
	hopperCapacityG: number | null;
	maxDispensesPerHour?: number | null;
	minDispenseGapS?: number | null;
	maxDispenseMs?: number | null;
	motorMinPulseMs?: number | null;
}

interface DoseDeviceRow extends DoseDevice {
	lastSeenAt: Date | null;
}

interface DoseDecision {
	status: FeedScheduleStatus;
	/** The dose this sample implies (null when it cannot be computed). */
	calculatedGrams: number | null;
	/** The dose left on the device (null when no feeder is linked). */
	effectiveGrams: number | null;
	/** Always populated: the applied, skipped and rejected paths all explain themselves. */
	reason: string;
	/** Extra audit detail for the event metadata. */
	detail: Record<string, unknown>;
}

const DEVICE_DOSE_SELECT = {
	id: true,
	gramsPerFeeding: true,
	gramsPerSecond: true,
	dailyCapG: true,
	hopperCapacityG: true,
	maxDispensesPerHour: true,
	minDispenseGapS: true,
	maxDispenseMs: true,
	motorMinPulseMs: true,
	lastSeenAt: true,
} as const;

/**
 * Decide the dose a validated sample implies. Nothing is written here; every
 * safety gate the biomass path had before still runs in the same order:
 * configuration → feeder → live count → sanity bound → daily ceiling →
 * relay-time window → 50% one-step deviation.
 */
async function decideDoseFromValidatedSample(params: {
	pond: PondDoseSettings;
	device: DoseDevice | null;
	previousGrams: number | null;
	population: number | null;
	avgWeightKg: number;
}): Promise<DoseDecision> {
	const { pond, device, previousGrams, population, avgWeightKg } = params;

	if (pond.feedingRatePct <= 0 || pond.feedsPerDay <= 0) {
		console.warn(
			`[biomass] skipped device update: pond config incomplete (feedingRatePct=${pond.feedingRatePct}, feedsPerDay=${pond.feedsPerDay})`,
		);
		return {
			status: "skipped_config",
			calculatedGrams: null,
			effectiveGrams: previousGrams,
			reason: `pond configuration is incomplete (feedingRatePct=${pond.feedingRatePct}, feedsPerDay=${pond.feedsPerDay})`,
			detail: {
				autoAdjustSkipped: true,
				feedingRatePct: pond.feedingRatePct,
				feedsPerDay: pond.feedsPerDay,
			},
		};
	}

	if (!device) {
		console.warn("[biomass] skipped device update: no linked EnergyDevice");
		return {
			status: "skipped_no_device",
			calculatedGrams: null,
			effectiveGrams: null,
			reason: "no feeder is linked to this pond",
			detail: { autoAdjustSkipped: true },
		};
	}

	if (population === null || population <= 0) {
		return {
			status: "skipped_no_population",
			calculatedGrams: null,
			effectiveGrams: previousGrams,
			reason: "live population not set — cannot compute biomass without a fish count",
			detail: { autoAdjustSkipped: true, population },
		};
	}

	const newGrams = calculateNextFeeding(
		avgWeightKg,
		pond.feedingRatePct,
		pond.feedsPerDay,
		population,
	);

	if (newGrams === null) {
		return {
			status: "skipped_config",
			calculatedGrams: null,
			effectiveGrams: previousGrams,
			reason: "population or average weight invalid",
			detail: { autoAdjustSkipped: true, population },
		};
	}

	const newGramsCheck = feedGramsSchema.safeParse(newGrams);
	if (!newGramsCheck.success) {
		return {
			status: "rejected_out_of_range",
			calculatedGrams: newGrams,
			effectiveGrams: previousGrams,
			reason: formatZodError(newGramsCheck.error),
			detail: {
				autoAdjustRejected: true,
				gramsProposed: newGrams,
				gramsCurrent: device.gramsPerFeeding,
			},
		};
	}

	// #1049: resolve the per-device limits (platform caps + gate defaults +
	// device overrides). dailyCapG 0 means unlimited/no daily limit.
	const [feedingLimits, firmwareGates] = await Promise.all([
		getFeedingLimits(),
		getFirmwareGates(),
	]);
	const resolved = resolveDispensingLimits({
		device,
		feedingCaps: feedingLimits,
		gates: firmwareGates,
	});
	const dailyCapG = resolved.dailyCapG;
	const scheduledDailyG = newGrams * pond.feedsPerDay;
	if (dailyCapG > 0 && scheduledDailyG > dailyCapG + 0.05) {
		return {
			status: "rejected_out_of_range",
			calculatedGrams: newGrams,
			effectiveGrams: previousGrams,
			reason: "recommendation would exceed the daily feed ceiling",
			detail: {
				autoAdjustRejected: true,
				gramsProposed: newGrams,
				gramsCurrent: device.gramsPerFeeding,
				scheduledDailyG,
				dailyCapG,
			},
		};
	}

	// The relay-time window (#430): a meal the feeder cannot finish is
	// refused here too, so the auto-adjust can never push a dose the
	// hardware cannot run in one relay window. Uses the resolved per-device
	// maxDispenseMs, not the old global platform default.
	const maxDoseG = maxDosePerMealG({
		gramsPerSecond: device.gramsPerSecond,
		maxDispenseMs: resolved.maxDispenseMs,
	});
	if (maxDoseG !== null && newGrams > maxDoseG + 0.05) {
		return {
			status: "rejected_out_of_range",
			calculatedGrams: newGrams,
			effectiveGrams: previousGrams,
			reason: "recommendation would need more relay time than the feeder can run",
			detail: {
				autoAdjustRejected: true,
				gramsProposed: newGrams,
				gramsCurrent: device.gramsPerFeeding,
				maxDoseG,
			},
		};
	}

	const currentGrams = device.gramsPerFeeding;
	const currentValid = Number.isFinite(currentGrams) && currentGrams > 0;
	const deviation = currentValid ? Math.abs(newGrams - currentGrams) / currentGrams : 0;

	if (currentValid && deviation > DEVIATION_THRESHOLD) {
		console.warn(
			`[biomass] rejected auto-adjust: ${currentGrams}g → ${newGrams}g (${(deviation * 100).toFixed(1)}% deviation, threshold ${DEVIATION_THRESHOLD * 100}%)`,
		);
		return {
			status: "rejected_deviation",
			calculatedGrams: newGrams,
			effectiveGrams: previousGrams,
			reason: `a ${(deviation * 100).toFixed(1)}% change is above the ${DEVIATION_THRESHOLD * 100}% one-step limit`,
			detail: {
				autoAdjustRejected: true,
				deviationPct: deviation,
				gramsProposed: newGrams,
				gramsCurrent: currentGrams,
			},
		};
	}

	const status: FeedScheduleStatus =
		currentValid && newGrams === currentGrams ? "unchanged" : "updated";
	return {
		status,
		calculatedGrams: newGrams,
		effectiveGrams: newGrams,
		reason:
			status === "updated"
				? `dose recalculated from the most recent validated sample: ${currentGrams}g → ${newGrams}g`
				: `the most recent validated sample implies the dose already on the feeder (${newGrams}g)`,
		detail: {},
	};
}

/**
 * Run the generic biomass formula for one validated sample and, when the gates
 * allow it, move the device and record what happened.
 *
 * Every outcome writes a `DeviceStateEvent` with its reason — including the
 * paths that used to only `console.log` — so the audit trail explains a dose
 * that stayed put just as clearly as one that moved.
 */
async function runBiomassDose(params: {
	tx: Prisma.TransactionClient;
	pondId: string;
	actorId: string;
	pond: PondDoseSettings;
	device: DoseDeviceRow | null;
	liveCount: LiveCount;
	avgWeightKg: number;
	sampleCount: number;
	/** The sample whose save/edit/delete triggered this recalculation. */
	biomassLogId: string;
	/** The newest validated sample the dose was actually derived from. */
	doseSampleId: string;
	trigger: SampleTrigger;
}): Promise<{ decision: DoseDecision; previousGrams: number | null }> {
	const previousGrams = params.device?.gramsPerFeeding ?? null;

	const decision = await decideDoseFromValidatedSample({
		pond: params.pond,
		device: params.device,
		previousGrams,
		population: params.liveCount.live,
		avgWeightKg: params.avgWeightKg,
	});

	if (
		decision.status === "updated" &&
		params.device !== null &&
		decision.calculatedGrams !== null
	) {
		await params.tx.energyDevice.update({
			where: { id: params.device.id },
			data: { gramsPerFeeding: decision.calculatedGrams },
		});
		console.log(
			`[biomass] gramsPerFeeding: ${previousGrams}g → ${decision.calculatedGrams}g (biomassLogId=${params.biomassLogId})`,
		);
	}

	if (params.device !== null) {
		await params.tx.deviceStateEvent.create({
			data: {
				deviceId: params.device.id,
				eventType: params.trigger === "sample_saved" ? "biomass_logged" : "biomass_log_edited",
				source: "user",
				actorId: params.actorId,
				metadata: {
					biomassLogId: params.biomassLogId,
					doseSampleId: params.doseSampleId,
					trigger: params.trigger,
					status: decision.status,
					applied: decision.status === "updated",
					reason: decision.reason,
					avgWeightKg: params.avgWeightKg,
					sampleCount: params.sampleCount,
					population: params.liveCount.live,
					populationSource: params.liveCount.source,
					stocked: params.liveCount.stocked,
					dead: params.liveCount.dead,
					gramsPrevious: previousGrams,
					gramsAdjusted: decision.status === "updated" ? decision.calculatedGrams : null,
					...decision.detail,
				},
			},
		});
	}

	return { decision, previousGrams };
}

/**
 * Record a biomass outcome that is not tied to a formula run (a target-plan
 * refusal, an edit to a non-validated row, a delete that leaves no validated
 * sample). A pond with no feeder has nowhere to record the event, so the
 * reason is logged instead of invented.
 */
async function recordBiomassEvent(params: {
	pondId: string;
	actorId: string;
	eventType: BiomassEventType;
	metadata: Record<string, unknown>;
}): Promise<void> {
	const device = await prisma.energyDevice.findFirst({
		where: { pondId: params.pondId },
		select: { id: true },
	});
	if (!device) {
		console.warn(
			`[biomass] ${params.eventType}: no linked EnergyDevice to record the outcome on (${String(params.metadata.reason ?? "")})`,
		);
		return;
	}
	await prisma.deviceStateEvent.create({
		data: {
			deviceId: device.id,
			eventType: params.eventType,
			source: "user",
			actorId: params.actorId,
			metadata: params.metadata as Prisma.InputJsonValue,
		},
	});
}

/**
 * Recalculate the dose from the newest remaining validated sample.
 *
 * Used after a validated sample is edited or deleted (Objective 3). A
 * target-weight cycle still owns the feeding adjustment, but the validated
 * change re-opens the 15-day interval; every cap and gate still applies. When
 * no validated sample remains the dose is left exactly as it was and the
 * reason is recorded.
 */
async function recomputeDoseFromLatestValidatedSample(params: {
	pondId: string;
	ownerId: string;
	actorId: string;
	trigger: SampleTrigger;
	/** The edited/deleted sample — audit reference only. */
	biomassLogId: string;
}): Promise<void> {
	const { pondId, ownerId, actorId, trigger, biomassLogId } = params;
	const eventType: BiomassEventType =
		trigger === "sample_deleted" ? "biomass_log_deleted" : "biomass_log_edited";

	// A target-weight cycle owns the feeding adjustment, exactly as it does for
	// a newly saved sample, so hand it the recalculation.
	const activeTargetCycle = await prisma.cropCycle.findFirst({
		where: { pondId, status: "ACTIVE", targetHarvestWeightG: { not: null } },
		select: { id: true },
	});
	if (activeTargetCycle) {
		const planResult = await applyGrowthPlanForPond({
			pondId,
			ownerId,
			actorId,
			note: "Applied automatically after a validated sample changed.",
			initializeIfFirst: true,
			overrideAdjustmentWindow: true,
		});
		await recordBiomassEvent({
			pondId,
			actorId,
			eventType,
			metadata: {
				biomassLogId,
				trigger,
				status: planResult.success ? "updated" : "skipped_target_plan",
				applied: planResult.success === true,
				reason:
					planResult.success === true
						? "the target plan recalculated the dose from the newest validated sample"
						: (planResult.error ?? "the target plan refused the adjustment"),
				gramsApplied: planResult.newGrams ?? null,
				gramsPrevious: planResult.previousGrams ?? null,
			},
		});
		return;
	}

	const latest = await prisma.biomassLog.findFirst({
		where: { pondId, validatedAt: { not: null } },
		orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
		select: { id: true, avgWeightKg: true, sampleCount: true },
	});
	if (!latest) {
		await recordBiomassEvent({
			pondId,
			actorId,
			eventType,
			metadata: {
				biomassLogId,
				trigger,
				status: "unchanged",
				applied: false,
				reason: "no staff-validated sample remains — the dose was left unchanged",
			},
		});
		return;
	}

	await prisma.$transaction(async (tx) => {
		const pond = await tx.pond.findUnique({
			where: { id: pondId },
			select: { ownerId: true, feedingRatePct: true, feedsPerDay: true, population: true },
		});
		if (!pond || pond.ownerId !== ownerId) return;

		const device = await tx.energyDevice.findFirst({
			where: { pondId },
			select: DEVICE_DOSE_SELECT,
		});
		if (!device) {
			console.warn("[biomass] skipped recompute: no linked EnergyDevice");
			return;
		}

		const liveCount = await deriveLiveCountInTransaction(tx, pondId, pond.population);
		await runBiomassDose({
			tx,
			pondId,
			actorId,
			pond,
			device,
			liveCount,
			avgWeightKg: latest.avgWeightKg,
			sampleCount: latest.sampleCount,
			biomassLogId,
			doseSampleId: latest.id,
			trigger,
		});
	});
}

export async function saveBiomassLog(formData: FormData): Promise<SaveBiomassResult> {
	await requireWriteAccess();
	// Objective 3: only a sample staff explicitly confirmed may drive the
	// feeder. The form sends `confirmed=true` from its confirmation step; any
	// other value is refused before a row is written.
	if (formData.get("confirmed") !== "true") {
		return { success: false, error: "confirmationRequired" };
	}
	const ownerId = await getCurrentPondOwnerId();
	const pondId = formData.get("pondId") as string;
	const sampleWeightKg = Number.parseFloat(formData.get("sampleWeightKg") as string);
	const sampleLengthCm = Number.parseFloat(formData.get("sampleLengthCm") as string);
	const sampleCount = Number.parseInt(formData.get("sampleCount") as string, 10);
	const batchLabelRaw = formData.get("batchLabel");
	const batchLabel =
		typeof batchLabelRaw === "string" && batchLabelRaw.trim() !== "" ? batchLabelRaw.trim() : null;
	const clientEventIdRaw = formData.get("clientEventId");
	const clientEventId =
		typeof clientEventIdRaw === "string" && /^offline-[A-Za-z0-9-]{8,80}$/.test(clientEventIdRaw)
			? clientEventIdRaw
			: null;
	const recordedAtRaw = formData.get("recordedAt");
	const recordedAt =
		typeof recordedAtRaw === "string" && recordedAtRaw.trim() !== ""
			? new Date(recordedAtRaw)
			: null;
	const safeRecordedAt =
		recordedAt instanceof Date &&
		Number.isFinite(recordedAt.getTime()) &&
		recordedAt.getTime() <= Date.now() + 5 * 60_000
			? recordedAt
			: null;

	const fishSamplesJson = formData.get("fishSamples") as string | null;
	let fishSamples: FishSampleInput[] = [];
	if (fishSamplesJson) {
		try {
			const parsedRows: unknown = JSON.parse(fishSamplesJson);
			if (!Array.isArray(parsedRows)) {
				return { success: false, error: "Individual measurements could not be read." };
			}
			const rows = fishSamplesSchema.safeParse(parsedRows);
			if (!rows.success) {
				const issue = rows.error.issues[0];
				const rowIndex = issue.path[0];
				return {
					success: false,
					error: `Fish #${Number(rowIndex) + 1}: ${issue.message}`,
				};
			}
			fishSamples = rows.data;
		} catch {
			return {
				success: false,
				error: "Individual measurements could not be read — please re-enter them.",
			};
		}
	}

	if (!pondId) {
		return { success: false, error: "Missing pond" };
	}

	const parsed = biomassLogSchema.safeParse({
		sampleCount,
		sampleWeightKg,
		sampleLengthCm,
		batchLabel,
	});
	if (!parsed.success) {
		return { success: false, error: formatZodError(parsed.error) };
	}

	const avgWeightKg = sampleWeightKg / sampleCount;

	interface TxOutcome {
		feed: FeedCalculationResult;
		logId: string;
		deviceId: string | null;
		deferredToTargetPlan: boolean;
	}

	let txOutcome: TxOutcome;
	try {
		txOutcome = await prisma.$transaction(async (tx): Promise<TxOutcome> => {
			const pond = await tx.pond.findUnique({
				where: { id: pondId },
				select: { ownerId: true, feedingRatePct: true, feedsPerDay: true, population: true },
			});

			if (!pond || pond.ownerId !== ownerId) {
				throw new Error("Pond not found");
			}

			const log = await tx.biomassLog.create({
				data: {
					...(clientEventId ? { id: clientEventId } : {}),
					...(safeRecordedAt ? { recordedAt: safeRecordedAt } : {}),
					pondId,
					sampleWeightKg,
					sampleLengthCm,
					sampleCount,
					avgWeightKg,
					batchLabel,
					source: "form",
					// The confirmation above is the staff validation stamp.
					validatedAt: new Date(),
					validatedBy: ownerId,
				},
			});

			if (fishSamples.length > 0) {
				await tx.fishSample.createMany({
					data: fishSamples.map((fs) => ({
						biomassLogId: log.id,
						weightGrams: fs.weightGrams,
						lengthCm: fs.lengthCm,
					})),
				});
			}

			const energyDevice = await tx.energyDevice.findFirst({
				where: { pondId },
				select: DEVICE_DOSE_SELECT,
			});
			const previousGrams = energyDevice?.gramsPerFeeding ?? null;
			const deviceOffline = energyDevice
				? isDeviceUnreachable(energyDevice.lastSeenAt, new Date(), await getDeviceStatusPolicy())
				: false;

			// The dose follows the most recent *validated* entry, not blindly the
			// row just written: a backdated sample must not overwrite a newer
			// measurement the staff already confirmed.
			const newestValidated = await tx.biomassLog.findFirst({
				where: { pondId, validatedAt: { not: null } },
				orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
				select: { id: true, avgWeightKg: true, sampleCount: true },
			});
			const doseSample = newestValidated ?? {
				id: log.id,
				avgWeightKg,
				sampleCount,
			};

			const liveCount = await deriveLiveCountInTransaction(tx, pondId, pond.population);

			const finish = (decision: DoseDecision): FeedCalculationResult => ({
				calculatedGrams: decision.calculatedGrams,
				effectiveGrams: decision.effectiveGrams,
				previousGrams,
				dailyFeedG:
					decision.calculatedGrams !== null && pond.feedsPerDay > 0
						? Math.round(decision.calculatedGrams * pond.feedsPerDay * 100) / 100
						: null,
				feedsPerDay: pond.feedsPerDay,
				feedingRatePct: pond.feedingRatePct,
				population: liveCount.live ?? 0,
				status: decision.status,
				deviceOffline,
				batchLabel,
				reason: decision.reason,
			});

			// A target-weight cycle owns the feeding adjustment. The generic
			// biomass formula must not also move the device, or a single sample
			// could apply two changes inside the 15-day safety window.
			const activeTargetCycle = await tx.cropCycle.findFirst({
				where: { pondId, status: "ACTIVE", targetHarvestWeightG: { not: null } },
				select: { id: true },
			});

			if (activeTargetCycle) {
				return {
					feed: finish({
						status: "skipped_target_plan",
						calculatedGrams: null,
						effectiveGrams: previousGrams,
						reason: "a target-weight cycle owns this adjustment — the target plan decides the dose",
						detail: {},
					}),
					logId: log.id,
					deviceId: energyDevice?.id ?? null,
					deferredToTargetPlan: true,
				};
			}

			const { decision } = await runBiomassDose({
				tx,
				pondId,
				actorId: ownerId,
				pond,
				device: energyDevice,
				liveCount,
				avgWeightKg: doseSample.avgWeightKg,
				sampleCount: doseSample.sampleCount,
				biomassLogId: log.id,
				doseSampleId: doseSample.id,
				trigger: "sample_saved",
			});

			return {
				feed: finish(decision),
				logId: log.id,
				deviceId: energyDevice?.id ?? null,
				deferredToTargetPlan: false,
			};
		});
	} catch (error) {
		if (
			clientEventId &&
			typeof error === "object" &&
			error !== null &&
			(error as { code?: string }).code === "P2002"
		) {
			return {
				success: true,
				applied: false,
				feed: {
					calculatedGrams: null,
					effectiveGrams: null,
					previousGrams: null,
					dailyFeedG: null,
					feedsPerDay: 0,
					feedingRatePct: 0,
					population: 0,
					status: "unchanged",
					deviceOffline: false,
					batchLabel: null,
					reason: "this offline sample was already saved",
				},
			};
		}
		throw error;
	}

	revalidatePath("/[locale]/dashboard", "layout");

	let feedResult = txOutcome.feed;
	if (txOutcome.deferredToTargetPlan) {
		const planResult = await applyGrowthPlanForPond({
			pondId,
			ownerId,
			actorId: ownerId,
			note: "Applied automatically after a biomass sample.",
			initializeIfFirst: true,
			// A validated sample recalculates immediately; the plan keeps its caps.
			overrideAdjustmentWindow: true,
		});
		if (planResult.success) {
			feedResult = {
				...txOutcome.feed,
				status: "updated",
				calculatedGrams: planResult.newGrams ?? null,
				effectiveGrams: planResult.newGrams ?? null,
				previousGrams: planResult.previousGrams ?? null,
				dailyFeedG:
					planResult.newGrams !== undefined && txOutcome.feed.feedsPerDay > 0
						? Math.round(planResult.newGrams * txOutcome.feed.feedsPerDay * 100) / 100
						: null,
				reason: "the target plan recalculated the dose from this validated sample",
			};
		} else {
			feedResult = {
				...txOutcome.feed,
				calculatedGrams: null,
				effectiveGrams: txOutcome.feed.previousGrams,
				reason: planResult.error ?? "the target plan refused the adjustment",
			};
		}

		// The plan runs in its own transaction, so its outcome is recorded here
		// rather than inside the sample write.
		if (txOutcome.deviceId) {
			await prisma.deviceStateEvent.create({
				data: {
					deviceId: txOutcome.deviceId,
					eventType: "biomass_logged",
					source: "user",
					actorId: ownerId,
					metadata: {
						biomassLogId: txOutcome.logId,
						trigger: "sample_saved",
						status: feedResult.status,
						applied: planResult.success === true,
						reason: feedResult.reason,
						adjustedBy: "target_plan",
						gramsAdjusted: planResult.newGrams ?? null,
						gramsPrevious: planResult.previousGrams ?? null,
					},
				},
			});
		}
	}

	const applied = feedResult.status === "updated";
	return {
		success: true,
		applied,
		gramsPerFeeding: feedResult.effectiveGrams ?? undefined,
		dailyFeedG: feedResult.dailyFeedG ?? undefined,
		skippedReason: applied ? undefined : feedResult.reason,
		feed: feedResult,
	};
}

export type BiomassLogActionResult = { success: true } | { success: false; error: string };

/**
 * Edit an existing sample. The aggregate fields are recalculated; individual
 * fish rows are left untouched because the original sample detail is still
 * useful history.
 *
 * Objective 3: editing a staff-validated sample recalculates the dose from the
 * newest remaining validated sample. Editing a row that was never validated
 * records the change but never moves the feeder.
 */
export async function updateBiomassLog(input: {
	id: string;
	sampleCount: number;
	sampleWeightKg: number;
	sampleLengthCm: number;
	batchLabel: string | null;
	recordedAt?: string;
}): Promise<BiomassLogActionResult> {
	try {
		await requireWriteAccess();
		const ownerId = await getCurrentPondOwnerId();
		const parsed = biomassLogSchema.safeParse({
			sampleCount: input.sampleCount,
			sampleWeightKg: input.sampleWeightKg,
			sampleLengthCm: input.sampleLengthCm,
			batchLabel: input.batchLabel,
		});
		if (!parsed.success) return { success: false, error: formatZodError(parsed.error) };
		if (input.recordedAt !== undefined && !isValidDateOnly(input.recordedAt)) {
			return { success: false, error: "Use a valid sample date (YYYY-MM-DD)." };
		}

		const log = await prisma.biomassLog.findFirst({
			where: { id: input.id, pond: { ownerId } },
			select: { id: true, pondId: true, validatedAt: true },
		});
		if (!log) return { success: false, error: "Sample not found." };

		const validated = Boolean(log.validatedAt);
		const avgWeightKg = parsed.data.sampleWeightKg / parsed.data.sampleCount;

		await prisma.$transaction(async (tx) => {
			await tx.biomassLog.update({
				where: { id: log.id },
				data: {
					sampleCount: parsed.data.sampleCount,
					sampleWeightKg: parsed.data.sampleWeightKg,
					sampleLengthCm: parsed.data.sampleLengthCm,
					avgWeightKg,
					batchLabel: parsed.data.batchLabel ?? null,
					...(input.recordedAt ? { recordedAt: dateOnlyToUtcDate(input.recordedAt) } : {}),
				},
			});

			const device = await tx.energyDevice.findFirst({
				where: { pondId: log.pondId },
				select: { id: true },
			});
			if (device) {
				await tx.deviceStateEvent.create({
					data: {
						deviceId: device.id,
						eventType: "biomass_log_edited",
						source: "user",
						actorId: ownerId,
						metadata: {
							biomassLogId: log.id,
							sampleCount: parsed.data.sampleCount,
							sampleWeightKg: parsed.data.sampleWeightKg,
							avgWeightKg,
							validated,
							reason: validated
								? "staff-validated sample edited — recalculating from the newest validated sample"
								: "sample was not staff-validated — the dose was left unchanged",
						},
					},
				});
			}
		});

		if (validated) {
			await recomputeDoseFromLatestValidatedSample({
				pondId: log.pondId,
				ownerId,
				actorId: ownerId,
				trigger: "sample_edited",
				biomassLogId: log.id,
			});
		}

		revalidatePath("/[locale]/dashboard", "layout");
		return { success: true };
	} catch (error) {
		console.error("[biomass] update failed:", error);
		return { success: false, error: "Could not update the sample." };
	}
}

/**
 * Delete a sample. Objective 3: deleting a staff-validated sample recalculates
 * the dose from the newest sample that remains; when none remains the dose is
 * left unchanged and the reason is recorded.
 */
export async function deleteBiomassLog(id: string): Promise<BiomassLogActionResult> {
	try {
		await requireWriteAccess();
		const ownerId = await getCurrentPondOwnerId();
		const log = await prisma.biomassLog.findFirst({
			where: { id, pond: { ownerId } },
			select: { id: true, pondId: true, validatedAt: true },
		});
		if (!log) return { success: false, error: "Sample not found." };

		const validated = Boolean(log.validatedAt);

		await prisma.$transaction(async (tx) => {
			const device = await tx.energyDevice.findFirst({
				where: { pondId: log.pondId },
				select: { id: true },
			});
			await tx.biomassLog.delete({ where: { id: log.id } });
			if (device) {
				await tx.deviceStateEvent.create({
					data: {
						deviceId: device.id,
						eventType: "biomass_log_deleted",
						source: "user",
						actorId: ownerId,
						metadata: {
							biomassLogId: log.id,
							validated,
							reason: validated
								? "staff-validated sample deleted — recalculating from the newest remaining validated sample"
								: "sample was not staff-validated — the dose was left unchanged",
						},
					},
				});
			}
		});

		if (validated) {
			await recomputeDoseFromLatestValidatedSample({
				pondId: log.pondId,
				ownerId,
				actorId: ownerId,
				trigger: "sample_deleted",
				biomassLogId: log.id,
			});
		}

		revalidatePath("/[locale]/dashboard", "layout");
		return { success: true };
	} catch (error) {
		console.error("[biomass] delete failed:", error);
		return { success: false, error: "Could not delete the sample." };
	}
}

export type FishSampleActionResult = { success: true } | { success: false; error: string };

type FishSampleEventType = "fish_sample_created" | "fish_sample_updated" | "fish_sample_deleted";

interface FishSampleRecord {
	id: string;
	weightGrams: number;
	lengthCm: number;
}

type FishSampleMutation = (
	tx: Prisma.TransactionClient,
	rows: FishSampleRecord[],
) => Promise<{ ok: true } | { error: string }>;

type FishSampleBatchResult =
	| { error: string }
	| {
			ok: true;
			pondId: string;
			biomassLogId: string;
			validated: boolean;
			/** False when the row edit left the batch aggregate unchanged. */
			changed: boolean;
	  };

/**
 * The stored batch aggregate and the aggregate derived from its rows.
 *
 * The manual batch dialog is allowed to correct the totals without touching
 * the rows (that is deliberate history). Those two sources agree exactly for a
 * batch the operator measured fish-by-fish, and disagree after a manual
 * correction. A row edit must not silently overwrite the correction.
 */
function aggregatesClose(
	stored: {
		sampleCount: number;
		sampleWeightKg: number;
		avgWeightKg: number;
		sampleLengthCm: number;
	},
	derived: {
		sampleCount: number;
		sampleWeightKg: number;
		avgWeightKg: number;
		sampleLengthCm: number;
	},
): boolean {
	// 0.1 g and 0.05 cm absorb the import's rounding; a real correction is larger.
	return (
		stored.sampleCount === derived.sampleCount &&
		Math.abs(stored.sampleWeightKg - derived.sampleWeightKg) <= 0.0001 &&
		Math.abs(stored.avgWeightKg - derived.avgWeightKg) <= 0.0001 &&
		Math.abs(stored.sampleLengthCm - derived.sampleLengthCm) <= 0.05
	);
}

/** Prisma's serialization/deadlock failure; the transaction can be retried. */
function isSerializationFailure(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: string }).code === "P2034"
	);
}

async function withSerializableRetry<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (!isSerializationFailure(error)) throw error;
		return run();
	}
}

/**
 * A batch is row-backed when its individual rows are its source of truth
 * (`sampleCount` equals the number of rows). Average-mode batches store only a
 * count and a total; rewriting their aggregate from one row would silently
 * replace 30 measured fish with one.
 */
const FISH_SAMPLE_AVERAGE_MODE_ERROR =
	"This entry was logged in average mode, so its individual rows cannot be edited.";

const FISH_SAMPLE_MANUAL_EDIT_ERROR =
	"This batch's totals were adjusted manually. Re-save the batch header before editing individual rows.";

/**
 * Shared write path for one individual row. Recomputes the batch aggregates
 * with the same rule the Log Sample form uses, records the change on the
 * device audit trail, and recalculates the dose when the batch is validated.
 *
 * Runs at Serializable isolation (with one retry) so two simultaneous row
 * edits cannot each write a count based on the pre-commit row set. The row
 * write is the result that matters: a later dose failure is logged, not
 * reported as a failed edit the client would retry (which would duplicate an
 * added fish).
 */
async function mutateFishSampleRows(params: {
	logId: string;
	eventType: FishSampleEventType;
	trigger: SampleTrigger;
	metadata: Record<string, unknown>;
	apply: FishSampleMutation;
}): Promise<FishSampleActionResult> {
	try {
		const ownerId = await getCurrentPondOwnerId();

		const result = await withSerializableRetry(() =>
			prisma.$transaction(
				async (tx): Promise<FishSampleBatchResult> => {
					const log = await tx.biomassLog.findFirst({
						where: { id: params.logId, pond: { ownerId } },
						select: {
							id: true,
							pondId: true,
							validatedAt: true,
							sampleCount: true,
							sampleWeightKg: true,
							avgWeightKg: true,
							sampleLengthCm: true,
							fishSamples: {
								select: { id: true, weightGrams: true, lengthCm: true },
								orderBy: { id: "asc" },
							},
						},
					});
					if (!log) return { error: "Batch not found." };
					if (log.sampleCount <= 0 || log.fishSamples.length !== log.sampleCount) {
						return { error: FISH_SAMPLE_AVERAGE_MODE_ERROR };
					}
					const stored = {
						sampleCount: log.sampleCount,
						sampleWeightKg: log.sampleWeightKg,
						avgWeightKg: log.avgWeightKg,
						sampleLengthCm: log.sampleLengthCm,
					};
					if (!aggregatesClose(stored, aggregateFishSamples(log.fishSamples))) {
						return { error: FISH_SAMPLE_MANUAL_EDIT_ERROR };
					}

					const applied = await params.apply(tx, log.fishSamples);
					if ("error" in applied) return { error: applied.error };

					const rowsAfter = await tx.fishSample.findMany({
						where: { biomassLogId: log.id },
						select: { weightGrams: true, lengthCm: true },
					});
					if (rowsAfter.length === 0) {
						return { error: "This is the last individual row. Delete the whole batch instead." };
					}
					const aggregate = aggregateFishSamples(rowsAfter);
					await tx.biomassLog.update({ where: { id: log.id }, data: aggregate });

					const device = await tx.energyDevice.findFirst({
						where: { pondId: log.pondId },
						select: { id: true },
					});
					if (device) {
						await tx.deviceStateEvent.create({
							data: {
								deviceId: device.id,
								eventType: params.eventType,
								source: "user",
								actorId: ownerId,
								metadata: {
									biomassLogId: log.id,
									...params.metadata,
									aggregate: { ...aggregate },
									validated: Boolean(log.validatedAt),
								},
							},
						});
					}

					return {
						ok: true as const,
						pondId: log.pondId,
						biomassLogId: log.id,
						validated: Boolean(log.validatedAt),
						changed: !aggregatesClose(stored, aggregate),
					};
				},
				{ isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
			),
		);

		if ("error" in result) return { success: false, error: result.error };

		if (result.validated && result.changed) {
			try {
				await recomputeDoseFromLatestValidatedSample({
					pondId: result.pondId,
					ownerId,
					actorId: ownerId,
					trigger: params.trigger,
					biomassLogId: result.biomassLogId,
				});
			} catch (error) {
				// The row write is committed; the next validated mutation repairs the dose.
				console.error("[biomass] dose recalculation after fish sample write failed:", error);
			}
		}

		revalidatePath("/[locale]/dashboard", "layout");
		return { success: true };
	} catch (error) {
		console.error("[biomass] fish sample mutation failed:", error);
		return { success: false, error: "Could not save the fish sample." };
	}
}

/** Add one measured fish to a row-backed batch. */
export async function createFishSample(input: {
	biomassLogId: string;
	weightGrams: number;
	lengthCm: number;
}): Promise<FishSampleActionResult> {
	await requireWriteAccess();
	const parsed = fishSampleRowSchema.safeParse({
		weightGrams: input.weightGrams,
		lengthCm: input.lengthCm,
	});
	if (!parsed.success) return { success: false, error: formatZodError(parsed.error) };

	return mutateFishSampleRows({
		logId: input.biomassLogId,
		eventType: "fish_sample_created",
		trigger: "sample_saved",
		metadata: { after: parsed.data },
		apply: async (tx) => {
			await tx.fishSample.create({
				data: {
					biomassLogId: input.biomassLogId,
					weightGrams: parsed.data.weightGrams,
					lengthCm: parsed.data.lengthCm,
				},
			});
			return { ok: true as const };
		},
	});
}

/** Correct one measured fish. */
export async function updateFishSample(input: {
	id: string;
	weightGrams: number;
	lengthCm: number;
}): Promise<FishSampleActionResult> {
	await requireWriteAccess();
	const parsed = fishSampleRowSchema.safeParse({
		weightGrams: input.weightGrams,
		lengthCm: input.lengthCm,
	});
	if (!parsed.success) return { success: false, error: formatZodError(parsed.error) };

	const ownerId = await getCurrentPondOwnerId();
	const sample = await prisma.fishSample.findFirst({
		where: { id: input.id, biomassLog: { pond: { ownerId } } },
		select: { id: true, biomassLogId: true, weightGrams: true, lengthCm: true },
	});
	if (!sample) return { success: false, error: "Fish sample not found." };

	return mutateFishSampleRows({
		logId: sample.biomassLogId,
		eventType: "fish_sample_updated",
		trigger: "sample_edited",
		metadata: {
			fishSampleId: sample.id,
			before: { weightGrams: sample.weightGrams, lengthCm: sample.lengthCm },
			after: parsed.data,
		},
		apply: async (tx, rows) => {
			const before = rows.find((row) => row.id === sample.id);
			if (!before) return { error: "Fish sample not found." };
			await tx.fishSample.update({
				where: { id: sample.id },
				data: parsed.data,
			});
			return { ok: true as const };
		},
	});
}

/** Remove one measured fish. The batch itself stays; delete it to remove all. */
export async function deleteFishSample(id: string): Promise<FishSampleActionResult> {
	await requireWriteAccess();
	const ownerId = await getCurrentPondOwnerId();
	const sample = await prisma.fishSample.findFirst({
		where: { id, biomassLog: { pond: { ownerId } } },
		select: { id: true, biomassLogId: true, weightGrams: true, lengthCm: true },
	});
	if (!sample) return { success: false, error: "Fish sample not found." };

	return mutateFishSampleRows({
		logId: sample.biomassLogId,
		eventType: "fish_sample_deleted",
		trigger: "sample_deleted",
		metadata: {
			fishSampleId: sample.id,
			before: { weightGrams: sample.weightGrams, lengthCm: sample.lengthCm },
		},
		apply: async (tx, rows) => {
			if (rows.length <= 1) {
				return { error: "This is the last individual row. Delete the whole batch instead." };
			}
			const deleted = await tx.fishSample.deleteMany({ where: { id: sample.id } });
			if (deleted.count === 0) return { error: "Fish sample not found." };
			return { ok: true as const };
		},
	});
}
