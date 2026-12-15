import {
	DAILY_CAP_MIN_G,
	DEFAULT_DAILY_CAP_G,
	MAX_ACCEPTED_FEED_GRAMS,
	MAX_DISPENSE_MS,
	MAX_DISPENSES_PER_HOUR_MAX,
	MAX_FEED_GRAMS_PER_DAY_PER_DEVICE,
	dailyCapSchema,
	normalizeDailyCapG,
	resolveDailyCapG,
} from "@/lib/limits";
import { predictionUpperBound } from "@/lib/prediction";
import { describe, expect, it } from "vitest";

/**
 * Amendment A-001 + #1049: the daily ceiling defaults to 2,000 g, the
 * farmer/admin may raise it to the configurable 50,000 g envelope or set 0 for
 * unlimited (no daily limit), the platform factor may only lower a finite
 * ceiling, and a calibrated hopper is the final physical limit.
 */
describe("daily feed ceiling", () => {
	it("defaults to 2,000 g when no value is stored", () => {
		expect(DEFAULT_DAILY_CAP_G).toBe(2000);
		expect(normalizeDailyCapG(null)).toBe(2000);
		expect(normalizeDailyCapG(undefined)).toBe(2000);
		expect(resolveDailyCapG({})).toBe(2000);
	});

	it("clamps a stored finite value into the configurable window", () => {
		expect(DAILY_CAP_MIN_G).toBe(1);
		expect(normalizeDailyCapG(100)).toBe(100);
		expect(normalizeDailyCapG(60000)).toBe(50000);
		expect(normalizeDailyCapG(2500)).toBe(2500);
		// A corrupt negative value is invalid, not the unlimited sentinel.
		expect(normalizeDailyCapG(-5)).toBe(2000);
	});

	it("preserves 0 as the unlimited sentinel", () => {
		expect(normalizeDailyCapG(0)).toBe(0);
		expect(resolveDailyCapG({ configuredCapG: 0 })).toBe(0);
		expect(resolveDailyCapG({ configuredCapG: 0, dailyCapFactor: 0.1, hopperCapacityG: 500 })).toBe(
			0,
		);
	});

	it("lets the farmer raise the ceiling up to the configurable guard", () => {
		expect(resolveDailyCapG({ configuredCapG: 3000 })).toBe(3000);
		expect(resolveDailyCapG({ configuredCapG: 50000 })).toBe(50000);
		expect(resolveDailyCapG({ configuredCapG: 99999 })).toBe(50000);
	});

	it("lets the platform factor lower the result but never raise it", () => {
		expect(resolveDailyCapG({ configuredCapG: 4000, dailyCapFactor: 0.5 })).toBe(2000);
		expect(resolveDailyCapG({ configuredCapG: 4000, dailyCapFactor: 5 })).toBe(4000);
		expect(resolveDailyCapG({ dailyCapFactor: 0.25 })).toBe(500);
	});

	it("never exceeds the hopper capacity for a finite ceiling", () => {
		expect(resolveDailyCapG({ configuredCapG: 5000, hopperCapacityG: 1200 })).toBe(1200);
		expect(resolveDailyCapG({ configuredCapG: 5000, hopperCapacityG: 0 })).toBe(5000);
		expect(resolveDailyCapG({ configuredCapG: 5000, hopperCapacityG: null })).toBe(5000);
	});

	it("validates the setting schema at the boundaries including 0 unlimited", () => {
		expect(dailyCapSchema.safeParse(-1).success).toBe(false);
		expect(dailyCapSchema.safeParse(0).success).toBe(true);
		expect(dailyCapSchema.safeParse(1).success).toBe(true);
		expect(dailyCapSchema.safeParse(2000).success).toBe(true);
		expect(dailyCapSchema.safeParse(50000).success).toBe(true);
		expect(dailyCapSchema.safeParse(50001).success).toBe(false);
		expect(dailyCapSchema.safeParse(2000.5).success).toBe(false);
	});

	it("feeds the same ceiling into the advisor's per-meal bound", () => {
		// 2,000 g default over 2 meals = 1,000 g per meal.
		expect(predictionUpperBound(2, null)).toBe(1000);
		// Over 3 meals the daily ceiling is shared three ways.
		expect(predictionUpperBound(3, null)).toBeCloseTo(666.67, 1);
		// A raised ceiling is not capped at 1,000 g per meal any more.
		expect(predictionUpperBound(2, null, 5000)).toBe(2500);
		expect(predictionUpperBound(10, null, 5000)).toBe(500);
		// A tightened platform factor flows through.
		expect(predictionUpperBound(2, null, 2000, 0.5)).toBe(500);
		// 0 is unlimited: the per-meal bound is the request sanity bound, not 0.
		expect(predictionUpperBound(2, null, 0)).toBe(MAX_ACCEPTED_FEED_GRAMS);
		expect(predictionUpperBound(4, 1000, 0)).toBe(MAX_ACCEPTED_FEED_GRAMS);
	});
});

describe("the shared dispensing envelope matches the #1049 contract", () => {
	it("uses 50,000 g, 1 hour, 60/hour and a 50,000 g request sanity bound", () => {
		expect(MAX_FEED_GRAMS_PER_DAY_PER_DEVICE).toBe(50000);
		expect(MAX_ACCEPTED_FEED_GRAMS).toBe(50000);
		expect(MAX_DISPENSE_MS).toBe(3_600_000);
		expect(MAX_DISPENSES_PER_HOUR_MAX).toBe(60);
	});
});
