import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, mocks } = vi.hoisted(() => {
	const db = {
		farm: { findUnique: vi.fn() },
		feedProfile: {
			findMany: vi.fn(),
			findFirst: vi.fn(),
			create: vi.fn(),
			update: vi.fn(),
			delete: vi.fn(),
		},
		calibrationRun: {
			findMany: vi.fn(),
			findFirst: vi.fn(),
			create: vi.fn(),
			update: vi.fn(),
			count: vi.fn(),
		},
		feedingSchedule: { count: vi.fn() },
		feedEvent: { count: vi.fn() },
		feedRequest: { count: vi.fn() },
		energyDevice: { findFirst: vi.fn() },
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
			getCurrentUser: vi.fn(),
			revalidatePath: vi.fn(),
		},
	};
});

vi.mock("@/lib/prisma", () => ({ default: db }));
vi.mock("@/lib/auth/permissions", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/auth/tenant-admin", () => ({ requireTenantAdmin: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({
	getCurrentPondOwnerId: mocks.getCurrentPondOwnerId,
	getCurrentUser: mocks.getCurrentUser,
	requireWriteAccess: mocks.requireWriteAccess,
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

import {
	approveCalibrationRun,
	archiveFeedProfile,
	createCalibrationRun,
	createFeedProfile,
	deleteFeedProfile,
	getLatestAcceptedCalibration,
	listCalibrationRuns,
	listFeedProfiles,
	restoreFeedProfile,
	updateFeedProfile,
} from "@/lib/actions/feed-profiles";
import type { CalibrationRunRecord, FeedProfileRecord } from "@/lib/feeding/profiles";

const CREATED = new Date("2026-12-15T08:00:00.000Z");
const ARCHIVED = new Date("2026-12-15T09:00:00.000Z");

function profileRecord(overrides: Partial<FeedProfileRecord> = {}): FeedProfileRecord {
	return {
		id: "profile-1",
		farmId: "farm-1",
		name: "Grower pellets",
		classification: "grower",
		minAvgWeightG: 100,
		maxAvgWeightG: 500,
		pelletSizeMm: 2.5,
		description: "For the current crop.",
		archivedAt: null,
		createdAt: CREATED,
		updatedAt: CREATED,
		...overrides,
	};
}

function calibrationRecord(overrides: Partial<CalibrationRunRecord> = {}): CalibrationRunRecord {
	return {
		id: "calibration-1",
		deviceId: "device-1",
		feedProfileId: "profile-1",
		durationMs: 3_000,
		measuredGrams: 25,
		gramsPerSecondAfter: 25 / 3,
		accepted: false,
		createdById: "user-1",
		createdAt: CREATED,
		...overrides,
	};
}

const profileInput = {
	name: "  Grower pellets  ",
	classification: "  grower  ",
	pelletSizeMm: 2.5,
	description: "  For the current crop.  ",
	deviceId: "device-1",
};

const calibrationInput = {
	deviceId: "device-1",
	feedProfileId: "profile-1",
	durationMs: 3_000,
	measuredGrams: 25,
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.requireWriteAccess.mockResolvedValue(undefined);
	mocks.requirePermission.mockResolvedValue(undefined);
	mocks.getCurrentPondOwnerId.mockResolvedValue("owner-1");
	db.farm.findUnique.mockResolvedValue({ id: "farm-1" });
	mocks.getCurrentUser.mockResolvedValue({ id: "user-1" });
	db.energyDevice.findFirst.mockResolvedValue({ id: "device-1" });
	db.feedProfile.findMany.mockResolvedValue([]);
	db.feedProfile.findFirst.mockResolvedValue(null);
	db.feedProfile.create.mockResolvedValue(profileRecord());
	db.feedProfile.update.mockResolvedValue(profileRecord({ archivedAt: ARCHIVED }));
	db.feedProfile.delete.mockResolvedValue({});
	db.calibrationRun.findMany.mockResolvedValue([]);
	db.calibrationRun.findFirst.mockResolvedValue(null);
	db.calibrationRun.create.mockResolvedValue(calibrationRecord());
	db.calibrationRun.update.mockResolvedValue(calibrationRecord({ accepted: true }));
	db.calibrationRun.count.mockResolvedValue(0);
	db.feedingSchedule.count.mockResolvedValue(0);
	db.feedEvent.count.mockResolvedValue(0);
	db.feedRequest.count.mockResolvedValue(0);
	db.deviceStateEvent.create.mockResolvedValue({});
});

