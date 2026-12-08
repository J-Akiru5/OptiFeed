import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The supervised safe-mode dose is the only dashboard path that may queue a
 * feed while the unit is latched. These tests pin every guard: the permission,
 * the tenant scope, the approval status, safe-mode-only, the hard gram cap, the
 * required reason and the audit row. The action must never clear the latch.
 */

const mocks = vi.hoisted(() => ({
	requireWriteAccess: vi.fn(),
	requirePermission: vi.fn(),
	getCurrentPondOwnerId: vi.fn(),
	createManualFeedRequest: vi.fn(),
	getDeviceRecoverySafe: vi.fn(),
	deviceFindFirst: vi.fn(),
	deviceUpdate: vi.fn(),
	eventCreate: vi.fn(),
	transaction: vi.fn(),
	revalidatePath: vi.fn(),
}));

vi.mock("@/lib/auth/session", () => ({
	requireWriteAccess: mocks.requireWriteAccess,
	getCurrentPondOwnerId: mocks.getCurrentPondOwnerId,
}));

vi.mock("@/lib/auth/permissions", () => ({
	requirePermission: mocks.requirePermission,
}));

vi.mock("@/lib/device-recovery", () => ({
	getDeviceRecoverySafe: mocks.getDeviceRecoverySafe,
}));

vi.mock("@/lib/feed/commands", () => ({
	createManualFeedRequest: mocks.createManualFeedRequest,
}));

vi.mock("next/cache", () => ({
	revalidatePath: mocks.revalidatePath,
}));

vi.mock("@/lib/prisma", () => ({
	default: {
		energyDevice: {
			findFirst: mocks.deviceFindFirst,
			update: mocks.deviceUpdate,
		},
		deviceStateEvent: { create: mocks.eventCreate },
		$transaction: mocks.transaction,
	},
}));

import { requestSupervisedFeed } from "@/lib/actions/device-safety";

const REASON = "Operator checking the auger after a panic reboot";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.requireWriteAccess.mockResolvedValue(undefined);
	mocks.requirePermission.mockResolvedValue(undefined);
	mocks.getCurrentPondOwnerId.mockResolvedValue("farm-1");
	mocks.deviceFindFirst.mockResolvedValue({ id: "dev-1", approvalStatus: "APPROVED" });
	mocks.getDeviceRecoverySafe.mockResolvedValue({ state: "SAFE_MODE" });
	mocks.createManualFeedRequest.mockResolvedValue({
		ok: true,
		requestId: "req-1",
		alreadyPending: false,
	});
	mocks.eventCreate.mockResolvedValue({});
	mocks.transaction.mockImplementation(
		async (callback: (tx: { deviceStateEvent: { create: typeof mocks.eventCreate } }) => unknown) =>
			callback({ deviceStateEvent: { create: mocks.eventCreate } }),
	);
});

