"use server";

import { getCurrentPondOwnerId, requireWriteAccess } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/permissions";
import {
	checksumPayload,
	compileDevicePayload,
	executionKey,
	roundGrams,
	validateScheduleInput,
	type ScheduleInput,
} from "@/lib/feeding/config-compiler";
import { resolveDeviceDose } from "@/lib/feeding/derive";
import { getFeedingLimits } from "@/lib/settings/feeding-caps";
import { getFirmwareGates } from "@/lib/settings/firmware-gates";
import { resolveDailyCapG } from "@/lib/limits-core";
import prisma from "@/lib/prisma";
import type { Prisma, PrismaClient } from "@prisma/client";
import { revalidatePath } from "next/cache";

function revalidateSchedulePage(): void {
	revalidatePath("/[locale]/(dashboard)/dashboard/schedule", "page");
}

export type ScheduleWriteInput = ScheduleInput & { deviceId: string };

export interface SyncResult {
	success: boolean;
	error?: string;
	commandId?: string;
	version?: number;
	requiresV2?: boolean;
}

type Db = PrismaClient | Prisma.TransactionClient;

const PENDING_STATUS = "pending";

function asJson<T>(value: T): Prisma.JsonObject {
	return value as Prisma.JsonObject;
}

function timeToDate(value: string | null): Date {
	return new Date(`1970-01-01T${value ?? "00:00"}:00.000Z`);
}

async function deviceForOwner(db: Db, deviceId: string, ownerId: string) {
	return db.energyDevice.findFirst({
		where: { id: deviceId, pond: { ownerId } },
		include: { pond: { select: { farmId: true, isFallow: true } } },
	});
}

async function assertScheduleReferences(
	db: Db,
	device: { id: string; pond: { farmId: string | null } | null },
	input: Pick<ScheduleWriteInput, "feedProfileId" | "calibrationRunId">,
): Promise<string | null> {
	const farmId = device.pond?.farmId ?? null;
	if (!farmId) return "The pond must belong to a farm before schedules can use a feed profile.";
	const profile = await db.feedProfile.findFirst({
		where: { id: input.feedProfileId, farmId },
		select: { id: true, name: true, archivedAt: true },
	});
	if (!profile) return "Feed profile not found for this farm.";
	if (profile.archivedAt) {
		return `${profile.name} is archived. Restore it or select another feed profile.`;
	}
	if (input.calibrationRunId) {
		const calibration = await db.calibrationRun.findFirst({
			where: {
				id: input.calibrationRunId,
				feedProfileId: profile.id,
				deviceId: device.id,
				accepted: true,
			},
			select: { id: true },
		});
		if (!calibration) {
			return "The selected calibration is not an approved calibration for this feed profile and feeder.";
		}
	}
	return null;
}

class ScheduleCompileError extends Error {}

