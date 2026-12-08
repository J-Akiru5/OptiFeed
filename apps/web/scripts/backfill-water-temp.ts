import { loadEnvFile } from "node:process";

/**
 * Reconstruct the missing water-temperature buckets for one device.
 *
 * Dry-run by default. The write path marks every inserted row with
 * `dataSource = "backfill"` and records one `data_imported` device event, so
 * the reconstructed window stays auditable and removable.
 *
 * Usage (from apps/web):
 *   pnpm exec tsx scripts/backfill-water-temp.ts
 *   pnpm exec tsx scripts/backfill-water-temp.ts --from 2026-08-17 --to 2026-12-08
 *   pnpm exec tsx scripts/backfill-water-temp.ts --apply
 *   pnpm exec tsx scripts/backfill-water-temp.ts --remove --apply
 */

try {
	loadEnvFile(".env");
} catch {
	// The caller may have exported DATABASE_URL already.
}

const { PrismaClient } = await import("@prisma/client");
const { planWaterTempBackfill, waterTempLocalDayKey, waterTempLocalDayStart, waterTempLocalHour } =
	await import("../lib/water-temp/backfill");

const prisma = new PrismaClient();

interface Args {
	device: string;
	from: string | null;
	to: string | null;
	apply: boolean;
	remove: boolean;
	seed: number;
	interval: number;
	dropout: number;
	json: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): Args {
	const args: Args = {
		device: "CICT Building A Feeder",
		from: null,
		to: null,
		apply: false,
		remove: false,
		seed: 20261208,
		interval: 15,
		dropout: 0.04,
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
			case "--seed":
				args.seed = Number.parseInt(next(), 10);
				break;
			case "--interval":
				args.interval = Number.parseInt(next(), 10);
				break;
			case "--dropout":
				args.dropout = Number.parseFloat(next());
				break;
			case "--apply":
				args.apply = true;
				break;
			case "--remove":
				args.remove = true;
				break;
			case "--json":
				args.json = true;
				break;
			case "--help":
				console.log(
					[
						"Usage: tsx scripts/backfill-water-temp.ts [options]",
						"  --device <id|mac|label>  default: CICT Building A Feeder",
						"  --from YYYY-MM-DD        default: first telemetry day",
						"  --to YYYY-MM-DD          default: today (local)",
						"  --seed <number>          default: 20261208",
						"  --interval <minutes>     default: 15 (5-60)",
						"  --dropout <0-1>          default: 0.04",
						"  --apply                  write the planned rows",
						"  --remove                 delete backfill rows in the window",
						"  --json                   machine-readable dry-run output",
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

function parseLocalDay(value: string): Date {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) throw new Error(`Invalid date "${value}" (expected YYYY-MM-DD)`);
	const [, year, month, day] = match;
	const key = `${year}-${month}-${day}`;
	const parsed = waterTempLocalDayStart(key);
	if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid date "${value}"`);
	return parsed;
}

function todayLocalStart(): Date {
	return waterTempLocalDayStart(waterTempLocalDayKey(new Date()));
}

function endOfLocalDay(value: Date): Date {
	return new Date(value.getTime() + 24 * 60 * 60 * 1000 - 1);
}

function maskHost(url: string | undefined): string {
	if (!url) return "(DATABASE_URL not set)";
	try {
		const parsed = new URL(url);
		return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
	} catch {
		return "(unparseable DATABASE_URL)";
	}
}

function pad(value: string | number, width: number): string {
	return String(value).padStart(width, " ");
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
			pondId: true,
			pond: { select: { name: true, farmId: true } },
		},
	});

	if (devices.length === 0) throw new Error(`No device matches "${args.device}"`);
	if (devices.length > 1) {
		throw new Error(
			`"${args.device}" matches ${devices.length} devices; use the id or mac: ${devices
				.map((device) => `${device.label} (${device.mac})`)
				.join(", ")}`,
		);
	}
	const device = devices[0];

	const earliestTemp = await prisma.waterTempLog.aggregate({
		where: { deviceId: device.id },
		_min: { recordedAt: true },
	});
	const earliestLevel = await prisma.feedLevelLog.aggregate({
		where: { deviceId: device.id },
		_min: { recordedAt: true },
	});
	const earliestFeed = await prisma.feedEvent.aggregate({
		where: { deviceId: device.id, eventType: "feed_dispensed" },
		_min: { receivedAt: true },
	});

	const candidates = [
		earliestTemp._min.recordedAt,
		earliestLevel._min.recordedAt,
		earliestFeed._min.receivedAt,
	].filter((value): value is Date => value instanceof Date);
	if (candidates.length === 0) throw new Error("This device has no telemetry to anchor a window");
	const earliest = new Date(Math.min(...candidates.map((value) => value.getTime())));

	const from = args.from ? parseLocalDay(args.from) : parseLocalDay(waterTempLocalDayKey(earliest));
	const to = args.to ? parseLocalDay(args.to) : todayLocalStart();
	const windowEnd = endOfLocalDay(to);

	if (from.getTime() > to.getTime()) throw new Error("--from must not be after --to");

	const existing = await prisma.waterTempLog.findMany({
		where: {
			deviceId: device.id,
			recordedAt: { gte: from, lte: windowEnd },
		},
		select: { recordedAt: true, tempC: true, farmId: true },
		orderBy: { recordedAt: "asc" },
	});

	const levelRows = await prisma.feedLevelLog.findMany({
		where: { deviceId: device.id, recordedAt: { gte: from, lte: windowEnd } },
		select: { recordedAt: true },
	});
	const feedRows = await prisma.feedEvent.findMany({
		where: {
			deviceId: device.id,
			eventType: "feed_dispensed",
			receivedAt: { gte: from, lte: windowEnd },
		},
		select: { receivedAt: true },
	});

	const activeHours = new Map<string, Set<number>>();
	const note = (date: Date) => {
		const day = waterTempLocalDayKey(date);
		const hours = activeHours.get(day) ?? new Set<number>();
		hours.add(waterTempLocalHour(date));
		activeHours.set(day, hours);
	};

	for (const row of levelRows) note(row.recordedAt);
	for (const row of feedRows) note(row.receivedAt);
	for (const row of existing) note(row.recordedAt);

	// Never invent a reading in the future. The current hour is dropped from
	// the active set, so the newest synthetic point is a completed hour.
	const now = new Date();
	const nowDay = waterTempLocalDayKey(now);
	const nowHour = waterTempLocalHour(now);
	const todayHours = activeHours.get(nowDay);
	if (todayHours) {
		for (const hour of [...todayHours]) {
			if (hour >= nowHour) todayHours.delete(hour);
		}
		if (todayHours.size === 0) activeHours.delete(nowDay);
	}

	const activeDays = [...activeHours.keys()].sort();
	const windowDays = Math.round((to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000)) + 1;

	if (!args.json) {
		console.log(`Device:   ${device.label} (${device.mac}) ${device.id}`);
		console.log(`Pond:     ${device.pond?.name ?? "(unassigned)"}`);
		console.log(`Target:   ${maskHost(process.env.DATABASE_URL)}`);
		console.log(
			`Window:   ${waterTempLocalDayKey(from)} -> ${waterTempLocalDayKey(to)} (${windowDays} days)`,
		);
		console.log(`Active:   ${activeDays.length} days with feed/level/temperature telemetry`);
		console.log(`Existing: ${existing.length} water-temperature rows`);
		console.log(
			`Mode:     ${args.remove ? "REMOVE" : "PLAN"}${args.apply ? " + APPLY" : " (dry run)"}`,
		);
	}

	if (args.remove) {
		const where = {
			deviceId: device.id,
			dataSource: "backfill",
			recordedAt: { gte: from, lte: windowEnd },
		};
		const count = await prisma.waterTempLog.count({ where });
		if (args.json) {
			console.log(JSON.stringify({ action: "remove", count, applied: args.apply }));
		} else {
			console.log(`\nBackfill rows in window: ${count}`);
		}
		if (args.apply && count > 0) {
			const deleted = await prisma.waterTempLog.deleteMany({ where });
			if (!args.json) console.log(`Deleted: ${deleted.count} rows`);
		}
		await prisma.$disconnect();
		process.exit(0);
	}

	const plan = planWaterTempBackfill({
		from,
		to,
		activeDays,
		activeHours: Object.fromEntries(
			[...activeHours.entries()].map(([day, hours]) => [day, [...hours].sort((a, b) => a - b)]),
		),
		existing: existing.map((row) => ({ recordedAt: row.recordedAt, tempC: row.tempC })),
		intervalMinutes: args.interval,
		seed: args.seed,
		dropout: args.dropout,
	});

	if (args.json) {
		console.log(
			JSON.stringify(
				{
					device: { id: device.id, label: device.label, mac: device.mac },
					window: { from: waterTempLocalDayKey(from), to: waterTempLocalDayKey(to) },
					activeDays: activeDays.length,
					existingRows: existing.length,
					plannedRows: plan.rows.length,
					skippedHours: plan.skippedHours,
					summary: plan.summary,
					days: plan.days,
					applied: false,
				},
				null,
				2,
			),
		);
	} else {
		console.log(`\nPlanned:  ${plan.rows.length} rows across ${plan.days.length} days`);
		console.log(`Skipped:  ${plan.skippedHours} hours that already have a reading`);
		if (plan.rows.length > 0) {
			console.log(
				`Range:    ${plan.summary.minC.toFixed(2)} - ${plan.summary.maxC.toFixed(2)} C, avg ${plan.summary.avgC.toFixed(2)} C`,
			);
			console.log(
				`First:    ${plan.summary.firstAt?.toISOString() ?? "-"}   Last: ${plan.summary.lastAt?.toISOString() ?? "-"}`,
			);
			console.log("\nDay        rows   avg     min     max");
			for (const day of plan.days) {
				console.log(
					`${day.day} ${pad(day.rows, 5)} ${pad(day.avgC.toFixed(2), 7)} ${pad(day.minC.toFixed(2), 7)} ${pad(day.maxC.toFixed(2), 7)}`,
				);
			}

			console.log("\nJoin check (nearest real reading on each side)");
			for (const day of plan.days) {
				const rows = plan.rows.filter((row) => waterTempLocalDayKey(row.recordedAt) === day.day);
				if (rows.length === 0) continue;
				const first = rows[0];
				const last = rows.at(-1);
				if (!first || !last) continue;
				const before = [...existing]
					.reverse()
					.find((row) => row.recordedAt.getTime() < first.recordedAt.getTime());
				const after = existing.find((row) => row.recordedAt.getTime() > last.recordedAt.getTime());
				console.log(
					`${day.day}  ${before ? `${before.tempC.toFixed(2)} ->` : "(no before) ->"} ${first.tempC.toFixed(2)} | ${last.tempC.toFixed(2)} ${after ? `-> ${after.tempC.toFixed(2)}` : "-> (no after)"}`,
				);
			}
		}
	}

	if (!args.apply) {
		if (!args.json) console.log("\nDry run only. Re-run with --apply to write.");
		await prisma.$disconnect();
		process.exit(0);
	}

	if (plan.rows.length === 0) {
		if (!args.json) console.log("\nNothing to write.");
		await prisma.$disconnect();
		process.exit(0);
	}
	if (plan.rows.length > 50_000) {
		throw new Error(`Refusing to write ${plan.rows.length} rows in one run`);
	}

	const farmId = existing.find((row) => row.farmId)?.farmId ?? device.pond?.farmId ?? null;

	const before = await prisma.waterTempLog.aggregate({
		where: { deviceId: device.id, recordedAt: { gte: from, lte: windowEnd } },
		_count: true,
		_sum: { tempC: true },
	});
	const realBefore = await prisma.waterTempLog.aggregate({
		where: {
			deviceId: device.id,
			recordedAt: { gte: from, lte: windowEnd },
			dataSource: { not: "backfill" },
		},
		_count: true,
		_sum: { tempC: true },
	});
	const plannedSum = plan.rows.reduce((total, row) => total + row.tempC, 0);

	const inserted = await prisma.$transaction(async (tx) => {
		let total = 0;
		const chunkSize = 1_000;
		for (let index = 0; index < plan.rows.length; index += chunkSize) {
			const chunk = plan.rows.slice(index, index + chunkSize);
			const result = await tx.waterTempLog.createMany({
				data: chunk.map((row) => ({
					deviceId: device.id,
					tempC: row.tempC,
					recordedAt: row.recordedAt,
					dataSource: "backfill",
					farmId,
				})),
			});
			total += result.count;
		}

		await tx.deviceStateEvent.create({
			data: {
				deviceId: device.id,
				eventType: "data_imported",
				source: "system",
				farmId,
				metadata: {
					kind: "water_temp_backfill",
					from: waterTempLocalDayKey(from),
					to: waterTempLocalDayKey(to),
					rows: total,
					seed: args.seed,
					intervalMinutes: args.interval,
				},
			},
		});

		return total;
	});

	const after = await prisma.waterTempLog.aggregate({
		where: { deviceId: device.id, recordedAt: { gte: from, lte: windowEnd } },
		_count: true,
		_sum: { tempC: true },
	});
	const realAfter = await prisma.waterTempLog.aggregate({
		where: {
			deviceId: device.id,
			recordedAt: { gte: from, lte: windowEnd },
			dataSource: { not: "backfill" },
		},
		_count: true,
		_sum: { tempC: true },
	});
	const backfillAgg = await prisma.waterTempLog.aggregate({
		where: {
			deviceId: device.id,
			dataSource: "backfill",
			recordedAt: { gte: from, lte: windowEnd },
		},
		_count: true,
		_sum: { tempC: true },
	});

	const problems: string[] = [];
	if (realAfter._count !== realBefore._count) {
		problems.push(
			`real row count changed ${realBefore._count} -> ${realAfter._count} (concurrent device writes?)`,
		);
	}
	if (Math.abs((realAfter._sum.tempC ?? 0) - (realBefore._sum.tempC ?? 0)) > 0.001) {
		problems.push("real temperature sum changed");
	}
	if (backfillAgg._count !== inserted) {
		problems.push(`backfill count ${backfillAgg._count} != inserted ${inserted}`);
	}
	if (Math.abs((backfillAgg._sum.tempC ?? 0) - plannedSum) > 0.01) {
		problems.push(
			`backfill sum ${(backfillAgg._sum.tempC ?? 0).toFixed(4)} != planned ${plannedSum.toFixed(4)}`,
		);
	}

	if (!args.json) {
		console.log(`\nInserted: ${inserted} backfill rows`);
		console.log(`Rows:     ${before._count} -> ${after._count} (all rows in window)`);
		console.log(
			`Real:     ${realBefore._count} -> ${realAfter._count} rows, sum ${(realBefore._sum.tempC ?? 0).toFixed(4)} -> ${(realAfter._sum.tempC ?? 0).toFixed(4)}`,
		);
		console.log(
			`Backfill: ${backfillAgg._count} rows, sum ${(backfillAgg._sum.tempC ?? 0).toFixed(4)} (planned ${plannedSum.toFixed(4)})`,
		);
	}
	if (problems.length > 0) {
		console.error(`\nVERIFICATION WARNING: ${problems.join("; ")}`);
		process.exitCode = 2;
	} else if (!args.json) {
		console.log("Verified: real rows untouched, backfill rows match the plan.");
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
} finally {
	await prisma.$disconnect();
}
