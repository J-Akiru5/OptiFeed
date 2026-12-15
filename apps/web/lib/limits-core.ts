/**
 * Zod-free limit helpers. Client components import these directly so the
 * validation library stays out of their first-load bundle; `lib/limits.ts`
 * re-exports everything here for server code.
 */

/**
 * Mirrors of the firmware safety envelope (#662).
 *
 * `firmware/firmware-main/config.h` is authoritative: the device refuses any
 * value outside these bounds, so the app's own checks must use the same
 * numbers. This block is the app's only copy of them - every other app constant
 * whose bound comes from the firmware is derived here or re-exported from here,
 * never re-typed. `__tests__/firmware-config.test.ts` parses the header and
 * fails when one of these drifts, so a firmware change cannot silently leave
 * the dashboard validating against an old bound.
 */
/** `max_grams_per_day` max: the firmware envelope mirror (kept for the config contract). */
export const MAX_FEED_GRAMS_PER_DAY_PER_DEVICE = 5000;
/** `max_dispense_ms` max: the ordinary relay ceiling (5 min). */
export const MAX_DISPENSE_MS = 300_000;
/** `calibration_max_grams` max: the most one calibration run may dispense. */
export const CALIBRATION_MAX_GRAMS = 5000;
/** `calibration_max_dispense_ms` max: calibration is the 10-minute exception. */
export const CALIBRATION_MAX_DISPENSE_MS = 600_000;

/**
 * Schema sanity bound for a feed amount (typo / attack payload guard).
 *
 * There is no daily or per-meal gram cap. This bound only rejects impossible
 * input; the firmware's own relay-time and hardware guards are separate.
 */
export const MAX_ACCEPTED_FEED_GRAMS = 5000;

/**
 * Legacy shape still consumed by the #1046-owned feeding UI until it is
 * reconciled. The server no longer produces a limit (`getFeedNowLimitForDevice`
 * returns null), so the pages render no cap hint.
 */
export interface FeedNowLimit {
	/** The highest grams a manual Feed Now may dispense right now. */
	effectiveG: number;
	/** Legacy daily ceiling field; unused. */
	dailyCapG: number;
	/** Grams already queued/dispensed today (Asia/Manila). */
	usedTodayG: number;
	/** What is left of the daily ceiling (never negative). */
	remainingDailyG: number;
}

/** Grams for a message: one decimal at most, never a thousands separator. */
export function formatFeedGrams(value: number): string {
	if (!Number.isFinite(value)) return "—";
	return String(Math.round(value * 10) / 10);
}

export const DAILY_CAP_MIN_G = 500;
export const DEFAULT_DAILY_CAP_G = 2000;

/** Coerce any stored value into the writable window; null/invalid → the default. */
export function normalizeDailyCapG(value: number | null | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_DAILY_CAP_G;
	return Math.min(Math.max(Math.round(value), DAILY_CAP_MIN_G), MAX_FEED_GRAMS_PER_DAY_PER_DEVICE);
}

export interface DailyCapInput {
	/** The pond's configured ceiling; null/undefined uses DEFAULT_DAILY_CAP_G. */
	configuredCapG?: number | null;
	/** Physical hopper capacity, when calibrated. */
	hopperCapacityG?: number | null;
	/** Platform safety multiplier (0-1); may only lower the cap. */
	dailyCapFactor?: number | null;
}

/**
 * @deprecated The daily feed ceiling has been removed from every server path.
 *
 * Kept only as a temporary compatibility shim for #1046/#1047-owned files
 * (`lib/feeding/**`, `lib/actions/feeding-schedules.ts`,
 * `lib/actions/calibration.ts`) until their remaining calls are removed during
 * reconciliation. No file-owned-by this change calls it any more.
 */
export function resolveDailyCapG(input: DailyCapInput = {}): number {
	const configured = normalizeDailyCapG(input.configuredCapG);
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
