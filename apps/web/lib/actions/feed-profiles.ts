"use server";

import { actionDenialResult, rethrowIfNavigationError } from "@/lib/auth/action-denial";
import { requirePermission } from "@/lib/auth/permissions";
import { getCurrentPondOwnerId, getCurrentUser, requireWriteAccess } from "@/lib/auth/session";
import { requireTenantAdmin } from "@/lib/auth/tenant-admin";
import {
	type CalibrationRateStrategy,
	computeCalibrationSeriesStatistics,
	selectCalibrationSeriesGrams,
	selectCalibrationSeriesRate,
} from "@/lib/calibration/statistics";
import {
	type CalibrationHistoryFilter,
	type CalibrationRunDto,
	type CalibrationRunInput,
	type CalibrationTestSeriesDto,
	type FeedProfileDto,
	type FeedProfileInput,
	type FeedTypeCalibrationDto,
	type FeedTypeCalibrationInput,
	type FeedTypeCalibrationSeriesInput,
	calculateGramsPerSecond,
	calibrationHistoryFilterSchema,
	calibrationRunInputSchema,
	calibrationRunSelect,
	calibrationTestSeriesSelect,
	feedProfileInputSchema,
	feedProfileSelect,
	feedTypeCalibrationInputSchema,
	feedTypeCalibrationSeriesInputSchema,
	isDispenseRateWithinEnvelope,
	loadCalibrationRuns,
	loadFeedProfiles,
	loadLatestAcceptedCalibration,
	summarizeFeedTypeCalibration,
	toCalibrationRunDto,
	toCalibrationTestSeriesDto,
	toFeedProfileDto,
	validateGrowthBand,
} from "@/lib/feeding/profiles";
import { formatZodError, GRAMS_PER_SECOND_MAX, GRAMS_PER_SECOND_MIN } from "@/lib/limits";
import prisma from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod";

const feedProfileMutationSchema = feedProfileInputSchema.extend({
	// A farm-level profile uses a device event for the existing audit trail. The
	// optional id selects that audit device; without it the server picks the
	// caller's oldest owned feeder. It never selects the profile's farm.
	deviceId: z.string().trim().min(1, "Feeder is required.").optional(),
});

const latestCalibrationFilterSchema = calibrationHistoryFilterSchema.extend({
	deviceId: z.string("Feeder is required.").trim().min(1, "Feeder is required."),
});

export type FeedProfileActionInput = FeedProfileInput & { deviceId?: string };
export type LatestCalibrationFilter = { feedProfileId: string; deviceId: string };

type ActionFailure = { success: false; error: string };
export type FeedProfileActionResult = { success: true; profile: FeedProfileDto } | ActionFailure;
export type FeedProfileListResult = { success: true; profiles: FeedProfileDto[] } | ActionFailure;
export type CalibrationRunActionResult =
	| { success: true; calibration: CalibrationRunDto }
	| ActionFailure;
export type CalibrationRunListResult =
	| { success: true; calibrations: CalibrationRunDto[] }
	| ActionFailure;
export type FeedTypeCalibrationListResult =
	| {
			success: true;
			rows: FeedTypeCalibrationDto[];
			devices: { id: string; label: string }[];
	  }
	| ActionFailure;
export type FeedTypeCalibrationSaveResult =
	| { success: true; calibration: CalibrationRunDto; feedType: string; rateGPerSecond: number }
	| ActionFailure;
export type FeedTypeCalibrationSeriesSaveResult =
	| {
			success: true;
			calibration: CalibrationRunDto;
			series: CalibrationTestSeriesDto;
			feedType: string;
			rateGPerSecond: number;
			rateStrategy: CalibrationRateStrategy;
	  }
	| ActionFailure;

export type FeedProfileDeleteResult =
	| {
			success: true;
			/** True when the row was physically deleted; false when archived instead. */
			deleted: boolean;
			/** True when the row still exists with archivedAt set. */
			archived: boolean;
			profile: FeedProfileDto | null;
	  }
	| ActionFailure;

async function resolveFarmId(ownerId: string): Promise<string | null> {
	const farm = await prisma.farm.findUnique({ where: { ownerId }, select: { id: true } });
	return farm?.id ?? null;
}

async function writeContext(): Promise<{
	ownerId: string;
	farmId: string | null;
	actorId: string;
}> {
	const ownerId = await getCurrentPondOwnerId();
	const user = await getCurrentUser();
	if (!user) throw new Error("Not authenticated.");
	return { ownerId, farmId: await resolveFarmId(ownerId), actorId: user.id };
}

async function readContext(): Promise<{ ownerId: string; farmId: string | null }> {
	await requirePermission("view_dashboard");
	const ownerId = await getCurrentPondOwnerId();
	return { ownerId, farmId: await resolveFarmId(ownerId) };
}

