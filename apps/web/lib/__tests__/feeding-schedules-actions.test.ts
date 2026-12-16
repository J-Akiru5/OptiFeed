import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, mocks } = vi.hoisted(() => {
	const db = {
		energyDevice: { findFirst: vi.fn() },
		feedProfile: { findFirst: vi.fn() },
		calibrationRun: { findFirst: vi.fn() },
		feedingSchedule: {
			findMany: vi.fn(),
			findFirst: vi.fn(),
			create: vi.fn(),
			update: vi.fn(),
			delete: vi.fn(),
		},
		deviceConfigVersion: {
			aggregate: vi.fn(),
			create: vi.fn(),
			findMany: vi.fn(),
			updateMany: vi.fn(),
		},
		scheduleCommand: { updateMany: vi.fn(), create: vi.fn(), findFirst: vi.fn() },
		pond: { findUnique: vi.fn() },
		deviceStateEvent: { create: vi.fn() },
		$transaction: vi.fn(),
	};
	db.$transaction.mockImplementation(async (callback: (tx: typeof db) => unknown) => callback(db));
	return {
		db,
		mocks: {
			requireWriteAccess: vi.fn(),
			requirePermission: vi.fn(),
			getCurrentPondOwnerId: vi.fn(),
			revalidatePath: vi.fn(),
			resolveDeviceDose: vi.fn(),
			updateScheduleCommand: vi.fn(),
		},
	};
});

