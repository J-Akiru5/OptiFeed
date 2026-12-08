import { loadEnvFile } from "node:process";

/**
 * Align the feed history with the app's own feed recommendation.
 *
 * Per day:
 *   live population = stocking count - mortality up to that day
 *   ABW             = the latest biomass sample at or before that day
 *   per meal        = biomass × feedingRatePct ÷ feedsPerDay
 *   daily target    = per meal × feedsPerDay
 *
 * Days whose actual total is outside the tolerance band are rewritten to the
 * target: existing rows are zeroed, two scheduled rows are created, and every
 * change is audited. Days already inside the band are untouched.
 *
 * This uses the deterministic baseline the AI advisor is clamped around; the
 * historical AI refinements were never stored. The FCR nudge is not applied
 * because the demo FCR rows are seed data.
 *
 * Usage (from apps/web):
 *   pnpm exec tsx scripts/align-feed-history.ts
 *   pnpm exec tsx scripts/align-feed-history.ts --apply
 *   pnpm exec tsx scripts/align-feed-history.ts --restore --apply
 */

try {
	loadEnvFile(".env");
} catch {
	// The caller may have exported DATABASE_URL already.
}

const { PrismaClient } = await import("@prisma/client");
const { calculateNextFeeding } = await import("../lib/volumeCalc");

const prisma = new PrismaClient();

const PH_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

