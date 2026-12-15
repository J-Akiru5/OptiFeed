import {
	MAX_DISPENSE_MS,
	MAX_DISPENSES_PER_HOUR_MAX,
	MAX_FEED_GRAMS_PER_DAY_PER_DEVICE,
} from "@/lib/limits";
import {
	resolveDispensingLimits,
	validateDispensingLimitUpdate,
	validateDispensingLimitValue,
} from "@/lib/settings/dispensing-limits";
import { describe, expect, it } from "vitest";

/**
 * #1049: per-device dispensing limits resolve platform caps, firmware gate
 * defaults, optional EnergyDevice overrides and the daily cap in a fixed order.
 * 0 is an explicit unlimited sentinel for daily grams and hourly dispenses.
 */
describe("resolveDispensingLimits", () => {
	it("uses the shared defaults when device columns and gates are null", () => {
		expect(resolveDispensingLimits({ device: {} })).toEqual({
			dailyCapG: 2000,
			maxDispensesPerHour: 6,
			minDispenseGapS: 10,
			maxDispenseMs: 300_000,
			motorMinPulseMs: 250,
		});
	});

	it("uses normalized firmware gates as the baseline before device overrides", () => {
		const resolved = resolveDispensingLimits({
			device: {},
			gates: {
				min_dispense_gap_s: 20,
				max_dispenses_per_hour: 12,
				max_dispense_ms: 450_000,
				motor_min_pulse_ms: 400,
			},
		});
		expect(resolved).toMatchObject({
			maxDispensesPerHour: 12,
			minDispenseGapS: 20,
			maxDispenseMs: 450_000,
			motorMinPulseMs: 400,
		});
	});

	it("lets non-null per-device columns override the gate values", () => {
		const resolved = resolveDispensingLimits({
			device: {
				maxDispensesPerHour: 0,
				minDispenseGapS: 1,
				maxDispenseMs: 1_800_000,
				motorMinPulseMs: 50,
			},
			gates: {
				min_dispense_gap_s: 20,
				max_dispenses_per_hour: 12,
				max_dispense_ms: 450_000,
				motor_min_pulse_ms: 400,
			},
		});
		expect(resolved).toMatchObject({
			maxDispensesPerHour: 0,
			minDispenseGapS: 1,
			maxDispenseMs: 1_800_000,
			motorMinPulseMs: 50,
		});
	});

	it("treats dailyCapG 0 as unlimited regardless of platform factor or hopper", () => {
		const resolved = resolveDispensingLimits({
			device: { dailyCapG: 0, hopperCapacityG: 500 },
			feedingCaps: { maxDispenseMs: MAX_DISPENSE_MS, dailyCapFactor: 0.1 },
		});
		expect(resolved.dailyCapG).toBe(0);
	});

	it("applies the platform factor and hopper to finite daily caps", () => {
		expect(
			resolveDispensingLimits({
				device: { dailyCapG: 3000, hopperCapacityG: 1200 },
				feedingCaps: { dailyCapFactor: 0.5 },
			}).dailyCapG,
		).toBe(1200);
		expect(
			resolveDispensingLimits({
				device: { dailyCapG: 6000 },
				feedingCaps: { dailyCapFactor: 0.5 },
			}).dailyCapG,
		).toBe(3000);
	});

	it("supports the 50,000 g daily envelope and clamps corrupt stored values", () => {
		expect(resolveDispensingLimits({ device: { dailyCapG: 50_000 } }).dailyCapG).toBe(
			MAX_FEED_GRAMS_PER_DAY_PER_DEVICE,
		);
		expect(resolveDispensingLimits({ device: { dailyCapG: 99_999 } }).dailyCapG).toBe(
			MAX_FEED_GRAMS_PER_DAY_PER_DEVICE,
		);
	});

	it("caps maxDispenseMs by the platform ceiling but can raise it up to the 1-hour envelope", () => {
		expect(
			resolveDispensingLimits({
				device: { maxDispenseMs: 1_800_000 },
				feedingCaps: { maxDispenseMs: 1_200_000 },
			}).maxDispenseMs,
		).toBe(1_200_000);
		expect(
			resolveDispensingLimits({
				device: { maxDispenseMs: 1_800_000 },
				feedingCaps: { maxDispenseMs: MAX_DISPENSE_MS },
			}).maxDispenseMs,
		).toBe(1_800_000);
		expect(
			resolveDispensingLimits({
				device: { maxDispenseMs: 99_999_999 },
				feedingCaps: { maxDispenseMs: MAX_DISPENSE_MS },
			}).maxDispenseMs,
		).toBe(MAX_DISPENSE_MS);
	});

	it("clamps corrupt per-device values into the safe envelope", () => {
		const resolved = resolveDispensingLimits({
			device: {
				maxDispensesPerHour: 9999,
				minDispenseGapS: 0,
				maxDispenseMs: 1,
				motorMinPulseMs: 0,
			},
		});
		expect(resolved).toMatchObject({
			maxDispensesPerHour: MAX_DISPENSES_PER_HOUR_MAX,
			minDispenseGapS: 1,
			maxDispenseMs: 5_000,
			motorMinPulseMs: 50,
		});
	});
});