vi.mock("@/lib/prisma", () => ({ default: db }));
vi.mock("@/lib/auth/permissions", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/auth/session", () => ({
	getCurrentPondOwnerId: mocks.getCurrentPondOwnerId,
	requireWriteAccess: mocks.requireWriteAccess,
}));
vi.mock("@/lib/settings/feeding-caps", () => ({
	getFeedingLimits: vi.fn().mockResolvedValue({ maxDispenseMs: 300_000, dailyCapFactor: 1 }),
}));
vi.mock("@/lib/feeding/derive", () => ({ resolveDeviceDose: mocks.resolveDeviceDose }));
vi.mock("@/lib/actions/schedule", () => ({
	updateScheduleCommand: mocks.updateScheduleCommand,
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

import {
	createFeedingSchedule,
	deleteFeedingSchedule,
	forceResyncDeviceConfig,
	getFeedingSchedule,
	listDeviceConfigVersions,
	listFeedingSchedules,
	setFeedingScheduleEnabled,
	updateFeedingSchedule,
} from "@/lib/actions/feeding-schedules";

const CREATED = new Date("2026-12-15T08:00:00.000Z");

const DEVICE = {
	id: "device-1",
	pondId: "pond-1",
	dailyCapG: null,
	hopperCapacityG: null,
	buttonFeedGrams: 80,
	gramsPerFeeding: 150,
	gramsPerSecond: 4,
	pond: { farmId: "farm-1", isFallow: false },
};

function scheduleRow(overrides: Record<string, unknown> = {}) {
	return {
		id: "sched-1",
		deviceId: "device-1",
		pondId: "pond-1",
		farmId: "farm-1",
		name: "Twice daily",
		enabled: true,
		allocationMode: "equal",
		feedingRatePct: 2,
		daysOfWeek: 127,
		feedProfileId: "profile-1",
		calibrationRunId: null,
		feedProfile: {
			id: "profile-1",
			name: "Grower",
			classification: "grower",
			pelletSizeMm: 2.5,
			archivedAt: null,
		},
		calibrationRun: null,
		allocations: [
			{ timeLocal: "06:00", grams: 0 },
			{ timeLocal: "18:00", grams: 0 },
		],
		...overrides,
	};
}

const approvedCalibration = {
	id: "cal-1",
	deviceId: "device-1",
	feedProfileId: "profile-1",
	accepted: true,
	durationMs: 10_000,
	measuredGrams: 40,
	gramsPerSecondAfter: 4,
	createdAt: CREATED,
};

const createInput = {
	deviceId: "device-1",
	name: "Twice daily",
	enabled: true,
	allocationMode: "equal" as const,
	feedingRatePct: 2,
	daysOfWeek: 127,
	feedProfileId: "profile-1",
	calibrationRunId: null,
	allocations: [{ timeLocal: "06:00" }, { timeLocal: "18:00" }],
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.requireWriteAccess.mockResolvedValue(undefined);
	mocks.requirePermission.mockResolvedValue(undefined);
	mocks.getCurrentPondOwnerId.mockResolvedValue("owner-1");
	mocks.resolveDeviceDose.mockResolvedValue({
		status: "ready",
		grams: 150,
		dailyG: 300,
		maxDoseG: 1200,
		dailyCapG: 5000,
	});
	db.energyDevice.findFirst.mockResolvedValue(DEVICE);
	db.feedProfile.findFirst.mockResolvedValue({
		id: "profile-1",
		name: "Grower",
		archivedAt: null,
	});
	db.calibrationRun.findFirst.mockResolvedValue(approvedCalibration);
	db.feedingSchedule.findMany.mockResolvedValue([]);
	db.feedingSchedule.findFirst.mockResolvedValue(scheduleRow());
	db.feedingSchedule.create.mockResolvedValue(scheduleRow());
	db.feedingSchedule.update.mockResolvedValue(scheduleRow());
	db.feedingSchedule.delete.mockResolvedValue(scheduleRow());
	db.deviceConfigVersion.aggregate.mockResolvedValue({ _max: { version: null } });
	db.deviceConfigVersion.create.mockImplementation(async ({ data }) => ({
		id: "cv-1",
		...data,
	}));
	db.deviceConfigVersion.findMany.mockResolvedValue([]);
	db.deviceConfigVersion.updateMany.mockResolvedValue({ count: 0 });
	db.scheduleCommand.updateMany.mockResolvedValue({ count: 0 });
	db.scheduleCommand.create.mockResolvedValue({ id: "cmd-1" });
	db.scheduleCommand.findFirst.mockResolvedValue(null);
	db.pond.findUnique.mockResolvedValue({
		scheduleStart: new Date("1970-01-01T06:00:00.000Z"),
		scheduleEnd: new Date("1970-01-01T18:00:00.000Z"),
		feedsPerDay: 3,
		feedingRatePct: 2.5,
	});
	db.deviceStateEvent.create.mockResolvedValue({});
	mocks.updateScheduleCommand.mockResolvedValue({ success: true, commandId: "cmd-legacy-1" });
});

describe("feeding schedule actions", () => {
	it("checks write access and the schedule permission", async () => {
		await createFeedingSchedule(createInput);
		expect(mocks.requireWriteAccess).toHaveBeenCalledOnce();
		expect(mocks.requirePermission).toHaveBeenCalledWith("manage_schedule");
	});

	it("rejects invalid schedule input before touching the database", async () => {
		const result = await createFeedingSchedule({
			...createInput,
			allocations: [{ timeLocal: "25:00" }],
		});
		expect(result.success).toBe(false);
		expect(result.error).toContain("Invalid feeding time");
		expect(db.$transaction).not.toHaveBeenCalled();
	});

	it("rejects a feed profile that does not belong to the device farm", async () => {
		db.feedProfile.findFirst.mockResolvedValue(null);
		const result = await createFeedingSchedule(createInput);
		expect(result).toEqual({
			success: false,
			error: "Feed profile not found for this farm.",
		});
		expect(db.$transaction).not.toHaveBeenCalled();
	});

	it("rejects a pinned calibration that is not approved for this feed and device", async () => {
		db.calibrationRun.findFirst.mockResolvedValue(null);
		const result = await createFeedingSchedule({
			...createInput,
			calibrationRunId: "cal-unapproved",
		});
		expect(result.success).toBe(false);
		expect(result.error).toContain("not an approved calibration");
	});

	it("rejects an archived feed profile with a readable reason", async () => {
		db.feedProfile.findFirst.mockResolvedValue({
			id: "profile-1",
			name: "Grower",
			archivedAt: CREATED,
		});
		const result = await createFeedingSchedule(createInput);
		expect(result.success).toBe(false);
		expect(result.error).toContain("archived");
	});

	it("creates a legacy-compatible v1 config for a single equal schedule", async () => {
		db.feedingSchedule.findMany.mockResolvedValue([scheduleRow()]);
		const result = await createFeedingSchedule(createInput);
		expect(result).toEqual(
			expect.objectContaining({ success: true, version: 1, requiresV2: false }),
		);
		const configData = db.deviceConfigVersion.create.mock.calls[0][0].data;
		expect(configData.version).toBe(1);
		expect(configData.checksum).toMatch(/^[a-f0-9]{64}$/);
		const payload = configData.payload;
		expect(payload).toMatchObject({
			version: 1,
			schema_version: 2,
			paused: false,
			scheduleStart: "06:00",
			scheduleEnd: "18:00",
			feedsPerDay: 2,
			gramsPerFeeding: 150,
		});
		expect(payload.schedules[0]).toMatchObject({
			id: "sched-1",
			gramsPerSecond: 4,
			dailyFeedG: 300,
		});
		expect(db.scheduleCommand.updateMany).toHaveBeenCalledWith({
			where: { deviceId: "device-1", status: { in: ["pending", "sent"] } },
			data: { status: "failed" },
		});
		expect(db.scheduleCommand.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ configVersionId: "cv-1", feedsPerDay: 2 }),
			}),
		);
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ eventType: "schedule_changed" }),
			}),
		);
		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(dashboard)/dashboard/schedule",
			"page",
		);
	});

	it("compiles multiple enabled schedules into a v2 payload", async () => {
		db.feedingSchedule.findMany.mockResolvedValue([
			scheduleRow(),
			scheduleRow({
				id: "sched-2",
				name: "Midday custom",
				allocationMode: "custom",
				daysOfWeek: 31,
				feedingRatePct: 1.5,
				feedProfileId: "profile-2",
				feedProfile: {
					id: "profile-2",
					name: "Starter",
					classification: "starter",
					pelletSizeMm: 1.5,
					archivedAt: null,
				},
				allocations: [
					{ timeLocal: "12:00", grams: 100 },
					{ timeLocal: "20:00", grams: 50 },
				],
			}),
		]);
		db.feedProfile.findFirst.mockResolvedValue({
			id: "profile-2",
			name: "Starter",
			archivedAt: null,
		});
		db.calibrationRun.findFirst.mockImplementation(async ({ where }) => ({
			...approvedCalibration,
			id: where.feedProfileId === "profile-2" ? "cal-2" : "cal-1",
			feedProfileId: where.feedProfileId,
			gramsPerSecondAfter: where.feedProfileId === "profile-2" ? 2 : 4,
		}));
		mocks.resolveDeviceDose.mockResolvedValue({
			status: "ready",
			grams: 150,
			dailyG: 300,
			maxDoseG: 1200,
			dailyCapG: 5000,
		});
		const result = await updateFeedingSchedule("sched-2", {
			...createInput,
			feedProfileId: "profile-2",
			allocationMode: "custom",
			daysOfWeek: 31,
			allocations: [
				{ timeLocal: "12:00", grams: 100 },
				{ timeLocal: "20:00", grams: 50 },
			],
		});
		expect(result.success).toBe(true);
		expect(result.requiresV2).toBe(true);
		const payload = db.deviceConfigVersion.create.mock.calls[0][0].data.payload;
		expect(payload.version).toBe(2);
		expect(payload.schedules).toHaveLength(2);
		expect(payload.schedules[1].allocationMode).toBe("custom");
	});

	it("rolls back and reports a missing approved calibration instead of writing a config", async () => {
		db.feedingSchedule.findMany.mockResolvedValue([scheduleRow()]);
		db.calibrationRun.findFirst.mockResolvedValue(null);
		const result = await createFeedingSchedule(createInput);
		expect(result.success).toBe(false);
		expect(result.error).toContain("No approved calibration exists for Grower");
		expect(db.deviceConfigVersion.create).not.toHaveBeenCalled();
		expect(db.scheduleCommand.create).not.toHaveBeenCalled();
		expect(mocks.revalidatePath).not.toHaveBeenCalled();
	});

	it("rejects a calibration rate outside the device envelope", async () => {
		db.feedingSchedule.findMany.mockResolvedValue([scheduleRow()]);
		db.calibrationRun.findFirst.mockResolvedValue({
			...approvedCalibration,
			gramsPerSecondAfter: 60,
		});
		const result = await createFeedingSchedule(createInput);
		expect(result.success).toBe(false);
		expect(result.error).toContain("0.5–50 g/s");
	});

	it("pauses rather than emitting a legacy window when all schedules are disabled", async () => {
		db.feedingSchedule.findMany.mockResolvedValue([scheduleRow({ enabled: false })]);
		const result = await setFeedingScheduleEnabled("sched-1", false);
		expect(result.success).toBe(true);
		const payload = db.deviceConfigVersion.create.mock.calls[0][0].data.payload;
		expect(payload.paused).toBe(true);
		expect(payload.feedsPerDay).toBe(0);
		expect(payload.scheduleStart).toBeNull();
		expect(payload.schedules).toEqual([]);
	});

	it("updates, enables and deletes schedules with the caller's ownership scope", async () => {
		const updateResult = await updateFeedingSchedule("sched-1", {
			...createInput,
			name: "Updated",
		});
		expect(updateResult.success).toBe(true);
		expect(db.feedingSchedule.update).toHaveBeenCalledWith(
			expect.objectContaining({ where: { id: "sched-1" } }),
		);

		const enableResult = await setFeedingScheduleEnabled("sched-1", true);
		expect(enableResult.success).toBe(true);

		const deleteResult = await deleteFeedingSchedule("sched-1");
		expect(deleteResult.success).toBe(true);
		expect(db.feedingSchedule.delete).toHaveBeenCalledWith({ where: { id: "sched-1" } });
	});

	it("returns not found when the schedule is outside the owner scope", async () => {
		db.feedingSchedule.findFirst.mockResolvedValue(null);
		expect(await updateFeedingSchedule("missing", createInput)).toEqual({
			success: false,
			error: "Schedule not found or access denied.",
		});
		expect(await setFeedingScheduleEnabled("missing", true)).toEqual({
			success: false,
			error: "Schedule not found or access denied.",
		});
		expect(await deleteFeedingSchedule("missing")).toEqual({
			success: false,
			error: "Schedule not found or access denied.",
		});
	});

	it("returns empty lists when the device is not owned by the caller", async () => {
		db.energyDevice.findFirst.mockResolvedValue(null);
		expect(await listFeedingSchedules("device-1")).toEqual([]);
		expect(await listDeviceConfigVersions("device-1")).toEqual([]);
	});

	it("lists schedules and config versions for an owned device", async () => {
		db.feedingSchedule.findMany.mockResolvedValue([scheduleRow()]);
		db.deviceConfigVersion.findMany.mockResolvedValue([{ id: "cv-1", version: 1 }]);
		expect(await listFeedingSchedules("device-1")).toHaveLength(1);
		expect(await getFeedingSchedule("sched-1")).toMatchObject({ id: "sched-1" });
		expect(await listDeviceConfigVersions("device-1")).toHaveLength(1);
	});
});