async function rebuildDeviceSchedule(db: Db, deviceId: string): Promise<SyncResult> {
	const ownerId = await getCurrentPondOwnerId();
	const device = await deviceForOwner(db, deviceId, ownerId);
	if (!device) return { success: false, error: "Device not found or access denied." };
	if (!device.pondId)
		return { success: false, error: "Assign the device to a pond before editing schedules." };
	const pondId = device.pondId;
	if (device.pond?.isFallow) {
		return {
			success: false,
			error:
				"This pond is fallow after harvest. Start the next grow-out cycle before editing schedules.",
		};
	}

	const rows = await db.feedingSchedule.findMany({
		where: { deviceId },
		include: {
			feedProfile: true,
			calibrationRun: true,
			allocations: { orderBy: { timeLocal: "asc" } },
		},
		orderBy: { createdAt: "asc" },
	});
	const enabledRows = rows.filter((row) => row.enabled);
	const limits = await getFeedingLimits();
	const firmwareGates = await getFirmwareGates();
	const dailyCapG = resolveDailyCapG({
		configuredCapG: device.dailyCapG,
		hopperCapacityG: device.hopperCapacityG,
		dailyCapFactor: limits.dailyCapFactor,
	});

	try {
		const schedules: Array<{
			input: ScheduleInput;
			dailyFeedG: number;
			rateGPerSecond: number;
		}> = [];
		let firstSnapshot: Record<string, unknown> | undefined;

		for (const row of enabledRows) {
			const calibration = row.calibrationRunId
				? row.calibrationRun
				: await db.calibrationRun.findFirst({
						where: {
							feedProfileId: row.feedProfileId,
							deviceId: device.id,
							accepted: true,
						},
						orderBy: [{ createdAt: "desc" }, { id: "desc" }],
					});
			if (
				!calibration?.accepted ||
				calibration.feedProfileId !== row.feedProfileId ||
				calibration.deviceId !== device.id
			) {
				return {
					success: false,
					error: `No approved calibration exists for ${row.feedProfile.name} on this feeder. Approve one before syncing.`,
				};
			}
			if (calibration.gramsPerSecondAfter === null || calibration.gramsPerSecondAfter <= 0) {
				return {
					success: false,
					error: `Calibration for ${row.feedProfile.name} has no positive dispensing rate.`,
				};
			}
			if (row.feedProfile.archivedAt) {
				return {
					success: false,
					error: `${row.feedProfile.name} is archived. Restore it or select another feed profile before syncing.`,
				};
			}
			const dailyFeedG =
				row.allocationMode === "custom"
					? roundGrams(row.allocations.reduce((sum, allocation) => sum + allocation.grams, 0))
					: (
							await resolveDeviceDose(device.pondId, {
								feedingRatePct: row.feedingRatePct,
								feedsPerDay: row.allocations.length,
							})
						).dailyG;
			if (dailyFeedG === null || !Number.isFinite(dailyFeedG) || dailyFeedG <= 0) {
				return { success: false, error: `Could not derive a valid daily ration for ${row.name}.` };
			}
			const snapshot = {
				id: row.feedProfile.id,
				name: row.feedProfile.name,
				classification: row.feedProfile.classification,
				pelletSizeMm: row.feedProfile.pelletSizeMm,
				calibration: {
					id: calibration.id,
					durationMs: calibration.durationMs,
					measuredGrams: calibration.measuredGrams,
					rateGPerSecond: calibration.gramsPerSecondAfter,
					createdAt: calibration.createdAt.toISOString(),
				},
			};
			firstSnapshot ??= snapshot;
			schedules.push({
				input: {
					id: row.id,
					name: row.name,
					enabled: row.enabled,
					allocationMode: row.allocationMode === "custom" ? "custom" : "equal",
					feedingRatePct: row.feedingRatePct,
					daysOfWeek: row.daysOfWeek,
					feedProfileId: row.feedProfileId,
					calibrationRunId: row.calibrationRunId,
					allocations: row.allocations.map((allocation) => ({
						timeLocal: allocation.timeLocal,
						grams: allocation.grams,
					})),
				},
				dailyFeedG,
				rateGPerSecond: calibration.gramsPerSecondAfter,
			});
		}

		const latest = await db.deviceConfigVersion.aggregate({
			where: { deviceId },
			_max: { version: true },
		});
		const nextVersion = (latest._max.version ?? 0) + 1;
		const payload = compileDevicePayload(
			{
				schedules,
				dailyCapG,
				maxDispenseMs: limits.maxDispenseMs,
				minPulseMs: firmwareGates.motor_min_pulse_ms,
				legacyCompatibility: {
					gramsPerFeeding: device.gramsPerFeeding,
					gramsPerSecond: device.gramsPerSecond,
				},
				feedProfile: firstSnapshot,
			},
			nextVersion,
		);
		const checksum = checksumPayload(payload);
		// A newer configuration supersedes any command that has not been applied
		// yet; otherwise the older pending row would be delivered after this one
		// and silently revert the user's newest schedule.
		await db.scheduleCommand.updateMany({
			where: { deviceId, status: { in: ["pending", "sent"] } },
			data: { status: "failed" },
		});
		await db.deviceConfigVersion.updateMany({
			where: { deviceId, status: { in: ["pending", "sent"] } },
			data: { status: "failed", error: "Superseded by a newer configuration" },
		});
		const configVersion = await db.deviceConfigVersion.create({
			data: {
				deviceId,
				version: nextVersion,
				payload: asJson(payload),
				checksum,
				createdBy: ownerId,
			},
		});
		const command = await db.scheduleCommand.create({
			data: {
				deviceId,
				pondId,
				scheduleStart: timeToDate(payload.scheduleStart),
				scheduleEnd: timeToDate(payload.scheduleEnd),
				feedsPerDay: payload.feedsPerDay ?? 0,
				feedingRatePct: payload.feedingRatePct ?? 0,
				buttonFeedGrams: device.buttonFeedGrams,
				status: PENDING_STATUS,
				createdBy: ownerId,
				farmId: device.pond?.farmId ?? undefined,
				configVersionId: configVersion.id,
			},
		});
		await db.deviceStateEvent.create({
			data: {
				deviceId,
				eventType: "schedule_changed",
				source: "system",
				farmId: device.pond?.farmId ?? undefined,
				metadata: asJson({
					commandId: command.id,
					version: nextVersion,
					checksum,
					requiresV2: payload.version === 2,
					paused: payload.paused,
					scheduleIds: enabledRows.map((row) => row.id),
				}),
			},
		});
		return {
			success: true,
			commandId: command.id,
			version: nextVersion,
			requiresV2: payload.version === 2,
		};
	} catch (error) {
		return {
			success: false,
			error:
				error instanceof Error ? error.message : "Could not compile the feeding configuration.",
		};
	}
}

