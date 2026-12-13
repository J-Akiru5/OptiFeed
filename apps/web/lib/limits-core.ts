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
/** `max_grams_per_day` max: the daily hard guard (E38). */
export const MAX_FEED_GRAMS_PER_DAY_PER_DEVICE = 5000;
/** `max_dispense_ms` max: the ordinary relay ceiling (5 min). */
export const MAX_DISPENSE_MS = 300_000;
/** `calibration_max_grams` max: the most one calibration run may dispense. */
export const CALIBRATION_MAX_GRAMS = 5000;
/** `calibration_max_dispense_ms` max: calibration is the 10-minute exception. */
export const CALIBRATION_MAX_DISPENSE_MS = 600_000;

/**
 * The only gram cap is the daily ceiling (`resolveDailyCapG`).
 *
 * This constant is deliberately NOT a per-dose limit: it is the schema sanity
 * bound, equal to the daily hard guard, so malformed input (a typo or an attack
 * payload) is rejected. Any dose up to the remaining daily ceiling is valid.
 * The firmware's own per-dispense guard is a separate hardware safety check.
 */
export const MAX_ACCEPTED_FEED_GRAMS = 5000;

/**
 * The compiled equipment safety ceiling. It is deliberately a constant, not a
 * dashboard field: the firmware's own copy is authoritative and no remote
 * configuration may raise it. A configured `dailyCapG` is the *scheduled* soft
 * policy ceiling; this is the hard ceiling every source still respects.
 */
export const HARD_DAILY_CAP_G = MAX_FEED_GRAMS_PER_DAY_PER_DEVICE;

export type FeedAllowanceSource = "scheduled" | "dashboard" | "button" | "hand_fed" | "calibration";

export interface FeedingAllowanceInput {
	/** Where the prospective feed comes from. */
	source: FeedAllowanceSource;
	/** The scheduled soft ceiling (`resolveDailyCapG()`). */
	scheduledCapG?: number | null;
	/** The compiled equipment ceiling; defaults to `HARD_DAILY_CAP_G`. */
	hardCapG?: number | null;
	/** Actual scheduled grams already dispensed today. */
	scheduledUsedG?: number | null;
	/** Actual total grams already dispensed today (scheduled + manual). */
	totalUsedG?: number | null;
	/** Per-device policy flag: may a manual feed exceed the scheduled cap? */
	humanOverrideBypassesScheduledCap?: boolean;
}

export interface FeedingAllowance {
	source: FeedAllowanceSource;
	scheduledCapG: number;
	hardCapG: number;
	scheduledUsedG: number;
	totalUsedG: number;
	/** Scheduled allowance left (`scheduledCapG - scheduledUsedG`). */
	remainingScheduledG: number;
	/** Equipment safety allowance left (`hardCapG - totalUsedG`). */
	remainingHardG: number;
	/** Manual allowance left against the soft cap (`scheduledCapG - totalUsedG`). */
	softCapRemainingG: number;
	/** The most this source may dispense right now. */
	effectiveG: number;
	/** True when the manual override policy is active for this device. */
	manualOverrideAllowed: boolean;
	/** Which ceiling produced `effectiveG`, when it is exhausted. */
	blockedBy: "scheduled_cap" | "hard_cap" | null;
}

/**
 * The one source-aware allowance calculation.
 *
 * - `scheduled`: bounded by the scheduled soft cap and the hard cap.
 * - `dashboard` / `button` / `hand_fed`: bounded by the hard cap. They also
 *   respect the soft cap unless the device's human-override flag is on. The
 *   soft comparison uses *total* consumption, because a manual feed does not
 *   consume the scheduled allowance.
 * - `calibration`: equipment envelope only; calibration is not pond feeding.
 *
 * Callers must use actual dispensed grams (FeedEvent), not requested grams, for
 * both usage inputs. In-flight requests are added by the caller before calling.
 */
export function resolveFeedingAllowance(input: FeedingAllowanceInput): FeedingAllowance {
	const scheduledCapG = normalizeDailyCapG(input.scheduledCapG);
	const hardCapG = Math.min(
		Math.max(
			typeof input.hardCapG === "number" && Number.isFinite(input.hardCapG)
				? input.hardCapG
				: HARD_DAILY_CAP_G,
			1,
		),
		HARD_DAILY_CAP_G,
	);
	const scheduledUsedG =
		typeof input.scheduledUsedG === "number" &&
		Number.isFinite(input.scheduledUsedG) &&
		input.scheduledUsedG > 0
			? input.scheduledUsedG
			: 0;
	const totalUsedG =
		typeof input.totalUsedG === "number" &&
		Number.isFinite(input.totalUsedG) &&
		input.totalUsedG > scheduledUsedG
			? input.totalUsedG
			: scheduledUsedG;
	const remainingScheduledG = Math.max(0, scheduledCapG - scheduledUsedG);
	const remainingHardG = Math.max(0, hardCapG - totalUsedG);
	const softCapRemainingG = Math.max(0, scheduledCapG - totalUsedG);
	const isManual =
		input.source === "dashboard" || input.source === "button" || input.source === "hand_fed";
	const manualOverrideAllowed = isManual && input.humanOverrideBypassesScheduledCap === true;

	let effectiveG: number;
	let blockedBy: FeedingAllowance["blockedBy"] = null;

	if (input.source === "scheduled") {
		effectiveG = Math.min(remainingScheduledG, remainingHardG);
		if (remainingHardG <= 0) blockedBy = "hard_cap";
		else if (remainingScheduledG <= 0) blockedBy = "scheduled_cap";
	} else if (input.source === "calibration" || manualOverrideAllowed) {
		effectiveG = remainingHardG;
		if (remainingHardG <= 0) blockedBy = "hard_cap";
	} else {
		effectiveG = Math.min(softCapRemainingG, remainingHardG);
		if (remainingHardG <= 0) blockedBy = "hard_cap";
		else if (softCapRemainingG <= 0) blockedBy = "scheduled_cap";
	}

	return {
		source: input.source,
		scheduledCapG,
		hardCapG,
		scheduledUsedG,
		totalUsedG,
		remainingScheduledG,
		remainingHardG,
		softCapRemainingG,
		effectiveG,
		manualOverrideAllowed,
		blockedBy,
	};
}