describe("forceResyncDeviceConfig", () => {
	it("enforces write access and the schedule permission", async () => {
		mocks.requireWriteAccess.mockRejectedValueOnce(new Error("Write access required"));
		await expect(forceResyncDeviceConfig("device-1")).rejects.toThrow(/Write access required/);
		expect(db.energyDevice.findFirst).not.toHaveBeenCalled();

		mocks.requirePermission.mockRejectedValueOnce(new Error("Forbidden"));
		await expect(forceResyncDeviceConfig("device-1")).rejects.toThrow("Forbidden");
		expect(mocks.requirePermission).toHaveBeenCalledWith("manage_schedule");
		expect(db.energyDevice.findFirst).not.toHaveBeenCalled();
	});

	it("rejects a device outside the owner scope", async () => {
		db.energyDevice.findFirst.mockResolvedValueOnce(null);
		expect(await forceResyncDeviceConfig("device-1")).toEqual({
			success: false,
			error: "Device not found or access denied.",
		});
		expect(db.feedingSchedule.findFirst).not.toHaveBeenCalled();
		expect(db.scheduleCommand.create).not.toHaveBeenCalled();
	});

	it("rebuilds configurable schedules into a new config version and pending command", async () => {
		db.feedingSchedule.findFirst.mockResolvedValue({ id: "sched-1" });
		db.feedingSchedule.findMany.mockResolvedValue([scheduleRow()]);

		const result = await forceResyncDeviceConfig("device-1");

		expect(result).toEqual({
			success: true,
			commandId: "cmd-1",
			version: 1,
			requiresV2: false,
		});
		expect(db.deviceConfigVersion.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ deviceId: "device-1", version: 1 }),
			}),
		);
		expect(db.scheduleCommand.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ configVersionId: "cv-1", status: "pending" }),
			}),
		);
		expect(mocks.updateScheduleCommand).not.toHaveBeenCalled();
		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(dashboard)/dashboard/schedule",
			"page",
		);
	});

	it("returns compile errors without revalidating", async () => {
		db.feedingSchedule.findFirst.mockResolvedValue({ id: "sched-1" });
		db.feedingSchedule.findMany.mockResolvedValue([scheduleRow()]);
		db.calibrationRun.findFirst.mockResolvedValue(null);

		const result = await forceResyncDeviceConfig("device-1");

		expect(result).toEqual({
			success: false,
			error: expect.stringContaining("No approved calibration exists for Grower"),
		});
		expect(db.deviceConfigVersion.create).not.toHaveBeenCalled();
		expect(db.scheduleCommand.create).not.toHaveBeenCalled();
		expect(mocks.revalidatePath).not.toHaveBeenCalled();
	});

	it("falls back to the latest legacy command values when no configurable schedule exists", async () => {
		db.feedingSchedule.findFirst.mockResolvedValue(null);
		db.scheduleCommand.findFirst
			.mockResolvedValueOnce({
				scheduleStart: new Date("1970-01-01T07:05:00.000Z"),
				scheduleEnd: new Date("1970-01-01T17:30:00.000Z"),
				feedsPerDay: 4,
				feedingRatePct: 3.5,
			})
			.mockResolvedValueOnce({
				scheduleStart: new Date("1970-01-01T06:00:00.000Z"),
				scheduleEnd: new Date("1970-01-01T18:00:00.000Z"),
				feedsPerDay: 2,
				feedingRatePct: 2,
			});

		const result = await forceResyncDeviceConfig("device-1");

		expect(mocks.updateScheduleCommand).toHaveBeenCalledWith("pond-1", "device-1", {
			scheduleStart: "07:05",
			scheduleEnd: "17:30",
			feedsPerDay: 4,
			feedingRatePct: 3.5,
			buttonFeedGrams: 80,
		});
		expect(result).toEqual({ success: true, commandId: "cmd-legacy-1" });
		expect(db.deviceConfigVersion.create).not.toHaveBeenCalled();
	});

	it("uses the last applied command when there is no pending or sent command", async () => {
		db.feedingSchedule.findFirst.mockResolvedValue(null);
		db.scheduleCommand.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
			scheduleStart: new Date("1970-01-01T05:15:00.000Z"),
			scheduleEnd: new Date("1970-01-01T19:45:00.000Z"),
			feedsPerDay: 2,
			feedingRatePct: 1.25,
		});

		await forceResyncDeviceConfig("device-1");

		expect(mocks.updateScheduleCommand).toHaveBeenCalledWith("pond-1", "device-1", {
			scheduleStart: "05:15",
			scheduleEnd: "19:45",
			feedsPerDay: 2,
			feedingRatePct: 1.25,
			buttonFeedGrams: 80,
		});
	});

	it("falls back to pond defaults when the device has no schedule command yet", async () => {
		db.feedingSchedule.findFirst.mockResolvedValue(null);
		db.scheduleCommand.findFirst.mockResolvedValue(null);

		await forceResyncDeviceConfig("device-1");

		expect(mocks.updateScheduleCommand).toHaveBeenCalledWith("pond-1", "device-1", {
			scheduleStart: "06:00",
			scheduleEnd: "18:00",
			feedsPerDay: 3,
			feedingRatePct: 2.5,
			buttonFeedGrams: 80,
		});
	});

	it("propagates legacy update errors", async () => {
		db.feedingSchedule.findFirst.mockResolvedValue(null);
		mocks.updateScheduleCommand.mockResolvedValueOnce({
			success: false,
			error: "A schedule with more than one feed needs a non-zero feeding window",
		});

		expect(await forceResyncDeviceConfig("device-1")).toEqual({
			success: false,
			error: "A schedule with more than one feed needs a non-zero feeding window",
		});
	});
});
