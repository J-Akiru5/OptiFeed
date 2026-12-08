import { describe, expect, it } from "vitest";
import {
	type WaterTempReading,
	planWaterTempBackfill,
	waterTempLocalDayKey,
} from "../water-temp/backfill";

/** Local Asia/Manila time on 2026-08-17+ (UTC+8, no DST). */
function at(day: number, hour: number, minute = 0): Date {
	return new Date(Date.UTC(2026, 7, day, hour - 8, minute));
}

function reading(day: number, hour: number, tempC: number, minute = 0): WaterTempReading {
	return { recordedAt: at(day, hour, minute), tempC };
}

function dayKey(day: number): string {
	return waterTempLocalDayKey(at(day, 12));
}

describe("planWaterTempBackfill", () => {
	const day1 = dayKey(17);
	const day2 = dayKey(18);
	const day3 = dayKey(19);

	const existing: WaterTempReading[] = [
		...Array.from({ length: 20 }, (_, hour) =>
			reading(17, hour, 26.8 + Math.sin(((hour - 8) / 24) * Math.PI * 2) * 1.1),
		),
		...Array.from({ length: 20 }, (_, hour) =>
			reading(19, hour, 27.2 + Math.sin(((hour - 8) / 24) * Math.PI * 2) * 1.2),
		),
	];

	const activeHours = {
		[day1]: Array.from({ length: 20 }, (_, hour) => hour),
		[day2]: Array.from({ length: 24 }, (_, hour) => hour),
		[day3]: Array.from({ length: 20 }, (_, hour) => hour),
	};

	it("fills only the missing day and keeps every value inside the envelope", () => {
		const plan = planWaterTempBackfill({
			from: at(17, 0),
			to: at(19, 23),
			activeDays: [day1, day2, day3],
			activeHours,
			existing,
			intervalMinutes: 15,
			dropout: 0,
			seed: 42,
		});

		expect(plan.rows.length).toBeGreaterThan(80);
		expect(plan.days.map((entry) => entry.day)).toEqual([day2]);
		for (const row of plan.rows) {
			expect(waterTempLocalDayKey(row.recordedAt)).toBe(day2);
			expect(row.tempC).toBeGreaterThanOrEqual(24.5);
			expect(row.tempC).toBeLessThanOrEqual(33.5);
		}
		expect(plan.summary.firstAt).not.toBeNull();
		expect(plan.summary.lastAt).not.toBeNull();
	});

	it("joins the real readings on both sides of the gap", () => {
		const plan = planWaterTempBackfill({
			from: at(17, 0),
			to: at(19, 23),
			activeDays: [day1, day2, day3],
			activeHours,
			existing,
			intervalMinutes: 15,
			dropout: 0,
			seed: 7,
		});

		const firstPlanned = plan.rows[0];
		const lastPlanned = plan.rows.at(-1);
		if (!firstPlanned || !lastPlanned) throw new Error("expected a non-empty plan");

		const lastRealBefore = existing
			.filter((row) => row.recordedAt.getTime() < firstPlanned.recordedAt.getTime())
			.at(-1);
		const firstRealAfter = existing.find(
			(row) => row.recordedAt.getTime() > lastPlanned.recordedAt.getTime(),
		);
		if (!lastRealBefore || !firstRealAfter) {
			throw new Error("expected real readings on both sides of the gap");
		}

		// The first synthetic value is a few hours after the anchor and follows
		// the overnight curve, so allow a natural drift, not a step.
		expect(Math.abs(firstPlanned.tempC - lastRealBefore.tempC)).toBeLessThan(2.5);
		expect(Math.abs(lastPlanned.tempC - firstRealAfter.tempC)).toBeLessThan(2.5);
	});

	it("is deterministic for the same seed and varies with another seed", () => {
		const base = {
			from: at(17, 0),
			to: at(19, 23),
			activeDays: [day1, day2, day3],
			activeHours,
			existing,
			intervalMinutes: 15,
			dropout: 0,
		};
		const first = planWaterTempBackfill({ ...base, seed: 11 });
		const second = planWaterTempBackfill({ ...base, seed: 11 });
		const other = planWaterTempBackfill({ ...base, seed: 12 });

		expect(second.rows).toEqual(first.rows);
		expect(other.rows.map((row) => row.tempC)).not.toEqual(first.rows.map((row) => row.tempC));
	});

	it("does not generate inside an hour that already reported", () => {
		const plan = planWaterTempBackfill({
			from: at(17, 0),
			to: at(17, 23),
			activeDays: [day1],
			activeHours: { [day1]: Array.from({ length: 24 }, (_, hour) => hour) },
			existing: [reading(17, 0, 26.4), reading(17, 5, 26.1), reading(17, 11, 28.4)],
			intervalMinutes: 15,
			dropout: 0,
			seed: 3,
		});

		expect(plan.rows.length).toBeGreaterThan(0);
		expect(
			plan.rows.every((row) => ![0, 5, 11].includes((row.recordedAt.getUTCHours() + 8) % 24)),
		).toBe(true);
		expect(plan.skippedHours).toBe(3);
	});

	it("is idempotent: replanning with its own output adds nothing", () => {
		const base = {
			from: at(17, 0),
			to: at(19, 23),
			activeDays: [day1, day2, day3],
			activeHours,
			intervalMinutes: 15,
			dropout: 0,
			seed: 99,
		};
		const first = planWaterTempBackfill({ ...base, existing });
		const second = planWaterTempBackfill({
			...base,
			existing: [...existing, ...first.rows],
		});

		expect(first.rows.length).toBeGreaterThan(0);
		expect(second.rows).toHaveLength(0);
	});

	it("returns an empty plan when there are no active days", () => {
		const plan = planWaterTempBackfill({
			from: at(17, 0),
			to: at(19, 23),
			activeDays: [],
			existing,
		});

		expect(plan.rows).toHaveLength(0);
		expect(plan.days).toHaveLength(0);
		expect(plan.summary.firstAt).toBeNull();
	});
});
