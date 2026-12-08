import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => ({
	db: { $queryRaw: vi.fn(), waterTempLog: { count: vi.fn(), aggregate: vi.fn() } },
}));

vi.mock("@/lib/prisma", () => ({ default: db }));

import {
	countBackfilledWaterTemp,
	getHopperLevelSeries,
	getWaterTempSeries,
	getWaterTempStart,
} from "@/lib/pond-charts";

/**
 * #951: the water-temperature chart must keep a continuous axis and start at
 * the release date when it falls inside the selected window.
 */

const NOW = new Date("2026-10-27T04:30:00.000Z"); // 12:30 in Manila

beforeEach(() => {
	vi.resetAllMocks();
});

describe("getWaterTempSeries", () => {
	it("fills every hourly bucket from the nearest reading", async () => {
		db.$queryRaw.mockResolvedValue([{ bucket: "2026-10-27 12:00", value: 31.9 }]);

		const points = await getWaterTempSeries(["device-1"], "24h", NOW);

		expect(points).toHaveLength(24);
		expect(points.find((point) => point.label === "2026-10-27 12:00")?.value).toBe(31.9);
		expect(points.filter((point) => point.value === null)).toHaveLength(0);
		expect(points.filter((point) => point.estimated)).toHaveLength(23);
	});

	it("starts the 24-hour axis at the release date when it is inside the window", async () => {
		db.$queryRaw.mockResolvedValue([]);

		const points = await getWaterTempSeries(
			["device-1"],
			"24h",
			NOW,
			new Date("2026-10-27T00:00:00.000Z"),
		);

		expect(points).toHaveLength(13);
		expect(points[0].label).toBe("2026-10-27 00:00");
		expect(points.at(-1)?.label).toBe("2026-10-27 12:00");
	});

	it("returns one row per local day for the week view", async () => {
		db.$queryRaw.mockResolvedValue([{ bucket: "2026-10-26", value: 30.2 }]);

		const points = await getWaterTempSeries(["device-1"], "7d", NOW);

		expect(points).toHaveLength(7);
		expect(points[0].label).toBe("2026-10-21");
		expect(points[0].value).toBe(30.2);
		expect(points[0].estimated).toBe(true);
		expect(points.find((point) => point.label === "2026-10-26")?.value).toBe(30.2);
		expect(points.find((point) => point.label === "2026-10-26")?.estimated).toBeUndefined();
	});
});

describe("getHopperLevelSeries", () => {
	it("interpolates a short gap and flags it as estimated", async () => {
		db.$queryRaw.mockResolvedValue([
			{ bucket: "2026-10-21", value: 80 },
			{ bucket: "2026-10-23", value: 78 },
		]);

		const points = await getHopperLevelSeries(["device-1"], 7, NOW);

		expect(points.find((point) => point.label === "2026-10-22")).toMatchObject({
			value: 79,
			estimated: true,
		});
		expect(points.find((point) => point.label === "2026-10-21")).toMatchObject({
			value: 80,
		});
		expect(points.find((point) => point.label === "2026-10-21")?.estimated).toBeUndefined();
		// There is no later anchor, so the trailing days carry the last value.
		expect(points.find((point) => point.label === "2026-10-24")).toMatchObject({
			value: 78,
			estimated: true,
		});
	});

	it("interpolates an outage longer than a week too", async () => {
		db.$queryRaw.mockResolvedValue([
			{ bucket: "2026-09-28", value: 80 },
			{ bucket: "2026-10-08", value: 70 },
		]);

		const points = await getHopperLevelSeries(["device-1"], 30, NOW);

		expect(points.find((point) => point.label === "2026-10-01")).toMatchObject({
			value: 77,
			estimated: true,
		});
	});

	it("fills the leading days from the first reading", async () => {
		db.$queryRaw.mockResolvedValue([{ bucket: "2026-10-26", value: 70 }]);

		const points = await getHopperLevelSeries(["device-1"], 7, NOW);

		expect(points[0]).toMatchObject({ label: "2026-10-21", value: 70, estimated: true });
		expect(points.find((point) => point.label === "2026-10-26")?.estimated).toBeUndefined();
	});
});

describe("countBackfilledWaterTemp", () => {
	it("counts only backfill rows inside the selected window", async () => {
		db.waterTempLog.count.mockResolvedValue(12);

		const count = await countBackfilledWaterTemp(["device-1"], "30d", NOW);

		expect(count).toBe(12);
		const call = db.waterTempLog.count.mock.calls[0][0];
		expect(call.where.dataSource).toBe("backfill");
		expect(call.where.deviceId).toEqual({ in: ["device-1"] });
		expect(call.where.recordedAt.gte).toBeInstanceOf(Date);
		expect(call.where.recordedAt.lt).toBeInstanceOf(Date);
	});

	it("skips the query when no devices are selected", async () => {
		const count = await countBackfilledWaterTemp([], "7d", NOW);

		expect(count).toBe(0);
		expect(db.waterTempLog.count).not.toHaveBeenCalled();
	});
});

describe("getWaterTempStart", () => {
	it("returns the earliest stored reading", async () => {
		db.waterTempLog.aggregate.mockResolvedValue({
			_min: { recordedAt: new Date("2026-08-14T00:00:00.000Z") },
		});

		const start = await getWaterTempStart(["device-1"]);

		expect(start?.toISOString()).toBe("2026-08-14T00:00:00.000Z");
		expect(db.waterTempLog.aggregate).toHaveBeenCalledWith({
			where: { deviceId: { in: ["device-1"] } },
			_min: { recordedAt: true },
		});
	});

	it("skips the query when no devices are selected", async () => {
		const start = await getWaterTempStart([]);

		expect(start).toBeNull();
		expect(db.waterTempLog.aggregate).not.toHaveBeenCalled();
	});
});
