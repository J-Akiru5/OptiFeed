import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, mocks } = vi.hoisted(() => ({
	db: {
		energyDevice: { findFirst: vi.fn() },
		feedProfile: { findFirst: vi.fn() },
		deviceStateEvent: { findFirst: vi.fn(), create: vi.fn() },
		feedRequest: { findFirst: vi.fn(), updateMany: vi.fn() },
	},
	mocks: {
		requireWriteAccess: vi.fn(),
		requirePermission: vi.fn(),
		getCurrentPondOwnerId: vi.fn(),
		getFeedingLimits: vi.fn(),
		getFirmwareGates: vi.fn(),
		createManualFeedRequest: vi.fn(),
		revalidatePath: vi.fn(),
	},
}));

vi.mock("@/lib/prisma", () => ({ default: db }));
vi.mock("@/lib/auth/permissions", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/auth/session", () => ({
	getCurrentPondOwnerId: mocks.getCurrentPondOwnerId,
	requireWriteAccess: mocks.requireWriteAccess,
}));
vi.mock("@/lib/settings/feeding-caps", () => ({
	getFeedingLimits: mocks.getFeedingLimits,
}));
vi.mock("@/lib/settings/firmware-gates", () => ({
	getFirmwareGates: mocks.getFirmwareGates,
}));
vi.mock("@/lib/feed/commands", () => ({
	createManualFeedRequest: mocks.createManualFeedRequest,
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

import {
	cancelPendingFeedRequest,
	dispenseAllFeed,
	getDispenseAllPreview,
	getFeedRequestState,
	setFeedSelectionMode,
	setManualFeedProfile,
} from "@/lib/actions/feed-selection";

const DEVICE = {
	id: "dev-1",
	dailyCapG: null,
	hopperCapacityG: 10_000,
	gramsPerSecond: 10,
	feedLevelPercent: 50,
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.requireWriteAccess.mockResolvedValue(undefined);
	mocks.requirePermission.mockResolvedValue(undefined);
	mocks.getCurrentPondOwnerId.mockResolvedValue("farm-1");
	mocks.getFeedingLimits.mockResolvedValue({ maxDispenseMs: 300_000, dailyCapFactor: 1 });
	mocks.getFirmwareGates.mockResolvedValue({});
	db.energyDevice.findFirst.mockResolvedValue(DEVICE);
	db.deviceStateEvent.findFirst.mockResolvedValue(null);
	db.deviceStateEvent.create.mockResolvedValue({});
	db.feedProfile.findFirst.mockResolvedValue({ id: "profile-1" });
	mocks.createManualFeedRequest.mockResolvedValue({
		ok: true,
		requestId: "req-1",
		alreadyPending: false,
	});
});

describe("dispenseAllFeed", () => {
	it("queues the computed hopper amount through the manual feed command, capped by the relay window", async () => {
		const result = await dispenseAllFeed("dev-1");

		expect(result).toEqual({
			success: true,
			requestId: "req-1",
			grams: 3_000,
			alreadyPending: false,
		});
		expect(mocks.requirePermission).toHaveBeenCalledWith("control_feeder");
		expect(mocks.createManualFeedRequest).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				deviceId: "dev-1",
				grams: 3_000,
				farmId: "farm-1",
				actorId: "farm-1",
				triggerSource: "dispense_all",
			}),
		);
	});

	it("refuses an empty hopper before queueing anything", async () => {
		db.energyDevice.findFirst.mockResolvedValueOnce({ ...DEVICE, feedLevelPercent: 0 });
		const result = await dispenseAllFeed("dev-1");
		expect(result.success).toBe(false);
		expect(result.error).toMatch(/hopper is empty/i);
		expect(mocks.createManualFeedRequest).not.toHaveBeenCalled();
	});

	it("refuses a device outside the caller's farm", async () => {
		db.energyDevice.findFirst.mockResolvedValueOnce(null);
		const result = await dispenseAllFeed("other-device");
		expect(result.success).toBe(false);
		expect(mocks.createManualFeedRequest).not.toHaveBeenCalled();
	});

	it("honours a per-device relay override instead of the platform ceiling", async () => {
		db.energyDevice.findFirst.mockResolvedValueOnce({
			...DEVICE,
			hopperCapacityG: 20_000,
			maxDispenseMs: 600_000,
		});
		mocks.getFeedingLimits.mockResolvedValueOnce({
			maxDispenseMs: 3_600_000,
			dailyCapFactor: 1,
		});

		const result = await dispenseAllFeed("dev-1");

		// 10 g/s x 600 s = 6,000 g, above the 300,000 ms default but inside
		// the device override. The platform ceiling itself is 1 hour here.
		expect(result).toMatchObject({ success: true, grams: 5_000 });
		expect(mocks.createManualFeedRequest).toHaveBeenCalledWith(
			db,
			expect.objectContaining({ grams: 5_000 }),
		);
	});

	it("surfaces the command path's refusal (offline, safe mode)", async () => {
		mocks.createManualFeedRequest.mockResolvedValueOnce({
			ok: false,
			code: "offline",
			error: "Device is offline ΓÇö feed request rejected.",
		});
		const result = await dispenseAllFeed("dev-1");
		expect(result).toEqual({
			success: false,
			error: "Device is offline ΓÇö feed request rejected.",
		});
		expect(mocks.revalidatePath).not.toHaveBeenCalled();
	});

	it("does not drop authorization failures", async () => {
		mocks.requirePermission.mockRejectedValueOnce(new Error("Forbidden"));
		await expect(dispenseAllFeed("dev-1")).rejects.toThrow("Forbidden");
	});
});