function revalidateFeedProfiles(): void {
	revalidatePath("/[locale]/(dashboard)/dashboard/schedule", "page");
	// The hardware page shows the active feed type and its latest accepted
	// calibration, so profile edits and calibration saves must refresh it too.
	revalidatePath("/[locale]/(dashboard)/dashboard/settings/hardware", "page");
}

function isUniqueConstraintError(error: unknown): boolean {
	return (error as { code?: string } | null)?.code === "P2002";
}

async function findAuditDevice(db: Prisma.TransactionClient, ownerId: string, deviceId?: string) {
	return db.energyDevice.findFirst({
		where: {
			...(deviceId ? { id: deviceId } : {}),
			pond: { ownerId },
		},
		orderBy: { createdAt: "asc" },
		select: { id: true },
	});
}

async function findOwnedProfile(
	db: Prisma.TransactionClient,
	farmId: string,
	feedProfileId: string,
	activeOnly = false,
) {
	return db.feedProfile.findFirst({
		where: {
			id: feedProfileId,
			farmId,
			...(activeOnly ? { archivedAt: null } : {}),
		},
		select: feedProfileSelect,
	});
}

function auditProfile(profile: FeedProfileDto) {
	return {
		feedProfileId: profile.id,
		name: profile.name,
		classification: profile.classification,
		minAvgWeightG: profile.minAvgWeightG,
		maxAvgWeightG: profile.maxAvgWeightG,
		pelletSizeMm: profile.pelletSizeMm,
		description: profile.description,
		archivedAt: profile.archivedAt,
	};
}

export async function listFeedProfiles(input?: {
	includeArchived?: boolean;
}): Promise<FeedProfileListResult> {
	const { farmId } = await readContext();
	if (!farmId) return { success: false, error: "Farm not found." };
	try {
		const profiles = await loadFeedProfiles(farmId, input?.includeArchived === true);
		return { success: true, profiles };
	} catch (error) {
		console.error("Failed to list feed profiles:", error);
		return { success: false, error: "Could not load feed profiles." };
	}
}

export async function createFeedProfile(
	input: FeedProfileActionInput,
): Promise<FeedProfileActionResult> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	const { ownerId, farmId, actorId } = await writeContext();
	if (!farmId) return { success: false, error: "Farm not found." };
	const parsed = feedProfileMutationSchema.safeParse(input);
	if (!parsed.success) return { success: false, error: formatZodError(parsed.error) };
	const { deviceId, ...values } = parsed.data;
	const bandError = validateGrowthBand(values.minAvgWeightG, values.maxAvgWeightG);
	if (bandError) return { success: false, error: bandError };

	try {
		const [device, duplicate] = await Promise.all([
			findAuditDevice(prisma, ownerId, deviceId),
			prisma.feedProfile.findFirst({
				where: { farmId, name: values.name },
				select: { id: true },
			}),
		]);
		if (!device) return { success: false, error: "Feeder not found for this farm." };
		if (duplicate) {
			return { success: false, error: "A feed profile with this name already exists." };
		}

		const profile = await prisma.$transaction(async (tx) => {
			const created = await tx.feedProfile.create({
				data: { ...values, farmId },
				select: feedProfileSelect,
			});
			const dto = toFeedProfileDto(created);
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "feed_profile_created",
					source: "user",
					actorId,
					farmId,
					metadata: auditProfile(dto),
				},
			});
			return dto;
		});

		revalidateFeedProfiles();
		return { success: true, profile };
	} catch (error) {
		if (isUniqueConstraintError(error)) {
			return { success: false, error: "A feed profile with this name already exists." };
		}
		console.error("Failed to create feed profile:", error);
		return { success: false, error: "Could not create feed profile." };
	}
}

export async function updateFeedProfile(
	feedProfileId: string,
	input: FeedProfileActionInput,
): Promise<FeedProfileActionResult> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	const { ownerId, farmId, actorId } = await writeContext();
	if (!farmId) return { success: false, error: "Farm not found." };
	const parsed = feedProfileMutationSchema.safeParse(input);
	if (!parsed.success) return { success: false, error: formatZodError(parsed.error) };
	const { deviceId, ...values } = parsed.data;
	const bandError = validateGrowthBand(values.minAvgWeightG, values.maxAvgWeightG);
	if (bandError) return { success: false, error: bandError };
	if (!feedProfileId.trim()) return { success: false, error: "Feed profile not found." };

	try {
		const [device, existing] = await Promise.all([
			findAuditDevice(prisma, ownerId, deviceId),
			findOwnedProfile(prisma, farmId, feedProfileId),
		]);
		if (!device) return { success: false, error: "Feeder not found for this farm." };
		if (!existing) return { success: false, error: "Feed profile not found." };
		if (existing.archivedAt) {
			return { success: false, error: "Archived feed profiles cannot be edited." };
		}

		const duplicate = await prisma.feedProfile.findFirst({
			where: {
				farmId,
				name: values.name,
				id: { not: existing.id },
			},
			select: { id: true },
		});
		if (duplicate) {
			return { success: false, error: "A feed profile with this name already exists." };
		}

		const before = toFeedProfileDto(existing);
		const profile = await prisma.$transaction(async (tx) => {
			const updated = await tx.feedProfile.update({
				where: { id: existing.id },
				data: values,
				select: feedProfileSelect,
			});
			const dto = toFeedProfileDto(updated);
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "feed_profile_updated",
					source: "user",
					actorId,
					farmId,
					metadata: { before: auditProfile(before), after: auditProfile(dto) },
				},
			});
			return dto;
		});

		revalidateFeedProfiles();
		return { success: true, profile };
	} catch (error) {
		if (isUniqueConstraintError(error)) {
			return { success: false, error: "A feed profile with this name already exists." };
		}
		console.error("Failed to update feed profile:", error);
		return { success: false, error: "Could not update feed profile." };
	}
}

