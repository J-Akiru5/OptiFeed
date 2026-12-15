import prisma from "@/lib/prisma";
import { z } from "zod";

const MAX_DATABASE_INT = 2_147_483_647;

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
	pelletSizeMm: optionalPelletSizeSchema,
	description: optionalDescriptionSchema,
});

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

export type FeedProfileInput = z.input<typeof feedProfileInputSchema>;
export type FeedProfileValues = z.output<typeof feedProfileInputSchema>;
export type CalibrationRunInput = z.input<typeof calibrationRunInputSchema>;
export type CalibrationHistoryFilter = z.input<typeof calibrationHistoryFilterSchema>;

export interface FeedProfileRecord {
	id: string;
	farmId: string;
	name: string;
	classification: string;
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
