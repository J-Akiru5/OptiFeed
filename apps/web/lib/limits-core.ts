/**
 * Zod-free limit helpers. Client components import these directly so the
 * validation library stays out of their first-load bundle; `lib/limits.ts`
 * re-exports everything here for server code.
 */

/**
 * Mirrors of the firmware safety envelope (#662, widened in #1049).
 *
 * `firmware/firmware-main/config.h` is authoritative: the device refuses any
 * value outside these bounds, so the app's own checks must use the same
 * numbers. This block is the app's only copy of them - every other app constant
 * whose bound comes from the firmware is derived here or re-exported from here,
 * never re-typed. `__tests__/firmware-config.test.ts` parses the header and
 * fails when one of these drifts, so a firmware change cannot silently leave
 * the dashboard validating against an old bound.
 */
/** `max_grams_per_day` max: legacy firmware envelope mirror (0 = unlimited). */
export const MAX_FEED_GRAMS_PER_DAY_PER_DEVICE = 50_000;
/** `max_dispense_ms` max: the 1-hour hard relay envelope. */
export const MAX_DISPENSE_MS = 3_600_000;
/** `min_dispense_gap_s` envelope. */
export const MIN_DISPENSE_GAP_S_MIN = 1;
export const MIN_DISPENSE_GAP_S_MAX = 3600;
/** `max_dispenses_per_hour` max (0 = unlimited). */
export const MAX_DISPENSES_PER_HOUR_MAX = 60;
/** `motor_min_pulse_ms` envelope. */
export const MOTOR_MIN_PULSE_MS_MIN = 50;
export const MOTOR_MIN_PULSE_MS_MAX = 2000;
/** Platform feeding cap envelope: `maxDispenseMs` min. */
export const MAX_DISPENSE_MS_MIN = 5000;
/** `calibration_max_grams` max: the most one calibration run may dispense. */
export const CALIBRATION_MAX_GRAMS = 5000;
/** `calibration_max_dispense_ms` max: calibration is the 10-minute exception. */
export const CALIBRATION_MAX_DISPENSE_MS = 600_000;

/** Per-device defaults when an optional `EnergyDevice` column is null. */
export const DEFAULT_MAX_DISPENSES_PER_HOUR = 6;
export const DEFAULT_MIN_DISPENSE_GAP_S = 10;
export const DEFAULT_DEVICE_MAX_DISPENSE_MS = 300_000;
export const DEFAULT_MOTOR_MIN_PULSE_MS = 250;

/**
 * Schema sanity bound for a feed amount (typo / attack payload guard).
 *
 * There is no daily or per-meal gram cap. This bound only rejects impossible
 * input; the firmware's own relay-time and hardware guards are separate.
 */
export const MAX_ACCEPTED_FEED_GRAMS = 5000;

/** Grams for a message: one decimal at most, never a thousands separator. */
export function formatFeedGrams(value: number): string {
	if (!Number.isFinite(value)) return "—";
	return String(Math.round(value * 10) / 10);
}

export function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}