export async function archiveFeedProfile(
	feedProfileId: string,
	deviceId?: string,
): Promise<FeedProfileActionResult> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	const { ownerId, farmId, actorId } = await writeContext();
	if (!farmId) return { success: false, error: "Farm not found." };
	if (!feedProfileId.trim()) return { success: false, error: "Feed profile not found." };
	if (deviceId !== undefined && !deviceId.trim()) {
		return { success: false, error: "Feeder is required." };
	}

	try {
		const [device, existing] = await Promise.all([
			findAuditDevice(prisma, ownerId, deviceId?.trim()),
			findOwnedProfile(prisma, farmId, feedProfileId),
		]);
		if (!device) return { success: false, error: "Feeder not found for this farm." };
		if (!existing) return { success: false, error: "Feed profile not found." };
		if (existing.archivedAt) return { success: true, profile: toFeedProfileDto(existing) };

		const profile = await prisma.$transaction(async (tx) => {
			const archived = await tx.feedProfile.update({
				where: { id: existing.id },
				data: { archivedAt: new Date() },
				select: feedProfileSelect,
			});
			const dto = toFeedProfileDto(archived);
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "feed_profile_archived",
					source: "user",
					actorId,
					farmId,
					metadata: auditProfile(dto),
				},
			});
			return dto;
		});

		revalidateFeedProfiles();
		return { success: true, profile };
	} catch (error) {
		console.error("Failed to archive feed profile:", error);
		return { success: false, error: "Could not archive feed profile." };
	}
}

export async function restoreFeedProfile(
	feedProfileId: string,
	deviceId?: string,
): Promise<FeedProfileActionResult> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	const { ownerId, farmId, actorId } = await writeContext();
	if (!farmId) return { success: false, error: "Farm not found." };
	if (!feedProfileId.trim()) return { success: false, error: "Feed profile not found." };

	try {
		const [device, existing] = await Promise.all([
			findAuditDevice(prisma, ownerId, deviceId?.trim()),
			findOwnedProfile(prisma, farmId, feedProfileId),
		]);
		if (!device) return { success: false, error: "Feeder not found for this farm." };
		if (!existing) return { success: false, error: "Feed profile not found." };
		if (!existing.archivedAt) return { success: true, profile: toFeedProfileDto(existing) };

		const profile = await prisma.$transaction(async (tx) => {
			const restored = await tx.feedProfile.update({
				where: { id: existing.id },
				data: { archivedAt: null },
				select: feedProfileSelect,
			});
			const dto = toFeedProfileDto(restored);
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "feed_profile_restored",
					source: "user",
					actorId,
					farmId,
					metadata: auditProfile(dto),
				},
			});
			return dto;
		});

		revalidateFeedProfiles();
		return { success: true, profile };
	} catch (error) {
		console.error("Failed to restore feed profile:", error);
		return { success: false, error: "Could not restore feed profile." };
	}
}

/**
 * Delete a feed type. A type with calibration/schedule/feed history is archived
 * instead of physically deleted so the historical rows keep their label; an
 * unused type is removed permanently. The caller gets an explicit flag for
 * which path happened, so the UI can explain it.
 */
