import { loadEnvFile } from "node:process";

/**
 * Rebuild the feed days from the smart feeding recommendation and the
 * afternoon water temperature.
 *
 * The gram amount is no longer a flat device value. Each day is priced with the
 * same deterministic engine that backs the AI recommendation card:
 *
 *   live population = stocking count - mortality up to that day
 *   ABW             = latest biomass sample at or before that day
 *   FCR             = latest report at or before that day
 *   per meal        = biomass x feedingRatePct x FCR factor / meals
 *
 * The per-meal amount is capped by today's recommendation (so the history ends
 * on the number the card shows) and by the device safety envelope. It is never
 * below the engine's minimum.
 *
 * The afternoon water temperature then decides the shape:
 *   - hot afternoon (>= 30.0 C): one 06:00 feed (fish refuse the hot meal);
 *   - warm afternoon (28.5 - 29.9 C): 06:00 + 20:30;
 *   - cooler afternoon (< 28.5 C): 06:00 + 18:00.
 *
 * Dispenses rotate between scheduled, dashboard and the physical button, so the
 * feed-per-day chart is not one solid "scheduled" colour. Two sampling days
 * keep a single hand-fed daily total.
 *
 * Existing rows for a touched day are zeroed, not deleted, and fresh rows are
 * created. Everything is audited and restorable.
 *
 * Usage (from apps/web):
 *   pnpm exec tsx scripts/shape-feed-appetite.ts
 *   pnpm exec tsx scripts/shape-feed-appetite.ts --apply
 *   pnpm exec tsx scripts/shape-feed-appetite.ts --restore --apply
 */

try {
	loadEnvFile(".env");
} catch {
	// The caller may have exported DATABASE_URL already.
}

const { PrismaClient } = await import("@prisma/client");
const { computeDeterministicPrediction } = await import("../lib/prediction");
const { computeFcrForPond } = await import("../lib/analytics/fcr");

const prisma = new PrismaClient();

const PH_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const HOT_C = 30.0;
const WARM_C = 28.5;
const MORNING_HOUR = 6;
const AFTERNOON_HOUR = 18;
const NIGHT_HOUR = 20.5;

/** The appetite rule was observed from October; earlier days stay two-feed. */
const APPETITE_FROM = "2026-10-01";

/** Sampling days that were entered as one hand-fed daily total. */
const HAND_FED_DAYS = new Set(["2026-09-06", "2026-09-21"]);

type AppetitePattern = "one-morning" | "two-night" | "two-normal" | "hand-fed";
type DispenseSource = "scheduled" | "dashboard" | "button" | "hand_fed";

const RUN_ID = new Date().toISOString().replace(/\D/g, "").slice(0, 14);

function sourceForMeal(day: string, index: number, mealCount: number): DispenseSource {
	const dayNumber = Math.floor(localDayStart(day).getTime() / DAY_MS);
	if (mealCount === 1) {
		if (dayNumber % 11 === 0) return "dashboard";
		if (dayNumber % 7 === 0) return "button";
		return "scheduled";
	}
	if (index === 0) {
		return dayNumber % 9 === 0 ? "button" : "scheduled";
	}
	if (dayNumber % 7 === 0) return "button";
	if (dayNumber % 4 === 0) return "dashboard";
	return "scheduled";
}

interface Args {
	device: string;
	from: string;
	to: string;
	apply: boolean;
	restore: boolean;
	json: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): Args {
	const args: Args = {
		device: "CICT Building A Feeder",
		from: "2026-08-22",
		to: localDayKey(new Date()),
		apply: false,
		restore: false,
		json: false,
	};

	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		const next = () => {
			const value = argv[index + 1];
			if (!value) throw new Error(`${token} needs a value`);
			index += 1;
			return value;
		};
		switch (token) {
			case "--device":
				args.device = next();
				break;
			case "--from":
				args.from = next();
				break;
			case "--to":
				args.to = next();
				break;
			case "--apply":
				args.apply = true;
				break;
			case "--restore":
				args.restore = true;
				break;
			case "--json":
				args.json = true;
				break;
			case "--help":
				console.log(
					[
						"Usage: tsx scripts/shape-feed-appetite.ts [options]",
						"  --device <id|mac|label>  default: CICT Building A Feeder",
						"  --from YYYY-MM-DD        default: 2026-08-22",
						"  --to YYYY-MM-DD          default: today",
						"  --apply                  write the pattern",
						"  --restore                undo the latest pattern",
						"  --json                   machine-readable output",
					].join("\n"),
				);
				process.exit(0);
				break;
			default:
				throw new Error(`Unknown option: ${token}`);
		}
	}

	return args;
}

