import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, mocks } = vi.hoisted(() => {
	const db = {
		farm: { findUnique: vi.fn() },
		feedProfile: {
			findMany: vi.fn(),
			findFirst: vi.fn(),
			create: vi.fn(),
			update: vi.fn(),
		},
		calibrationRun: {
			findMany: vi.fn(),
			findFirst: vi.fn(),
			count: vi.fn(),
			create: vi.fn(),
			update: vi.fn(),
		},
		energyDevice: { findFirst: vi.fn(), findMany: vi.fn() },
		deviceStateEvent: { create: vi.fn() },
		$transaction: vi.fn(),
	};
	db.$transaction.mockImplementation(async (callback: (tx: typeof db) => unknown) => callback(db));
	return {
		db,
		mocks: {
			requireTenantAdmin: vi.fn(),
			requireWriteAccess: vi.fn(),
			requirePermission: vi.fn(),
			getCurrentPondOwnerId: vi.fn(),
			getCurrentUser: vi.fn(),
			revalidatePath: vi.fn(),
		},
	};
});

vi.mock("@/lib/prisma", () => ({ default: db }));
vi.mock("@/lib/auth/tenant-admin", () => ({ requireTenantAdmin: mocks.requireTenantAdmin }));
vi.mock("@/lib/auth/permissions", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/auth/session", () => ({
	getCurrentPondOwnerId: mocks.getCurrentPondOwnerId,
	getCurrentUser: mocks.getCurrentUser,
	requireWriteAccess: mocks.requireWriteAccess,
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

import { ActionDeniedError } from "@/lib/auth/action-denial";
import { listFeedTypeCalibrations, saveFeedTypeCalibration } from "@/lib/actions/feed-profiles";
import type { CalibrationRunRecord, FeedProfileRecord } from "@/lib/feeding/profiles";

const CREATED = new Date("2026-12-01T00:00:00.000Z");
const RUN_AT = new Date("2026-12-10T08:00:00.000Z");

function profileRecord(overrides: Partial<FeedProfileRecord> = {}): FeedProfileRecord {
	return {
		id: "profile-grower",
		farmId: "farm-1",
		name: "Grower",
		classification: "grower",
		pelletSizeMm: 2.5,
		description: null,
		archivedAt: null,
		createdAt: CREATED,
		updatedAt: CREATED,
		...overrides,
	};
}

function calibrationRecord(overrides: Partial<CalibrationRunRecord> = {}): CalibrationRunRecord {
	return {
		id: "run-1",
		deviceId: "device-1",
		feedProfileId: "profile-grower",
		durationMs: 3_000,
		measuredGrams: 25,
		gramsPerSecondAfter: 25 / 3,
		accepted: true,
		createdById: "user-1",
		createdAt: RUN_AT,
		...overrides,
	};
}

const growerProfile = profileRecord();
const smassProfile = profileRecord({
	id: "profile-smass",
	name: "SMASS",
	classification: "SMASS",
});

beforeEach(() => {
	vi.clearAllMocks();
	db.$transaction.mockImplementation(async (callback: (tx: typeof db) => unknown) => callback(db));
	mocks.requireTenantAdmin.mockResolvedValue(undefined);
	mocks.requireWriteAccess.mockResolvedValue(undefined);
	mocks.requirePermission.mockResolvedValue(undefined);
	mocks.getCurrentPondOwnerId.mockResolvedValue("owner-1");
	mocks.getCurrentUser.mockResolvedValue({ id: "user-1" });
	db.farm.findUnique.mockResolvedValue({ id: "farm-1" });
	db.feedProfile.findMany.mockResolvedValue([growerProfile, smassProfile]);
	db.feedProfile.findFirst.mockResolvedValue(null);
	db.feedProfile.update.mockResolvedValue(growerProfile);
	db.calibrationRun.findMany.mockResolvedValue([]);
	db.calibrationRun.findFirst.mockResolvedValue(null);
	db.calibrationRun.count.mockResolvedValue(0);
	db.calibrationRun.update.mockResolvedValue(calibrationRecord());
	db.calibrationRun.create.mockImplementation(async ({ data }: { data: CalibrationRunRecord }) => ({
		id: "run-new",
		deviceId: data.deviceId,
		feedProfileId: data.feedProfileId,
		durationMs: data.durationMs,
		measuredGrams: data.measuredGrams,
		gramsPerSecondAfter: data.gramsPerSecondAfter,
		accepted: data.accepted,
		createdById: data.createdById,
		createdAt: new Date("2026-12-15T10:00:00.000Z"),
	}));
	db.energyDevice.findFirst.mockResolvedValue({ id: "device-1" });
	db.energyDevice.findMany.mockResolvedValue([
		{ id: "device-1", label: "Feeder A" },
		{ id: "device-2", label: "Feeder B" },
	]);
	db.deviceStateEvent.create.mockResolvedValue({});
});

describe("listFeedTypeCalibrations", () => {
	it("is admin-only and fails closed before reading farm data", async () => {
		mocks.requireTenantAdmin.mockRejectedValue(new ActionDeniedError("wrong_role"));

		const result = await listFeedTypeCalibrations();

		expect(mocks.requireTenantAdmin).toHaveBeenCalledWith({ onDenied: "throw" });
		expect(result).toEqual({
			success: false,
			code: "wrong_role",
			error: "You do not have permission to make this change.",
		});
		expect(db.farm.findUnique).not.toHaveBeenCalled();
		expect(db.feedProfile.findMany).not.toHaveBeenCalled();
		expect(db.calibrationRun.findMany).not.toHaveBeenCalled();
	});

	it("returns the four feed types with calibrated, uncalibrated and missing profiles", async () => {
		db.feedProfile.findMany.mockResolvedValue([
			growerProfile,
			smassProfile,
			// Matched by classification only.
			profileRecord({ id: "profile-starter", name: "Starter feed", classification: "starter" }),
		]);
		db.calibrationRun.findMany.mockImplementation(
			async ({ where }: { where: { feedProfileId: string } }) => {
				if (where.feedProfileId === "profile-grower") {
					return [calibrationRecord({ feedProfileId: "profile-grower" })];
				}
				return [];
			},
		);
		db.calibrationRun.count.mockImplementation(
			async ({ where }: { where: { feedProfileId: string } }) =>
				where.feedProfileId === "profile-starter" ? 2 : 0,
		);

		const result = await listFeedTypeCalibrations();

		expect(mocks.requireTenantAdmin).toHaveBeenCalledWith({ onDenied: "throw" });
		expect(mocks.requirePermission).toHaveBeenCalledWith("view_dashboard");
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.devices).toEqual([
			{ id: "device-1", label: "Feeder A" },
			{ id: "device-2", label: "Feeder B" },
		]);
		expect(result.rows.map((row) => row.feedType)).toEqual([
			"SMASS",
			"Starter",
			"Finisher",
			"Grower",
		]);
		expect(result.rows.map((row) => row.status)).toEqual([
			"uncalibrated",
			"uncalibrated",
			"missing_profile",
			"calibrated",
		]);
		const [smass, starter, finisher, grower] = result.rows;
		expect(smass).toMatchObject({
			profile: expect.objectContaining({ id: "profile-smass" }),
			rateGPerSecond: null,
			deviceCount: 2,
		});
		expect(starter).toMatchObject({
			profile: expect.objectContaining({ id: "profile-starter" }),
			pendingCount: 2,
		});
		expect(finisher).toMatchObject({ profile: null, deviceCount: 2 });
		expect(grower).toMatchObject({
			profile: expect.objectContaining({ id: "profile-grower" }),
			status: "calibrated",
			rateGPerSecond: 25 / 3,
			testDurationMs: 3_000,
			testMeasuredGrams: 25,
			calibratedDeviceCount: 1,
			deviceCount: 2,
		});
	});
});