export async function deleteFeedProfile(
	feedProfileId: string,
	deviceId?: string,
): Promise<FeedProfileDeleteResult> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	const { ownerId, farmId, actorId } = await writeContext();
	if (!farmId) return { success: false, error: "Farm not found." };
	if (!feedProfileId.trim()) return { success: false, error: "Feed profile not found." };

	try {
		const [device, existing] = await Promise.all([
			findAuditDevice(prisma, ownerId, deviceId?.trim()),
			findOwnedProfile(prisma, farmId, feedProfileId),
		]);
		if (!device) return { success: false, error: "Feeder not found for this farm." };
		if (!existing) return { success: false, error: "Feed profile not found." };

		const [calibrations, schedules, feedEvents, feedRequests] = await Promise.all([
			prisma.calibrationRun.count({ where: { feedProfileId: existing.id } }),
			prisma.feedingSchedule.count({ where: { feedProfileId: existing.id } }),
			prisma.feedEvent.count({ where: { feedProfileId: existing.id } }),
			prisma.feedRequest.count({ where: { feedProfileId: existing.id } }),
		]);
		const hasHistory = calibrations + schedules + feedEvents + feedRequests > 0;

		if (hasHistory) {
			if (existing.archivedAt) {
				return {
					success: true,
					deleted: false,
					archived: true,
					profile: toFeedProfileDto(existing),
				};
			}
			const archived = await prisma.$transaction(async (tx) => {
				const row = await tx.feedProfile.update({
					where: { id: existing.id },
					data: { archivedAt: new Date() },
					select: feedProfileSelect,
				});
				const dto = toFeedProfileDto(row);
				await tx.deviceStateEvent.create({
					data: {
						deviceId: device.id,
						eventType: "feed_profile_archived",
						source: "user",
						actorId,
						farmId,
						metadata: {
							...auditProfile(dto),
							reason: "delete_requested_with_history",
						},
					},
				});
				return dto;
			});
			revalidateFeedProfiles();
			return { success: true, deleted: false, archived: true, profile: archived };
		}

		await prisma.$transaction(async (tx) => {
			await tx.feedProfile.delete({ where: { id: existing.id } });
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "feed_profile_deleted",
					source: "user",
					actorId,
					farmId,
					metadata: auditProfile(toFeedProfileDto(existing)),
				},
			});
		});

		revalidateFeedProfiles();
		revalidateFeedTypeCalibration();
		return { success: true, deleted: true, archived: false, profile: null };
	} catch (error) {
		console.error("Failed to delete feed profile:", error);
		return { success: false, error: "Could not delete feed profile." };
	}
}

export async function createCalibrationRun(
	input: CalibrationRunInput,
): Promise<CalibrationRunActionResult> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	const { ownerId, farmId, actorId } = await writeContext();
	if (!farmId) return { success: false, error: "Farm not found." };
	const parsed = calibrationRunInputSchema.safeParse(input);
	if (!parsed.success) return { success: false, error: formatZodError(parsed.error) };
	const values = parsed.data;

	try {
		const rate = calculateGramsPerSecond(values.durationMs, values.measuredGrams);
		const [device, profile] = await Promise.all([
			findAuditDevice(prisma, ownerId, values.deviceId),
			findOwnedProfile(prisma, farmId, values.feedProfileId, true),
		]);
		if (!device) return { success: false, error: "Feeder not found for this farm." };
		if (!profile) {
			return { success: false, error: "An active feed profile is required for calibration." };
		}

		const previous = await prisma.calibrationRun.findFirst({
			where: {
				deviceId: values.deviceId,
				feedProfileId: values.feedProfileId,
				accepted: true,
			},
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			select: { id: true, gramsPerSecondAfter: true },
		});
		const sessionId = crypto.randomUUID();

		const calibration = await prisma.$transaction(async (tx) => {
			const created = await tx.calibrationRun.create({
				data: {
					deviceId: values.deviceId,
					feedProfileId: values.feedProfileId,
					sessionId,
					attempt: 1,
					kind: "RATE_TEST",
					durationMs: values.durationMs,
					measuredGrams: values.measuredGrams,
					// The legacy column is non-nullable. Zero explicitly means that this
					// device/feed pair has no earlier accepted per-profile rate; it is
					// never returned as a usable calibration or used for dispensing.
					gramsPerSecondBefore: previous?.gramsPerSecondAfter ?? 0,
					gramsPerSecondAfter: rate,
					accepted: false,
					createdById: actorId,
				},
				select: calibrationRunSelect,
			});
			const dto = toCalibrationRunDto(created);
			await tx.deviceStateEvent.create({
				data: {
					deviceId: values.deviceId,
					eventType: "feed_calibration_created",
					source: "user",
					actorId,
					farmId,
					metadata: {
						calibrationRunId: created.id,
						feedProfileId: values.feedProfileId,
						sessionId,
						durationMs: values.durationMs,
						measuredGrams: values.measuredGrams,
						gramsPerSecond: rate,
						accepted: false,
						previousCalibrationRunId: previous?.id ?? null,
						previousGramsPerSecond: previous?.gramsPerSecondAfter ?? null,
					},
				},
			});
			return dto;
		});

		revalidateFeedProfiles();
		return { success: true, calibration };
	} catch (error) {
		console.error("Failed to create calibration run:", error);
		return { success: false, error: "Could not create calibration run." };
	}
}

export async function listCalibrationRuns(
	input: CalibrationHistoryFilter,
): Promise<CalibrationRunListResult> {
	const { ownerId, farmId } = await readContext();
	if (!farmId) return { success: false, error: "Farm not found." };
	const parsed = calibrationHistoryFilterSchema.safeParse(input);
	if (!parsed.success) return { success: false, error: formatZodError(parsed.error) };
	const values = parsed.data;

	try {
		const [device, profile] = await Promise.all([
			values.deviceId ? findAuditDevice(prisma, ownerId, values.deviceId) : { id: null },
			findOwnedProfile(prisma, farmId, values.feedProfileId),
		]);
		if (values.deviceId && !device) {
			return { success: false, error: "Feeder not found for this farm." };
		}
		if (!profile) return { success: false, error: "Feed profile not found." };

		const calibrations = await loadCalibrationRuns({ ownerId, farmId, ...values });
		return { success: true, calibrations };
	} catch (error) {
		console.error("Failed to list calibration runs:", error);
		return { success: false, error: "Could not load calibration history." };
	}
}

