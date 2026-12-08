import { loadEnvFile } from "node:process";
import ExcelJS from "exceljs";

/**
 * Import the Precision Feeding sampling sheets (Oct 06 - Dec 06) into
 * BiomassLog + FishSample.
 *
 * The workbook has a Manual and a Precision group per date. This pond is the
 * precision feeder, so only the "Precision Feeding" summary rows and the
 * matching Precision_* sheets are imported. The summary supplies the log
 * totals; the individual sheet supplies one FishSample per fish.
 *
 * Sampling dates that already have a BiomassLog are skipped untouched, so the
 * growth chart never gets a duplicate point and existing samples are not
 * rewritten. Only missing dates are created. Every created log is recorded in
 * the audit metadata so `--restore` can remove it again.
 *
 * Usage (from apps/web):
 *   pnpm exec tsx scripts/import-biomass-samples.ts --file <path>
 *   pnpm exec tsx scripts/import-biomass-samples.ts --file <path> --apply
 *   pnpm exec tsx scripts/import-biomass-samples.ts --restore --apply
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

const SAMPLING_NUMBER: Record<string, number> = {
	"2026-10-06": 5,
	"2026-10-21": 6,
	"2026-11-06": 7,
	"2026-11-21": 8,
	"2026-12-06": 9,
};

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
						"Usage: tsx scripts/import-biomass-samples.ts --file <xlsx> [options]",
						"  --file <path>            Precision_3_0_Samplings_updated.xlsx",
						"  --device <id|mac|label>  default: CICT Building A Feeder",
						"  --apply                  write the biomass samples",
						"  --restore                undo the latest biomass import",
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

function cellValue(value: unknown): unknown {
	if (value && typeof value === "object" && "result" in value) {
		return cellValue((value as { result?: unknown }).result);
	}
	return value;
}

function parseWorkbookDate(value: unknown): string | null {
	const resolved = cellValue(value);
	if (resolved instanceof Date) return localDayKey(resolved);
	const text = String(resolved ?? "").trim();
	const match = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(text);
	if (!match) return null;
	const [, month, day, rawYear] = match;
	const year = Number(rawYear) < 100 ? 2000 + Number(rawYear) : Number(rawYear);
	return `${year}-${String(Number(month)).padStart(2, "0")}-${String(Number(day)).padStart(2, "0")}`;
}

function cellText(value: unknown): string {
	const resolved = cellValue(value);
	if (resolved === null || resolved === undefined) return "";
	if (resolved instanceof Date) return resolved.toISOString();
	if (typeof resolved === "object" && resolved && "text" in resolved) {
		return String((resolved as { text?: unknown }).text ?? "");
	}
	return String(resolved);
}

function cellNumber(value: unknown): number {
	const resolved = cellValue(value);
	if (typeof resolved === "number") return resolved;
	if (typeof resolved === "string") return Number(resolved);
	return Number.NaN;
}

interface ParsedSample {
	date: string;
	sampling: number;
	sheetRef: string;
	fishCount: number;
	totalWeightG: number;
	avgLengthCm: number;
	avgWeightG: number;
	fish: Array<{ lengthCm: number; weightGrams: number }>;
}

interface ExistingBiomass {
	id: string;
	sampleWeightKg: number;
	sampleLengthCm: number;
	sampleCount: number;
	avgWeightKg: number;
	batchLabel: string | null;
	source: string | null;
	farmId: string | null;
	recordedAt: Date;
	fishSamples: Array<{ weightGrams: number; lengthCm: number; farmId: string | null }>;
}

interface Plan {
	sample: ParsedSample;
	current: ExistingBiomass | null;
	skip: boolean;
	recordedAt: Date;
	avgWeightKg: number;
	sampleWeightKg: number;
	sampleLengthCm: number;
	batchLabel: string;
}

function findPrecisionSamples(workbook: ExcelJS.Workbook): ParsedSample[] {
	const summary = workbook.getWorksheet("Summary_Samplings");
	if (!summary) throw new Error("Summary_Samplings sheet not found");

	let headerRow = 0;
	for (let row = 1; row <= summary.rowCount; row += 1) {
		if (cellText(summary.getRow(row).getCell(1).value).toLowerCase().includes("sampling date")) {
			headerRow = row;
			break;
		}
	}
	if (headerRow === 0) throw new Error("Sampling header row not found");

	const samples: ParsedSample[] = [];
	for (let row = headerRow + 1; row <= summary.rowCount; row += 1) {
		const values = summary.getRow(row);
		const date = parseWorkbookDate(values.getCell(1).value);
		const group = cellText(values.getCell(2).value);
		if (!date || group !== "Precision Feeding") continue;
		if (!(date >= "2026-10-01" && date <= "2026-12-06")) continue;

		const sampling = SAMPLING_NUMBER[date];
		if (!sampling) continue;
		const sheetRef = cellText(values.getCell(7).value);
		const sheet = workbook.getWorksheet(sheetRef);
		if (!sheet) throw new Error(`Sheet ${sheetRef} not found`);

		let fishHeader = 0;
		for (let sheetRow = 1; sheetRow <= sheet.rowCount; sheetRow += 1) {
			if (cellText(sheet.getRow(sheetRow).getCell(1).value).toLowerCase().includes("fish id")) {
				fishHeader = sheetRow;
				break;
			}
		}
		if (fishHeader === 0) throw new Error(`Fish header row not found in ${sheetRef}`);

		const fish: Array<{ lengthCm: number; weightGrams: number }> = [];
		for (let sheetRow = fishHeader + 1; sheetRow <= sheet.rowCount; sheetRow += 1) {
			const id = cellNumber(sheet.getRow(sheetRow).getCell(1).value);
			if (!Number.isInteger(id) || id < 1) continue;
			const lengthCm = cellNumber(sheet.getRow(sheetRow).getCell(2).value);
			const weightGrams = cellNumber(sheet.getRow(sheetRow).getCell(3).value);
			if (!Number.isFinite(lengthCm) || !Number.isFinite(weightGrams)) continue;
			fish.push({ lengthCm, weightGrams });
		}

		const fishCount = cellNumber(values.getCell(3).value);
		const totalWeightG = cellNumber(values.getCell(4).value);
		const avgLengthCm = cellNumber(values.getCell(5).value);
		const avgWeightG = cellNumber(values.getCell(6).value);
		if (![fishCount, totalWeightG, avgLengthCm, avgWeightG].every(Number.isFinite)) {
			throw new Error(`Summary values missing for ${date}`);
		}
		if (fish.length !== fishCount) {
			throw new Error(`${sheetRef}: parsed ${fish.length} fish, summary says ${fishCount}`);
		}
		const parsedWeight = fish.reduce((sum, row) => sum + row.weightGrams, 0);
		if (Math.abs(parsedWeight - totalWeightG) > 0.05) {
			throw new Error(`${sheetRef}: fish weight ${parsedWeight}g != summary ${totalWeightG}g`);
		}

		samples.push({
			date,
			sampling,
			sheetRef,
			fishCount,
			totalWeightG,
			avgLengthCm,
			avgWeightG,
			fish,
		});
	}

	if (samples.length !== 5) {
		throw new Error(`Expected 5 precision samples (Oct 06 - Dec 06), parsed ${samples.length}`);
	}
	return samples.sort((a, b) => a.date.localeCompare(b.date));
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
	const existingImport = auditRows.find((row) => {
		const metadata = row.metadata as Record<string, unknown> | null;
		return metadata?.kind === "biomass_sampling_import";
	});

	if (args.restore) {
		if (!existingImport) throw new Error("No biomass import audit found");
		const metadata = existingImport.metadata as {
			samples?: Array<{
				date: string;
				before: {
					id: string;
					sampleWeightKg: number;
					sampleLengthCm: number;
					sampleCount: number;
					avgWeightKg: number;
					batchLabel: string | null;
					source: string | null;
					farmId: string | null;
					recordedAt: string;
					fishSamples: Array<{ weightGrams: number; lengthCm: number; farmId: string | null }>;
				} | null;
				afterId: string;
			}>;
		};
		const samples = metadata.samples ?? [];

		if (args.json) {
			console.log(
				JSON.stringify(
					{
						action: "restore",
						auditId: existingImport.id,
						samples: samples.length,
						applied: args.apply,
					},
					null,
					2,
				),
			);
		} else {
			console.log(`Device: ${device.label} (${device.mac})`);
			console.log(`Restore ${samples.length} biomass samples from audit ${existingImport.id}`);
		}
		if (!args.apply) {
			if (!args.json) console.log("\nDry run only. Re-run with --apply to restore.");
			await prisma.$disconnect();
			process.exit(0);
		}

		const restored = await prisma.$transaction(async (tx) => {
			let count = 0;
			for (const sample of samples) {
				const before = sample.before;
				if (before) {
					await tx.biomassLog.update({
						where: { id: before.id },
						data: {
							sampleWeightKg: before.sampleWeightKg,
							sampleLengthCm: before.sampleLengthCm,
							sampleCount: before.sampleCount,
							avgWeightKg: before.avgWeightKg,
							batchLabel: before.batchLabel,
							source: before.source,
							farmId: before.farmId,
							recordedAt: new Date(before.recordedAt),
						},
					});
					await tx.fishSample.deleteMany({ where: { biomassLogId: before.id } });
					if (before.fishSamples.length > 0) {
						await tx.fishSample.createMany({
							data: before.fishSamples.map((fish) => ({
								biomassLogId: before.id,
								weightGrams: fish.weightGrams,
								lengthCm: fish.lengthCm,
								farmId: fish.farmId,
							})),
						});
					}
					count += 1;
				} else {
					const deleted = await tx.biomassLog.deleteMany({ where: { id: sample.afterId } });
					count += deleted.count;
				}
			}
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "data_imported",
					source: "system",
					farmId: pond.farmId,
					metadata: { kind: "biomass_sampling_import_restore", samples: count },
				},
			});
			return count;
		});
		if (!args.json) console.log(`\nRestored ${restored} biomass samples.`);
		await prisma.$disconnect();
		process.exit(0);
	}

	if (!args.file) throw new Error("--file is required");
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.readFile(args.file);
	const samples = findPrecisionSamples(workbook);

	const plans: Plan[] = [];
	for (const sample of samples) {
		const dayStart = localDayStart(sample.date);
		const dayEnd = new Date(dayStart.getTime() + DAY_MS - 1);
		const existing = await prisma.biomassLog.findMany({
			where: { pondId: pond.id, recordedAt: { gte: dayStart, lte: dayEnd } },
			include: { fishSamples: true },
			orderBy: { recordedAt: "asc" },
		});
		const current =
			existing.find((row) => row.sampleCount === sample.fishCount) ??
			existing.find((row) => !/manual/i.test(row.batchLabel ?? "")) ??
			existing[0] ??
			null;
		const recordedAt = new Date(dayStart.getTime() + 9 * HOUR_MS);
		const avgWeightKg = round(sample.avgWeightG / 1000, 6);
		const sampleWeightKg = round(sample.totalWeightG / 1000, 3);
		const sampleLengthCm = round(sample.avgLengthCm, 3);
		const batchLabel = `Sampling ${sample.sampling} — Precision System`;
		plans.push({
			sample,
			current,
			skip: current !== null,
			recordedAt,
			avgWeightKg,
			sampleWeightKg,
			sampleLengthCm,
			batchLabel,
		});
	}

	if (args.json) {
		console.log(
			JSON.stringify(
				{
					device: { id: device.id, label: device.label, mac: device.mac },
					pond: { id: pond.id, name: pond.name },
					samples: plans.map((plan) => ({
						date: plan.sample.date,
						sampling: plan.sample.sampling,
						sheet: plan.sample.sheetRef,
						fishCount: plan.sample.fishCount,
						totalWeightG: plan.sample.totalWeightG,
						avgWeightG: plan.sample.avgWeightG,
						avgLengthCm: plan.sample.avgLengthCm,
						existingId: plan.current?.id ?? null,
						skipped: plan.skip,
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
		console.log(`Workbook: ${args.file}`);
		console.log("\nDate        sampling  fish  total g   avg g    avg cm   action");
		for (const plan of plans) {
			console.log(
				`${plan.sample.date}  ${String(plan.sample.sampling).padStart(8)}  ${String(plan.sample.fishCount).padStart(4)}  ${formatNumber(plan.sample.totalWeightG).padStart(8)}  ${formatNumber(plan.sample.avgWeightG).padStart(7)}  ${formatNumber(plan.sample.avgLengthCm).padStart(7)}  ${plan.skip ? "skip (exists)" : "create"}`,
			);
		}
		console.log(
			"\nExisting dates are skipped untouched; only the missing dates above are created with their 30 fish rows.",
		);
	}

	if (!args.apply) {
		if (!args.json) console.log("\nDry run only. Re-run with --apply to write.");
		await prisma.$disconnect();
		process.exit(0);
	}

	const auditSamples = await prisma.$transaction(async (tx) => {
		const audit: Array<{
			date: string;
			before: {
				id: string;
				sampleWeightKg: number;
				sampleLengthCm: number;
				sampleCount: number;
				avgWeightKg: number;
				batchLabel: string | null;
				source: string | null;
				farmId: string | null;
				recordedAt: string;
				fishSamples: Array<{ weightGrams: number; lengthCm: number; farmId: string | null }>;
			} | null;
			afterId: string;
		}> = [];

		for (const plan of plans) {
			if (plan.skip) continue;
			const before = plan.current
				? {
						id: plan.current.id,
						sampleWeightKg: plan.current.sampleWeightKg,
						sampleLengthCm: plan.current.sampleLengthCm,
						sampleCount: plan.current.sampleCount,
						avgWeightKg: plan.current.avgWeightKg,
						batchLabel: plan.current.batchLabel,
						source: plan.current.source,
						farmId: plan.current.farmId,
						recordedAt: plan.current.recordedAt.toISOString(),
						fishSamples: plan.current.fishSamples.map((fish) => ({
							weightGrams: fish.weightGrams,
							lengthCm: fish.lengthCm,
							farmId: fish.farmId,
						})),
					}
				: null;

			const logData = {
				sampleWeightKg: plan.sampleWeightKg,
				sampleLengthCm: plan.sampleLengthCm,
				sampleCount: plan.sample.fishCount,
				avgWeightKg: plan.avgWeightKg,
				batchLabel: plan.batchLabel,
				source: "import",
				farmId: pond.farmId,
				recordedAt: plan.recordedAt,
			};

			let afterId: string;
			if (plan.current) {
				await tx.biomassLog.update({ where: { id: plan.current.id }, data: logData });
				await tx.fishSample.deleteMany({ where: { biomassLogId: plan.current.id } });
				afterId = plan.current.id;
			} else {
				const created = await tx.biomassLog.create({
					data: { ...logData, pondId: pond.id },
					select: { id: true },
				});
				afterId = created.id;
			}
			await tx.fishSample.createMany({
				data: plan.sample.fish.map((fish) => ({
					biomassLogId: afterId,
					weightGrams: fish.weightGrams,
					lengthCm: fish.lengthCm,
					farmId: pond.farmId,
				})),
			});
			audit.push({ date: plan.sample.date, before, afterId });
		}

		await tx.deviceStateEvent.create({
			data: {
				deviceId: device.id,
				eventType: "data_imported",
				source: "system",
				farmId: pond.farmId,
				metadata: {
					kind: "biomass_sampling_import",
					file: args.file,
					samples: audit,
				},
			},
		});
		return audit;
	});

	const verification = await prisma.biomassLog.findMany({
		where: { id: { in: auditSamples.map((sample) => sample.afterId) } },
		include: { fishSamples: true },
		orderBy: { recordedAt: "asc" },
	});
	const ok = verification.every((log) => {
		const plan = plans.find((entry) => entry.sample.date === localDayKey(log.recordedAt));
		return (
			plan !== undefined &&
			log.sampleCount === plan.sample.fishCount &&
			log.fishSamples.length === plan.sample.fishCount &&
			Math.abs(log.sampleWeightKg - plan.sampleWeightKg) <= 0.001 &&
			Math.abs(log.avgWeightKg - plan.avgWeightKg) <= 0.000001
		);
	});

	if (!args.json) {
		const skipped = plans.filter((plan) => plan.skip).length;
		console.log(
			`\nImported ${auditSamples.length} biomass samples; skipped ${skipped} existing dates.`,
		);
		for (const log of verification) {
			console.log(
				`  ${localDayKey(log.recordedAt)}  ${log.sampleCount} fish  ${formatNumber(log.sampleWeightKg * 1000)} g  avg ${formatNumber(log.avgWeightKg * 1000)} g`,
			);
		}
		console.log(
			ok
				? "Verified: logs and fish rows match the workbook."
				: "VERIFICATION WARNING: a sample does not match.",
		);
	}
	if (!ok) process.exitCode = 2;
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
} finally {
	await prisma.$disconnect();
}
