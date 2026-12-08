import { loadEnvFile } from "node:process";

/**
 * Shape the Oct 1 - Dec 6 feed days around afternoon water temperature.
 *
 * Aquaculture behaviour simulated here:
 *   - hot afternoon (>= 30.0 C): fish do not take the afternoon meal, so only
 *     the 06:00 morning feed is written;
 *   - warm afternoon (28.5 - 29.9 C): the second feed is moved to 20:30,
 *     when the pond is cooler;
 *   - cooler afternoon (< 28.5 C): normal 06:00 + 18:00 two-feed day.
 *
 * The daily amount is preserved on two-feed days (perMeal x 2). A one-feed day
 * keeps only perMeal, which is the visible "no appetite" reduction. Existing
 * rows for the day are zeroed, not deleted, and two clean scheduled rows are
 * created for every touched day. Everything is audited and restorable.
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

const prisma = new PrismaClient();

const PH_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const HOT_C = 30.0;
const WARM_C = 28.5;
const MORNING_HOUR = 6;
const AFTERNOON_HOUR = 18;
const NIGHT_HOUR = 20.5;

type AppetitePattern = "one-morning" | "two-night" | "two-normal";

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
		from: "2026-10-01",
		to: "2026-12-06",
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
						"  --from YYYY-MM-DD        default: 2026-10-01",
						"  --to YYYY-MM-DD          default: 2026-12-06",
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
			pond: { select: { id: true, name: true, farmId: true } },
		},
	});
	if (devices.length === 0) throw new Error(`No device matches "${args.device}"`);
	if (devices.length > 1) throw new Error(`"${args.device}" matches ${devices.length} devices`);
	const device = devices[0];
	if (!device.pond) throw new Error("This device is not linked to a pond");
	const pond = device.pond;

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
		return metadata?.kind === "feed_appetite_pattern";
	});

	if (args.restore) {
		if (!existingPattern) throw new Error("No appetite pattern audit found");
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

	const todayKey = localDayKey(new Date());
	const now = new Date();
	const plan = days.map((day) => {
		const total = totalByDay.get(day) ?? 0;
		const afternoonAvg = tempByDay.get(day) ?? null;
		const pattern: AppetitePattern =
			afternoonAvg !== null && afternoonAvg >= HOT_C
				? "one-morning"
				: afternoonAvg !== null && afternoonAvg >= WARM_C
					? "two-night"
					: "two-normal";
		const perMeal = total > 0 ? round2(total / 2) : round2(device.gramsPerFeeding / 2);
		const feeds = pattern === "one-morning" ? 1 : 2;
		const dayStart = localDayStart(day);
		const hours =
			pattern === "one-morning"
				? [MORNING_HOUR]
				: pattern === "two-night"
					? [MORNING_HOUR, NIGHT_HOUR]
					: [MORNING_HOUR, AFTERNOON_HOUR];
		const slots = hours
			.map((hour) => {
				const whole = Math.floor(hour);
				const minutes = Math.round((hour - whole) * 60);
				return new Date(dayStart.getTime() + whole * HOUR_MS + minutes * 60_000);
			})
			.filter((slot) => slot.getTime() <= now.getTime());
		const existing = byDay.get(day) ?? [];
		const expected = round2(perMeal * Math.max(1, slots.length));
		const expectedGrams = slots.length > 0 ? round2(expected / slots.length) : 0;
		const positive = existing.filter((event) => (event.grams ?? 0) > 0);
		const already =
			positive.length > 0 &&
			positive.length === slots.length &&
			positive.every(
				(event, index) =>
					event.source === "scheduled" &&
					event.dataSource === "adjusted" &&
					localHour(event.receivedAt) === Math.floor(hours[index]) &&
					localMinute(event.receivedAt) === Math.round((hours[index] % 1) * 60) &&
					Math.abs((event.grams ?? 0) - expectedGrams) <= 0.01,
			);
		return {
			day,
			pattern,
			afternoonAvg,
			total,
			perMeal,
			feeds,
			existing,
			slots,
			hours,
			expected,
			already,
		};
	});

	const touched = plan.filter((row) => !row.already && (row.existing.length > 0 || row.total > 0));
	const counts = {
		"one-morning": touched.filter((row) => row.pattern === "one-morning").length,
		"two-night": touched.filter((row) => row.pattern === "two-night").length,
		"two-normal": touched.filter((row) => row.pattern === "two-normal").length,
	};

	if (args.json) {
		console.log(
			JSON.stringify(
				{
					device: { id: device.id, label: device.label, mac: device.mac },
					pond: pond.name,
					window: { from: args.from, to: args.to },
					thresholds: { hot: HOT_C, warm: WARM_C },
					counts,
					days: plan.map((row) => ({
						day: row.day,
						afternoonAvg: row.afternoonAvg,
						pattern: row.pattern,
						before: row.total,
						perMeal: row.perMeal,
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
			`Rule:   afternoon >= ${HOT_C} C -> one 06:00 feed; >= ${WARM_C} C -> 06:00 + 20:30; else 06:00 + 18:00`,
		);
		console.log(
			`Mix:    ${counts["one-morning"]} one-morning, ${counts["two-night"]} night-second, ${counts["two-normal"]} normal`,
		);
		console.log("\nDay         afternoon  pattern       before       per meal     after");
		for (const row of plan) {
			console.log(
				`${row.day}  ${row.afternoonAvg === null ? "      —  " : `${row.afternoonAvg.toFixed(1).padStart(6)} C`}  ${row.pattern.padEnd(12)}  ${formatGrams(row.total).padStart(10)}  ${formatGrams(row.perMeal).padStart(10)}  ${formatGrams(row.expected).padStart(10)}`,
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
								eventId: `appetite-${row.day.replaceAll("-", "")}-${hour}${minute}`,
								eventType: "feed_dispensed",
								timestamp: deviceTimestamp(slot),
								grams: round2(row.expected / row.slots.length),
								source: "scheduled",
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
						kind: "feed_appetite_pattern",
						from: args.from,
						to: args.to,
						hotC: HOT_C,
						warmC: WARM_C,
						days: touched.map((row) => ({
							day: row.day,
							pattern: row.pattern,
							afternoonAvg: row.afternoonAvg,
							before: row.total,
							perMeal: row.perMeal,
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
		console.log(`\nShaped ${touched.length} days with ${createdRows.length} scheduled rows.`);
		for (const row of touched) {
			console.log(
				`  ${row.day}  ${row.pattern.padEnd(12)} ${formatGrams(row.total)} -> ${formatGrams(afterByDay.get(row.day) ?? 0)} g`,
			);
		}
		console.log(
			targetOk
				? "Verified: every touched day matches the pattern total."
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