export async function approveCalibrationRun(
	calibrationRunId: string,
): Promise<CalibrationRunActionResult> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	const { ownerId, farmId, actorId } = await writeContext();
	if (!farmId) return { success: false, error: "Farm not found." };
	if (!calibrationRunId.trim()) {
		return { success: false, error: "Calibration record not found." };
	}

	try {
		const existing = await prisma.calibrationRun.findFirst({
			where: {
				id: calibrationRunId,
				feedProfileId: { not: null },
				feedProfile: { farmId },
				device: { pond: { ownerId } },
			},
			select: calibrationRunSelect,
		});
		if (!existing) return { success: false, error: "Calibration record not found." };
		if (existing.accepted) {
			return { success: true, calibration: toCalibrationRunDto(existing) };
		}

		const calibration = await prisma.$transaction(async (tx) => {
			// Approval changes only this row's acceptance flag. Other runs and all
			// measured values remain untouched, preserving the complete history.
			const approved = await tx.calibrationRun.update({
				where: { id: existing.id },
				data: { accepted: true },
				select: calibrationRunSelect,
			});
			const dto = toCalibrationRunDto(approved);
			await tx.deviceStateEvent.create({
				data: {
					deviceId: existing.deviceId,
					eventType: "feed_calibration_approved",
					source: "user",
					actorId,
					farmId,
					metadata: {
						calibrationRunId: existing.id,
						feedProfileId: existing.feedProfileId,
						createdById: existing.createdById,
						approvedById: actorId,
						gramsPerSecond: existing.gramsPerSecondAfter,
					},
				},
			});
			return dto;
		});

		revalidateFeedProfiles();
		return { success: true, calibration };
	} catch (error) {
		console.error("Failed to approve calibration run:", error);
		return { success: false, error: "Could not approve calibration run." };
	}
}

export async function getLatestAcceptedCalibration(
	input: LatestCalibrationFilter,
): Promise<CalibrationRunActionResult> {
	const { ownerId, farmId } = await readContext();
	if (!farmId) return { success: false, error: "Farm not found." };
	const parsed = latestCalibrationFilterSchema.safeParse(input);
	if (!parsed.success) return { success: false, error: formatZodError(parsed.error) };
	const values = parsed.data;

	try {
		const [device, profile] = await Promise.all([
			findAuditDevice(prisma, ownerId, values.deviceId),
			findOwnedProfile(prisma, farmId, values.feedProfileId),
		]);
		if (!device) return { success: false, error: "Feeder not found for this farm." };
		if (!profile) return { success: false, error: "Feed profile not found." };

		const calibration = await loadLatestAcceptedCalibration({ ownerId, farmId, ...values });
		if (!calibration) {
			return {
				success: false,
				error: "No accepted calibration exists for this feed profile and feeder.",
			};
		}
		if (
			calibration.durationMs === null ||
			calibration.durationMs <= 0 ||
			calibration.measuredGrams <= 0 ||
			calibration.gramsPerSecond === null ||
			!(calibration.gramsPerSecond > 0)
		) {
			return {
				success: false,
				error: "The latest accepted calibration has no valid measured rate.",
			};
		}
		return { success: true, calibration };
	} catch (error) {
		console.error("Failed to select latest accepted calibration:", error);
		return { success: false, error: "Could not select the latest accepted calibration." };
	}
}

// ─── Admin feed-type calibration (issue #1047) ───────────────────────────────
//
// Both actions are gated on the tenant console role (`requireTenantAdmin`,
// OWNER/ADMIN membership in an ACTIVE organization) on top of the permission
// every other calibration write uses, so feed-type calibration is an
// admin-only surface even though `manage_schedule` also reaches the operator
// schedule page. Reads additionally fail closed through `readContext`
// (`view_dashboard` + pond-owner scope); writes through `requireWriteAccess`
// (role/view-as authority) exactly like the existing feed-profile actions.

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

function revalidateFeedTypeCalibration(): void {
	revalidatePath("/[locale]/(admin)/admin/settings/calibration", "page");
}

/**
 * Every active feed type with its current calibration parameters: the accepted
 * rate, the test basis, the last-calibrated timestamp, feeder coverage and
 * pending tests. One row per editable profile, so custom types appear here
 * without a code change.
 */