describe("validateDispensingLimitValue", () => {
	it("accepts the shared envelopes and null for default", () => {
		expect(validateDispensingLimitValue("maxDispensesPerHour", 0)).toEqual({
			ok: true,
			value: 0,
		});
		expect(validateDispensingLimitValue("maxDispensesPerHour", 60)).toEqual({
			ok: true,
			value: 60,
		});
		expect(validateDispensingLimitValue("minDispenseGapS", 1)).toEqual({ ok: true, value: 1 });
		expect(validateDispensingLimitValue("minDispenseGapS", 3600)).toEqual({
			ok: true,
			value: 3600,
		});
		expect(validateDispensingLimitValue("maxDispenseMs", 5_000)).toEqual({
			ok: true,
			value: 5_000,
		});
		expect(validateDispensingLimitValue("maxDispenseMs", 3_600_000)).toEqual({
			ok: true,
			value: 3_600_000,
		});
		expect(validateDispensingLimitValue("motorMinPulseMs", 50)).toEqual({ ok: true, value: 50 });
		expect(validateDispensingLimitValue("motorMinPulseMs", 2000)).toEqual({
			ok: true,
			value: 2000,
		});
		expect(validateDispensingLimitValue("maxDispenseMs", null)).toEqual({
			ok: true,
			value: null,
		});
	});

	it("rejects out-of-range, zero-forbidding fields, fractional and non-finite values", () => {
		for (const [field, value] of [
			["maxDispensesPerHour", 61],
			["maxDispensesPerHour", -1],
			["maxDispensesPerHour", 1.5],
			["minDispenseGapS", 0],
			["minDispenseGapS", 3601],
			["maxDispenseMs", 0],
			["maxDispenseMs", 4999],
			["maxDispenseMs", 3_600_001],
			["motorMinPulseMs", 0],
			["motorMinPulseMs", 49],
			["motorMinPulseMs", 2001],
			["minDispenseGapS", Number.NaN],
			["minDispenseGapS", Number.POSITIVE_INFINITY],
		] as const) {
			const result = validateDispensingLimitValue(field, value);
			expect(result.ok, `${field}=${String(value)}`).toBe(false);
		}
	});
});

describe("validateDispensingLimitUpdate", () => {
	it("keeps only provided keys and distinguishes null reset from omitted", () => {
		expect(
			validateDispensingLimitUpdate({ maxDispensesPerHour: 0, minDispenseGapS: null }),
		).toEqual({
			ok: true,
			data: { maxDispensesPerHour: 0, minDispenseGapS: null },
		});
	});

	it("rejects 0 for fields that have no unlimited sentinel", () => {
		for (const input of [{ minDispenseGapS: 0 }, { maxDispenseMs: 0 }, { motorMinPulseMs: 0 }]) {
			expect(validateDispensingLimitUpdate(input).ok).toBe(false);
		}
	});
});
