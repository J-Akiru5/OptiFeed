import { normalizeFirmwareValues, type FirmwareValues } from "@/lib/firmware/config";
import {
	DAILY_CAP_FACTOR_MAX,
	DAILY_CAP_FACTOR_MIN,
	DEFAULT_DEVICE_MAX_DISPENSE_MS,
	DEFAULT_MAX_DISPENSES_PER_HOUR,
	DEFAULT_MIN_DISPENSE_GAP_S,
	DEFAULT_MOTOR_MIN_PULSE_MS,
	MAX_DISPENSE_MS,
	MAX_DISPENSE_MS_MIN,
	MAX_DISPENSES_PER_HOUR_MAX,
	MIN_DISPENSE_GAP_S_MAX,
	MIN_DISPENSE_GAP_S_MIN,
	MOTOR_MIN_PULSE_MS_MAX,
	MOTOR_MIN_PULSE_MS_MIN,
	resolveDailyCapG,
} from "@/lib/limits-core";

/**
 * Per-device resolved dispensing limits (issue #1049).
 *
 * Resolution order, highest priority last:
 *   1. Firmware field defaults / stored `firmware.gates` values establish the
 *      baseline (6/hour, 10 s gap, 300000 ms relay, 250 ms motor floor).
 *   2. Optional per-device `EnergyDevice` columns override that baseline when
 *      non-null. Values are clamped to the shared firmware envelope as a
 *      second line of defence (the write action validates strictly first).
 *   3. Platform `feeding.limits.maxDispenseMs` is a ceiling on the resolved
 *      relay time (it can only lower it) and `dailyCapFactor` only lowers a
 *      finite daily ceiling.
 *   4. `dailyCapG` is resolved through `resolveDailyCapG`: null -> 2000 g,
 *      0 -> unlimited (no daily limit), finite values factor/hopper capped.
 *
 * `maxDispensesPerHour = 0` and `dailyCapG = 0` are explicit unlimited
 * sentinels. Every consumer must treat 0 as unlimited, never as "none allowed".
 */

export interface DeviceDispensingLimitColumns {
	dailyCapG?: number | null;
	hopperCapacityG?: number | null;
	maxDispensesPerHour?: number | null;
	minDispenseGapS?: number | null;
	maxDispenseMs?: number | null;
	motorMinPulseMs?: number | null;
}

export interface DispensingLimitsInput {
	device: DeviceDispensingLimitColumns;
	/** Platform feeding caps reader (`getFeedingLimits`), or a raw shape. */
	feedingCaps?: {
		maxDispenseMs?: number | null;
		dailyCapFactor?: number | null;
	} | null;
	/** Stored normalized gates (`getFirmwareGates`), or a partial/raw value. */
	gates?: Partial<Record<string, number | null | undefined>> | FirmwareValues | null;
}

export interface ResolvedDispensingLimits {
	/** Effective daily gram ceiling; 0 = unlimited (no daily limit). */
	dailyCapG: number;
	/** Effective dispenses per rolling hour; 0 = unlimited. */
	maxDispensesPerHour: number;
	/** Minimum seconds between dispenses. */
	minDispenseGapS: number;
	/** Effective maximum relay on-time per dose, after the platform ceiling. */
	maxDispenseMs: number;
	/** Minimum relay pulse the auger reliably turns. */
	motorMinPulseMs: number;
}

export const DISPENSING_LIMIT_CONSTRAINTS = {
	maxDispensesPerHour: {
		min: 0,
		max: MAX_DISPENSES_PER_HOUR_MAX,
		defaultValue: DEFAULT_MAX_DISPENSES_PER_HOUR,
		unlimitedAtZero: true,
	},
	minDispenseGapS: {
		min: MIN_DISPENSE_GAP_S_MIN,
		max: MIN_DISPENSE_GAP_S_MAX,
		defaultValue: DEFAULT_MIN_DISPENSE_GAP_S,
		unlimitedAtZero: false,
	},
	maxDispenseMs: {
		min: MAX_DISPENSE_MS_MIN,
		max: MAX_DISPENSE_MS,
		defaultValue: DEFAULT_DEVICE_MAX_DISPENSE_MS,
		unlimitedAtZero: false,
	},
	motorMinPulseMs: {
		min: MOTOR_MIN_PULSE_MS_MIN,
		max: MOTOR_MIN_PULSE_MS_MAX,
		defaultValue: DEFAULT_MOTOR_MIN_PULSE_MS,
		unlimitedAtZero: false,
	},
} as const;

export type DispensingLimitField = keyof typeof DISPENSING_LIMIT_CONSTRAINTS;

export type DispensingLimitUpdate = Partial<Record<DispensingLimitField, number | null>>;

const DISPENSING_LIMIT_FIELDS = Object.keys(DISPENSING_LIMIT_CONSTRAINTS) as DispensingLimitField[];

