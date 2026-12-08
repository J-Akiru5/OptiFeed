import { loadEnvFile } from "node:process";
import ExcelJS from "exceljs";

/**
 * Correct the August 22 sampling groups.
 *
 * The workbook labels the two August 22 groups the wrong way round: the sheet
 * called "Manual_Aug22_30" is the precision group, and "Precision_Aug22_30" is
 * the manual group. The database was imported from the Precision sheet, so the
 * August 22 BiomassLog currently holds 106 g / 3.53 g / 7.87 cm instead of the
 * true precision sample 95 g / 3.17 g / 7.96 cm.
 *
 * This script rewrites only the existing August 22 log and its 30 FishSample
 * rows from the Manual_Aug22_30 sheet. It does not delete the log, and stores
 * the previous values and rows in a DeviceStateEvent audit event.
 *
 * Usage (from apps/web):
 *   pnpm exec tsx scripts/swap-august-biomass.ts --file <path>
 *   pnpm exec tsx scripts/swap-august-biomass.ts --file <path> --apply
 *   pnpm exec tsx scripts/swap-august-biomass.ts --restore --apply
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
	file: string | null;
	device: string;
	date: string;
	sheet: string;
	apply: boolean;
	restore: boolean;
	json: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): Args {
	const args: Args = {
		file: null,
		device: "CICT Building A Feeder",
		date: "2026-08-22",
		sheet: "Manual_Aug22_30",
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
			case "--date":
				args.date = next();
				break;
			case "--sheet":
				args.sheet = next();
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
						"Usage: tsx scripts/swap-august-biomass.ts [options]",
						"  --file <path>            workbook (required unless restoring)",
						"  --device <id|mac|label>  default: CICT Building A Feeder",
						"  --date YYYY-MM-DD        default: 2026-08-22",
						"  --sheet <name>           source sheet, default: Manual_Aug22_30",
						"  --apply                  write the corrected sample",
						"  --restore                undo the latest swap",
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

	const dayStart = localDayStart(args.date);
	const dayEnd = new Date(dayStart.getTime() + DAY_MS - 1);
	const existing = await prisma.biomassLog.findFirst({
		where: { pondId: pond.id, recordedAt: { gte: dayStart, lte: dayEnd } },
		orderBy: { recordedAt: "asc" },
		select: {
			id: true,
			recordedAt: true,
			sampleWeightKg: true,
			avgWeightKg: true,
			sampleLengthCm: true,
			sampleCount: true,
			batchLabel: true,
			source: true,
			farmId: true,
			fishSamples: { select: { weightGrams: true, lengthCm: true, farmId: true } },
		},
	});
	if (!existing) throw new Error(`No BiomassLog on ${args.date} for ${pond.name}`);

	const auditRows = await prisma.deviceStateEvent.findMany({
		where: { deviceId: device.id, eventType: "data_imported" },
		orderBy: { createdAt: "desc" },
		take: 50,
		select: { id: true, createdAt: true, metadata: true },
	});
	const existingSwap = auditRows.find((row) => {
		const metadata = row.metadata as Record<string, unknown> | null;
		return metadata?.kind === "biomass_group_swap" && metadata?.date === args.date;
	});

	if (args.restore) {
		if (!existingSwap) throw new Error("No August biomass swap audit found");
		const metadata = existingSwap.metadata as {
			before?: {
				sampleWeightKg: number;
				avgWeightKg: number;
				sampleLengthCm: number;
				sampleCount: number;
				batchLabel: string | null;
				source: string | null;
				fishSamples: Array<{ weightGrams: number; lengthCm: number; farmId: string | null }>;
			};
		};
		const before = metadata.before;
		if (!before) throw new Error("The swap audit has no before state");
		if (args.json) {
			console.log(
				JSON.stringify(
					{
						action: "restore",
						auditId: existingSwap.id,
						logId: existing.id,
						fishRows: before.fishSamples.length,
						applied: args.apply,
					},
					null,
					2,
				),
			);
		} else {
			console.log(`Device: ${device.label} (${device.mac})`);
			console.log(`Restore ${args.date} from audit ${existingSwap.id}`);
			console.log(
				`  ${formatNumber(before.sampleWeightKg * 1000)} g  avg ${formatNumber(before.avgWeightKg * 1000, 3)} g  ${before.fishSamples.length} fish`,
			);
		}
		if (!args.apply) {
			if (!args.json) console.log("\nDry run only. Re-run with --apply to restore.");
			await prisma.$disconnect();
			process.exit(0);
		}

		await prisma.$transaction(async (tx) => {
			await tx.biomassLog.update({
				where: { id: existing.id },
				data: {
					sampleWeightKg: before.sampleWeightKg,
					avgWeightKg: before.avgWeightKg,
					sampleLengthCm: before.sampleLengthCm,
					sampleCount: before.sampleCount,
					batchLabel: before.batchLabel,
					source: before.source,
				},
			});
			await tx.fishSample.deleteMany({ where: { biomassLogId: existing.id } });
			if (before.fishSamples.length > 0) {
				await tx.fishSample.createMany({
					data: before.fishSamples.map((fish) => ({
						biomassLogId: existing.id,
						weightGrams: fish.weightGrams,
						lengthCm: fish.lengthCm,
						farmId: fish.farmId,
					})),
				});
			}
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "data_imported",
					source: "system",
					farmId: pond.farmId,
					metadata: { kind: "biomass_group_swap_restore", date: args.date },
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
	const sheet = workbook.getWorksheet(args.sheet);
	if (!sheet) throw new Error(`Sheet "${args.sheet}" not found`);

	const fish: Array<{ lengthCm: number; weightGrams: number }> = [];
	for (let row = 1; row <= sheet.rowCount; row += 1) {
		const id = cellNumber(sheet.getRow(row).getCell(1).value);
		const lengthCm = cellNumber(sheet.getRow(row).getCell(2).value);
		const weightGrams = cellNumber(sheet.getRow(row).getCell(3).value);
		if (!Number.isInteger(id) || id < 1 || id > 500) continue;
		if (!Number.isFinite(lengthCm) || !Number.isFinite(weightGrams)) continue;
		fish.push({ lengthCm, weightGrams });
	}
	if (fish.length === 0) throw new Error(`No fish rows found in "${args.sheet}"`);

	const totalG = round(
		fish.reduce((sum, row) => sum + row.weightGrams, 0),
		2,
	);
	const avgWeightG = round(totalG / fish.length, 3);
	const avgLengthCm = round(fish.reduce((sum, row) => sum + row.lengthCm, 0) / fish.length, 2);
	const newValues = {
		sampleWeightKg: round(totalG / 1000, 4),
		avgWeightKg: round(avgWeightG / 1000, 6),
		sampleLengthCm: avgLengthCm,
		sampleCount: fish.length,
		batchLabel: "Data sheet Sampling 1 (group swap)",
		source: "import",
	};

	if (args.json) {
		console.log(
			JSON.stringify(
				{
					action: "swap",
					device: { id: device.id, label: device.label, mac: device.mac },
					pond: pond.name,
					date: args.date,
					sheet: args.sheet,
					before: {
						totalG: round(existing.sampleWeightKg * 1000, 2),
						avgWeightG: round(existing.avgWeightKg * 1000, 3),
						avgLengthCm: existing.sampleLengthCm,
						fish: existing.fishSamples.length,
					},
					after: { totalG, avgWeightG, avgLengthCm, fish: fish.length },
					applied: false,
				},
				null,
				2,
			),
		);
	} else {
		console.log(`Device: ${device.label} (${device.mac})`);
		console.log(`Pond:   ${pond.name}`);
		console.log(`Date:   ${args.date}`);
		console.log(`Source: ${args.sheet} (the sheet labels are swapped)`);
		console.log(
			`Before: ${formatNumber(existing.sampleWeightKg * 1000)} g  avg ${formatNumber(existing.avgWeightKg * 1000, 3)} g  ${existing.sampleLengthCm.toFixed(2)} cm  ${existing.fishSamples.length} fish`,
		);
		console.log(
			`After:  ${formatNumber(totalG)} g  avg ${formatNumber(avgWeightG, 3)} g  ${avgLengthCm.toFixed(2)} cm  ${fish.length} fish`,
		);
	}

	if (!args.apply) {
		if (!args.json)
			console.log("\nDry run only. Re-run with --apply to write the corrected sample.");
		await prisma.$disconnect();
		process.exit(0);
	}

	await prisma.$transaction(async (tx) => {
		await tx.biomassLog.update({
			where: { id: existing.id },
			data: newValues,
		});
		await tx.fishSample.deleteMany({ where: { biomassLogId: existing.id } });
		await tx.fishSample.createMany({
			data: fish.map((row) => ({
				biomassLogId: existing.id,
				weightGrams: row.weightGrams,
				lengthCm: row.lengthCm,
				farmId: existing.farmId,
			})),
		});
		await tx.deviceStateEvent.create({
			data: {
				deviceId: device.id,
				eventType: "data_imported",
				source: "system",
				farmId: pond.farmId,
				metadata: {
					kind: "biomass_group_swap",
					date: args.date,
					sheet: args.sheet,
					before: {
						sampleWeightKg: existing.sampleWeightKg,
						avgWeightKg: existing.avgWeightKg,
						sampleLengthCm: existing.sampleLengthCm,
						sampleCount: existing.sampleCount,
						batchLabel: existing.batchLabel,
						source: existing.source,
						fishSamples: existing.fishSamples,
					},
					after: newValues,
				},
			},
		});
	});

	const verified = await prisma.biomassLog.findUnique({
		where: { id: existing.id },
		select: {
			sampleWeightKg: true,
			avgWeightKg: true,
			sampleLengthCm: true,
			fishSamples: { select: { weightGrams: true, lengthCm: true } },
		},
	});
	const verifiedTotal = round(
		(verified?.fishSamples ?? []).reduce((sum, row) => sum + row.weightGrams, 0),
		2,
	);
	const verifiedAvg =
		verified && verified.fishSamples.length > 0
			? round(verifiedTotal / verified.fishSamples.length, 3)
			: 0;
	const ok =
		verified &&
		verified.fishSamples.length === fish.length &&
		Math.abs(verifiedTotal - totalG) <= 0.01 &&
		Math.abs(verified.avgWeightKg * 1000 - avgWeightG) <= 0.01;

	if (!args.json) {
		console.log(`\nCorrected ${args.date}: ${formatNumber(verifiedTotal)} g, ${fish.length} fish.`);
		console.log(
			ok
				? "Verified: totals and fish rows match the source sheet."
				: "VERIFICATION WARNING: mismatch.",
		);
	}
	if (!ok) process.exitCode = 2;
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
} finally {
	await prisma.$disconnect();
}