describe("getDispenseAllPreview", () => {
	it("previews the same grams the action would queue", async () => {
		db.energyDevice.findFirst.mockResolvedValueOnce({ ...DEVICE, feedLevelPercent: 25 });
		const preview = await getDispenseAllPreview("dev-1");
		expect(preview).toMatchObject({ success: true, grams: 2_500, hopperEmpty: false });
	});

	it("flags an empty hopper", async () => {
		db.energyDevice.findFirst.mockResolvedValueOnce({ ...DEVICE, feedLevelPercent: 0 });
		const preview = await getDispenseAllPreview("dev-1");
		expect(preview).toMatchObject({ success: true, hopperEmpty: true, empty: true });
		expect(preview.grams).toBeUndefined();
	});
});

describe("setFeedSelectionMode", () => {
	it("records the mode and preserves the previous manual pick", async () => {
		db.deviceStateEvent.findFirst.mockResolvedValueOnce({
			metadata: { mode: "manual", feedProfileId: "profile-7" },
		});
		const result = await setFeedSelectionMode("dev-1", "automatic");
		expect(result).toEqual({ success: true, mode: "automatic" });
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				deviceId: "dev-1",
				eventType: "feed_mode_changed",
				metadata: { mode: "automatic", feedProfileId: "profile-7" },
			}),
		});
		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(dashboard)/dashboard/settings/hardware",
			"page",
		);
		expect(mocks.revalidatePath).toHaveBeenCalledWith("/[locale]/(dashboard)/dashboard", "page");
		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(dashboard)/dashboard/schedule",
			"page",
		);
		expect(mocks.requirePermission).toHaveBeenCalledWith("manage_schedule");
	});

	it("rejects an unknown mode", async () => {
		const result = await setFeedSelectionMode("dev-1", "turbo" as never);
		expect(result.success).toBe(false);
		expect(db.deviceStateEvent.create).not.toHaveBeenCalled();
	});

	it("rejects a device outside the caller's farm", async () => {
		db.energyDevice.findFirst.mockResolvedValueOnce(null);
		const result = await setFeedSelectionMode("dev-x", "manual");
		expect(result.success).toBe(false);
		expect(db.deviceStateEvent.create).not.toHaveBeenCalled();
	});
});

describe("setManualFeedProfile", () => {
	it("switches to manual mode with the chosen profile", async () => {
		const result = await setManualFeedProfile("dev-1", "profile-1");
		expect(result).toEqual({ success: true });
		expect(db.feedProfile.findFirst).toHaveBeenCalledWith({
			where: {
				id: "profile-1",
				archivedAt: null,
				farm: { ownerId: "farm-1" },
			},
			select: { id: true },
		});
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				eventType: "feed_mode_changed",
				metadata: { mode: "manual", feedProfileId: "profile-1" },
			}),
		});
	});

	it("refuses a profile from another farm or an archived one", async () => {
		db.feedProfile.findFirst.mockResolvedValueOnce(null);
		const result = await setManualFeedProfile("dev-1", "foreign-profile");
		expect(result.success).toBe(false);
		expect(db.deviceStateEvent.create).not.toHaveBeenCalled();
	});
});

describe("cancelPendingFeedRequest", () => {
	it("expires a still-pending request with a compare-and-set", async () => {
		db.feedRequest.findFirst.mockResolvedValueOnce({ id: "req-1", status: "pending" });
		db.feedRequest.updateMany.mockResolvedValueOnce({ count: 1 });
		const result = await cancelPendingFeedRequest("req-1");
		expect(result).toEqual({ success: true });
		expect(db.feedRequest.updateMany).toHaveBeenCalledWith({
			where: { id: "req-1", status: "pending" },
			data: { status: "expired" },
		});
	});

	it("refuses once the feeder has claimed the request", async () => {
		db.feedRequest.findFirst.mockResolvedValueOnce({ id: "req-1", status: "dispatched" });
		const result = await cancelPendingFeedRequest("req-1");
		expect(result.success).toBe(false);
		expect(db.feedRequest.updateMany).not.toHaveBeenCalled();
	});

	it("reports a lost race as not cancelled", async () => {
		db.feedRequest.findFirst.mockResolvedValueOnce({ id: "req-1", status: "pending" });
		db.feedRequest.updateMany.mockResolvedValueOnce({ count: 0 });
		const result = await cancelPendingFeedRequest("req-1");
		expect(result.success).toBe(false);
	});
});

describe("getFeedRequestState", () => {
	it.each([
		["pending", "pending"],
		["dispatched", "dispatched"],
		["completed", "completed"],
		["expired", "stopped"],
		["refused", "refused"],
	])("maps %s ΓåÆ %s", async (status, expected) => {
		db.feedRequest.findFirst.mockResolvedValueOnce({ id: "req-1", status, grams: 100 });
		const result = await getFeedRequestState("req-1");
		expect(result).toMatchObject({ success: true, state: expected, status });
	});

	it("returns not found for another farm's request", async () => {
		db.feedRequest.findFirst.mockResolvedValueOnce(null);
		const result = await getFeedRequestState("req-x");
		expect(result.success).toBe(false);
	});
});