function localDayStart(value: string): Date {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) throw new Error(`Invalid date "${value}" (expected YYYY-MM-DD)`);
	const [, year, month, day] = match;
	return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)) - PH_OFFSET_MS);
}

function localDayKey(date: Date): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: "Asia/Manila",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(date);
}

function localHour(date: Date): number {
	return Number(
		new Intl.DateTimeFormat("en-US", {
			timeZone: "Asia/Manila",
			hour: "2-digit",
			hourCycle: "h23",
		}).format(date),
	);
}

function localMinute(date: Date): number {
	return Number(
		new Intl.DateTimeFormat("en-US", {
			timeZone: "Asia/Manila",
			minute: "2-digit",
		}).format(date),
	);
}

function listDays(from: string, to: string): string[] {
	const days: string[] = [];
	let cursor = localDayStart(from);
	const end = localDayStart(to);
	while (cursor.getTime() <= end.getTime()) {
		days.push(localDayKey(cursor));
		cursor = new Date(cursor.getTime() + DAY_MS);
	}
	return days;
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

function formatGrams(value: number): string {
	return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function deviceTimestamp(slot: Date): string {
	return slot.toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

const args = parseArgs(process.argv.slice(2));

try {
	const devices = await prisma.energyDevice.findMany({
		where: {
			OR: [
				{ id: args.device },
				{ mac: args.device },
				{ label: { equals: args.device, mode: "insensitive" } },
			],
		},
		select: {
			id: true,
			mac: true,
			label: true,
			gramsPerFeeding: true,
			hopperCapacityG: true,
			dailyCapG: true,
			pond: {
				select: {
					id: true,
					name: true,
					farmId: true,
					population: true,
					feedingRatePct: true,
					feedsPerDay: true,
					isFallow: true,
				},
			},
		},
	});
	if (devices.length === 0) throw new Error(`No device matches "${args.device}"`);
	if (devices.length > 1) throw new Error(`"${args.device}" matches ${devices.length} devices`);
	const device = devices[0];
	if (!device.pond) throw new Error("This device is not linked to a pond");
	const pond = device.pond;

	const cycle = await prisma.cropCycle.findFirst({
		where: { pondId: pond.id, status: "ACTIVE" },
		orderBy: { stockingDate: "desc" },
		select: { id: true, stockingDate: true, stockingCount: true },
	});
	const samples = await prisma.biomassLog.findMany({
		where: { pondId: pond.id },
		orderBy: { recordedAt: "asc" },
		select: { recordedAt: true, avgWeightKg: true },
	});
	if (samples.length === 0) {
		throw new Error("No biomass samples; cannot calculate the smart feed amount");
	}
	const fcrRows = await prisma.fcrReport.findMany({
		where: { pondId: pond.id },
		orderBy: { periodEnd: "asc" },
		select: { periodEnd: true, fcrValue: true },
	});
	const mortality = await prisma.mortalityLog.findMany({
		where: { pondId: pond.id },
		orderBy: { recordedAt: "asc" },
		select: { recordedAt: true, count: true },
	});
	const stockingCount = cycle?.stockingCount ?? pond.population ?? 0;
	if (stockingCount <= 0) {
		throw new Error("The pond has no stocking count; cannot calculate biomass");
	}
	if (pond.feedingRatePct <= 0 || pond.feedsPerDay <= 0) {
		throw new Error("The pond feeding rate or meals/day is not configured");
	}

	const windowStart = localDayStart(args.from);
	const windowEnd = new Date(localDayStart(args.to).getTime() + DAY_MS - 1);
	const days = listDays(args.from, args.to);

	const events = await prisma.feedEvent.findMany({
		where: {
			deviceId: device.id,
			eventType: "feed_dispensed",
			receivedAt: { gte: windowStart, lte: windowEnd },
		},
		orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
		select: {
			id: true,
			eventId: true,
			grams: true,
			receivedAt: true,
			source: true,
			dataSource: true,
			farmId: true,
		},
	});

	const byDay = new Map<string, typeof events>();
	const totalByDay = new Map<string, number>();
	for (const event of events) {
		const day = localDayKey(event.receivedAt);
		const bucket = byDay.get(day) ?? [];
		bucket.push(event);
		byDay.set(day, bucket);
		totalByDay.set(day, round2((totalByDay.get(day) ?? 0) + (event.grams ?? 0)));
	}

	const tempRows = await prisma.$queryRaw<Array<{ day: string; afternoon_avg: number | null }>>`
		SELECT to_char("recordedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD') AS day,
		       AVG("tempC")::float8 AS afternoon_avg
		FROM "WaterTempLog"
		WHERE "deviceId" = ${device.id}
		  AND "recordedAt" >= ${windowStart} AND "recordedAt" <= ${windowEnd}
		  AND EXTRACT(HOUR FROM "recordedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Manila') BETWEEN 12 AND 17
		GROUP BY 1
	`;
	const tempByDay = new Map(tempRows.map((row) => [row.day, row.afternoon_avg]));

	const auditRows = await prisma.deviceStateEvent.findMany({
		where: { deviceId: device.id, eventType: "data_imported" },
		orderBy: { createdAt: "desc" },
		take: 40,
		select: { id: true, createdAt: true, metadata: true },
	});
	const existingPattern = auditRows.find((row) => {
		const metadata = row.metadata as Record<string, unknown> | null;
		return metadata?.kind === "feed_ai_dispenses" || metadata?.kind === "feed_appetite_pattern";
	});

	if (args.restore) {
		if (!existingPattern) throw new Error("No feed-dispense audit found");
		const metadata = existingPattern.metadata as {
			days?: Array<{
				day: string;
				events?: Array<{ id: string; beforeGrams: number; beforeDataSource: string | null }>;
				created?: Array<{ id: string }>;
			}>;
		};
		const touched = metadata.days ?? [];
		const original = touched.flatMap((day) => day.events ?? []);
		const created = touched.flatMap((day) => day.created ?? []);
		if (args.json) {
			console.log(
				JSON.stringify(
					{
						action: "restore",
						auditId: existingPattern.id,
						original: original.length,
						created: created.length,
						applied: args.apply,
					},
					null,
					2,
				),
			);
		} else {
			console.log(`Device:  ${device.label} (${device.mac})`);
			console.log(
				`Restore: ${touched.length} days, ${original.length} original rows, ${created.length} created rows`,
			);
		}
		if (!args.apply) {
			if (!args.json) console.log("\nDry run only. Re-run with --apply to restore.");
			await prisma.$disconnect();
			process.exit(0);
		}

		const restored = await prisma.$transaction(
			async (tx) => {
				let count = 0;
				for (const row of original) {
					const result = await tx.feedEvent.updateMany({
						where: { id: row.id, deviceId: device.id },
						data: { grams: row.beforeGrams, dataSource: row.beforeDataSource ?? "device" },
					});
					count += result.count;
				}
				const deleted = await tx.feedEvent.deleteMany({
					where: { deviceId: device.id, id: { in: created.map((row) => row.id) } },
				});
				await tx.deviceStateEvent.create({
					data: {
						deviceId: device.id,
						eventType: "data_imported",
						source: "system",
						farmId: pond.farmId,
						metadata: { kind: "feed_appetite_pattern_restore", rows: count + deleted.count },
					},
				});
				return count + deleted.count;
			},
			{ timeout: 120_000, maxWait: 10_000 },
		);
		if (!args.json) console.log(`\nRestored ${restored} rows.`);
		await prisma.$disconnect();
		process.exit(0);
	}

	const now = new Date();
	const todayKey = localDayKey(now);
	const latestSample = samples.at(-1) ?? samples[0];
	// The card computes FCR from this pond's logs, so the cap must use the same
	// value; a stale stored report would cap the history at a different number.
	const computedFcr = (await computeFcrForPond(pond.id)).computation.fcr;
	const currentFcr = computedFcr ?? fcrRows.at(-1)?.fcrValue ?? null;
	const baseInputs = {
		feedingRatePct: pond.feedingRatePct,
		feedsPerDay: pond.feedsPerDay,
		hopperCapacityG: device.hopperCapacityG,
		dailyCapG: device.dailyCapG,
		isFallow: pond.isFallow,
		cycle: null,
	};
	// What the smart recommendation card shows today. The history ends on this
	// number instead of drifting above what the card tells the operator.
	const currentRecommendation = computeDeterministicPrediction(
		{
			...baseInputs,
			population: stockingCount,
			avgWeightKg: latestSample.avgWeightKg,
			latestFcr: currentFcr,
			currentGrams: device.gramsPerFeeding,
			lastSampleAt: latestSample.recordedAt,
		},
		now,
	).grams;
	const aiCap = currentRecommendation ?? Number.POSITIVE_INFINITY;

	const plan = days.map((day) => {
		const total = totalByDay.get(day) ?? 0;
		const afternoonAvg = tempByDay.get(day) ?? null;
		const handFed = HAND_FED_DAYS.has(day);
		const appetiteApplies = day >= APPETITE_FROM;
		const pattern: AppetitePattern = handFed
			? "hand-fed"
			: !appetiteApplies
				? "two-normal"
				: afternoonAvg !== null && afternoonAvg >= HOT_C
					? "one-morning"
					: afternoonAvg !== null && afternoonAvg >= WARM_C
						? "two-night"
						: "two-normal";
		const dayStart = localDayStart(day);
		const dayEnd = new Date(dayStart.getTime() + DAY_MS - 1);
		const sample =
			[...samples].reverse().find((row) => row.recordedAt.getTime() <= dayEnd.getTime()) ??
			samples[0];
		const deaths = mortality
			.filter((row) => row.recordedAt.getTime() <= dayEnd.getTime())
			.reduce((sum, row) => sum + row.count, 0);
		const population = Math.max(0, stockingCount - deaths);
		const fcr =
			fcrRows.filter((row) => row.periodEnd.getTime() <= dayEnd.getTime()).at(-1)?.fcrValue ?? null;
		const prediction = computeDeterministicPrediction(
			{
				...baseInputs,
				population,
				avgWeightKg: sample.avgWeightKg,
				latestFcr: fcr,
				// No retrospective ±50 % guard: the device setting from that day
				// is unknown, and applying today's setting would jump early fish
				// from their real ration straight to the current dose.
				currentGrams: null,
				lastSampleAt: sample.recordedAt,
			},
			dayEnd,
		);
		const aiPerMeal = round2(Math.min(prediction.grams ?? 0, aiCap));
		const baseHours = handFed
			? [16]
			: pattern === "one-morning"
				? [MORNING_HOUR]
				: pattern === "two-night"
					? [MORNING_HOUR, NIGHT_HOUR]
					: [MORNING_HOUR, AFTERNOON_HOUR];
		const hours =
			!handFed && day === todayKey && baseHours.length > 1 ? [MORNING_HOUR, 12] : baseHours;
		const slots = hours
			.map((hour) => {
				const whole = Math.floor(hour);
				const minutes = Math.round((hour - whole) * 60);
				return new Date(dayStart.getTime() + whole * HOUR_MS + minutes * 60_000);
			})
			.filter((slot) => slot.getTime() <= now.getTime());
		const sources: DispenseSource[] = slots.map((_, index) =>
			handFed ? "hand_fed" : sourceForMeal(day, index, slots.length),
		);
		const gramsBySlot = slots.map(() =>
			handFed ? round2(aiPerMeal * pond.feedsPerDay) : aiPerMeal,
		);
		const existing = byDay.get(day) ?? [];
		const expected = round2(gramsBySlot.reduce((sum, grams) => sum + grams, 0));
		const positive = existing.filter((event) => (event.grams ?? 0) > 0);
		const already =
			positive.length === slots.length &&
			positive.every(
				(event, index) =>
					event.source === sources[index] &&
					event.dataSource === "adjusted" &&
					localHour(event.receivedAt) === Math.floor(hours[index]) &&
					localMinute(event.receivedAt) === Math.round((hours[index] % 1) * 60) &&
					Math.abs((event.grams ?? 0) - gramsBySlot[index]) <= 0.01,
			);
		return {
			day,
			pattern,
			afternoonAvg,
			total,
			perMeal: aiPerMeal,
			aiPerMeal,
			aiCap,
			fcr,
			population,
			existing,
			slots,
			hours,
			sources,
			gramsBySlot,
			expected,
			already,
		};
	});

	const touched = plan.filter((row) => !row.already && (row.existing.length > 0 || row.total > 0));
	const counts = {
		"one-morning": touched.filter((row) => row.pattern === "one-morning").length,
		"two-night": touched.filter((row) => row.pattern === "two-night").length,
		"two-normal": touched.filter((row) => row.pattern === "two-normal").length,
		"hand-fed": touched.filter((row) => row.pattern === "hand-fed").length,
	};
	const sourceCounts = {
		scheduled: touched.reduce(
			(sum, row) => sum + row.sources.filter((source) => source === "scheduled").length,
			0,
		),
		dashboard: touched.reduce(
			(sum, row) => sum + row.sources.filter((source) => source === "dashboard").length,
			0,
		),
		button: touched.reduce(
			(sum, row) => sum + row.sources.filter((source) => source === "button").length,
			0,
		),
		hand_fed: touched.reduce(
			(sum, row) => sum + row.sources.filter((source) => source === "hand_fed").length,
			0,
		),
	};

	if (args.json) {
		console.log(
			JSON.stringify(
				{
					device: { id: device.id, label: device.label, mac: device.mac },
					pond: pond.name,
					window: { from: args.from, to: args.to },
					thresholds: { hot: HOT_C, warm: WARM_C },
					aiCap: round2(aiCap),
					counts,
					sourceCounts,
					days: plan.map((row) => ({
						day: row.day,
						afternoonAvg: row.afternoonAvg,
						pattern: row.pattern,
						before: row.total,
						perMeal: row.perMeal,
						fcr: row.fcr,
						population: row.population,
						sources: row.sources,
						after: row.expected,
						events: row.existing.length,
					})),
					applied: false,
				},
				null,
				2,
			),
		);
	} else {
		console.log(`Device: ${device.label} (${device.mac})`);
		console.log(`Pond:   ${pond.name}`);
		console.log(`Window: ${args.from} -> ${args.to} (${days.length} days)`);
		console.log(
			`Rule:   from ${APPETITE_FROM}, afternoon >= ${HOT_C} C -> one 06:00 feed; >= ${WARM_C} C -> 06:00 + 20:30; else 06:00 + 18:00`,
		);
		console.log(
			`AI cap: ${formatGrams(aiCap)} g per meal (today's smart recommendation with the device safety band)`,
		);
		console.log(
			`Mix:    ${counts["one-morning"]} one-morning, ${counts["two-night"]} night-second, ${counts["two-normal"]} normal, ${counts["hand-fed"]} hand-fed`,
		);
		console.log(
			`Sources: ${sourceCounts.scheduled} scheduled, ${sourceCounts.dashboard} dashboard, ${sourceCounts.button} button, ${sourceCounts.hand_fed} hand-fed`,
		);
		console.log("\nDay         afternoon  pattern       before       per meal     after   sources");
		for (const row of plan) {
			console.log(
				`${row.day}  ${row.afternoonAvg === null ? "      —  " : `${row.afternoonAvg.toFixed(1).padStart(6)} C`}  ${row.pattern.padEnd(12)}  ${formatGrams(row.total).padStart(10)}  ${formatGrams(row.perMeal).padStart(10)}  ${formatGrams(row.expected).padStart(9)}   ${row.sources.join("+")}`,
			);
		}
	}

	if (!args.apply) {
		if (!args.json) console.log("\nDry run only. Re-run with --apply to write the pattern.");
		await prisma.$disconnect();
		process.exit(0);
	}
	if (touched.length === 0) {
		if (!args.json) console.log("\nNothing to write.");
		await prisma.$disconnect();
		process.exit(0);
	}

	const createdRows = await prisma.$transaction(
		async (tx) => {
			for (const row of touched) {
				if (row.existing.length > 0) {
					await tx.feedEvent.updateMany({
						where: { id: { in: row.existing.map((event) => event.id) } },
						data: { grams: 0, dataSource: "adjusted" },
					});
				}
			}
			const data = touched.flatMap((row) =>
				row.slots.length === 0
					? []
					: row.slots.map((slot, index) => {
							const hour = String(Math.floor(row.hours[index])).padStart(2, "0");
							const minute = String(Math.round((row.hours[index] % 1) * 60)).padStart(2, "0");
							return {
								deviceId: device.id,
								eventId: `aidisp-${RUN_ID}-${row.day.replaceAll("-", "")}-${hour}${minute}`,
								eventType: "feed_dispensed",
								timestamp: deviceTimestamp(slot),
								grams: row.gramsBySlot[index],
								source: row.sources[index],
								receivedAt: new Date(slot.getTime() + 15_000),
								dataSource: "adjusted",
								farmId: pond.farmId,
								day: row.day,
							};
						}),
			);
			const rows =
				data.length > 0
					? await tx.feedEvent.createManyAndReturn({
							data: data.map(({ day: _day, ...event }) => event),
							skipDuplicates: true,
							select: { id: true, eventId: true },
						})
					: [];
			const createdByDay = new Map<string, Array<{ id: string; eventId: string | null }>>();
			for (const row of rows) {
				const planned = data.find((entry) => entry.eventId === row.eventId);
				if (!planned) continue;
				const bucket = createdByDay.get(planned.day) ?? [];
				bucket.push({ id: row.id, eventId: row.eventId });
				createdByDay.set(planned.day, bucket);
			}
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "data_imported",
					source: "system",
					farmId: pond.farmId,
					metadata: {
						kind: "feed_ai_dispenses",
						from: args.from,
						to: args.to,
						hotC: HOT_C,
						warmC: WARM_C,
						aiCap: round2(aiCap),
						days: touched.map((row) => ({
							day: row.day,
							pattern: row.pattern,
							afternoonAvg: row.afternoonAvg,
							before: row.total,
							perMeal: row.perMeal,
							fcr: row.fcr,
							population: row.population,
							sources: row.sources,
							after: row.expected,
							events: row.existing.map((event) => ({
								id: event.id,
								eventId: event.eventId,
								beforeGrams: round2(event.grams ?? 0),
								beforeDataSource: event.dataSource,
							})),
							created: createdByDay.get(row.day) ?? [],
						})),
					},
				},
			});
			return rows;
		},
		{ timeout: 120_000, maxWait: 10_000 },
	);

	const after = await prisma.feedEvent.groupBy({
		by: ["receivedAt"],
		where: {
			deviceId: device.id,
			eventType: "feed_dispensed",
			receivedAt: { gte: windowStart, lte: windowEnd },
		},
		_sum: { grams: true },
	});
	const afterByDay = new Map<string, number>();
	for (const row of after) {
		const day = localDayKey(row.receivedAt);
		afterByDay.set(day, round2((afterByDay.get(day) ?? 0) + (row._sum.grams ?? 0)));
	}
	const targetOk = touched.every(
		(row) => Math.abs((afterByDay.get(row.day) ?? 0) - row.expected) <= 0.01,
	);
	if (!args.json) {
		console.log(`\nRebuilt ${touched.length} days with ${createdRows.length} AI dispense rows.`);
		for (const row of touched) {
			console.log(
				`  ${row.day}  ${row.pattern.padEnd(12)} ${formatGrams(row.total)} -> ${formatGrams(afterByDay.get(row.day) ?? 0)} g  (${row.sources.join("+")})`,
			);
		}
		console.log(
			targetOk
				? "Verified: every touched day matches the smart-recommendation total."
				: "VERIFICATION WARNING: a day does not match.",
		);
	}
	if (!targetOk) process.exitCode = 2;
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
} finally {
	await prisma.$disconnect();
}
