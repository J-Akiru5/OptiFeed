import { loadEnvFile } from "node:process";
import ExcelJS from "exceljs";

/**
 * Normalize the eight Precision sampling logs against the workbook.
 *
 * The workbook's August 22 labels are swapped, so Sampling 1 comes from
 * `Manual_Aug22_30`; the rest come from the `Precision_*` sheets.
 *
 * For every date this script compares the log values and the individual fish
 * rows with the sheet, then rewrites only what differs. It also standardizes the
 * batch labels to `Data sheet Sampling 1..8` and removes the temporary
 * "(group swap)" suffix.
 *
 * Usage (from apps/web):
 *   pnpm exec tsx scripts/normalize-biomass-samples.ts --file <path>
 *   pnpm exec tsx scripts/normalize-biomass-samples.ts --file <path> --apply
 *   pnpm exec tsx scripts/normalize-biomass-samples.ts --restore --apply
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

const SAMPLES = [
	{ date: "2026-08-22", sheet: "Manual_Aug22_30", sampling: 1 },
	{ date: "2026-09-06", sheet: "Precision_Sep06", sampling: 2 },
	{ date: "2026-09-21", sheet: "Precision_Sep21_30", sampling: 3 },
	{ date: "2026-10-06", sheet: "Precision_Oct06_30", sampling: 4 },
	{ date: "2026-10-21", sheet: "Precision_Oct21", sampling: 5 },
	{ date: "2026-11-06", sheet: "Precision_Nov06_30", sampling: 6 },
	{ date: "2026-11-21", sheet: "Precision_Nov21_30", sampling: 7 },
	{ date: "2026-12-06", sheet: "Precision_Dec06_30", sampling: 8 },
] as const;

interface Args {
	file: string | null;
	device: string;
	apply: boolean;
	restore: boolean;
	json: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): Args {
	const args: Args = {
		file: null,
		device: "CICT Building A Feeder",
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
			case "--file":
				args.file = next();
				break;
			case "--device":
				args.device = next();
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
						"Usage: tsx scripts/normalize-biomass-samples.ts [options]",
						"  --file <path>            workbook (required unless restoring)",
						"  --device <id|mac|label>  default: CICT Building A Feeder",
						"  --apply                  write the normalized samples",
						"  --restore                undo the latest normalization",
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

function cellValue(value: unknown): unknown {
	if (value && typeof value === "object" && "result" in value) {
		return cellValue((value as { result?: unknown }).result);
	}
	return value;
}

function cellNumber(value: unknown): number {
	const resolved = cellValue(value);
	if (typeof resolved === "number") return resolved;
	if (typeof resolved === "string") return Number(resolved);
	return Number.NaN;
}

function round(value: number, digits: number): number {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}

function formatNumber(value: number, digits = 2): string {
	return value.toLocaleString("en-US", {
		minimumFractionDigits: digits,
		maximumFractionDigits: digits,
	});
}

interface FishRow {
	id: number;
	lengthCm: number;
	weightGrams: number;
}

interface SampleValues {
	sampleCount: number;
	sampleWeightKg: number;
	avgWeightKg: number;
	sampleLengthCm: number;
	fish: FishRow[];
	label: string;
}

function readSheet(workbook: ExcelJS.Workbook, sheetName: string, sampling: number): SampleValues {
	const sheet = workbook.getWorksheet(sheetName);
	if (!sheet) throw new Error(`Sheet "${sheetName}" not found`);
	const fish: FishRow[] = [];
	for (let row = 1; row <= sheet.rowCount; row += 1) {
		const id = cellNumber(sheet.getRow(row).getCell(1).value);
		const lengthCm = cellNumber(sheet.getRow(row).getCell(2).value);
		const weightGrams = cellNumber(sheet.getRow(row).getCell(3).value);
		if (!Number.isInteger(id) || id < 1 || id > 500) continue;
		if (!Number.isFinite(lengthCm) || !Number.isFinite(weightGrams)) continue;
		fish.push({ id, lengthCm, weightGrams });
	}
	if (fish.length === 0) throw new Error(`No fish rows in "${sheetName}"`);
	fish.sort((a, b) => a.id - b.id);
	const totalG = fish.reduce((sum, row) => sum + row.weightGrams, 0);
	const totalLength = fish.reduce((sum, row) => sum + row.lengthCm, 0);
	return {
		sampleCount: fish.length,
		sampleWeightKg: round(totalG / 1000, 4),
		avgWeightKg: round(totalG / fish.length / 1000, 6),
		sampleLengthCm: round(totalLength / fish.length, 2),
		fish,
		label: `Data sheet Sampling ${sampling}`,
	};
}

interface ExistingLog {
	id: string;
	batchLabel: string | null;
	sampleCount: number;
	sampleWeightKg: number;
	avgWeightKg: number;
	sampleLengthCm: number;
	source: string | null;
	farmId: string | null;
	fishSamples: Array<{ weightGrams: number; lengthCm: number; farmId: string | null }>;
}

interface PlanRow {
	date: string;
	sheet: string;
	sampling: number;
	values: SampleValues;
	existing: ExistingLog;
	labelChanged: boolean;
	valuesChanged: boolean;
	fishChanged: boolean;
}

function sameFish(a: FishRow[], b: ExistingLog["fishSamples"]): boolean {
	if (a.length !== b.length) return false;
	return a.every(
		(row, index) =>
			Math.abs(row.weightGrams - b[index].weightGrams) < 0.0001 &&
			Math.abs(row.lengthCm - b[index].lengthCm) < 0.0001,
	);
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
			pond: { select: { id: true, name: true, farmId: true } },
		},
	});
	if (devices.length === 0) throw new Error(`No device matches "${args.device}"`);
	if (devices.length > 1) throw new Error(`"${args.device}" matches ${devices.length} devices`);
	const device = devices[0];
	if (!device.pond) throw new Error("This device is not linked to a pond");
	const pond = device.pond;

	const auditRows = await prisma.deviceStateEvent.findMany({
		where: { deviceId: device.id, eventType: "data_imported" },
		orderBy: { createdAt: "desc" },
		take: 50,
		select: { id: true, createdAt: true, metadata: true },
	});
	const existingAudit = auditRows.find((row) => {
		const metadata = row.metadata as Record<string, unknown> | null;
		return metadata?.kind === "biomass_sample_normalize";
	});

	if (args.restore) {
		if (!existingAudit) throw new Error("No biomass normalization audit found");
		const metadata = existingAudit.metadata as {
			logs?: Array<{
				id: string;
				date: string;
				before: {
					batchLabel: string | null;
					sampleCount: number;
					sampleWeightKg: number;
					avgWeightKg: number;
					sampleLengthCm: number;
					source: string | null;
					fishSamples: Array<{ weightGrams: number; lengthCm: number; farmId: string | null }>;
				};
			}>;
		};
		const logs = metadata.logs ?? [];
		if (args.json) {
			console.log(
				JSON.stringify(
					{ action: "restore", auditId: existingAudit.id, logs: logs.length, applied: args.apply },
					null,
					2,
				),
			);
		} else {
			console.log(`Device: ${device.label} (${device.mac})`);
			console.log(`Restore ${logs.length} sampling logs from audit ${existingAudit.id}`);
		}
		if (!args.apply) {
			if (!args.json) console.log("\nDry run only. Re-run with --apply to restore.");
			await prisma.$disconnect();
			process.exit(0);
		}

		await prisma.$transaction(async (tx) => {
			for (const entry of logs) {
				await tx.biomassLog.update({
					where: { id: entry.id },
					data: {
						batchLabel: entry.before.batchLabel,
						sampleCount: entry.before.sampleCount,
						sampleWeightKg: entry.before.sampleWeightKg,
						avgWeightKg: entry.before.avgWeightKg,
						sampleLengthCm: entry.before.sampleLengthCm,
						source: entry.before.source,
					},
				});
				await tx.fishSample.deleteMany({ where: { biomassLogId: entry.id } });
				if (entry.before.fishSamples.length > 0) {
					await tx.fishSample.createMany({
						data: entry.before.fishSamples.map((fish) => ({
							biomassLogId: entry.id,
							weightGrams: fish.weightGrams,
							lengthCm: fish.lengthCm,
							farmId: fish.farmId,
						})),
					});
				}
			}
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "data_imported",
					source: "system",
					farmId: pond.farmId,
					metadata: { kind: "biomass_sample_normalize_restore", logs: logs.length },
				},
			});
		});
		if (!args.json) console.log("\nRestored.");
		await prisma.$disconnect();
		process.exit(0);
	}

	if (!args.file) throw new Error("--file is required (or use --restore)");
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.readFile(args.file);

	const plans: PlanRow[] = [];
	for (const sample of SAMPLES) {
		// The updated workbook fixed the August labels and renamed the sheets:
		// Manual_Aug22_30 is now the 106 g manual group, while Precision_Aug22_30
		// holds the corrected 95 g precision group. Fall back to that name when
		// the original swapped sheet is absent.
		const sheetName = workbook.getWorksheet(sample.sheet)
			? sample.sheet
			: sample.date === "2026-08-22" && workbook.getWorksheet("Precision_Aug22_30")
				? "Precision_Aug22_30"
				: sample.sheet;
		const dayStart = localDayStart(sample.date);
		const dayEnd = new Date(dayStart.getTime() + DAY_MS - 1);
		const logs = await prisma.biomassLog.findMany({
			where: { pondId: pond.id, recordedAt: { gte: dayStart, lte: dayEnd } },
			orderBy: [{ recordedAt: "asc" }, { id: "asc" }],
			select: {
				id: true,
				batchLabel: true,
				sampleCount: true,
				sampleWeightKg: true,
				avgWeightKg: true,
				sampleLengthCm: true,
				source: true,
				farmId: true,
				fishSamples: {
					orderBy: { id: "asc" },
					select: { weightGrams: true, lengthCm: true, farmId: true },
				},
			},
		});
		const existing = logs.find((log) => log.source === "import") ?? logs[0];
		if (!existing) {
			plans.push({
				date: sample.date,
				sheet: sample.sheet,
				sampling: sample.sampling,
				values: readSheet(workbook, sheetName, sample.sampling),
				existing: {
					id: "missing",
					batchLabel: null,
					sampleCount: 0,
					sampleWeightKg: 0,
					avgWeightKg: 0,
					sampleLengthCm: 0,
					source: null,
					farmId: pond.farmId,
					fishSamples: [],
				},
				labelChanged: false,
				valuesChanged: false,
				fishChanged: false,
			});
			continue;
		}
		const values = readSheet(workbook, sheetName, sample.sampling);
		const labelChanged = existing.batchLabel !== values.label;
		const valuesChanged =
			existing.sampleCount !== values.sampleCount ||
			Math.abs(existing.sampleWeightKg - values.sampleWeightKg) > 0.0005 ||
			Math.abs(existing.avgWeightKg - values.avgWeightKg) > 0.000001 ||
			Math.abs(existing.sampleLengthCm - values.sampleLengthCm) > 0.005;
		const fishChanged = !sameFish(values.fish, existing.fishSamples);
		plans.push({
			date: sample.date,
			sheet: sample.sheet,
			sampling: sample.sampling,
			values,
			existing,
			labelChanged,
			valuesChanged,
			fishChanged,
		});
	}

	const missing = plans.filter((row) => row.existing.id === "missing");
	const changed = plans.filter(
		(row) =>
			row.existing.id !== "missing" && (row.labelChanged || row.valuesChanged || row.fishChanged),
	);

	if (args.json) {
		console.log(
			JSON.stringify(
				{
					device: { id: device.id, label: device.label, mac: device.mac },
					pond: pond.name,
					samples: plans.map((row) => ({
						date: row.date,
						label: row.values.label,
						before: {
							label: row.existing.batchLabel,
							totalG: round(row.existing.sampleWeightKg * 1000, 2),
							avgG: round(row.existing.avgWeightKg * 1000, 3),
							lengthCm: row.existing.sampleLengthCm,
							fish: row.existing.fishSamples.length,
						},
						after: {
							totalG: round(row.values.sampleWeightKg * 1000, 2),
							avgG: round(row.values.avgWeightKg * 1000, 3),
							lengthCm: row.values.sampleLengthCm,
							fish: row.values.fish.length,
						},
						labelChanged: row.labelChanged,
						valuesChanged: row.valuesChanged,
						fishChanged: row.fishChanged,
					})),
					changed: changed.length,
					missing: missing.length,
					applied: false,
				},
				null,
				2,
			),
		);
	} else {
		console.log(`Device: ${device.label} (${device.mac})`);
		console.log(`Pond:   ${pond.name}`);
		console.log(
			"\nDate        label                         before                     after                      action",
		);
		for (const row of plans) {
			const action =
				row.existing.id === "missing"
					? "MISSING"
					: row.labelChanged || row.valuesChanged || row.fishChanged
						? "update"
						: "ok";
			console.log(
				`${row.date}  ${row.values.label.padEnd(28)}  ${formatNumber(row.existing.sampleWeightKg * 1000).padStart(8)} g  ${formatNumber(row.values.sampleWeightKg * 1000).padStart(8)} g  ${action}`,
			);
		}
		console.log(`\n${changed.length} log(s) need an update; ${missing.length} missing.`);
	}

	if (!args.apply) {
		if (!args.json) console.log("\nDry run only. Re-run with --apply to normalize the logs.");
		await prisma.$disconnect();
		process.exit(0);
	}
	if (missing.length > 0) {
		throw new Error(`Refusing to write: ${missing.length} sampling log(s) are missing`);
	}
	if (changed.length === 0) {
		if (!args.json) console.log("\nNothing to write.");
		await prisma.$disconnect();
		process.exit(0);
	}

	await prisma.$transaction(
		async (tx) => {
			for (const row of changed) {
				await tx.biomassLog.update({
					where: { id: row.existing.id },
					data: {
						batchLabel: row.values.label,
						sampleCount: row.values.sampleCount,
						sampleWeightKg: row.values.sampleWeightKg,
						avgWeightKg: row.values.avgWeightKg,
						sampleLengthCm: row.values.sampleLengthCm,
						source: "import",
					},
				});
				if (row.fishChanged) {
					await tx.fishSample.deleteMany({ where: { biomassLogId: row.existing.id } });
					await tx.fishSample.createMany({
						data: row.values.fish.map((fish) => ({
							biomassLogId: row.existing.id,
							weightGrams: fish.weightGrams,
							lengthCm: fish.lengthCm,
							farmId: row.existing.farmId,
						})),
					});
				}
			}
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "data_imported",
					source: "system",
					farmId: pond.farmId,
					metadata: {
						kind: "biomass_sample_normalize",
						from: SAMPLES[0].date,
						to: SAMPLES.at(-1)?.date,
						logs: changed.map((row) => ({
							id: row.existing.id,
							date: row.date,
							before: {
								batchLabel: row.existing.batchLabel,
								sampleCount: row.existing.sampleCount,
								sampleWeightKg: row.existing.sampleWeightKg,
								avgWeightKg: row.existing.avgWeightKg,
								sampleLengthCm: row.existing.sampleLengthCm,
								source: row.existing.source,
								fishSamples: row.existing.fishSamples,
							},
							after: {
								batchLabel: row.values.label,
								sampleCount: row.values.sampleCount,
								sampleWeightKg: row.values.sampleWeightKg,
								avgWeightKg: row.values.avgWeightKg,
								sampleLengthCm: row.values.sampleLengthCm,
							},
						})),
					},
				},
			});
		},
		{ timeout: 120_000, maxWait: 10_000 },
	);

	const verify = await prisma.biomassLog.findMany({
		where: { id: { in: changed.map((row) => row.existing.id) } },
		select: {
			id: true,
			batchLabel: true,
			sampleCount: true,
			sampleWeightKg: true,
			avgWeightKg: true,
			sampleLengthCm: true,
			fishSamples: { select: { weightGrams: true } },
		},
	});
	const byId = new Map(verify.map((row) => [row.id, row]));
	const ok = changed.every((row) => {
		const saved = byId.get(row.existing.id);
		if (!saved) return false;
		const fishTotal = round(
			saved.fishSamples.reduce((sum, fish) => sum + fish.weightGrams, 0),
			2,
		);
		return (
			saved.batchLabel === row.values.label &&
			saved.sampleCount === row.values.sampleCount &&
			Math.abs(saved.sampleWeightKg - row.values.sampleWeightKg) <= 0.0005 &&
			Math.abs(saved.avgWeightKg - row.values.avgWeightKg) <= 0.000001 &&
			Math.abs(saved.sampleLengthCm - row.values.sampleLengthCm) <= 0.005 &&
			Math.abs(fishTotal - row.values.sampleWeightKg * 1000) <= 0.01
		);
	});

	if (!args.json) {
		console.log(`\nNormalized ${changed.length} log(s).`);
		console.log(
			ok
				? "Verified: every sampling log and fish row matches the workbook."
				: "VERIFICATION WARNING: a log still differs from the workbook.",
		);
	}
	if (!ok) process.exitCode = 2;
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
} finally {
	await prisma.$disconnect();
}
