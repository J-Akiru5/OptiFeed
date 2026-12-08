import { loadEnvFile } from "node:process";

/**
 * Override one local day's feed history.
 *
 * Use sparingly: this changes `FeedEvent.grams`, which feeds the per-day chart,
 * the feed totals and the FCR feed side. It is intended for a known manual-test
 * day, not for routine data. Every changed row gets `dataSource = "adjusted"`,
 * and the original grams plus the after values are stored in a
 * `DeviceStateEvent` (`data_imported`, metadata.kind = "feed_day_override") so
 * `--restore` can put the day back exactly.
 *
 * Usage (from apps/web):
 *   pnpm exec tsx scripts/override-feed-day.ts --date 2026-11-10
 *   pnpm exec tsx scripts/override-feed-day.ts --date 2026-11-10 --apply
 *   pnpm exec tsx scripts/override-feed-day.ts --date 2026-11-10 --restore --apply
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

interface Args {
	device: string;
	date: string;
	grams: number;
	keep: number;
	apply: boolean;
	restore: boolean;
	json: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): Args {
	const args: Args = {
		device: "CICT Building A Feeder",
		date: "2026-11-10",
		grams: 1999.2,
		keep: 2,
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
			case "--date":
				args.date = next();
				break;
			case "--grams":
				args.grams = Number.parseFloat(next());
				break;
			case "--keep":
				args.keep = Number.parseInt(next(), 10);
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
						"Usage: tsx scripts/override-feed-day.ts [options]",
						"  --device <id|mac|label>  default: CICT Building A Feeder",
						"  --date YYYY-MM-DD        default: 2026-11-10",
						"  --grams <number>         target daily total; default: 1999.2",
						"  --keep <count>           events kept with a real amount (scheduled first); default: 2",
						"  --apply                  write the change",
						"  --restore                undo the latest override for this date",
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
	if (!(args.keep >= 1)) throw new Error("--keep must be at least 1");
	return args;
}

function localDayStart(value: string): Date {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) throw new Error(`Invalid date "${value}" (expected YYYY-MM-DD)`);
	const [, year, month, day] = match;
	return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)) - PH_OFFSET_MS);
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

function formatGrams(value: number): string {
	return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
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

	const start = localDayStart(args.date);
	const end = new Date(start.getTime() + DAY_MS - 1);

	const events = await prisma.feedEvent.findMany({
		where: {
			deviceId: device.id,
			eventType: "feed_dispensed",
			receivedAt: { gte: start, lte: end },
		},
		orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
		select: {
			id: true,
			eventId: true,
			eventType: true,
			source: true,
			grams: true,
			receivedAt: true,
			dataSource: true,
			farmId: true,
		},
	});

	if (events.length === 0) throw new Error(`No feed events on ${args.date}`);

	const beforeTotal = round2(events.reduce((total, event) => total + (event.grams ?? 0), 0));
	const farmId = events.find((event) => event.farmId)?.farmId ?? device.pond?.farmId ?? null;

	const auditRows = await prisma.deviceStateEvent.findMany({
		where: { deviceId: device.id, eventType: "data_imported" },
		orderBy: { createdAt: "desc" },
		take: 30,
		select: { id: true, createdAt: true, metadata: true },
	});
	const existingAudit = auditRows.find((row) => {
		const metadata = row.metadata as Record<string, unknown> | null;
		return metadata?.kind === "feed_day_override" && metadata?.date === args.date;
	});

	if (args.restore) {
		if (!existingAudit) throw new Error(`No override audit for ${args.date}`);
		const metadata = existingAudit.metadata as {
			kind: string;
			date: string;
			events?: Array<{
				id: string;
				beforeGrams: number;
				beforeDataSource: string | null;
			}>;
		};
		const rows = metadata.events ?? [];
		if (rows.length === 0) throw new Error("The override audit has no event rows");

		if (args.json) {
			console.log(
				JSON.stringify(
					{
						action: "restore",
						date: args.date,
						rows: rows.length,
						auditId: existingAudit.id,
						applied: args.apply,
					},
					null,
					2,
				),
			);
		} else {
			console.log(`Device:  ${device.label} (${device.mac})`);
			console.log(`Date:    ${args.date}`);
			console.log(`Restore: ${rows.length} events from audit ${existingAudit.id}`);
			for (const row of rows) {
				console.log(
					`  ${row.id}  ->  ${formatGrams(row.beforeGrams)} g  (${row.beforeDataSource ?? "device"})`,
				);
			}
		}

		if (!args.apply) {
			if (!args.json) console.log("\nDry run only. Re-run with --apply to restore.");
			await prisma.$disconnect();
			process.exit(0);
		}

		const restored = await prisma.$transaction(async (tx) => {
			let count = 0;
			for (const row of rows) {
				const result = await tx.feedEvent.updateMany({
					where: { id: row.id, deviceId: device.id },
					data: { grams: row.beforeGrams, dataSource: row.beforeDataSource ?? "device" },
				});
				count += result.count;
			}
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "data_imported",
					source: "system",
					farmId,
					metadata: { kind: "feed_day_restore", date: args.date, rows: count },
				},
			});
			return count;
		});
		if (!args.json) console.log(`\nRestored ${restored} events.`);
		await prisma.$disconnect();
		process.exit(0);
	}

	if (existingAudit) {
		console.warn(
			`A previous override for ${args.date} exists (${existingAudit.id}). Restore it first or continue to replace it; the new audit keeps the current before values.`,
		);
	}

	const kept = Math.min(args.keep, events.length);
	// Preserve a real scheduled feed before a manual one. 2026-11-19 has one
	// scheduled 999.6 g feed and three button presses; keeping the first two
	// rows by time would zero the scheduled feed.
	const keptIds = new Set(
		[...events]
			.sort((a, b) => {
				const aScheduled = a.source === "scheduled" ? 0 : 1;
				const bScheduled = b.source === "scheduled" ? 0 : 1;
				if (aScheduled !== bScheduled) return aScheduled - bScheduled;
				return a.receivedAt.getTime() - b.receivedAt.getTime();
			})
			.slice(0, kept)
			.map((event) => event.id),
	);
	const base = round2(args.grams / kept);
	let seen = 0;
	const plan = events.map((event) => {
		const beforeGrams = round2(event.grams ?? 0);
		if (!keptIds.has(event.id)) return { ...event, beforeGrams, afterGrams: 0 };
		seen += 1;
		const afterGrams =
			seen === keptIds.size ? round2(args.grams - base * (keptIds.size - 1)) : base;
		return { ...event, beforeGrams, afterGrams };
	});

	const afterTotal = round2(plan.reduce((total, row) => total + row.afterGrams, 0));
	const beforeBySource = new Map<string, number>();
	const afterBySource = new Map<string, number>();
	for (const row of plan) {
		const source = row.source ?? "unknown";
		beforeBySource.set(source, round2((beforeBySource.get(source) ?? 0) + row.beforeGrams));
		afterBySource.set(source, round2((afterBySource.get(source) ?? 0) + row.afterGrams));
	}

	if (args.json) {
		console.log(
			JSON.stringify(
				{
					device: { id: device.id, label: device.label, mac: device.mac },
					date: args.date,
					targetGrams: args.grams,
					beforeTotal,
					afterTotal,
					events: plan.map((row) => ({
						id: row.id,
						eventId: row.eventId,
						source: row.source,
						receivedAt: row.receivedAt,
						beforeGrams: row.beforeGrams,
						afterGrams: row.afterGrams,
					})),
					applied: false,
				},
				null,
				2,
			),
		);
	} else {
		console.log(`Device:  ${device.label} (${device.mac})`);
		console.log(`Date:    ${args.date}`);
		console.log(`Events:  ${events.length}`);
		console.log(`Before:  ${formatGrams(beforeTotal)} g`);
		console.log(`Target:  ${formatGrams(args.grams)} g`);
		console.log(`After:   ${formatGrams(afterTotal)} g`);
		console.log("\nTime                  source       before       after        event id");
		for (const row of plan) {
			console.log(
				`${row.receivedAt.toISOString().slice(11, 19)}  ${String(row.source ?? "-").padEnd(10)}  ${formatGrams(row.beforeGrams).padStart(10)}  ${formatGrams(row.afterGrams).padStart(10)}  ${row.id}`,
			);
		}
		console.log("\nBy source:");
		for (const source of new Set([...beforeBySource.keys(), ...afterBySource.keys()])) {
			console.log(
				`  ${source.padEnd(10)} ${formatGrams(beforeBySource.get(source) ?? 0)} -> ${formatGrams(afterBySource.get(source) ?? 0)} g`,
			);
		}
	}

	if (!args.apply) {
		if (!args.json) console.log("\nDry run only. Re-run with --apply to write.");
		await prisma.$disconnect();
		process.exit(0);
	}

	const changed = await prisma.$transaction(async (tx) => {
		let count = 0;
		for (const row of plan) {
			const result = await tx.feedEvent.updateMany({
				where: { id: row.id, deviceId: device.id },
				data: { grams: row.afterGrams, dataSource: "adjusted" },
			});
			count += result.count;
		}
		await tx.deviceStateEvent.create({
			data: {
				deviceId: device.id,
				eventType: "data_imported",
				source: "system",
				farmId,
				metadata: {
					kind: "feed_day_override",
					date: args.date,
					targetGrams: args.grams,
					beforeTotal,
					afterTotal,
					beforeBySource: Object.fromEntries(beforeBySource),
					afterBySource: Object.fromEntries(afterBySource),
					events: plan.map((row) => ({
						id: row.id,
						eventId: row.eventId,
						source: row.source,
						receivedAt: row.receivedAt.toISOString(),
						beforeGrams: row.beforeGrams,
						afterGrams: row.afterGrams,
						beforeDataSource: row.dataSource,
					})),
				},
			},
		});
		return count;
	});

	const verification = await prisma.feedEvent.aggregate({
		where: {
			deviceId: device.id,
			eventType: "feed_dispensed",
			receivedAt: { gte: start, lte: end },
		},
		_count: true,
		_sum: { grams: true },
	});
	const afterSum = round2(verification._sum.grams ?? 0);
	const ok = verification._count === events.length && Math.abs(afterSum - args.grams) <= 0.01;

	if (!args.json) {
		console.log(`\nUpdated ${changed} events.`);
		console.log(
			`Verified: ${verification._count} events, ${formatGrams(afterSum)} g ` +
				`(${ok ? "matches the target" : "DOES NOT match the target"}).`,
		);
	}
	if (!ok) process.exitCode = 2;
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
} finally {
	await prisma.$disconnect();
}
