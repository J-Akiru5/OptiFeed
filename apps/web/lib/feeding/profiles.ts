import { CALIBRATION_ACTUAL_GRAMS_MAX } from "@/lib/limits";
import prisma from "@/lib/prisma";
import { z } from "zod";

const MAX_DATABASE_INT = 2_147_483_647;

// ─── Feed types (issue #1055) ────────────────────────────────────────────────
//
// Feed types are `FeedProfile` rows. The four historical names are only seed
// defaults in `lib/feeding/feed-types.ts`; the database is the source of truth
// and every name, classification and growth band is editable. Calibration is
// always keyed by the profile id, never by a fixed type name.

/** Display label for a feed type. The profile id is the stable identity. */
export type FeedType = string;

/** One feed type's calibration state as the admin view renders it. */
export type FeedTypeCalibrationStatus = "calibrated" | "uncalibrated" | "missing_profile";

export interface FeedTypeCalibrationDto {
	feedProfileId: string;
	feedType: FeedType;
	/** `null` only for a legacy/missing row; normal rows always have a profile. */
	profile: FeedProfileDto | null;
	status: FeedTypeCalibrationStatus;
	/** Rate of the newest accepted run, or `null` when uncalibrated/invalid. */
	rateGPerSecond: number | null;
	/** ISO timestamp of the newest accepted run, or `null`. */
	lastCalibratedAt: string | null;
	/** Measured basis of the newest accepted run, shown as the test that was run. */
	testDurationMs: number | null;
	testMeasuredGrams: number | null;
	/** Feeders that have an accepted calibration for this feed type. */
	calibratedDeviceCount: number;
	/** Owned feeders on the farm. */
	deviceCount: number;
	/** Runs recorded but not yet approved. */
	pendingCount: number;
}

export interface FeedTypeCalibrationSummaryInput {
	feedProfileId: string;
	feedType: FeedType;
	profile: FeedProfileDto | null;
	/** Accepted runs for the profile, newest first (as `loadCalibrationRuns` orders). */
	runs: readonly CalibrationRunDto[];
	pendingCount: number;
	deviceCount: number;
}

/**
 * Reduce accepted runs to the view model. Pure so the status rules —
 * `missing_profile` beats `uncalibrated`, an accepted run with a non-positive
 * rate still never reports a usable rate — are unit-testable without a
 * database. Newest run wins; ties break on run id, mirroring
 * `selectLatestAcceptedCalibration`.
 */
export function summarizeFeedTypeCalibration(
	input: FeedTypeCalibrationSummaryInput,
): FeedTypeCalibrationDto {
	const base = {
		feedProfileId: input.feedProfileId,
		feedType: input.feedType,
		profile: input.profile,
		calibratedDeviceCount: 0,
		deviceCount: input.deviceCount,
		pendingCount: input.pendingCount,
	};
	if (!input.profile) {
		return {
			...base,
			status: "missing_profile",
			rateGPerSecond: null,
			lastCalibratedAt: null,
			testDurationMs: null,
			testMeasuredGrams: null,
		};
	}

	let latest: CalibrationRunDto | null = null;
	for (const run of input.runs) {
		if (!run.accepted) continue;
		if (
			!latest ||
			run.createdAt > latest.createdAt ||
			(run.createdAt === latest.createdAt && run.id > latest.id)
		) {
			latest = run;
		}
	}
	const rate = latest?.gramsPerSecond ?? null;
	const calibratedDeviceCount = new Set(input.runs.map((run) => run.deviceId)).size;
	if (!latest || !(rate && rate > 0)) {
		return {
			...base,
			status: "uncalibrated",
			rateGPerSecond: null,
			lastCalibratedAt: null,
			testDurationMs: null,
			testMeasuredGrams: null,
			calibratedDeviceCount,
		};
	}
	return {
		...base,
		status: "calibrated",
		rateGPerSecond: rate,
		lastCalibratedAt: latest.createdAt,
		testDurationMs: latest.durationMs,
		testMeasuredGrams: latest.measuredGrams,
		calibratedDeviceCount,
	};
}

/**
 * The dispense-rate envelope a saved calibration must land inside — the same
 * 0.5–50 g/s bounds `config-compiler` enforces when it compiles a schedule, so
 * a value this view accepts is one feeding can actually use.
 */
export { isDispenseRateWithinEnvelope } from "@/lib/feeding/calibration-envelope";

const optionalDescriptionSchema = z
	.string()
	.trim()
	.max(1_000, "Description must be 1,000 characters or fewer.")
	.nullish()
	.transform((value) => value || null);

const optionalPelletSizeSchema = z
	.number("Pellet size must be a number.")
	.finite("Pellet size must be finite.")
	.positive("Pellet size must be greater than zero.")
	.nullish()
	.transform((value) => value ?? null);