export async function listFeedTypeCalibrations(): Promise<FeedTypeCalibrationListResult> {
	try {
		await requireTenantAdmin({ onDenied: "throw" });
		const { ownerId, farmId } = await readContext();
		if (!farmId) return { success: false, error: "Farm not found." };

		const [profiles, devices] = await Promise.all([
			loadFeedProfiles(farmId, false),
			prisma.energyDevice.findMany({
				where: { pond: { ownerId } },
				orderBy: { createdAt: "asc" },
				select: { id: true, label: true },
			}),
		]);
		const deviceIds = devices.map((device) => device.id);

		const rows: FeedTypeCalibrationDto[] = await Promise.all(
			profiles.map(async (profile) => {
				const [runs, pendingCount] = await Promise.all([
					prisma.calibrationRun.findMany({
						where: {
							feedProfileId: profile.id,
							accepted: true,
							deviceId: { in: deviceIds },
							device: { pond: { ownerId } },
						},
						orderBy: [{ createdAt: "desc" }, { id: "desc" }],
						select: calibrationRunSelect,
					}),
					prisma.calibrationRun.count({
						where: {
							feedProfileId: profile.id,
							accepted: false,
							deviceId: { in: deviceIds },
							device: { pond: { ownerId } },
						},
					}),
				]);
				const latestAcceptedRun = runs.find(
					(run) => run.accepted && run.gramsPerSecondAfter !== null && run.gramsPerSecondAfter > 0,
				);
				const latestSeriesRecord = latestAcceptedRun
					? await prisma.calibrationTestSeries.findFirst({
							where: { calibrationRunId: latestAcceptedRun.id },
							select: calibrationTestSeriesSelect,
						})
					: null;
				return summarizeFeedTypeCalibration({
					feedProfileId: profile.id,
					feedType: profile.name,
					profile,
					runs: runs.map(toCalibrationRunDto),
					pendingCount,
					deviceCount: deviceIds.length,
					latestSeries: latestSeriesRecord ? toCalibrationTestSeriesDto(latestSeriesRecord) : null,
				});
			}),
		);
		return { success: true, rows, devices };
	} catch (error) {
		rethrowIfNavigationError(error);
		const denied = actionDenialResult(error);
		if (denied) return denied;
		console.error("Failed to list feed-type calibrations:", error);
		return { success: false, error: "Could not load feed-type calibrations." };
	}
}

/**
 * Save one measured calibration test for one feed type.
 *
 * The feed type is the selected active profile on the caller's farm, and the
 * save is a single INSERT of a new accepted `CalibrationRun` for that profile —
 * no existing run and no other profile is ever updated, which is what keeps
 * saving one type from touching another. The computed rate must land inside the same 0.5–50 g/s
 * envelope `config-compiler` enforces, so every value this action accepts is a
 * value feeding can compile; zero, negative and out-of-range inputs are
 * rejected with the measured rate in the message.
 */
export async function saveFeedTypeCalibration(
	input: FeedTypeCalibrationInput,
): Promise<FeedTypeCalibrationSaveResult> {
	try {
		await requireTenantAdmin({ onDenied: "throw" });
		await requireWriteAccess();
		await requirePermission("manage_schedule");
		const { ownerId, farmId, actorId } = await writeContext();
		if (!farmId) return { success: false, error: "Farm not found." };

		const parsed = feedTypeCalibrationInputSchema.safeParse(input);
		if (!parsed.success) return { success: false, error: formatZodError(parsed.error) };
		const values = parsed.data;

		let rate: number;
		try {
			rate = calculateGramsPerSecond(values.durationMs, values.measuredGrams);
		} catch (error) {
			return {
				success: false,
				error:
					error instanceof Error
						? error.message
						: "The calibration test produced an invalid measured rate.",
			};
		}
		if (!isDispenseRateWithinEnvelope(rate)) {
			return {
				success: false,
				error: `Measured rate ${round2(rate)} g/s is outside the supported ${GRAMS_PER_SECOND_MIN}–${GRAMS_PER_SECOND_MAX} g/s range. Check the weighed output and test duration.`,
			};
		}

		const profile = await findOwnedProfile(prisma, farmId, values.feedProfileId, true);
		if (!profile) {
			return {
				success: false,
				error: "Feed type not found or archived. Create or restore it before saving a calibration.",
			};
		}

		const device = await findAuditDevice(prisma, ownerId, values.deviceId);
		if (!device) return { success: false, error: "Feeder not found for this farm." };

		const previous = await prisma.calibrationRun.findFirst({
			where: { deviceId: device.id, feedProfileId: profile.id, accepted: true },
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			select: { id: true, gramsPerSecondAfter: true },
		});
		const previousRate = previous?.gramsPerSecondAfter ?? null;
		const errorPct =
			previousRate !== null && previousRate > 0
				? round2(((rate - previousRate) / previousRate) * 100)
				: null;
		const sessionId = crypto.randomUUID();

		const calibration = await prisma.$transaction(async (tx) => {
			const created = await tx.calibrationRun.create({
				data: {
					deviceId: device.id,
					feedProfileId: profile.id,
					sessionId,
					attempt: 1,
					kind: "RATE_TEST",
					durationMs: values.durationMs,
					measuredGrams: values.measuredGrams,
					gramsPerSecondBefore: previousRate ?? 0,
					gramsPerSecondAfter: rate,
					errorPct,
					accepted: true,
					createdById: actorId,
				},
				select: calibrationRunSelect,
			});
			const dto = toCalibrationRunDto(created);
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "feed_calibration_created",
					source: "user",
					actorId,
					farmId,
					metadata: {
						calibrationRunId: created.id,
						feedProfileId: profile.id,
						feedType: profile.name,
						sessionId,
						durationMs: values.durationMs,
						measuredGrams: values.measuredGrams,
						gramsPerSecond: rate,
						accepted: true,
						method: "admin_feed_type",
						previousCalibrationRunId: previous?.id ?? null,
						previousGramsPerSecond: previousRate,
					},
				},
			});
			return dto;
		});

		revalidateFeedProfiles();
		revalidateFeedTypeCalibration();
		return {
			success: true,
			calibration,
			feedType: profile.name,
			rateGPerSecond: rate,
		};
	} catch (error) {
		rethrowIfNavigationError(error);
		const denied = actionDenialResult(error);
		if (denied) return denied;
		console.error("Failed to save feed-type calibration:", error);
		return { success: false, error: "Could not save the calibration." };
	}
}

