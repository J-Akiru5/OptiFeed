import { MAX_DISPENSE_MS, MAX_DISPENSES_PER_HOUR_MAX } from "@/lib/limits";
import {
	resolveDispensingLimits,
	validateDispensingLimitUpdate,
	validateDispensingLimitValue,
} from "@/lib/settings/dispensing-limits";
import { describe, expect, it } from "vitest";

/**
 * #1049 / #1065: per-device dispensing limits resolve platform caps, firmware
 * gate defaults and optional EnergyDevice overrides. 0 is the explicit
 * unlimited/no-minimum sentinel on every field; positive values keep the safe
 * finite envelope.
 */
describe("resolveDispensingLimits", () => {
	it("uses the shared defaults when device columns and gates are null", () => {
		expect(resolveDispensingLimits({ device: {} })).toEqual({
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

	it("lets finite per-device columns override the gate values", () => {
		const resolved = resolveDispensingLimits({
			device: {
				maxDispensesPerHour: 30,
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
			maxDispensesPerHour: 30,
			minDispenseGapS: 1,
			maxDispenseMs: 1_800_000,
			motorMinPulseMs: 50,
		});
	});

	it("treats 0 as unlimited/no minimum on every field", () => {
		const resolved = resolveDispensingLimits({
			device: {
				maxDispensesPerHour: 0,
				minDispenseGapS: 0,
				maxDispenseMs: 0,
				motorMinPulseMs: 0,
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
			minDispenseGapS: 0,
			maxDispenseMs: 0,
			motorMinPulseMs: 0,
		});
	});

	it("caps positive maxDispenseMs by the platform ceiling but keeps 0 unlimited", () => {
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
		expect(
			resolveDispensingLimits({
				device: { maxDispenseMs: 0 },
				feedingCaps: { maxDispenseMs: 1_200_000 },
			}).maxDispenseMs,
		).toBe(0);
	});

	it("clamps corrupt positive values into the safe envelope", () => {
		const resolved = resolveDispensingLimits({
			device: {
				maxDispensesPerHour: 9999,
				minDispenseGapS: -5,
				maxDispenseMs: 1,
				motorMinPulseMs: 1,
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
	it("accepts 0 for every field as unlimited", () => {
		for (const field of [
			"maxDispensesPerHour",
			"minDispenseGapS",
			"maxDispenseMs",
			"motorMinPulseMs",
		] as const) {
			expect(validateDispensingLimitValue(field, 0)).toEqual({ ok: true, value: 0 });
			expect(validateDispensingLimitValue(field, null)).toEqual({ ok: true, value: null });
		}
	});

	it("accepts finite values inside the shared envelopes", () => {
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
	});

	it("rejects out-of-range, below-finite-minimum, fractional and non-finite values", () => {
		for (const [field, value] of [
			["maxDispensesPerHour", 61],
			["maxDispensesPerHour", -1],
			["maxDispensesPerHour", 1.5],
			["minDispenseGapS", 3601],
			["minDispenseGapS", -1],
			["maxDispenseMs", 4999],
			["maxDispenseMs", 3_600_001],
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

	it("accepts 0 for every field as unlimited", () => {
		expect(
			validateDispensingLimitUpdate({
				maxDispensesPerHour: 0,
				minDispenseGapS: 0,
				maxDispenseMs: 0,
				motorMinPulseMs: 0,
			}),
		).toEqual({
			ok: true,
			data: {
				maxDispensesPerHour: 0,
				minDispenseGapS: 0,
				maxDispenseMs: 0,
				motorMinPulseMs: 0,
			},
		});
	});

	it("still rejects positive values below the finite minimum", () => {
		for (const input of [
			{ maxDispenseMs: 4999 },
			{ motorMinPulseMs: 49 },
			{ minDispenseGapS: 3601 },
		]) {
			expect(validateDispensingLimitUpdate(input).ok).toBe(false);
		}
	});
});
