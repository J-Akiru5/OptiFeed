/**
 * Zod-free limit helpers. Client components import these directly so the
 * validation library stays out of their first-load bundle; `lib/limits.ts`
 * re-exports everything here for server code.
 */

/**
 * Mirrors of the firmware safety envelope (#662, #1049).
 *
 * `firmware/firmware-main/config.h` is authoritative: the device refuses any
 * value outside these bounds, so the app's own checks must use the same
 * numbers. This block is the app's only copy of them - every other app constant
 * whose bound comes from the firmware is derived here or re-exported from here,
 * never re-typed. `__tests__/firmware-config.test.ts` parses the header and
 * fails when one of these drifts, so a firmware change cannot silently leave
 * the dashboard validating against an old bound.
 */
/** `max_grams_per_day` max: the daily guard envelope (0 = unlimited/no daily limit). */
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
/** Platform feeding cap envelope: `maxDispenseMs` min and `dailyCapFactor` bounds. */
export const MAX_DISPENSE_MS_MIN = 5000;
export const DAILY_CAP_FACTOR_MIN = 0.1;
export const DAILY_CAP_FACTOR_MAX = 1;
/** `calibration_max_grams` max: the most one calibration run may dispense. */
export const CALIBRATION_MAX_GRAMS = 5000;
/** `calibration_max_dispense_ms` max: calibration is the 10-minute exception. */
export const CALIBRATION_MAX_DISPENSE_MS = 600_000;

/**
 * Per-device defaults when an optional `EnergyDevice` column is null.
 * These match the firmware field defaults and the shared #1049 contract.
 */
export const DEFAULT_MAX_DISPENSES_PER_HOUR = 6;
export const DEFAULT_MIN_DISPENSE_GAP_S = 10;
export const DEFAULT_DEVICE_MAX_DISPENSE_MS = 300_000;
export const DEFAULT_MOTOR_MIN_PULSE_MS = 250;

/**
 * The only gram cap is the daily ceiling (`resolveDailyCapG`).
 *
 * This constant is deliberately NOT a per-dose limit: it is the schema sanity
 * bound for one feed request, so malformed input (a typo or an attack payload)
 * is rejected. Any dose up to the remaining daily ceiling is valid.
 * The firmware's own per-dispense guard is a separate hardware safety check.
 */
export const MAX_ACCEPTED_FEED_GRAMS = 50_000;

export interface FeedNowLimit {
	/**
	 * True when the device has no daily gram ceiling (`dailyCapG === 0`).
	 * `effectiveG` / `remainingDailyG` then carry the finite request sanity
	 * bound rather than infinity, so no caller or UI can display NaN/Infinity.
	 */
	unlimited: boolean;
	/** The highest grams a manual Feed Now may dispense right now. */
	effectiveG: number;
	/** The resolved daily ceiling for this device; 0 means unlimited. */
	dailyCapG: number;
	/** Grams already queued/dispensed today (Asia/Manila). */
	usedTodayG: number;
	/** What is left of the daily ceiling (never negative; sanity bound if unlimited). */
	remainingDailyG: number;
}

/**
 * Resolve the manual Feed Now ceiling (issue #387 / #398 / #1049).
 *
 * The daily ceiling is the only gram cap: a manual feed may use whatever is
 * left of `resolveDailyCapG()` today. There is no per-request or per-meal gram
 * limit. Callers must not do this arithmetic themselves. A resolved ceiling of
 * 0 means unlimited: `unlimited` is true and the finite request sanity bound
 * is used as the effective/remaining figure (never NaN/Infinity).
 */
