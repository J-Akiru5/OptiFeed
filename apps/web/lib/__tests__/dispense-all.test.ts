import { describe, expect, it } from "vitest";
import { computeDispenseAllGrams, isHopperEmpty } from "@/lib/feeding/dispense-all";

const BASE = {
	hopperLevelPercent: 50,
	hopperCapacityG: 10_000,
	gramsPerSecond: 10,
	maxDispenseMs: 300_000,
};

describe("isHopperEmpty", () => {
	it("treats 0 or less as empty and null as unknown", () => {
		expect(isHopperEmpty(0)).toBe(true);
		expect(isHopperEmpty(-5)).toBe(true);
		expect(isHopperEmpty(null)).toBe(false);
		expect(isHopperEmpty(12)).toBe(false);
	});
});

describe("computeDispenseAllGrams (#1046)", () => {
	it("uses the hopper estimate when it is the tightest cap", () => {
		const result = computeDispenseAllGrams({
			...BASE,
			hopperLevelPercent: 25,
		});
		expect(result).toEqual({ ok: true, grams: 2_500 });
	});

	it("caps at the relay window (rate x maxDispenseMs)", () => {
		const result = computeDispenseAllGrams({
			...BASE,
			hopperLevelPercent: 100,
			hopperCapacityG: 50_000,
			gramsPerSecond: 4,
			maxDispenseMs: 60_000,
		});
		expect(result).toEqual({ ok: true, grams: 240 });
	});

	it("never exceeds the 5,000 g per-request sanity bound", () => {
		const result = computeDispenseAllGrams({
			...BASE,
			hopperLevelPercent: 100,
			hopperCapacityG: 100_000,
			gramsPerSecond: 100,
			maxDispenseMs: 600_000,
		});
		expect(result).toEqual({ ok: true, grams: 5_000 });
	});

	it("floors fractional grams", () => {
		const result = computeDispenseAllGrams({
			...BASE,
			hopperCapacityG: 1_000,
			hopperLevelPercent: 12.39,
		});
		expect(result).toEqual({ ok: true, grams: 123 });
	});

	it("does not clamp on an unknown hopper reading", () => {
		const result = computeDispenseAllGrams({
			...BASE,
			hopperLevelPercent: null,
			hopperCapacityG: null,
			gramsPerSecond: 10,
			maxDispenseMs: 80_000,
		});
		expect(result).toEqual({ ok: true, grams: 800 });
	});

	it("refuses an empty hopper", () => {
		const result = computeDispenseAllGrams({ ...BASE, hopperLevelPercent: 0 });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.code).toBe("empty_hopper");
	});

	it("refuses when less than 1 g is left in the hopper", () => {
		const result = computeDispenseAllGrams({
			...BASE,
			hopperCapacityG: 100,
			hopperLevelPercent: 0.4,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.code).toBe("below_minimum");
	});
});
