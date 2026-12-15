import { beforeEach, describe, expect, it, vi } from "vitest";

const { prisma, resolveCurrentSchedule } = vi.hoisted(() => ({
	prisma: { energyDevice: { findFirst: vi.fn() } },
	resolveActivePond: vi.fn(),
	resolveCurrentSchedule: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ default: prisma }));
vi.mock("@/lib/auth/pond-access", () => ({ resolveActivePond: vi.fn() }));
vi.mock("@/lib/schedule/resolve-current", () => ({ resolveCurrentSchedule }));

import { buildScheduleRows } from "@/lib/schedule/sheet";

const at = (hours: number, minutes = 0) => new Date(Date.UTC(2024, 0, 1, hours, minutes));

beforeEach(() => {
	vi.clearAllMocks();
	prisma.energyDevice.findFirst.mockResolvedValue({
		id: "dev-1",
		isPaused: false,
		gramsPerFeeding: 150,
	});
	resolveCurrentSchedule.mockResolvedValue({
		scheduleStart: at(6),
		scheduleEnd: at(18),
		feedsPerDay: 3,
		feedingRatePct: 3,
	});
});

describe("buildScheduleRows", () => {
	it("lists one row per meal, evenly spaced, with the device dose", async () => {
		const rows = await buildScheduleRows("pond-1");

		expect(rows).toEqual([
			{ time: "06:00", grams: 150, enabled: true },
			{ time: "12:00", grams: 150, enabled: true },
			{ time: "18:00", grams: 150, enabled: true },
		]);
		expect(resolveCurrentSchedule).toHaveBeenCalledWith("pond-1", "dev-1");
	});

	it("marks every row disabled while the schedule is paused", async () => {
		prisma.energyDevice.findFirst.mockResolvedValue({
			id: "dev-1",
			isPaused: true,
			gramsPerFeeding: 150,
		});

		const rows = await buildScheduleRows("pond-1");

		expect(rows.every((row) => row.enabled === false)).toBe(true);
	});

	it("leaves grams empty and enabled when the pond has no device", async () => {
		prisma.energyDevice.findFirst.mockResolvedValue(null);

		const rows = await buildScheduleRows("pond-1");

		expect(rows).toHaveLength(3);
		expect(rows[0]).toEqual({ time: "06:00", grams: null, enabled: true });
		expect(resolveCurrentSchedule).toHaveBeenCalledWith("pond-1", null);
	});

	it("returns no rows when the pond has no schedule", async () => {
		resolveCurrentSchedule.mockResolvedValue(null);

		expect(await buildScheduleRows("pond-1")).toEqual([]);
	});

	it("runs past midnight for an overnight window", async () => {
		resolveCurrentSchedule.mockResolvedValue({
			scheduleStart: at(22),
			scheduleEnd: at(2),
			feedsPerDay: 3,
			feedingRatePct: 3,
		});

		const rows = await buildScheduleRows("pond-1");

		expect(rows.map((row) => row.time)).toEqual(["22:00", "00:00", "02:00"]);
	});
});