export async function listFeedingSchedules(deviceId: string) {
	await requirePermission("view_dashboard");
	const ownerId = await getCurrentPondOwnerId();
	const device = await deviceForOwner(prisma, deviceId, ownerId);
	if (!device) return [];
	return prisma.feedingSchedule.findMany({
		where: { deviceId },
		include: {
			feedProfile: true,
			calibrationRun: true,
			allocations: { orderBy: { timeLocal: "asc" } },
		},
		orderBy: { createdAt: "asc" },
	});
}

export async function getFeedingSchedule(scheduleId: string) {
	await requirePermission("view_dashboard");
	const ownerId = await getCurrentPondOwnerId();
	return prisma.feedingSchedule.findFirst({
		where: { id: scheduleId, device: { pond: { ownerId } } },
		include: {
			feedProfile: true,
			calibrationRun: true,
			allocations: { orderBy: { timeLocal: "asc" } },
		},
	});
}

export async function createFeedingSchedule(
	input: ScheduleWriteInput,
): Promise<SyncResult & { scheduleId?: string }> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	const errors = validateScheduleInput(input);
	if (errors.length > 0) return { success: false, error: errors.join(" ") };
	const deviceId = typeof input.deviceId === "string" ? input.deviceId.trim() : "";
	if (!deviceId) return { success: false, error: "Device is required." };
	const ownerId = await getCurrentPondOwnerId();
	const device = await deviceForOwner(prisma, deviceId, ownerId);
	if (!device) return { success: false, error: "Device not found or access denied." };
	if (!device.pondId)
		return { success: false, error: "Assign the device to a pond before editing schedules." };
	const pondId = device.pondId;
	const referenceError = await assertScheduleReferences(prisma, device, input);
	if (referenceError) return { success: false, error: referenceError };

	try {
		const result = await prisma.$transaction(
			async (tx) => {
				const schedule = await tx.feedingSchedule.create({
					data: {
						deviceId: device.id,
						pondId,
						feedProfileId: input.feedProfileId,
						calibrationRunId: input.calibrationRunId ?? null,
						farmId: device.pond?.farmId ?? undefined,
						name: input.name.trim(),
						enabled: input.enabled ?? true,
						allocationMode: input.allocationMode ?? "equal",
						feedingRatePct: input.feedingRatePct,
						daysOfWeek: input.daysOfWeek ?? 127,
						createdBy: ownerId,
						allocations: {
							create: input.allocations.map((allocation, index) => ({
								timeLocal: allocation.timeLocal,
								grams: allocation.grams ?? 0,
								sortOrder: index,
							})),
						},
					},
				});
				const result = await rebuildDeviceSchedule(tx, device.id);
				if (!result.success)
					throw new ScheduleCompileError(
						result.error ?? "Could not compile the feeding configuration.",
					);
				return { ...result, scheduleId: schedule.id };
			},
			{ timeout: 20_000 },
		);
		revalidateSchedulePage();
		return result;
	} catch (error) {
		if (error instanceof ScheduleCompileError) return { success: false, error: error.message };
		return {
			success: false,
			error: error instanceof Error ? error.message : "Could not create schedule.",
		};
	}
}