export function resolveFeedNowLimitG(input: {
	/** The resolved daily ceiling (`resolveDailyCapG()`); 0 = unlimited. Defaults to the standard cap. */
	dailyCapG?: number | null;
	/** Grams already queued/dispensed today (Asia/Manila). */
	usedTodayG?: number | null;
}): FeedNowLimit {
	const rawCap = input.dailyCapG;
	let dailyCapG: number;
	let unlimited = false;
	if (rawCap === 0) {
		dailyCapG = 0;
		unlimited = true;
	} else if (typeof rawCap === "number" && Number.isFinite(rawCap) && rawCap > 0) {
		dailyCapG = rawCap;
	} else {
		dailyCapG = resolveDailyCapG({});
	}
	const usedTodayG =
		typeof input.usedTodayG === "number" &&
		Number.isFinite(input.usedTodayG) &&
		input.usedTodayG > 0
			? input.usedTodayG
			: 0;
	const remainingDailyG = unlimited ? MAX_ACCEPTED_FEED_GRAMS : Math.max(0, dailyCapG - usedTodayG);

	return {
		unlimited,
		effectiveG: remainingDailyG,
		dailyCapG,
		usedTodayG,
		remainingDailyG,
	};
}

/** Grams for a message: one decimal at most, never a thousands separator. */
export function formatFeedGrams(value: number): string {
	if (!Number.isFinite(value)) return "—";
	return String(Math.round(value * 10) / 10);
}

/**
 * The refusal text for a Feed Now request above the remaining daily ceiling
 * (issue #387 / #398). It names the number the operator needs and where to
 * change it.
 */
export function feedNowLimitMessage(limit: FeedNowLimit): string {
	if (limit.unlimited) {
		return "Feed Now has no daily feed ceiling configured for this device.";
	}
	return `Feed Now would exceed today's daily ceiling: ${formatFeedGrams(limit.remainingDailyG)} g left of ${formatFeedGrams(limit.dailyCapG)} g. Change it in Settings > Pond or the device daily ceiling in Settings > Hardware.`;
}

export const DAILY_CAP_MIN_G = 1;
export const DEFAULT_DAILY_CAP_G = 2000;

/**
 * Coerce any stored value into the writable window; null/invalid → the default.
 * 0 is the explicit unlimited sentinel and is preserved as 0.
 */
export function normalizeDailyCapG(value: number | null | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_DAILY_CAP_G;
	const rounded = Math.round(value);
	if (rounded === 0) return 0;
	if (rounded < 0) return DEFAULT_DAILY_CAP_G;
	return Math.min(Math.max(rounded, DAILY_CAP_MIN_G), MAX_FEED_GRAMS_PER_DAY_PER_DEVICE);
}

export interface DailyCapInput {
	/** The pond's configured ceiling; null/undefined uses DEFAULT_DAILY_CAP_G. 0 = unlimited. */
	configuredCapG?: number | null;
	/** Physical hopper capacity, when calibrated. */
	hopperCapacityG?: number | null;
	/** Platform safety multiplier (0-1); may only lower the cap. */
	dailyCapFactor?: number | null;
}

/**
 * The one daily-cap calculation. Every server path (schedule save, manual feed,
 * calibration, prediction, pond edit) must call this instead of doing the
 * arithmetic itself, so a tightened platform cap and a raised farmer ceiling
 * cannot disagree between screens.
 *
 * A configured value of 0 is the explicit unlimited sentinel: this returns 0
 * and neither the platform factor nor the hopper imposes a daily ceiling. Every
 * caller must treat 0 as "no daily limit", never as "0 g allowed".
 */
export function resolveDailyCapG(input: DailyCapInput = {}): number {
	const configured = normalizeDailyCapG(input.configuredCapG);
	if (configured === 0) return 0;
	const factor =
		typeof input.dailyCapFactor === "number" && Number.isFinite(input.dailyCapFactor)
			? Math.min(Math.max(input.dailyCapFactor, 0), 1)
			: 1;
	const platformCapped = configured * factor;
	const hopper =
		typeof input.hopperCapacityG === "number" &&
		Number.isFinite(input.hopperCapacityG) &&
		input.hopperCapacityG > 0
			? input.hopperCapacityG
			: null;
	const capped = hopper === null ? platformCapped : Math.min(platformCapped, hopper);
	return Math.round(capped * 100) / 100;
}

export function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}