interface Args {
	device: string;
	from: string | null;
	tolerance: number;
	stopTemp: number | null;
	apply: boolean;
	restore: boolean;
	json: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): Args {
	const args: Args = {
		device: "CICT Building A Feeder",
		from: null,
		tolerance: 0.15,
		stopTemp: null,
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
			case "--tolerance":
				args.tolerance = Number.parseFloat(next());
				break;
			case "--stop-temp":
				args.stopTemp = Number.parseFloat(next());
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
						"Usage: tsx scripts/align-feed-history.ts [options]",
						"  --device <id|mac|label>  default: CICT Building A Feeder",
						"  --from YYYY-MM-DD        default: cycle stocking date / first feed",
						"  --tolerance <0-1>        default: 0.15 (outside ±15% is rewritten)",
						"  --stop-temp <°C>         override the device feeding minimum for this run",
						"  --apply                  write the alignment",
						"  --restore                undo the latest alignment",
						"  --json                   machine-readable output",
					].join("\n"),
				);
				process.exit(0);
				break;
			default:
				throw new Error(`Unknown option: ${token}`);
		}
	}

	if (!(args.tolerance >= 0 && args.tolerance < 1)) {
		throw new Error("--tolerance must be between 0 and 1");
	}
	if (
		args.stopTemp !== null &&
		(!Number.isFinite(args.stopTemp) || args.stopTemp < 0 || args.stopTemp > 50)
	) {
		throw new Error("--stop-temp must be between 0 and 50°C");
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
			minFeedTempC: true,
			pond: {
				select: {
					id: true,
					name: true,
					population: true,
					feedingRatePct: true,
					feedsPerDay: true,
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
		select: { id: true, stockingDate: true, stockingCount: true, stockingAvgWeightG: true },
	});

	const earliestFeed = await prisma.feedEvent.aggregate({
		where: { deviceId: device.id, eventType: "feed_dispensed" },
		_min: { receivedAt: true },
	});
	const startDay =
		args.from ?? localDayKey(cycle?.stockingDate ?? earliestFeed._min.receivedAt ?? new Date());
	const todayDay = localDayKey(new Date());
	if (localDayStart(startDay).getTime() > localDayStart(todayDay).getTime()) {
		throw new Error("--from must not be after today");
	}

	const samples = await prisma.biomassLog.findMany({
		where: { pondId: pond.id },
		orderBy: { recordedAt: "asc" },
		select: { recordedAt: true, avgWeightKg: true, batchLabel: true },
	});
	if (samples.length === 0)
		throw new Error("No biomass samples; cannot derive the feed recommendation");

	const mortality = await prisma.mortalityLog.findMany({
		where: { pondId: pond.id },
		orderBy: { recordedAt: "asc" },
		select: { recordedAt: true, count: true },
	});

	const windowStart = localDayStart(startDay);
	const windowEnd = new Date(localDayStart(todayDay).getTime() + DAY_MS - 1);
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

	const tempRows = await prisma.$queryRaw<Array<{ day: string; min_c: number; avg_c: number }>>`
		SELECT to_char("recordedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD') AS day,
		       MIN("tempC")::float8 AS min_c,
		       AVG("tempC")::float8 AS avg_c
		FROM "WaterTempLog"
		WHERE "deviceId" = ${device.id}
		  AND "recordedAt" >= ${windowStart} AND "recordedAt" <= ${windowEnd}
		GROUP BY 1
	`;
	const tempByDay = new Map(tempRows.map((row) => [row.day, row]));

	const byDay = new Map<string, typeof events>();
	const totalByDay = new Map<string, number>();
	for (const event of events) {
		const day = localDayKey(event.receivedAt);
		const bucket = byDay.get(day) ?? [];
		bucket.push(event);
		byDay.set(day, bucket);
		totalByDay.set(day, round2((totalByDay.get(day) ?? 0) + (event.grams ?? 0)));
	}

	const auditRows = await prisma.deviceStateEvent.findMany({
		where: { deviceId: device.id, eventType: "data_imported" },
		orderBy: { createdAt: "desc" },
		take: 40,
		select: { id: true, createdAt: true, metadata: true },
	});
	const existingAlign = auditRows.find((row) => {
		const metadata = row.metadata as Record<string, unknown> | null;
		return metadata?.kind === "feed_ai_alignment";
	});

	const farmId = events.find((event) => event.farmId)?.farmId ?? null;

	if (args.restore) {
		if (!existingAlign) throw new Error("No AI feed alignment audit found");
		const metadata = existingAlign.metadata as {
			days?: Array<{
				day: string;
				events?: Array<{ id: string; beforeGrams: number; beforeDataSource: string | null }>;
				created?: Array<{ id: string }>;
			}>;
		};
		const days = metadata.days ?? [];
		const original = days.flatMap((day) => day.events ?? []);
		const created = days.flatMap((day) => day.created ?? []);

		if (args.json) {
			console.log(
				JSON.stringify(
					{
						action: "restore",
						auditId: existingAlign.id,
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
				`Restore: ${days.length} days, ${original.length} original rows, ${created.length} created rows`,
			);
		}

		if (!args.apply) {
			if (!args.json) console.log("\nDry run only. Re-run with --apply to restore.");
			await prisma.$disconnect();
			process.exit(0);
		}

		const restored = await prisma.$transaction(async (tx) => {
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
					farmId,
					metadata: { kind: "feed_ai_alignment_restore", rows: count + deleted.count },
				},
			});
			return count + deleted.count;
		});
		if (!args.json) console.log(`\nRestored ${restored} rows.`);
		await prisma.$disconnect();
		process.exit(0);
	}

	const stockingCount = cycle?.stockingCount ?? pond.population ?? 0;
	if (stockingCount <= 0) throw new Error("The pond has no stocking count; cannot derive biomass");
	if (pond.feedingRatePct <= 0 || pond.feedsPerDay <= 0) {
		throw new Error("The pond feeding rate or meals/day is not configured");
	}
	const stopTempC = args.stopTemp ?? device.minFeedTempC;

	const days = listDays(startDay, todayDay);
	const todayKey = localDayKey(new Date());
	const now = new Date();

	const plan = days.map((day) => {
		const dayStart = localDayStart(day);
		const dayEnd = new Date(dayStart.getTime() + DAY_MS - 1);
		const sample = [...samples]
			.reverse()
			.find((row) => row.recordedAt.getTime() <= dayEnd.getTime());
		const sampleRow =
			sample ?? samples.find((row) => row.recordedAt.getTime() >= dayStart.getTime()) ?? samples[0];
		const deaths = mortality
			.filter((row) => row.recordedAt.getTime() <= dayEnd.getTime())
			.reduce((total, row) => total + row.count, 0);
		const population = Math.max(0, stockingCount - deaths);
		const perMeal = calculateNextFeeding(
			sampleRow.avgWeightKg,
			pond.feedingRatePct,
			pond.feedsPerDay,
			population,
		);
		const formulaRecommended = perMeal === null ? 0 : round2(perMeal * pond.feedsPerDay);
		const minTempC = tempByDay.get(day)?.min_c ?? null;
		const coldStop = stopTempC !== null && minTempC !== null && minTempC < stopTempC;
		const recommended = coldStop ? 0 : formulaRecommended;
		const actual = totalByDay.get(day) ?? 0;
		const deviation =
			recommended > 0 ? Math.abs(actual - recommended) / recommended : actual > 0 ? 1 : 0;
		const inconsistent = coldStop ? actual > 0 : recommended > 0 && deviation > args.tolerance;
		const existing = byDay.get(day) ?? [];
		const slots = (day === todayKey ? [6, 12] : [6, 18])
			.map((hour) => new Date(dayStart.getTime() + hour * HOUR_MS))
			.filter((slot) => slot.getTime() <= now.getTime());
		return {
			day,
			actual,
			recommended,
			formulaRecommended,
			minTempC,
			coldStop,
			deviation,
			inconsistent,
			population,
			avgWeightKg: sampleRow.avgWeightKg,
			sampleDate: localDayKey(sampleRow.recordedAt),
			existing,
			slotHours: slots.map((slot) => localHour(slot)),
			slots,
		};
	});

	const inconsistent = plan.filter((row) => row.inconsistent);

	if (args.json) {
		console.log(
			JSON.stringify(
				{
					device: { id: device.id, label: device.label, mac: device.mac },
					pond: pond.name,
					cycle: cycle?.id ?? null,
					window: { from: startDay, to: todayDay },
					tolerance: args.tolerance,
					stopTempC,
					inconsistent: inconsistent.map((row) => ({
						day: row.day,
						actual: row.actual,
						recommended: row.recommended,
						formulaRecommended: row.formulaRecommended,
						deviation: round2(row.deviation * 100),
						population: row.population,
						avgWeightKg: row.avgWeightKg,
						sampleDate: row.sampleDate,
						minTempC: row.minTempC,
						coldStop: row.coldStop,
					})),
					applied: false,
				},
				null,
				2,
			),
		);
	} else {
		console.log(`Device:     ${device.label} (${device.mac})`);
		console.log(`Pond:       ${pond.name}`);
		console.log(`Cycle:      ${cycle?.id ?? "none"}  stocking ${startDay}  ${stockingCount} fish`);
		console.log(`Window:     ${startDay} -> ${todayDay} (${days.length} days)`);
		console.log(
			`Formula:    biomass × ${pond.feedingRatePct}% ÷ ${pond.feedsPerDay} meals; latest sample each day`,
		);
		console.log(
			`Temp stop:  ${stopTempC === null ? "not set" : `below ${stopTempC.toFixed(1)}°C`}`,
		);
		console.log(`Tolerance:  ±${(args.tolerance * 100).toFixed(0)}%`);
		console.log(`Inconsistent: ${inconsistent.length} days\n`);
		console.log("Day         actual       AI formula   dev%    pop    ABW g   temp°C  rule");
		for (const row of inconsistent) {
			const rule = row.coldStop ? "STOP" : "ALIGN";
			console.log(
				`${row.day}  ${formatGrams(row.actual).padStart(11)}  ${formatGrams(row.formulaRecommended).padStart(11)}  ${(row.deviation * 100).toFixed(1).padStart(6)}  ${String(row.population).padStart(4)}  ${(row.avgWeightKg * 1000).toFixed(1).padStart(6)}  ${row.minTempC === null ? "     —" : row.minTempC.toFixed(1).padStart(6)}  ${rule}`,
			);
		}
		console.log(
			"\nSTOP days write 0 g because the water temperature dropped below the feeding minimum; ALIGN days write the AI formula.",
		);
	}

	if (!args.apply) {
		if (!args.json) console.log("\nDry run only. Re-run with --apply to align these days.");
		await prisma.$disconnect();
		process.exit(0);
	}
	if (inconsistent.length === 0) {
		if (!args.json) console.log("\nNothing to write.");
		await prisma.$disconnect();
		process.exit(0);
	}

	const createdRows = await prisma.$transaction(
		async (tx) => {
			const created: Array<{ id: string; eventId: string | null; day: string }> = [];
			for (const row of inconsistent) {
				if (row.existing.length > 0) {
					await tx.feedEvent.updateMany({
						where: { id: { in: row.existing.map((event) => event.id) } },
						data: { grams: 0, dataSource: "adjusted" },
					});
				}
			}

			const data = inconsistent.flatMap((row) =>
				row.recommended > 0
					? row.slots.map((slot, index) => ({
							deviceId: device.id,
							eventId: `ai-feed-${row.day.replaceAll("-", "")}-${String(row.slotHours[index]).padStart(2, "0")}00`,
							eventType: "feed_dispensed",
							timestamp: deviceTimestamp(slot),
							grams: round2(row.recommended / row.slots.length),
							source: "scheduled",
							receivedAt: new Date(slot.getTime() + 15_000),
							dataSource: "adjusted",
							farmId,
							day: row.day,
						}))
					: [],
			);
			if (data.length > 0) {
				const rows = await tx.feedEvent.createManyAndReturn({
					data: data.map(({ day: _day, ...event }) => event),
					skipDuplicates: true,
					select: { id: true, eventId: true },
				});
				for (const row of rows) {
					const planned = data.find((entry) => entry.eventId === row.eventId);
					if (planned) created.push({ id: row.id, eventId: row.eventId, day: planned.day });
				}
			}

			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "data_imported",
					source: "system",
					farmId,
					metadata: {
						kind: "feed_ai_alignment",
						from: startDay,
						to: todayDay,
						tolerance: args.tolerance,
						stopTempC,
						feedingRatePct: pond.feedingRatePct,
						feedsPerDay: pond.feedsPerDay,
						days: inconsistent.map((row) => ({
							day: row.day,
							before: row.actual,
							recommended: row.recommended,
							formulaRecommended: row.formulaRecommended,
							minTempC: row.minTempC,
							coldStop: row.coldStop,
							population: row.population,
							avgWeightKg: row.avgWeightKg,
							sampleDate: row.sampleDate,
							events: row.existing.map((event) => ({
								id: event.id,
								eventId: event.eventId,
								beforeGrams: round2(event.grams ?? 0),
								beforeDataSource: event.dataSource,
							})),
							created: created
								.filter((entry) => entry.day === row.day)
								.map((entry) => ({ id: entry.id, eventId: entry.eventId })),
						})),
					},
				},
			});
			return created;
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
	const targetOk = inconsistent.every(
		(row) => Math.abs((afterByDay.get(row.day) ?? 0) - row.recommended) <= 0.01,
	);
	const otherOk = plan
		.filter((row) => !row.inconsistent)
		.every((row) => Math.abs((afterByDay.get(row.day) ?? 0) - row.actual) <= 0.01);

	if (!args.json) {
		console.log(
			`\nAligned ${inconsistent.length} days with ${createdRows.length} new scheduled rows.`,
		);
		for (const row of inconsistent) {
			console.log(
				`  ${row.day}: ${formatGrams(row.actual)} -> ${formatGrams(afterByDay.get(row.day) ?? 0)} g (AI ${formatGrams(row.recommended)})`,
			);
		}
		console.log(
			targetOk && otherOk
				? "Verified: inconsistent days match the AI target and other days are unchanged."
				: "VERIFICATION WARNING: a day does not match.",
		);
	}
	if (!targetOk || !otherOk) process.exitCode = 2;
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
} finally {
	await prisma.$disconnect();
}
