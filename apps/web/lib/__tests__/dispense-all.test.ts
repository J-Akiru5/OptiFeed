import { describe, expect, it } from "vitest";
import { computeDispenseAllGrams, isHopperEmpty } from "@/lib/feeding/dispense-all";

const BASE = {
	remainingAllowanceG: 2_000,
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
			remainingAllowanceG: 4_000,
			hopperLevelPercent: 25,
		});
		expect(result).toEqual({ ok: true, grams: 2_500 });
	});

	it("uses the remaining daily allowance when it is the tightest cap", () => {
		const result = computeDispenseAllGrams({ ...BASE, remainingAllowanceG: 420 });
		expect(result).toEqual({ ok: true, grams: 420 });
	});

	it("caps at the relay window (rate × maxDispenseMs)", () => {
		const result = computeDispenseAllGrams({
			...BASE,
			hopperLevelPercent: 100,
			hopperCapacityG: 50_000,
			remainingAllowanceG: 5_000,
			gramsPerSecond: 4,
			maxDispenseMs: 60_000,
		});
		expect(result).toEqual({ ok: true, grams: 240 });
	});

	it("never exceeds the 50,000 g per-request sanity bound", () => {
		const result = computeDispenseAllGrams({
			...BASE,
			hopperLevelPercent: 100,
			hopperCapacityG: 100_000,
			remainingAllowanceG: 60_000,
			gramsPerSecond: 100,
			maxDispenseMs: 600_000,
		});
		expect(result).toEqual({ ok: true, grams: 50_000 });
	});

	it("floors fractional grams", () => {
		const result = computeDispenseAllGrams({ ...BASE, remainingAllowanceG: 123.9 });
		expect(result).toEqual({ ok: true, grams: 123 });
	});

	it("does not clamp when the hopper reading is unknown", () => {
		const result = computeDispenseAllGrams({
			...BASE,
			hopperLevelPercent: null,
			hopperCapacityG: null,
			remainingAllowanceG: 800,
		});
		expect(result).toEqual({ ok: true, grams: 800 });
	});

	it("refuses an empty hopper", () => {
		const result = computeDispenseAllGrams({ ...BASE, hopperLevelPercent: 0 });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.code).toBe("empty_hopper");
	});

	it("refuses when today's allowance is used up", () => {
		const result = computeDispenseAllGrams({ ...BASE, remainingAllowanceG: 0 });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.code).toBe("no_allowance");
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