describe("feed profile actions", () => {
	it("uses write access and the revocable schedule permission", async () => {
		await createFeedProfile(profileInput);
		expect(mocks.requireWriteAccess).toHaveBeenCalledOnce();
		expect(mocks.requirePermission).toHaveBeenCalledWith("manage_schedule");
	});

	it("stops before database access when write access is denied", async () => {
		mocks.requireWriteAccess.mockRejectedValue(new Error("read only"));
		await expect(createFeedProfile(profileInput)).rejects.toThrow("read only");
		expect(db.feedProfile.findFirst).not.toHaveBeenCalled();
		expect(db.$transaction).not.toHaveBeenCalled();
	});

	it("creates a farm-scoped profile and writes its audit event", async () => {
		const result = await createFeedProfile({
			...profileInput,
			farmId: "foreign-farm",
		} as Parameters<typeof createFeedProfile>[0]);

		expect(result).toEqual({
			success: true,
			profile: expect.objectContaining({ id: "profile-1" }),
		});
		expect(db.farm.findUnique).toHaveBeenCalledWith({
			where: { ownerId: "owner-1" },
			select: { id: true },
		});
		expect(db.feedProfile.create).toHaveBeenCalledWith({
			data: {
				farmId: "farm-1",
				name: "Grower pellets",
				classification: "grower",
				minAvgWeightG: null,
				maxAvgWeightG: null,
				pelletSizeMm: 2.5,
				description: "For the current crop.",
			},
			select: expect.any(Object),
		});
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				deviceId: "device-1",
				eventType: "feed_profile_created",
				actorId: "user-1",
				farmId: "farm-1",
				metadata: expect.objectContaining({ feedProfileId: "profile-1" }),
			}),
		});
	});

	it("rejects a duplicate name within the caller's farm", async () => {
		db.feedProfile.findFirst.mockResolvedValue({ id: "existing-profile" });
		const result = await createFeedProfile(profileInput);
		expect(result).toEqual({
			success: false,
			error: "A feed profile with this name already exists.",
		});
		expect(db.feedProfile.create).not.toHaveBeenCalled();
		expect(db.deviceStateEvent.create).not.toHaveBeenCalled();
	});

	it("rejects an audit device outside the caller's farm", async () => {
		db.energyDevice.findFirst.mockResolvedValue(null);
		const result = await createFeedProfile(profileInput);
		expect(result).toEqual({ success: false, error: "Feeder not found for this farm." });
		expect(db.energyDevice.findFirst).toHaveBeenCalledWith({
			where: { id: "device-1", pond: { ownerId: "owner-1" } },
			orderBy: { createdAt: "asc" },
			select: { id: true },
		});
		expect(db.feedProfile.create).not.toHaveBeenCalled();
	});

	it("fails closed when the session owner has no farm", async () => {
		db.farm.findUnique.mockResolvedValue(null);
		const result = await createFeedProfile(profileInput);
		expect(result).toEqual({ success: false, error: "Farm not found." });
		expect(db.energyDevice.findFirst).not.toHaveBeenCalled();
		expect(db.feedProfile.create).not.toHaveBeenCalled();
	});

	it("edits an active profile and records before/after audit values", async () => {
		db.feedProfile.findFirst.mockResolvedValueOnce(profileRecord()).mockResolvedValueOnce(null);
		db.feedProfile.update.mockResolvedValue(
			profileRecord({ name: "Finisher pellets", classification: "finisher" }),
		);
		const result = await updateFeedProfile("profile-1", {
			...profileInput,
			name: "Finisher pellets",
			classification: "finisher",
		});
		expect(result.success).toBe(true);
		expect(db.feedProfile.update).toHaveBeenCalledWith({
			where: { id: "profile-1" },
			data: {
				name: "Finisher pellets",
				classification: "finisher",
				minAvgWeightG: null,
				maxAvgWeightG: null,
				pelletSizeMm: 2.5,
				description: "For the current crop.",
			},
			select: expect.any(Object),
		});
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				eventType: "feed_profile_updated",
				metadata: {
					before: expect.objectContaining({ name: "Grower pellets" }),
					after: expect.objectContaining({ name: "Finisher pellets" }),
				},
			}),
		});
	});

	it("excludes another profile with the same name during edit", async () => {
		db.feedProfile.findFirst
			.mockResolvedValueOnce(profileRecord())
			.mockResolvedValueOnce({ id: "other-profile" });
		const result = await updateFeedProfile("profile-1", profileInput);
		expect(result.success).toBe(false);
		expect(db.feedProfile.findFirst).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				where: { farmId: "farm-1", name: "Grower pellets", id: { not: "profile-1" } },
			}),
		);
		expect(db.feedProfile.update).not.toHaveBeenCalled();
	});

	it("does not edit an archived profile", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord({ archivedAt: ARCHIVED }));
		const result = await updateFeedProfile("profile-1", profileInput);
		expect(result).toEqual({
			success: false,
			error: "Archived feed profiles cannot be edited.",
		});
		expect(db.feedProfile.update).not.toHaveBeenCalled();
	});

	it("archives with a server timestamp and never deletes history", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord());
		const result = await archiveFeedProfile("profile-1", "device-1");
		expect(result).toEqual({
			success: true,
			profile: expect.objectContaining({ archivedAt: ARCHIVED.toISOString() }),
		});
		expect(db.feedProfile.update).toHaveBeenCalledWith({
			where: { id: "profile-1" },
			data: { archivedAt: expect.any(Date) },
			select: expect.any(Object),
		});
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({ eventType: "feed_profile_archived" }),
		});
	});

	it("treats repeat archive as an idempotent read", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord({ archivedAt: ARCHIVED }));
		const result = await archiveFeedProfile("profile-1", "device-1");
		expect(result.success).toBe(true);
		expect(db.feedProfile.update).not.toHaveBeenCalled();
		expect(db.deviceStateEvent.create).not.toHaveBeenCalled();
	});

	it("hides archived profiles by default and includes them only on request", async () => {
		await listFeedProfiles();
		await listFeedProfiles({ includeArchived: true });
		expect(db.feedProfile.findMany).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ where: { farmId: "farm-1", archivedAt: null } }),
		);
		expect(db.feedProfile.findMany).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ where: { farmId: "farm-1" } }),
		);
	});
});