export interface FeedNowLimit {
	/** The highest grams a manual Feed Now may dispense right now. */
	effectiveG: number;
	/** The resolved scheduled soft ceiling for this device. */
	dailyCapG: number;
	/** Grams already queued/dispensed today (Asia/Manila). */
	usedTodayG: number;
	/** What is left of the scheduled soft ceiling (never negative). */
	remainingDailyG: number;
	/** The compiled equipment ceiling. */
	hardCapG?: number;
	/** Actual scheduled grams already dispensed today. */
	scheduledUsedG?: number;
	/** Scheduled allowance left. */
	remainingScheduledG?: number;
	/** Manual allowance left against the soft cap. */
	softCapRemainingG?: number;
	/** Equipment safety allowance left. */
	remainingHardG?: number;
	/** True when the device's human-override policy is active. */
	manualOverrideAllowed?: boolean;
	/** Which ceiling produced `effectiveG`, when it is exhausted. */
	blockedBy?: FeedingAllowance["blockedBy"];
}

/**
 * Resolve the manual Feed Now ceiling (issue #387 / #398).
 *
 * The source-aware rule lives in `resolveFeedingAllowance`. This wrapper keeps
 * the older `dailyCapG`/`usedTodayG` fields for the UI and adds the policy and
 * hard-ceiling values the consumption card needs.
 */
export function resolveFeedNowLimitG(input: {
	/** The resolved scheduled soft ceiling (`resolveDailyCapG()`); defaults to the standard cap. */
	dailyCapG?: number | null;
	/** Grams already queued/dispensed today (Asia/Manila). */
	usedTodayG?: number | null;
	/** Actual scheduled grams already dispensed today. */
	scheduledUsedG?: number | null;
	/** The compiled equipment ceiling; defaults to 5,000 g. */
	hardCapG?: number | null;
	/** Per-device policy flag. */
	humanOverrideBypassesScheduledCap?: boolean;
}): FeedNowLimit {
	const allowance = resolveFeedingAllowance({
		source: "dashboard",
		scheduledCapG: input.dailyCapG,
		hardCapG: input.hardCapG,
		scheduledUsedG: input.scheduledUsedG,
		totalUsedG: input.usedTodayG,
		humanOverrideBypassesScheduledCap: input.humanOverrideBypassesScheduledCap,
	});

	return {
		effectiveG: allowance.effectiveG,
		dailyCapG: allowance.scheduledCapG,
		usedTodayG: allowance.totalUsedG,
		remainingDailyG: Math.max(0, allowance.scheduledCapG - allowance.totalUsedG),
		hardCapG: allowance.hardCapG,
		scheduledUsedG: allowance.scheduledUsedG,
		remainingScheduledG: allowance.remainingScheduledG,
		softCapRemainingG: allowance.softCapRemainingG,
		remainingHardG: allowance.remainingHardG,
		manualOverrideAllowed: allowance.manualOverrideAllowed,
		blockedBy: allowance.blockedBy,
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
	const hardRemaining = limit.remainingHardG ?? limit.effectiveG;
	const hardCap = limit.hardCapG ?? HARD_DAILY_CAP_G;
	const softRemaining =
		limit.manualOverrideAllowed === true
			? Number.POSITIVE_INFINITY
			: (limit.softCapRemainingG ?? limit.remainingDailyG);
	const hardIsBinding = limit.manualOverrideAllowed === true || hardRemaining <= softRemaining;

	if (hardIsBinding && limit.effectiveG <= hardRemaining + 1e-9) {
		return `Feed Now would exceed the equipment safety ceiling: ${formatFeedGrams(
			hardRemaining,
		)} g left of ${formatFeedGrams(hardCap)} g. The scheduled allowance (${formatFeedGrams(
			limit.dailyCapG,
		)} g/day) is separate and does not raise this physical limit.`;
	}

	return `Feed Now would exceed today's scheduled daily cap: ${formatFeedGrams(
		limit.remainingDailyG,
	)} g left of ${formatFeedGrams(
		limit.dailyCapG,
	)} g. A human override cannot bypass the equipment safety ceiling. Change the scheduled cap in Settings > Pond or the device daily ceiling in Settings > Hardware.`;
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
 * The one daily-cap calculation. Every server path (schedule save, manual feed,
 * calibration, prediction, pond edit) must call this instead of doing the
 * arithmetic itself, so a tightened platform cap and a raised farmer ceiling
 * cannot disagree between screens.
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