/**
 * Save one multi-sample timed feed test for one feed type.
 *
 * The client sends the ordered weighed outputs and which statistic to save
 * (`median` — the recommended robust default — or `mean`); the server
 * recomputes every statistic, rejects invalid samples/count/duration and
 * out-of-envelope rates, then writes the accepted `CalibrationRun`, the
 * `CalibrationTestSeries` with its ordered `CalibrationSample` rows, and the
 * `feed_calibration_created` audit event in one transaction.
 *
 * History semantics are preserved: `CalibrationRun.measuredGrams` and
 * `gramsPerSecondAfter` are the chosen summary mass/rate so
 * `gramsPerSecondAfter === measuredGrams / (durationMs / 1000)` holds exactly
 * like a single weighing, and `errorPct` remains the change against the
 * previous accepted rate. Existing single-sample saves are untouched and simply
 * have no series row.
 */
export async function saveFeedTypeCalibrationSeries(
	input: FeedTypeCalibrationSeriesInput,
): Promise<FeedTypeCalibrationSeriesSaveResult> {
	try {
		await requireTenantAdmin({ onDenied: "throw" });
		await requireWriteAccess();
		await requirePermission("manage_schedule");
		const { ownerId, farmId, actorId } = await writeContext();
		if (!farmId) return { success: false, error: "Farm not found." };

		const parsed = feedTypeCalibrationSeriesInputSchema.safeParse(input);
		if (!parsed.success) return { success: false, error: formatZodError(parsed.error) };
		const values = parsed.data;
		const durationSeconds = values.durationMs / 1000;

		let statistics: ReturnType<typeof computeCalibrationSeriesStatistics>;
		try {
			statistics = computeCalibrationSeriesStatistics(values.samples, durationSeconds);
		} catch (error) {
			return {
				success: false,
				error: error instanceof Error ? error.message : "The calibration test series is invalid.",
			};
		}

		const rateStrategy: CalibrationRateStrategy = values.rateStrategy;
		const selectedGrams = selectCalibrationSeriesGrams(statistics, rateStrategy);
		const rate = selectCalibrationSeriesRate(statistics, rateStrategy);
		if (!isDispenseRateWithinEnvelope(rate)) {
			return {
				success: false,
				error: `Selected ${rateStrategy} rate ${round2(rate)} g/s is outside the supported ${GRAMS_PER_SECOND_MIN}–${GRAMS_PER_SECOND_MAX} g/s range. Check the recorded samples and test duration.`,
			};
		}

		const profile = await findOwnedProfile(prisma, farmId, values.feedProfileId, true);
		if (!profile) {
			return {
				success: false,
				error: "Feed type not found or archived. Create or restore it before saving a calibration.",
			};
		}

		const device = await findAuditDevice(prisma, ownerId, values.deviceId);
		if (!device) return { success: false, error: "Feeder not found for this farm." };

		const previous = await prisma.calibrationRun.findFirst({
			where: { deviceId: device.id, feedProfileId: profile.id, accepted: true },
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			select: { id: true, gramsPerSecondAfter: true },
		});
		const previousRate = previous?.gramsPerSecondAfter ?? null;
		const errorPct =
			previousRate !== null && previousRate > 0
				? round2(((rate - previousRate) / previousRate) * 100)
				: null;
		const statisticsWithNominal =
			previousRate !== null && previousRate > 0
				? computeCalibrationSeriesStatistics(values.samples, durationSeconds, {
						nominalRateGPerSecond: previousRate,
					})
				: statistics;
		const sessionId = crypto.randomUUID();

		const saved = await prisma.$transaction(async (tx) => {
			const created = await tx.calibrationRun.create({
				data: {
					deviceId: device.id,
					feedProfileId: profile.id,
					sessionId,
					attempt: 1,
					kind: "RATE_TEST",
					durationMs: values.durationMs,
					measuredGrams: selectedGrams,
					gramsPerSecondBefore: previousRate ?? 0,
					gramsPerSecondAfter: rate,
					errorPct,
					accepted: true,
					createdById: actorId,
				},
				select: calibrationRunSelect,
			});
			const seriesRecord = await tx.calibrationTestSeries.create({
				data: {
					calibrationRunId: created.id,
					sampleCount: statisticsWithNominal.sampleCount,
					meanGrams: statisticsWithNominal.meanGrams,
					medianGrams: statisticsWithNominal.medianGrams,
					minGrams: statisticsWithNominal.minGrams,
					maxGrams: statisticsWithNominal.maxGrams,
					rangeGrams: statisticsWithNominal.rangeGrams,
					sampleStdDevGrams: statisticsWithNominal.sampleStdDevGrams,
					meanRateGPerSecond: statisticsWithNominal.meanRateGPerSecond,
					medianRateGPerSecond: statisticsWithNominal.medianRateGPerSecond,
					minRateGPerSecond: statisticsWithNominal.minRateGPerSecond,
					maxRateGPerSecond: statisticsWithNominal.maxRateGPerSecond,
					sampleStdDevRateGPerSecond: statisticsWithNominal.sampleStdDevRateGPerSecond,
					plusMinusGrams: statisticsWithNominal.plusMinusGrams,
					plusMinusRateGPerSecond: statisticsWithNominal.plusMinusRateGPerSecond,
					plusMinusPctOfMean: statisticsWithNominal.plusMinusPctOfMean,
					recommendedRateGPerSecond: statisticsWithNominal.recommendedRateGPerSecond,
					selectedRateGPerSecond: rate,
					rateStrategy,
					samples: {
						create: statisticsWithNominal.samples.map((sample) => ({
							sampleIndex: sample.index,
							measuredGrams: sample.measuredGrams,
							rateGPerSecond: sample.rateGPerSecond,
							deviationGrams: sample.deviationGrams,
							deviationRateGPerSecond: sample.deviationRateGPerSecond,
						})),
					},
				},
				select: calibrationTestSeriesSelect,
			});
			const calibration = toCalibrationRunDto(created);
			const series = toCalibrationTestSeriesDto(seriesRecord);
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "feed_calibration_created",
					source: "user",
					actorId,
					farmId,
					metadata: {
						calibrationRunId: created.id,
						calibrationSeriesId: series.id,
						feedProfileId: profile.id,
						feedType: profile.name,
						sessionId,
						durationMs: values.durationMs,
						measuredGrams: selectedGrams,
						gramsPerSecond: rate,
						accepted: true,
						method: "admin_feed_type_series",
						rateStrategy,
						sampleCount: statisticsWithNominal.sampleCount,
						samples: values.samples,
						meanGrams: statisticsWithNominal.meanGrams,
						medianGrams: statisticsWithNominal.medianGrams,
						minGrams: statisticsWithNominal.minGrams,
						maxGrams: statisticsWithNominal.maxGrams,
						rangeGrams: statisticsWithNominal.rangeGrams,
						sampleStdDevGrams: statisticsWithNominal.sampleStdDevGrams,
						meanRateGPerSecond: statisticsWithNominal.meanRateGPerSecond,
						medianRateGPerSecond: statisticsWithNominal.medianRateGPerSecond,
						sampleStdDevRateGPerSecond: statisticsWithNominal.sampleStdDevRateGPerSecond,
						plusMinusGrams: statisticsWithNominal.plusMinusGrams,
						plusMinusRateGPerSecond: statisticsWithNominal.plusMinusRateGPerSecond,
						plusMinusPctOfMean: statisticsWithNominal.plusMinusPctOfMean,
						recommendedRateGPerSecond: statisticsWithNominal.recommendedRateGPerSecond,
						selectedRateGPerSecond: rate,
						meanErrorVsNominalPct: statisticsWithNominal.meanErrorVsNominalPct,
						recommendedErrorVsNominalPct: statisticsWithNominal.recommendedErrorVsNominalPct,
						previousCalibrationRunId: previous?.id ?? null,
						previousGramsPerSecond: previousRate,
					},
				},
			});
			return { calibration, series };
		});

		revalidateFeedProfiles();
		revalidateFeedTypeCalibration();
		return {
			success: true,
			calibration: saved.calibration,
			series: saved.series,
			feedType: profile.name,
			rateGPerSecond: rate,
			rateStrategy,
		};
	} catch (error) {
		rethrowIfNavigationError(error);
		const denied = actionDenialResult(error);
		if (denied) return denied;
		console.error("Failed to save feed-type calibration series:", error);
		return { success: false, error: "Could not save the calibration." };
	}
}
