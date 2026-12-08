import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	requireWriteAccess: vi.fn(),
	requirePermission: vi.fn(),
	getCurrentPondOwnerId: vi.fn(),
	deviceFindFirst: vi.fn(),
	eventFindFirst: vi.fn(),
	eventCreate: vi.fn(),
}));

vi.mock("@/lib/auth/permissions", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/auth/session", () => ({
	getCurrentPondOwnerId: mocks.getCurrentPondOwnerId,
	requireWriteAccess: mocks.requireWriteAccess,
}));
vi.mock("@/lib/prisma", () => ({
	default: {
		energyDevice: { findFirst: mocks.deviceFindFirst },
		deviceStateEvent: { findFirst: mocks.eventFindFirst, create: mocks.eventCreate },
	},
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { getDeviceSyncStatus, requestDeviceSync } from "@/lib/actions/energy";

describe("device sync action", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.requireWriteAccess.mockResolvedValue(undefined);
		mocks.requirePermission.mockResolvedValue(undefined);
		mocks.getCurrentPondOwnerId.mockResolvedValue("farm-1");
		mocks.deviceFindFirst.mockResolvedValue({ id: "device-1", approvalStatus: "APPROVED" });
		mocks.eventFindFirst.mockResolvedValue(null);
		mocks.eventCreate.mockResolvedValue({ id: "sync-cuid-1234567890" });
	});

	it("requires feeder-control permission and queues a tenant-scoped sync marker", async () => {
		const result = await requestDeviceSync("device-1");

		expect(mocks.requirePermission).toHaveBeenCalledWith("control_feeder");
		expect(mocks.deviceFindFirst).toHaveBeenCalledWith({
			where: { id: "device-1", pond: { ownerId: "farm-1" } },
			select: { id: true, approvalStatus: true },
		});
		expect(mocks.eventCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					deviceId: "device-1",
					eventType: "sync_requested",
					source: "user",
					actorId: "farm-1",
					metadata: expect.objectContaining({ protocol: "poll-heartbeat-v1" }),
				}),
			}),
		);
		expect(result).toEqual({ success: true, requestId: "sync-cuid-1234567890" });
	});

	it("coalesces repeated clicks into one unacknowledged request", async () => {
		mocks.eventFindFirst.mockResolvedValue({
			id: "sync-existing-1234567890",
			createdAt: new Date(),
			metadata: { requestedAt: new Date().toISOString() },
		});

		await expect(requestDeviceSync("device-1")).resolves.toEqual({
			success: true,
			requestId: "sync-existing-1234567890",
		});
		expect(mocks.eventCreate).not.toHaveBeenCalled();
	});

	it("refuses an unowned or missing device", async () => {
		mocks.deviceFindFirst.mockResolvedValue(null);

		await expect(requestDeviceSync("foreign-device")).resolves.toMatchObject({
			success: false,
		});
		expect(mocks.eventCreate).not.toHaveBeenCalled();
	});

	it("does not queue a sync for an unapproved feeder", async () => {
		mocks.deviceFindFirst.mockResolvedValue({ id: "device-1", approvalStatus: "PENDING" });

		await expect(requestDeviceSync("device-1")).resolves.toMatchObject({
			success: false,
			error: "Device is not approved",
		});
		expect(mocks.eventCreate).not.toHaveBeenCalled();
	});

	it("reports an exact device acknowledgement", async () => {
		mocks.eventFindFirst.mockResolvedValue({
			createdAt: new Date(),
			metadata: { acknowledgedAt: "2026-12-08T10:00:05.000Z" },
		});

		await expect(getDeviceSyncStatus("device-1", "sync-1")).resolves.toMatchObject({
			success: true,
			state: "synced",
			acknowledgedAt: "2026-12-08T10:00:05.000Z",
		});
	});

	it("distinguishes a waiting request from one that expired without a heartbeat", async () => {
		mocks.eventFindFirst.mockResolvedValueOnce({
			createdAt: new Date(),
			metadata: { requestedAt: new Date().toISOString() },
		});
		await expect(getDeviceSyncStatus("device-1", "sync-1")).resolves.toMatchObject({
			success: true,
			state: "waiting",
		});

		mocks.eventFindFirst.mockResolvedValueOnce({
			createdAt: new Date(Date.now() - 31_000),
			metadata: { requestedAt: new Date(Date.now() - 31_000).toISOString() },
		});
		await expect(getDeviceSyncStatus("device-1", "sync-2")).resolves.toMatchObject({
			success: true,
			state: "expired",
		});
	});
});