describe("feed-specific calibration actions", () => {
	it("validates measurements before reading a device or profile", async () => {
		const result = await createCalibrationRun({ ...calibrationInput, durationMs: 0 });
		expect(result.success).toBe(false);
		expect(db.energyDevice.findFirst).not.toHaveBeenCalled();
		expect(db.feedProfile.findFirst).not.toHaveBeenCalled();
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
	});

	it("appends an unaccepted measured rate with actor and audit metadata", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord());
		const result = await createCalibrationRun({ ...calibrationInput, accepted: true } as Parameters<
			typeof createCalibrationRun
		>[0]);

		expect(result).toEqual({
			success: true,
			calibration: expect.objectContaining({ accepted: false, gramsPerSecond: 25 / 3 }),
		});
		expect(db.calibrationRun.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				deviceId: "device-1",
				feedProfileId: "profile-1",
				durationMs: 3_000,
				measuredGrams: 25,
				gramsPerSecondBefore: 0,
				gramsPerSecondAfter: 25 / 3,
				accepted: false,
				createdById: "user-1",
			}),
			select: expect.any(Object),
		});
		const data = db.calibrationRun.create.mock.calls[0][0].data;
		expect(data).not.toHaveProperty("farmId");
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				eventType: "feed_calibration_created",
				metadata: expect.objectContaining({
					feedProfileId: "profile-1",
					gramsPerSecond: 25 / 3,
					accepted: false,
				}),
			}),
		});
	});

	it("uses an earlier accepted rate only as the before value", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord());
		db.calibrationRun.findFirst.mockResolvedValue({ id: "accepted-old", gramsPerSecondAfter: 4 });
		await createCalibrationRun(calibrationInput);
		expect(db.calibrationRun.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				gramsPerSecondBefore: 4,
				gramsPerSecondAfter: 25 / 3,
				accepted: false,
			}),
			select: expect.any(Object),
		});
	});

	it("refuses calibration for an archived profile", async () => {
		db.feedProfile.findFirst.mockResolvedValue(null);
		const result = await createCalibrationRun(calibrationInput);
		expect(result).toEqual({
			success: false,
			error: "An active feed profile is required for calibration.",
		});
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
	});

	it("scopes history to the owned feed profile and device pond", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord());
		db.calibrationRun.findMany.mockResolvedValue([calibrationRecord()]);
		const result = await listCalibrationRuns({ feedProfileId: "profile-1" });
		expect(result.success).toBe(true);
		expect(db.calibrationRun.findMany).toHaveBeenCalledWith({
			where: {
				feedProfileId: "profile-1",
				feedProfile: { farmId: "farm-1" },
				device: { pond: { ownerId: "owner-1" } },
			},
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			select: expect.any(Object),
		});
	});

	it("approves only the selected row's accepted flag and audits approval", async () => {
		db.calibrationRun.findFirst.mockResolvedValue(calibrationRecord());
		const result = await approveCalibrationRun("calibration-1");
		expect(result).toEqual({
			success: true,
			calibration: expect.objectContaining({ id: "calibration-1", accepted: true }),
		});
		expect(db.calibrationRun.update).toHaveBeenCalledTimes(1);
		expect(db.calibrationRun.update).toHaveBeenCalledWith({
			where: { id: "calibration-1" },
			data: { accepted: true },
			select: expect.any(Object),
		});
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				eventType: "feed_calibration_approved",
				metadata: expect.objectContaining({
					calibrationRunId: "calibration-1",
					approvedById: "user-1",
				}),
			}),
		});
	});

	it("does not rewrite an already accepted record", async () => {
		db.calibrationRun.findFirst.mockResolvedValue(calibrationRecord({ accepted: true }));
		const result = await approveCalibrationRun("calibration-1");
		expect(result.success).toBe(true);
		expect(db.calibrationRun.update).not.toHaveBeenCalled();
		expect(db.deviceStateEvent.create).not.toHaveBeenCalled();
	});

	it("returns an explicit error when no accepted calibration exists", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord());
		db.calibrationRun.findFirst.mockResolvedValue(null);
		const result = await getLatestAcceptedCalibration({
			feedProfileId: "profile-1",
			deviceId: "device-1",
		});
		expect(result).toEqual({
			success: false,
			error: "No accepted calibration exists for this feed profile and feeder.",
		});
		expect(result).not.toHaveProperty("calibration");
	});

	it("does not substitute a rate when the accepted record has none", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord());
		db.calibrationRun.findFirst.mockResolvedValue(
			calibrationRecord({ accepted: true, gramsPerSecondAfter: null }),
		);
		const result = await getLatestAcceptedCalibration({
			feedProfileId: "profile-1",
			deviceId: "device-1",
		});
		expect(result).toEqual({
			success: false,
			error: "The latest accepted calibration has no valid measured rate.",
		});
	});

	it("selects the newest accepted record for the exact profile/device pair", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord());
		db.calibrationRun.findFirst.mockResolvedValue(
			calibrationRecord({ id: "accepted-new", accepted: true }),
		);
		const result = await getLatestAcceptedCalibration({
			feedProfileId: "profile-1",
			deviceId: "device-1",
		});
		expect(result).toEqual({
			success: true,
			calibration: expect.objectContaining({ id: "accepted-new", gramsPerSecond: 25 / 3 }),
		});
		expect(db.calibrationRun.findFirst).toHaveBeenCalledWith({
			where: {
				feedProfileId: "profile-1",
				deviceId: "device-1",
				accepted: true,
				feedProfile: { farmId: "farm-1" },
				device: { pond: { ownerId: "owner-1" } },
			},
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			select: expect.any(Object),
		});
	});
});