describe("saveFeedTypeCalibration", () => {
	const input = {
		feedType: "SMASS" as const,
		durationMs: 3_000,
		measuredGrams: 25,
		deviceId: "device-1",
	};

	it("is admin-only, then write-gated and permission-gated on manage_schedule", async () => {
		const order: string[] = [];
		mocks.requireTenantAdmin.mockImplementation(async () => {
			order.push("tenantAdmin");
		});
		mocks.requireWriteAccess.mockImplementation(async () => {
			order.push("writeAccess");
		});
		mocks.requirePermission.mockImplementation(async () => {
			order.push("permission");
		});

		const result = await saveFeedTypeCalibration(input);

		expect(result.success).toBe(true);
		expect(order).toEqual(["tenantAdmin", "writeAccess", "permission"]);
		expect(mocks.requireTenantAdmin).toHaveBeenCalledWith({ onDenied: "throw" });
		expect(mocks.requirePermission).toHaveBeenCalledWith("manage_schedule");
	});

	it("refuses a non-admin before any write or database read", async () => {
		mocks.requireTenantAdmin.mockRejectedValue(new ActionDeniedError("wrong_role"));

		const result = await saveFeedTypeCalibration(input);

		expect(result).toEqual({
			success: false,
			code: "wrong_role",
			error: "You do not have permission to make this change.",
		});
		expect(mocks.requireWriteAccess).not.toHaveBeenCalled();
		expect(db.$transaction).not.toHaveBeenCalled();
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
	});

	it("returns a forbidden denial when manage_schedule is missing", async () => {
		mocks.requirePermission.mockRejectedValue(new Error("Forbidden"));

		const result = await saveFeedTypeCalibration(input);

		expect(result).toEqual({
			success: false,
			code: "forbidden",
			error: "You do not have permission to do that.",
		});
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
	});

	it("rejects zero, negative and out-of-envelope tests without writing a run", async () => {
		const cases = [
			{ ...input, measuredGrams: 0 },
			{ ...input, measuredGrams: -5 },
			{ ...input, durationMs: 0 },
			{ ...input, durationMs: -3_000 },
			{ ...input, durationMs: 2_500, measuredGrams: 1 }, // 0.4 g/s, below 0.5
			{ ...input, durationMs: 1_000, measuredGrams: 200 }, // 200 g/s, above 50
		];
		for (const candidate of cases) {
			const result = await saveFeedTypeCalibration(candidate);
			expect(result.success, JSON.stringify(candidate)).toBe(false);
		}
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
		expect(db.deviceStateEvent.create).not.toHaveBeenCalled();
	});

	it("names the measured rate when rejecting an out-of-range test", async () => {
		const result = await saveFeedTypeCalibration({
			...input,
			durationMs: 2_500,
			measuredGrams: 1,
		});
		expect(result).toEqual({
			success: false,
			error: expect.stringContaining("0.4 g/s is outside the supported 0.5–50 g/s range"),
		});
	});

	it("refuses when the farm has no matching feed-type profile", async () => {
		db.feedProfile.findMany.mockResolvedValue([growerProfile]);

		const result = await saveFeedTypeCalibration(input);

		expect(result).toEqual({
			success: false,
			error: expect.stringContaining("No active SMASS feed profile"),
		});
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
	});

	it("refuses a feeder that is not on the caller's farm", async () => {
		db.energyDevice.findFirst.mockResolvedValue(null);

		const result = await saveFeedTypeCalibration(input);

		expect(result).toEqual({ success: false, error: "Feeder not found for this farm." });
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
	});

	it("appends one accepted run for the selected feed type only, leaving other calibrations intact", async () => {
		const result = await saveFeedTypeCalibration(input);

		expect(result).toMatchObject({
			success: true,
			feedType: "SMASS",
			rateGPerSecond: 25 / 3,
			calibration: expect.objectContaining({
				id: "run-new",
				feedProfileId: "profile-smass",
				deviceId: "device-1",
				durationMs: 3_000,
				measuredGrams: 25,
				accepted: true,
			}),
		});
		expect(db.calibrationRun.create).toHaveBeenCalledOnce();
		expect(db.calibrationRun.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				deviceId: "device-1",
				feedProfileId: "profile-smass",
				sessionId: expect.any(String),
				attempt: 1,
				kind: "RATE_TEST",
				durationMs: 3_000,
				measuredGrams: 25,
				gramsPerSecondBefore: 0,
				gramsPerSecondAfter: 25 / 3,
				errorPct: null,
				accepted: true,
				createdById: "user-1",
			}),
			select: expect.any(Object),
		});
		// Never updates an existing run, a profile, or the Grower calibration.
		expect(db.calibrationRun.update).not.toHaveBeenCalled();
		expect(db.feedProfile.update).not.toHaveBeenCalled();
		expect(db.energyDevice.findFirst).toHaveBeenCalledWith({
			where: { id: "device-1", pond: { ownerId: "owner-1" } },
			orderBy: { createdAt: "asc" },
			select: { id: true },
		});
	});

	it("records the feed type, test basis and previous rate in the audit event", async () => {
		db.calibrationRun.findFirst.mockResolvedValue({
			id: "run-prev",
			gramsPerSecondAfter: 5,
		});

		const result = await saveFeedTypeCalibration(input);

		expect(result).toMatchObject({
			success: true,
			calibration: expect.objectContaining({ id: "run-new" }),
		});
		expect(db.calibrationRun.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				gramsPerSecondBefore: 5,
				errorPct: 66.67,
			}),
			select: expect.any(Object),
		});
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				deviceId: "device-1",
				eventType: "feed_calibration_created",
				source: "user",
				actorId: "user-1",
				farmId: "farm-1",
				metadata: expect.objectContaining({
					calibrationRunId: "run-new",
					feedProfileId: "profile-smass",
					feedType: "SMASS",
					durationMs: 3_000,
					measuredGrams: 25,
					gramsPerSecond: 25 / 3,
					accepted: true,
					method: "admin_feed_type",
					previousCalibrationRunId: "run-prev",
					previousGramsPerSecond: 5,
				}),
			}),
		});
	});

	it("revalidates the schedule and admin calibration pages", async () => {
		await saveFeedTypeCalibration(input);

		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(dashboard)/dashboard/schedule",
			"page",
		);
		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(admin)/admin/settings/calibration",
			"page",
		);
	});
});