export async function updateFeedingSchedule(
	scheduleId: string,
	input: ScheduleWriteInput,
): Promise<SyncResult> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	const errors = validateScheduleInput(input);
	if (errors.length > 0) return { success: false, error: errors.join(" ") };
	const existing = await getFeedingSchedule(scheduleId);
	if (!existing) return { success: false, error: "Schedule not found or access denied." };
	const ownerId = await getCurrentPondOwnerId();
	const device = await deviceForOwner(prisma, existing.deviceId, ownerId);
	if (!device) return { success: false, error: "Device not found or access denied." };
	const referenceError = await assertScheduleReferences(prisma, device, input);
	if (referenceError) return { success: false, error: referenceError };

	try {
		const result = await prisma.$transaction(
			async (tx) => {
				await tx.feedingSchedule.update({
					where: { id: scheduleId },
					data: {
						feedProfileId: input.feedProfileId,
						calibrationRunId: input.calibrationRunId ?? null,
						name: input.name.trim(),
						enabled: input.enabled ?? true,
						allocationMode: input.allocationMode ?? "equal",
						feedingRatePct: input.feedingRatePct,
						daysOfWeek: input.daysOfWeek ?? 127,
						allocations: {
							deleteMany: {},
							create: input.allocations.map((allocation, index) => ({
								timeLocal: allocation.timeLocal,
								grams: allocation.grams ?? 0,
								sortOrder: index,
							})),
						},
					},
				});
				const rebuilt = await rebuildDeviceSchedule(tx, existing.deviceId);
				if (!rebuilt.success)
					throw new ScheduleCompileError(
						rebuilt.error ?? "Could not compile the feeding configuration.",
					);
				return rebuilt;
			},
			{ timeout: 20_000 },
		);
		revalidateSchedulePage();
		return result;
	} catch (error) {
		if (error instanceof ScheduleCompileError) return { success: false, error: error.message };
		return {
			success: false,
			error: error instanceof Error ? error.message : "Could not update schedule.",
		};
	}
}

export async function setFeedingScheduleEnabled(
	scheduleId: string,
	enabled: boolean,
): Promise<SyncResult> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	const existing = await getFeedingSchedule(scheduleId);
	if (!existing) return { success: false, error: "Schedule not found or access denied." };
	try {
		const result = await prisma.$transaction(
			async (tx) => {
				await tx.feedingSchedule.update({ where: { id: scheduleId }, data: { enabled } });
				const rebuilt = await rebuildDeviceSchedule(tx, existing.deviceId);
				if (!rebuilt.success)
					throw new ScheduleCompileError(
						rebuilt.error ?? "Could not compile the feeding configuration.",
					);
				return rebuilt;
			},
			{ timeout: 20_000 },
		);
		revalidateSchedulePage();
		return result;
	} catch (error) {
		if (error instanceof ScheduleCompileError) return { success: false, error: error.message };
		return {
			success: false,
			error: error instanceof Error ? error.message : "Could not update schedule.",
		};
	}
}

export async function deleteFeedingSchedule(scheduleId: string): Promise<SyncResult> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	const existing = await getFeedingSchedule(scheduleId);
	if (!existing) return { success: false, error: "Schedule not found or access denied." };
	try {
		const result = await prisma.$transaction(
			async (tx) => {
				await tx.feedingSchedule.delete({ where: { id: scheduleId } });
				const rebuilt = await rebuildDeviceSchedule(tx, existing.deviceId);
				if (!rebuilt.success)
					throw new ScheduleCompileError(
						rebuilt.error ?? "Could not compile the feeding configuration.",
					);
				return rebuilt;
			},
			{ timeout: 20_000 },
		);
		revalidateSchedulePage();
		return result;
	} catch (error) {
		if (error instanceof ScheduleCompileError) return { success: false, error: error.message };
		return {
			success: false,
			error: error instanceof Error ? error.message : "Could not delete schedule.",
		};
	}
}

export async function listDeviceConfigVersions(deviceId: string) {
	await requirePermission("view_dashboard");
	const ownerId = await getCurrentPondOwnerId();
	const device = await deviceForOwner(prisma, deviceId, ownerId);
	if (!device) return [];
	return prisma.deviceConfigVersion.findMany({
		where: { deviceId },
		orderBy: { version: "desc" },
		take: 12,
	});
}

export { executionKey };