function clampNumber(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}

function finiteNumberOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function resolveOverride(
	override: number | null | undefined,
	fallback: number,
	min: number,
	max: number,
): number {
	const candidate = finiteNumberOrNull(override);
	if (candidate === null) {
		return clampNumber(Math.round(fallback), min, max);
	}
	return clampNumber(Math.round(candidate), min, max);
}

/**
 * Combine platform caps, gate defaults, device overrides and the daily cap
 * into the exact numbers the server enforces and the device receives.
 */
export function resolveDispensingLimits(input: DispensingLimitsInput): ResolvedDispensingLimits {
	const device = input.device ?? {};
	const gates = normalizeFirmwareValues(input.gates ?? {});

	const platformMaxDispenseMsCandidate = finiteNumberOrNull(input.feedingCaps?.maxDispenseMs);
	const platformMaxDispenseMs =
		platformMaxDispenseMsCandidate === null
			? MAX_DISPENSE_MS
			: clampNumber(
					Math.round(platformMaxDispenseMsCandidate),
					MAX_DISPENSE_MS_MIN,
					MAX_DISPENSE_MS,
				);

	const maxDispensesPerHour = resolveOverride(
		device.maxDispensesPerHour,
		gates.max_dispenses_per_hour,
		DISPENSING_LIMIT_CONSTRAINTS.maxDispensesPerHour.min,
		MAX_DISPENSES_PER_HOUR_MAX,
	);
	const minDispenseGapS = resolveOverride(
		device.minDispenseGapS,
		gates.min_dispense_gap_s,
		MIN_DISPENSE_GAP_S_MIN,
		MIN_DISPENSE_GAP_S_MAX,
	);
	const deviceMaxDispenseMs = resolveOverride(
		device.maxDispenseMs,
		gates.max_dispense_ms,
		MAX_DISPENSE_MS_MIN,
		MAX_DISPENSE_MS,
	);
	const maxDispenseMs = Math.min(deviceMaxDispenseMs, platformMaxDispenseMs);
	const motorMinPulseMs = resolveOverride(
		device.motorMinPulseMs,
		gates.motor_min_pulse_ms,
		MOTOR_MIN_PULSE_MS_MIN,
		MOTOR_MIN_PULSE_MS_MAX,
	);

	const rawFactor = finiteNumberOrNull(input.feedingCaps?.dailyCapFactor);
	const dailyCapFactor =
		rawFactor === null
			? DAILY_CAP_FACTOR_MAX
			: clampNumber(rawFactor, DAILY_CAP_FACTOR_MIN, DAILY_CAP_FACTOR_MAX);

	const dailyCapG = resolveDailyCapG({
		configuredCapG: device.dailyCapG,
		hopperCapacityG: device.hopperCapacityG,
		dailyCapFactor,
	});

	return {
		dailyCapG,
		maxDispensesPerHour,
		minDispenseGapS,
		maxDispenseMs,
		motorMinPulseMs,
	};
}

/** Human-readable validation error for one dispensing limit field. */
export function dispensingLimitError(field: DispensingLimitField): string {
	const rule = DISPENSING_LIMIT_CONSTRAINTS[field];
	if (field === "maxDispensesPerHour") {
		return `${field} must be a whole number from 0 (unlimited) to ${rule.max}, or null for the default.`;
	}
	return `${field} must be a whole number from ${rule.min} to ${rule.max}, or null for the default.`;
}

export function validateDispensingLimitValue(
	field: DispensingLimitField,
	value: unknown,
): { ok: true; value: number | null } | { ok: false; error: string } {
	if (value === null) return { ok: true, value: null };
	const rule = DISPENSING_LIMIT_CONSTRAINTS[field];
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		!Number.isInteger(value) ||
		value < rule.min ||
		value > rule.max
	) {
		return { ok: false, error: dispensingLimitError(field) };
	}
	return { ok: true, value };
}

export type DispensingLimitUpdateValidation =
	| { ok: true; data: DispensingLimitUpdate }
	| { ok: false; error: string };

/**
 * Validate a partial per-device limits update. Omitted/undefined keys leave
 * the stored column unchanged; null resets it to the platform/firmware default;
 * 0 is accepted only for maxDispensesPerHour (unlimited).
 */
export function validateDispensingLimitUpdate(input: unknown): DispensingLimitUpdateValidation {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		return { ok: false, error: "Dispensing limits must be an object." };
	}
	const source = input as Record<string, unknown>;
	const data: DispensingLimitUpdate = {};
	for (const field of DISPENSING_LIMIT_FIELDS) {
		if (!Object.hasOwn(source, field)) continue;
		const raw = source[field];
		if (raw === undefined) continue;
		const parsed = validateDispensingLimitValue(field, raw);
		if (!parsed.ok) return parsed;
		data[field] = parsed.value;
	}
	return { ok: true, data };
}
