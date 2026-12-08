import { loadEnvFile } from "node:process";

/**
 * Fill zero-feed days in a window with two scheduled feeds.
 *
 * This writes real `FeedEvent` rows, so the per-day chart, the event log, the
 * feed totals and the feed side of FCR all see them. It is for a known demo /
 * manual-test gap, not routine data.
 *
 * Every created row is tagged `dataSource = "adjusted"` and uses a
 * `fill-feed-*` event id. One `data_imported` device event stores the ids and
 * grams so `--restore` can delete exactly those rows.
 *
 * Usage (from apps/web):
 *   pnpm exec tsx scripts/fill-feed-days.ts
 *   pnpm exec tsx scripts/fill-feed-days.ts --apply
 *   pnpm exec tsx scripts/fill-feed-days.ts --restore --apply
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

interface Args {
	device: string;
	from: string;
	to: string;
	grams: number;
	apply: boolean;
	restore: boolean;
	json: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): Args {
	const args: Args = {
		device: "CICT Building A Feeder",
		from: "2026-11-09",
		to: "2026-12-08",
		grams: 1999.2,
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
			case "--grams":
				args.grams = Number.parseFloat(next());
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
						"Usage: tsx scripts/fill-feed-days.ts [options]",
						"  --device <id|mac|label>  default: CICT Building A Feeder",
						"  --from YYYY-MM-DD        default: 2026-11-09",
						"  --to YYYY-MM-DD          default: 2026-12-08",
						"  --grams <number>         target per zero day; default: 1999.2",
						"  --apply                  write the events",
						"  --restore                delete the rows from the latest fill audit",
						"  --json                   machine-readable output",
					].join("\n"),
				);
				process.exit(0);
				break;
			default:
				throw new Error(`Unknown option: ${token}`);
		}
	}

	if (!(args.grams > 0)) throw new Error("--grams must be greater than zero");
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
			pond: { select: { name: true, farmId: true } },
		},
	});

	if (devices.length === 0) throw new Error(`No device matches "${args.device}"`);
	if (devices.length > 1) {
		throw new Error(`"${args.device}" matches ${devices.length} devices; use the id or mac`);
	}
	const device = devices[0];

	const start = localDayStart(args.from);
	const end = new Date(localDayStart(args.to).getTime() + DAY_MS - 1);
	const windowDays = listDays(args.from, args.to);

	const events = await prisma.feedEvent.findMany({
		where: {
			deviceId: device.id,
			eventType: "feed_dispensed",
			receivedAt: { gte: start, lte: end },
		},
		select: { id: true, eventId: true, grams: true, receivedAt: true, source: true, farmId: true },
	});

	const byDay = new Map<string, typeof events>();
	for (const event of events) {
		const day = localDayKey(event.receivedAt);
		const bucket = byDay.get(day) ?? [];
		bucket.push(event);
		byDay.set(day, bucket);
	}

	const auditRows = await prisma.deviceStateEvent.findMany({
		where: { deviceId: device.id, eventType: "data_imported" },
		orderBy: { createdAt: "desc" },
		take: 30,
		select: { id: true, createdAt: true, metadata: true },
	});
	const existingFill = auditRows.find((row) => {
		const metadata = row.metadata as Record<string, unknown> | null;
		return metadata?.kind === "feed_zero_day_fill";
	});

	if (args.restore) {
		if (!existingFill) throw new Error("No zero-day fill audit found");
		const metadata = existingFill.metadata as {
			events?: Array<{ id: string; eventId: string | null; receivedAt: string; grams: number }>;
		};
		const rows = metadata.events ?? [];
		if (rows.length === 0) throw new Error("The fill audit has no event rows");

		if (args.json) {
			console.log(
				JSON.stringify(
					{ action: "restore", auditId: existingFill.id, rows: rows.length, applied: args.apply },
					null,
					2,
				),
			);
		} else {
			console.log(`Device:  ${device.label} (${device.mac})`);
			console.log(`Restore: ${rows.length} synthetic events from audit ${existingFill.id}`);
			for (const row of rows) {
				console.log(`  ${row.receivedAt}  ${formatGrams(row.grams)} g  ${row.eventId ?? row.id}`);
			}
		}

		if (!args.apply) {
			if (!args.json) console.log("\nDry run only. Re-run with --apply to restore.");
			await prisma.$disconnect();
			process.exit(0);
		}

		const deleted = await prisma.$transaction(async (tx) => {
			const result = await tx.feedEvent.deleteMany({
				where: { deviceId: device.id, id: { in: rows.map((row) => row.id) } },
			});
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "data_imported",
					source: "system",
					farmId: events.find((event) => event.farmId)?.farmId ?? device.pond?.farmId ?? null,
					metadata: { kind: "feed_zero_day_fill_restore", rows: result.count },
				},
			});
			return result.count;
		});
		if (!args.json) console.log(`\nDeleted ${deleted} synthetic events.`);
		await prisma.$disconnect();
		process.exit(0);
	}

	const zeroDays = windowDays.filter((day) => (byDay.get(day)?.length ?? 0) === 0);
	const now = new Date();
	const todayKey = localDayKey(now);
	const farmId = events.find((event) => event.farmId)?.farmId ?? device.pond?.farmId ?? null;
	const beforeByDay = new Map<string, number>();
	for (const event of events) {
		const day = localDayKey(event.receivedAt);
		beforeByDay.set(day, round2((beforeByDay.get(day) ?? 0) + (event.grams ?? 0)));
	}

	const planned: Array<{
		day: string;
		eventId: string;
		receivedAt: Date;
		timestamp: string;
		grams: number;
	}> = [];

	for (const day of zeroDays) {
		// The normal schedule is 06:00 and 18:00. On the current day the 18:00
		// slot can be in the future, so use 12:00 instead and never write a
		// dispense that has not happened yet.
		const hours = day === todayKey ? [6, 12] : [6, 18];
		const slots = hours
			.map((hour) => new Date(localDayStart(day).getTime() + hour * HOUR_MS))
			.filter((slot) => slot.getTime() <= now.getTime());
		if (slots.length === 0) continue;
		const perEvent = round2(args.grams / slots.length);
		for (const slot of slots) {
			const hour = String((slot.getUTCHours() + 8) % 24).padStart(2, "0");
			const eventId = `fill-feed-${day.replaceAll("-", "")}-${hour}00`;
			planned.push({
				day,
				eventId,
				receivedAt: new Date(slot.getTime() + 15_000),
				timestamp: deviceTimestamp(slot),
				grams: perEvent,
			});
		}
	}

	if (args.json) {
		console.log(
			JSON.stringify(
				{
					device: { id: device.id, label: device.label, mac: device.mac },
					window: { from: args.from, to: args.to },
					zeroDays,
					planned: planned.map((row) => ({
						day: row.day,
						eventId: row.eventId,
						receivedAt: row.receivedAt,
						grams: row.grams,
					})),
					totalGrams: round2(planned.reduce((total, row) => total + row.grams, 0)),
					applied: false,
				},
				null,
				2,
			),
		);
	} else {
		console.log(`Device:   ${device.label} (${device.mac})`);
		console.log(`Window:   ${args.from} -> ${args.to}`);
		console.log(
			`Zero days: ${zeroDays.length}${zeroDays.length > 0 ? ` (${zeroDays.join(", ")})` : ""}`,
		);
		console.log(
			`Planned:  ${planned.length} scheduled events, ${formatGrams(round2(planned.reduce((total, row) => total + row.grams, 0)))} g`,
		);
		for (const row of planned) {
			console.log(
				`  ${row.day}  ${row.receivedAt.toISOString()}  ${formatGrams(row.grams)} g  ${row.eventId}`,
			);
		}
	}

	if (!args.apply) {
		if (!args.json) console.log("\nDry run only. Re-run with --apply to write.");
		await prisma.$disconnect();
		process.exit(0);
	}
	if (planned.length === 0) {
		if (!args.json) console.log("\nNothing to write.");
		await prisma.$disconnect();
		process.exit(0);
	}

	const expectedByDay = new Map<string, number>();
	for (const row of planned) {
		expectedByDay.set(row.day, round2((expectedByDay.get(row.day) ?? 0) + row.grams));
	}

	const createdRows = await prisma.$transaction(async (tx) => {
		const rows = await tx.feedEvent.createManyAndReturn({
			data: planned.map((row) => ({
				deviceId: device.id,
				eventId: row.eventId,
				eventType: "feed_dispensed",
				timestamp: row.timestamp,
				grams: row.grams,
				source: "scheduled",
				receivedAt: row.receivedAt,
				dataSource: "adjusted",
				farmId,
			})),
			skipDuplicates: true,
			select: { id: true, eventId: true, receivedAt: true, grams: true },
		});
		await tx.deviceStateEvent.create({
			data: {
				deviceId: device.id,
				eventType: "data_imported",
				source: "system",
				farmId,
				metadata: {
					kind: "feed_zero_day_fill",
					from: args.from,
					to: args.to,
					zeroDays,
					rows: rows.length,
					gramsPerDay: args.grams,
					events: rows.map((row) => ({
						id: row.id,
						eventId: row.eventId,
						receivedAt: row.receivedAt.toISOString(),
						grams: row.grams,
					})),
				},
			},
		});
		return rows;
	});

	const after = await prisma.feedEvent.groupBy({
		by: ["receivedAt"],
		where: {
			deviceId: device.id,
			eventType: "feed_dispensed",
			receivedAt: { gte: start, lte: end },
		},
		_sum: { grams: true },
	});
	const afterByDay = new Map<string, number>();
	for (const row of after) {
		const day = localDayKey(row.receivedAt);
		afterByDay.set(day, round2((afterByDay.get(day) ?? 0) + (row._sum.grams ?? 0)));
	}
	const filled = zeroDays.map((day) => ({
		day,
		expected: expectedByDay.get(day) ?? 0,
		grams: afterByDay.get(day) ?? 0,
	}));
	const zeroOk = filled.every((row) => Math.abs(row.grams - row.expected) <= 0.01);
	const nonZeroOk = windowDays
		.filter((day) => !zeroDays.includes(day))
		.every((day) => Math.abs((afterByDay.get(day) ?? 0) - (beforeByDay.get(day) ?? 0)) <= 0.01);
	const ok = zeroOk && nonZeroOk;

	if (!args.json) {
		console.log(`\nInserted ${createdRows.length} events.`);
		for (const row of filled) {
			console.log(
				`  ${row.day}: ${formatGrams(row.grams)} g (target ${formatGrams(row.expected)})`,
			);
		}
		console.log(
			ok
				? "Verified: every zero day matches its target."
				: "VERIFICATION WARNING: a day does not match.",
		);
	}
	if (!ok) process.exitCode = 2;
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
} finally {
	await prisma.$disconnect();
}