export const feedProfileInputSchema = z.object({
	name: z
		.string("Feed profile name is required.")
		.trim()
		.min(1, "Feed profile name is required.")
		.max(120, "Feed profile name must be 120 characters or fewer."),
	classification: z
		.string("Feed classification is required.")
		.trim()
		.min(1, "Feed classification is required.")
		.max(80, "Feed classification must be 80 characters or fewer."),
	minAvgWeightG: z
		.number("Minimum average weight must be a number.")
		.finite("Minimum average weight must be finite.")
		.min(0, "Minimum average weight cannot be negative.")
		.max(100_000, "Minimum average weight is too large.")
		.nullish()
		.transform((value) => value ?? null),
	maxAvgWeightG: z
		.number("Maximum average weight must be a number.")
		.finite("Maximum average weight must be finite.")
		.min(0, "Maximum average weight cannot be negative.")
		.max(100_000, "Maximum average weight is too large.")
		.nullish()
		.transform((value) => value ?? null),
	pelletSizeMm: optionalPelletSizeSchema,
	description: optionalDescriptionSchema,
});

/**
 * A growth band is optional, but if one edge is supplied both must be, and the
 * maximum must be strictly greater than the minimum. Null/null means the type
 * is only used manually or by a schedule.
 */
export function validateGrowthBand(
	minAvgWeightG: number | null,
	maxAvgWeightG: number | null,
): string | null {
	if (minAvgWeightG === null && maxAvgWeightG !== null) {
		return "Set both growth-band values or leave both blank.";
	}
	if (minAvgWeightG !== null && maxAvgWeightG !== null && maxAvgWeightG <= minAvgWeightG) {
		return "Maximum average weight must be greater than the minimum.";
	}
	return null;
}

export const calibrationRunInputSchema = z.object({
	deviceId: z.string("Feeder is required.").trim().min(1, "Feeder is required."),
	feedProfileId: z.string("Feed profile is required.").trim().min(1, "Feed profile is required."),
	durationMs: z
		.number("Calibration duration must be a number.")
		.int("Calibration duration must be a whole number of milliseconds.")
		.positive("Calibration duration must be greater than zero.")
		.max(MAX_DATABASE_INT, "Calibration duration is too large to store."),
	measuredGrams: z
		.number("Measured grams must be a number.")
		.finite("Measured grams must be finite.")
		.positive("Measured grams must be greater than zero."),
});

export const calibrationHistoryFilterSchema = z.object({
	feedProfileId: z.string("Feed profile is required.").trim().min(1, "Feed profile is required."),
	deviceId: z.string().trim().min(1, "Feeder is required.").optional(),
});

/**
 * One calibration test as the admin feed-type view submits it: the four-type
 * catalogue value plus the measured test. The computed rate is validated
 * against the dispense envelope by `saveFeedTypeCalibration`, not here, so the
 * rejection message can name the measured rate.
 */
export const feedTypeCalibrationInputSchema = z.object({
	feedProfileId: z.string("Feed type is required.").trim().min(1, "Feed type is required."),
	durationMs: z
		.number("Calibration duration must be a number.")
		.int("Calibration duration must be a whole number of milliseconds.")
		.positive("Calibration duration must be greater than zero.")
		.max(MAX_DATABASE_INT, "Calibration duration is too large to store."),
	measuredGrams: z
		.number("Measured grams must be a number.")
		.finite("Measured grams must be finite.")
		.positive("Measured grams must be greater than zero.")
		.max(
			CALIBRATION_ACTUAL_GRAMS_MAX,
			`Measured grams must be at most ${CALIBRATION_ACTUAL_GRAMS_MAX} g.`,
		),
	deviceId: z.string().trim().min(1, "Feeder is required.").optional(),
});

export type FeedTypeCalibrationInput = z.input<typeof feedTypeCalibrationInputSchema>;

export type FeedProfileInput = z.input<typeof feedProfileInputSchema>;
export type CalibrationRunInput = z.input<typeof calibrationRunInputSchema>;
export type CalibrationHistoryFilter = z.input<typeof calibrationHistoryFilterSchema>;

export interface FeedProfileRecord {
	id: string;
	farmId: string;
	name: string;
	classification: string;
	minAvgWeightG: number | null;
	maxAvgWeightG: number | null;
	pelletSizeMm: number | null;
	description: string | null;
	archivedAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}