describe("requestSupervisedFeed guards", () => {
	it("requires the control_feeder permission", async () => {
		mocks.requirePermission.mockRejectedValueOnce(new Error("Forbidden"));

		await expect(requestSupervisedFeed("dev-1", 50, REASON)).rejects.toThrow("Forbidden");
		expect(mocks.createManualFeedRequest).not.toHaveBeenCalled();
	});

	it("scopes the device to the caller's own pond", async () => {
		mocks.deviceFindFirst.mockResolvedValueOnce(null);

		const result = await requestSupervisedFeed("dev-other", 50, REASON);

		expect(result).toMatchObject({ success: false });
		expect(mocks.deviceFindFirst).toHaveBeenCalledWith({
			where: { id: "dev-other", pond: { ownerId: "farm-1" } },
			select: { id: true, approvalStatus: true },
		});
		expect(mocks.createManualFeedRequest).not.toHaveBeenCalled();
	});

	it("refuses a device that is not approved", async () => {
		mocks.deviceFindFirst.mockResolvedValueOnce({ id: "dev-1", approvalStatus: "PENDING" });

		const result = await requestSupervisedFeed("dev-1", 50, REASON);

		expect(result.error).toContain("not approved");
		expect(mocks.createManualFeedRequest).not.toHaveBeenCalled();
	});

	it("refuses unless the server recovery plan says SAFE_MODE", async () => {
		mocks.getDeviceRecoverySafe.mockResolvedValueOnce({ state: "HEALTHY" });

		const result = await requestSupervisedFeed("dev-1", 50, REASON);

		expect(result.error).toContain("Safe mode is not active");
		expect(mocks.createManualFeedRequest).not.toHaveBeenCalled();
	});

	it("requires an auditable reason of at least 10 characters", async () => {
		const result = await requestSupervisedFeed("dev-1", 50, "too short");

		expect(result.error).toContain("at least 10 characters");
		expect(mocks.getDeviceRecoverySafe).not.toHaveBeenCalled();
		expect(mocks.createManualFeedRequest).not.toHaveBeenCalled();
	});

	it("clamps the dose to the 100 g hard cap", async () => {
		const result = await requestSupervisedFeed("dev-1", 500, REASON);

		expect(result).toMatchObject({ success: true, grams: 100 });
		expect(mocks.createManualFeedRequest).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				grams: 100,
				allowSafeMode: true,
				triggerSource: "safe_mode_override",
			}),
		);
	});

	it("clamps a sub-gram request up to the 1 g floor", async () => {
		await requestSupervisedFeed("dev-1", 0.2, REASON);

		expect(mocks.createManualFeedRequest).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ grams: 1 }),
		);
	});

	it("rejects a non-numeric dose instead of trusting the form", async () => {
		const result = await requestSupervisedFeed("dev-1", Number.NaN, REASON);

		expect(result.success).toBe(false);
		expect(mocks.createManualFeedRequest).not.toHaveBeenCalled();
	});
});

describe("requestSupervisedFeed audit trail", () => {
	it("writes safe_mode_override_requested with the request id, grams and reason", async () => {
		const result = await requestSupervisedFeed("dev-1", 50, `  ${REASON}  `);

		expect(result).toMatchObject({ success: true, requestId: "req-1", grams: 50 });
		expect(mocks.eventCreate).toHaveBeenCalledTimes(1);
		expect(mocks.eventCreate).toHaveBeenCalledWith({
			data: expect.objectContaining({
				deviceId: "dev-1",
				eventType: "safe_mode_override_requested",
				source: "user",
				actorId: "farm-1",
				metadata: expect.objectContaining({
					feedRequestId: "req-1",
					grams: 50,
					reason: REASON,
					requestedBy: "farm-1",
					at: expect.any(String),
				}),
			}),
		});
	});

	it("keeps the request and its marker in one transaction", async () => {
		mocks.createManualFeedRequest.mockResolvedValueOnce({
			ok: true,
			requestId: "req-1",
			alreadyPending: false,
		});

		await requestSupervisedFeed("dev-1", 50, REASON);

		expect(mocks.transaction).toHaveBeenCalledTimes(1);
		expect(mocks.createManualFeedRequest).toHaveBeenCalledWith(
			expect.objectContaining({ deviceStateEvent: expect.anything() }),
			expect.anything(),
		);
	});

	it("does not write a marker when a feed is already pending", async () => {
		mocks.createManualFeedRequest.mockResolvedValueOnce({
			ok: true,
			requestId: "req-existing",
			alreadyPending: true,
		});

		const result = await requestSupervisedFeed("dev-1", 50, REASON);

		expect(result.success).toBe(false);
		expect(mocks.eventCreate).not.toHaveBeenCalled();
	});

	it("surfaces a command refusal without an audit marker", async () => {
		mocks.createManualFeedRequest.mockResolvedValueOnce({
			ok: false,
			code: "daily_cap",
			error: "Daily ceiling reached",
		});

		const result = await requestSupervisedFeed("dev-1", 50, REASON);

		expect(result).toEqual({ success: false, error: "Daily ceiling reached" });
		expect(mocks.eventCreate).not.toHaveBeenCalled();
	});

	it("never clears safe mode or updates the device", async () => {
		await requestSupervisedFeed("dev-1", 50, REASON);

		// No write path in this action touches the latch, the reset history or
		// the device row itself. The only rows are the feed request and its
		// override marker.
		expect(mocks.deviceUpdate).not.toHaveBeenCalled();
		const createdTypes = mocks.eventCreate.mock.calls.map(
			([args]) => (args as { data?: { eventType?: string } }).data?.eventType,
		);
		expect(createdTypes).toEqual(["safe_mode_override_requested"]);
	});
});