describe("feed type delete and restore", () => {
	it("restores an archived profile and records the audit event", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord({ archivedAt: ARCHIVED }));
		db.feedProfile.update.mockResolvedValue(profileRecord({ archivedAt: null }));

		const result = await restoreFeedProfile("profile-1", "device-1");

		expect(result.success).toBe(true);
		expect(db.feedProfile.update).toHaveBeenCalledWith({
			where: { id: "profile-1" },
			data: { archivedAt: null },
			select: expect.any(Object),
		});
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({ eventType: "feed_profile_restored" }),
		});
	});

	it("hard-deletes an unused type and audits it", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord());

		const result = await deleteFeedProfile("profile-1", "device-1");

		expect(result).toEqual({
			success: true,
			deleted: true,
			archived: false,
			profile: null,
		});
		expect(db.feedProfile.delete).toHaveBeenCalledWith({ where: { id: "profile-1" } });
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({ eventType: "feed_profile_deleted" }),
		});
	});

	it("archives instead of deleting a type with history", async () => {
		db.feedProfile.findFirst.mockResolvedValue(profileRecord());
		db.calibrationRun.count.mockResolvedValue(2);
		db.feedProfile.update.mockResolvedValue(profileRecord({ archivedAt: ARCHIVED }));

		const result = await deleteFeedProfile("profile-1", "device-1");

		expect(result).toMatchObject({ success: true, deleted: false, archived: true });
		expect(db.feedProfile.delete).not.toHaveBeenCalled();
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				eventType: "feed_profile_archived",
				metadata: expect.objectContaining({ reason: "delete_requested_with_history" }),
			}),
		});
	});
});
