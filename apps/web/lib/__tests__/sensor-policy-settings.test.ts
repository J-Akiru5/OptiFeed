import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Expected-sensor policy (owner requirement).
 *
 * A missing DS18B20 water-temperature probe or HC-SR04 hopper sensor is a FAULT
 * unless the dashboard marks it as intentionally unplugged. These checks pin
 * the three things that make the new control safe:
 *  - only `control_feeder` may change it, and only for the caller's own device;
 *  - a non-boolean payload is refused before any read or write;
 *  - the update and its audit row (with the previous values) commit together,
 *    and both the hardware page and the dashboard layout are revalidated.
 */

const { db, mocks } = vi.hoisted(() => {
	const db = {
		energyDevice: { findFirst: vi.fn(), update: vi.fn() },
		deviceStateEvent: { create: vi.fn(), findFirst: vi.fn() },
		feedEvent: { findFirst: vi.fn() },
		$transaction: vi.fn(async (operations: Promise<unknown>[]) => Promise.all(operations)),
	};
	return {
		db,
		mocks: {
			requirePermission: vi.fn(),
			revalidatePath: vi.fn(),
		},
	};
});

vi.mock("@/lib/prisma", () => ({ default: db }));
vi.mock("@/lib/auth/session", () => ({
	getCurrentPondOwnerId: vi.fn(async () => "farm-1"),
}));
vi.mock("@/lib/auth/permissions", () => ({
	requirePermission: mocks.requirePermission,
}));
vi.mock("@/lib/actions/schedule", () => ({ updateScheduleCommand: vi.fn() }));
vi.mock("@/lib/feed-grams", () => ({ syncDeviceGramsForPond: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

import { updateDeviceSensorPolicy } from "@/lib/actions/settings";
import { SENSOR_POLICY_CHANGED_EVENT } from "@/lib/settings/sensor-policy";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.requirePermission.mockResolvedValue(undefined);
	db.energyDevice.findFirst.mockResolvedValue({
		id: "device-1",
		waterTempExpected: true,
		hopperExpected: true,
	});
	db.energyDevice.update.mockResolvedValue({});
	db.deviceStateEvent.create.mockResolvedValue({});
});

describe("updateDeviceSensorPolicy", () => {
	it("requires control_feeder and writes nothing without it", async () => {
		mocks.requirePermission.mockRejectedValue(new Error("Forbidden"));

		const result = await updateDeviceSensorPolicy("device-1", {
			waterTempExpected: false,
			hopperExpected: false,
		});

		expect(mocks.requirePermission).toHaveBeenCalledWith("control_feeder");
		expect(result).toEqual({
			success: false,
			error: "You do not have permission to do that.",
			code: "forbidden",
		});
		expect(db.energyDevice.findFirst).not.toHaveBeenCalled();
		expect(db.$transaction).not.toHaveBeenCalled();
	});

	it("refuses a non-boolean policy before reading the device", async () => {
		const result = await updateDeviceSensorPolicy("device-1", {
			waterTempExpected: "no" as unknown as boolean,
			hopperExpected: true,
		});

		expect(result.success).toBe(false);
		expect(result.error).toContain("waterTempExpected");
		expect(db.energyDevice.findFirst).not.toHaveBeenCalled();
		expect(db.$transaction).not.toHaveBeenCalled();
	});

	it("refuses a device outside the caller's farm", async () => {
		db.energyDevice.findFirst.mockResolvedValue(null);

		const result = await updateDeviceSensorPolicy("device-9", {
			waterTempExpected: false,
			hopperExpected: true,
		});

		expect(result).toEqual({ success: false, error: "Device not found" });
		expect(db.energyDevice.findFirst).toHaveBeenCalledWith({
			where: { id: "device-9", pond: { ownerId: "farm-1" } },
			select: { id: true, waterTempExpected: true, hopperExpected: true },
		});
		expect(db.$transaction).not.toHaveBeenCalled();
	});

	it("stores the pair and records the change in one transaction", async () => {
		const result = await updateDeviceSensorPolicy("device-1", {
			waterTempExpected: false,
			hopperExpected: true,
		});

		expect(result).toEqual({
			success: true,
			waterTempExpected: false,
			hopperExpected: true,
		});
		expect(db.energyDevice.update).toHaveBeenCalledWith({
			where: { id: "device-1" },
			data: { waterTempExpected: false, hopperExpected: true },
		});
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: {
				deviceId: "device-1",
				eventType: SENSOR_POLICY_CHANGED_EVENT,
				source: "user",
				actorId: "farm-1",
				metadata: {
					waterTempExpected: false,
					hopperExpected: true,
					previousWaterTempExpected: true,
					previousHopperExpected: true,
				},
			},
		});
		expect(SENSOR_POLICY_CHANGED_EVENT).toBe("sensor_policy_changed");
		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(dashboard)/dashboard/settings/hardware",
			"page",
		);
		expect(mocks.revalidatePath).toHaveBeenCalledWith("/[locale]/(dashboard)", "layout");
	});

	it("returns a generic error when the transaction fails", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
		db.$transaction.mockRejectedValueOnce(new Error("db down"));

		const result = await updateDeviceSensorPolicy("device-1", {
			waterTempExpected: false,
			hopperExpected: false,
		});

		expect(result).toEqual({ success: false, error: "Failed to update the sensor policy" });
		consoleError.mockRestore();
	});
});