export interface FeedProfileDto {
	id: string;
	farmId: string;
	name: string;
	classification: string;
	minAvgWeightG: number | null;
	maxAvgWeightG: number | null;
	pelletSizeMm: number | null;
	description: string | null;
	archivedAt: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface CalibrationRunRecord {
	id: string;
	deviceId: string;
	feedProfileId: string | null;
	durationMs: number | null;
	measuredGrams: number;
	gramsPerSecondAfter: number | null;
	accepted: boolean;
	createdById: string | null;
	createdAt: Date;
}

export interface CalibrationRunDto {
	id: string;
	deviceId: string;
	feedProfileId: string;
	durationMs: number | null;
	measuredGrams: number;
	gramsPerSecond: number | null;
	accepted: boolean;
	createdById: string | null;
	createdAt: string;
}

export const feedProfileSelect = {
	id: true,
	farmId: true,
	name: true,
	classification: true,
	minAvgWeightG: true,
	maxAvgWeightG: true,
	pelletSizeMm: true,
	description: true,
	archivedAt: true,
	createdAt: true,
	updatedAt: true,
} as const;

export const calibrationRunSelect = {
	id: true,
	deviceId: true,
	feedProfileId: true,
	durationMs: true,
	measuredGrams: true,
	gramsPerSecondAfter: true,
	accepted: true,
	createdById: true,
	createdAt: true,
} as const;

export function toFeedProfileDto(profile: FeedProfileRecord): FeedProfileDto {
	return {
		...profile,
		archivedAt: profile.archivedAt?.toISOString() ?? null,
		createdAt: profile.createdAt.toISOString(),
		updatedAt: profile.updatedAt.toISOString(),
	};
}

export function toCalibrationRunDto(run: CalibrationRunRecord): CalibrationRunDto {
	if (!run.feedProfileId) {
		throw new Error("Calibration history is missing its feed profile.");
	}

	return {
		id: run.id,
		deviceId: run.deviceId,
		feedProfileId: run.feedProfileId,
		durationMs: run.durationMs,
		measuredGrams: run.measuredGrams,
		gramsPerSecond: run.gramsPerSecondAfter,
		accepted: run.accepted,
		createdById: run.createdById,
		createdAt: run.createdAt.toISOString(),
	};
}

/**
 * Derive a measured rate without rounding or substituting a device/default rate.
 * The schema performs the same validation at action boundaries; keeping this
 * helper pure makes the calculation usable by configuration compilers and tests.
 */
export function calculateGramsPerSecond(durationMs: number, measuredGrams: number): number {
	if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > MAX_DATABASE_INT) {
		throw new Error("Calibration duration must be a positive whole number of milliseconds.");
	}
	if (!Number.isFinite(measuredGrams) || measuredGrams <= 0) {
		throw new Error("Measured grams must be greater than zero.");
	}

	const rate = measuredGrams / (durationMs / 1000);
	if (!Number.isFinite(rate) || rate <= 0) {
		throw new Error("Calibration produced an invalid measured rate.");
	}
	return rate;
}

/**
 * Select deterministically when timestamps tie, without mutating history.
 * Unaccepted runs are never eligible, even when they are newer.
 */
export function selectLatestAcceptedCalibration<
	T extends { id: string; accepted: boolean; createdAt: Date },
>(runs: readonly T[]): T | null {
	let latest: T | null = null;
	for (const run of runs) {
		if (!run.accepted) continue;
		if (
			!latest ||
			run.createdAt.getTime() > latest.createdAt.getTime() ||
			(run.createdAt.getTime() === latest.createdAt.getTime() && run.id > latest.id)
		) {
			latest = run;
		}
	}
	return latest;
}

export async function loadFeedProfiles(
	farmId: string,
	includeArchived = false,
): Promise<FeedProfileDto[]> {
	const profiles = await prisma.feedProfile.findMany({
		where: {
			farmId,
			...(includeArchived ? {} : { archivedAt: null }),
		},
		orderBy: [{ name: "asc" }, { id: "asc" }],
		select: feedProfileSelect,
	});
	return profiles.map(toFeedProfileDto);
}

export async function loadCalibrationRuns(input: {
	ownerId: string;
	farmId: string;
	feedProfileId: string;
	deviceId?: string;
}): Promise<CalibrationRunDto[]> {
	const runs = await prisma.calibrationRun.findMany({
		where: {
			feedProfileId: input.feedProfileId,
			...(input.deviceId ? { deviceId: input.deviceId } : {}),
			feedProfile: { farmId: input.farmId },
			device: { pond: { ownerId: input.ownerId } },
		},
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		select: calibrationRunSelect,
	});
	return runs.map(toCalibrationRunDto);
}

export async function loadLatestAcceptedCalibration(input: {
	ownerId: string;
	farmId: string;
	feedProfileId: string;
	deviceId: string;
}): Promise<CalibrationRunDto | null> {
	const run = await prisma.calibrationRun.findFirst({
		where: {
			feedProfileId: input.feedProfileId,
			deviceId: input.deviceId,
			accepted: true,
			feedProfile: { farmId: input.farmId },
			device: { pond: { ownerId: input.ownerId } },
		},
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		select: calibrationRunSelect,
	});
	return run ? toCalibrationRunDto(run) : null;
}
