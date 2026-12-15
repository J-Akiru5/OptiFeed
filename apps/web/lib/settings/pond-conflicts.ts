import { dailyFeedG, feedPerMealG, totalBiomassG } from "@/lib/feed-calc";
import type { PondSettingsField } from "./pond-fields";

/**
 * The pond-versus-device arithmetic behind issue #371.
 *
 * The pond settings (feeding rate, feeds per day, population, biomass) are the
 * source of truth: they produce the grams the feeder must dispense. The device
 * has a relay-time window (`gramsPerSecond x maxDispenseMs`) that can disagree
 * with a per-meal dose; there is no daily gram ceiling. This module only
 * computes the disagreement. It never writes and never relaxes a limit; the
 * caller shows the conflict and links to the device setting.
 *
 * It is intentionally free of Prisma and `"use server"` so the client form can
 * run the same arithmetic live and a unit test can pin every boundary.
 */

/** Two decimal grams; anything smaller is float noise, not a conflict. */
const EPSILON_G = 0.005;

export interface PondFeedPreview {
	status: "ready" | "no-population" | "no-biomass";
	biomassG: number | null;
	dailyG: number | null;
	perMealG: number | null;
	/**
	 * Meals x rounded per-meal grams: the daily total the device will actually
	 * be scheduled for. It can differ from `dailyG` by a cent because
	 * `gramsPerFeeding` is stored rounded.
	 */
	scheduledDailyG: number | null;
}

export interface PondFeedInput {
	population: number | null | undefined;
	avgWeightKg: number | null | undefined;
	feedingRatePct: number;
	feedsPerDay: number;
}

/**
 * The grams the pond settings ask for.
 *
 * A missing population or biomass is reported instead of guessed
 * (Amendment A-001, D8): no number is better than an invented feed figure.
 */
export function buildPondFeedPreview(input: PondFeedInput): PondFeedPreview {
	if (
		typeof input.population !== "number" ||
		!Number.isFinite(input.population) ||
		input.population <= 0
	) {
		return {
			status: "no-population",
			biomassG: null,
			dailyG: null,
			perMealG: null,
			scheduledDailyG: null,
		};
	}
	const biomassG = totalBiomassG(input.population, input.avgWeightKg ?? Number.NaN);
	if (biomassG === null) {
		return {
			status: "no-biomass",
			biomassG: null,
			dailyG: null,
			perMealG: null,
			scheduledDailyG: null,
		};
	}
	if (!Number.isFinite(input.feedingRatePct) || input.feedingRatePct < 0) {
		return {
			status: "no-biomass",
			biomassG,
			dailyG: null,
			perMealG: null,
			scheduledDailyG: null,
		};
	}

	const dailyG = dailyFeedG(biomassG, input.feedingRatePct);
	const perMealG =
		Number.isFinite(input.feedsPerDay) && input.feedsPerDay > 0
			? feedPerMealG(biomassG, input.feedingRatePct, input.feedsPerDay)
			: null;
	if (dailyG === null || perMealG === null) {
		return {
			status: "no-biomass",
			biomassG,
			dailyG: null,
			perMealG: null,
			scheduledDailyG: null,
		};
	}
	return {
		status: "ready",
		biomassG,
		dailyG,
		perMealG,
		scheduledDailyG: Math.round(perMealG * input.feedsPerDay * 100) / 100,
	};
}

export interface PondDeviceConstraints {
	deviceId: string;
	gramsPerSecond: number;
	maxDispenseMs: number;
}

export interface PondDeviceConstraintInput {
	deviceId: string;
	gramsPerSecond: number;
	maxDispenseMs: number;
}

/** Turn the device row plus the platform relay-time cap into the limits. */
export function buildPondDeviceConstraints(
	input: PondDeviceConstraintInput,
): PondDeviceConstraints {
	return {
		deviceId: input.deviceId,
		gramsPerSecond: input.gramsPerSecond,
		maxDispenseMs: input.maxDispenseMs,
	};
}

/**
 * Result codes for a dose check. `"daily-ceiling"` is retained only for the
 * legacy `effectiveDailyCapG` argument still passed by the #1046-owned
 * feeding derivation until it is reconciled; owned callers never pass it.
 */
export type PondConflictCode = "daily-ceiling" | "relay-time";

/** A conflict the pond settings form can show (relay time only). */
export type PondDeviceConflictCode = "relay-time";

/**
 * The biggest dose the feeder can run in one meal: the relay-time window.
 *
 * `gramsPerSecond × maxDispenseMs` is a hardware limit, not a gram cap — it
 * says how long the relay may stay closed. `null` when the device has no rate
 * at all, so no window exists and no check applies.
 *
 * Issue #430: the write paths used to check the dose that was *stored* and then
 * write a newly *derived* one, so a dose the feeder could not run still reached
 * it. Every check and every write now uses this one number.
 */
export function maxDosePerMealG(constraints: {
	gramsPerSecond: number;
	maxDispenseMs: number;
}): number | null {
	if (!Number.isFinite(constraints.gramsPerSecond) || constraints.gramsPerSecond <= 0) return null;
	if (!Number.isFinite(constraints.maxDispenseMs) || constraints.maxDispenseMs <= 0) return null;
	return constraints.gramsPerSecond * (constraints.maxDispenseMs / 1000);
}

/**
 * Which limit a candidate per-meal dose breaks.
 *
 * The relay window is the hardware limit: a meal the feeder cannot finish in
 * one relay run. There is no daily gram ceiling. `effectiveDailyCapG` is a
 * temporary legacy input for the #1046-owned feeding derivation; owned callers
 * never pass it.
 */
export function detectDoseViolation({
	grams,
	feedsPerDay,
	constraints,
}: {
	grams: number;
	feedsPerDay: number;
	constraints: {
		gramsPerSecond: number;
		maxDispenseMs: number;
		/** @deprecated Legacy compatibility only; removed with the daily ceiling. */
		effectiveDailyCapG?: number;
	};
}): PondConflictCode | null {
	if (!Number.isFinite(grams) || grams <= 0) return null;

	const maxDoseG = maxDosePerMealG(constraints);
	if (maxDoseG !== null && grams > maxDoseG + EPSILON_G) return "relay-time";

	const legacyCapG = constraints.effectiveDailyCapG;
	if (typeof legacyCapG === "number" && Number.isFinite(legacyCapG)) {
		const dailyG = grams * feedsPerDay;
		if (Number.isFinite(dailyG) && dailyG > legacyCapG + EPSILON_G) {
			return "daily-ceiling";
		}
	}
	return null;
}

export interface PondDeviceConflict {
	code: PondDeviceConflictCode;
	/** The pond field whose value produces this conflict. */
	field: PondSettingsField;
	deviceId: string;
	/** The pond's daily or per-meal amount, depending on `code`. */
	pondValueG: number;
	/** The device's effective ceiling or maximum dose. */
	deviceValueG: number;
	/** `data-help` anchor of the device control to open. */
	target: string;
	/** Locale-less route that holds the control. */
	route: string;
	/** Route plus hash, so a reload still scrolls to the control. */
	href: string;
	/** True only when changing a device *setting* can reach the pond value. */
	canUsePondValue: boolean;
	/** The value the "Use pond value" button writes, already inside safe bounds. */
	pondValueToApplyG: number | null;
	/** The pond value itself is above a hard maximum, so it cannot be applied. */
	aboveHardMax: boolean;
	/** For a relay-time conflict: the fewest meals that fit the window. */
	suggestedFeedsPerDay: number | null;
}

export const HARDWARE_SETTINGS_ROUTE = "/dashboard/settings/hardware";

/** The calibration control on the hardware screen. */
export const CALIBRATION_TARGET = "calibration-form";

export function calibrationHref(): string {
	return `${HARDWARE_SETTINGS_ROUTE}#calibration`;
}

/**
 * Every way the pond's feed plan disagrees with the device's limits.
 *
 * Returns an empty list when the preview is not ready (no population/biomass):
 * a missing number is not a conflict.
 */
export function detectPondDeviceConflicts(
	preview: PondFeedPreview,
	constraints: PondDeviceConstraints,
): PondDeviceConflict[] {
	if (preview.status !== "ready" || preview.perMealG === null) {
		return [];
	}

	const conflicts: PondDeviceConflict[] = [];
	const dailyG = preview.scheduledDailyG ?? preview.dailyG ?? 0;
	const perMealG = preview.perMealG;
	const base = {
		deviceId: constraints.deviceId,
		route: HARDWARE_SETTINGS_ROUTE,
	};

	const maxDoseG = maxDosePerMealG(constraints);
	if (maxDoseG !== null && maxDoseG > 0 && perMealG > maxDoseG + EPSILON_G) {
		// More meals is the pond-side fix; a calibration is a measurement, so it
		// is never "applied" from here. The card links to the calibration control.
		const suggested = Math.ceil(dailyG / maxDoseG);
		conflicts.push({
			...base,
			code: "relay-time",
			field: "feedsPerDay",
			pondValueG: perMealG,
			deviceValueG: maxDoseG,
			target: CALIBRATION_TARGET,
			href: calibrationHref(),
			canUsePondValue: false,
			pondValueToApplyG: null,
			aboveHardMax: false,
			suggestedFeedsPerDay: suggested > 0 && suggested <= 24 ? suggested : null,
		});
	}

	return conflicts;
}

/** Field errors returned by the server, keyed by the field they belong to. */
export type PondSettingsErrorCode =
	| "rate_min"
	| "rate_max"
	| "feeds_min"
	| "feeds_max"
	| "interval_min"
	| "interval_max"
	| "population_min"
	| "population_max"
	| "area_invalid"
	| "depth_invalid"
	| "price_invalid"
	| "invalid_number";

export interface PondSettingsFieldError {
	field: PondSettingsField;
	code: PondSettingsErrorCode;
	/** English fallback for logs/tests; the form renders `errors.<code>`. */
	message: string;
}

export const POND_SETTINGS_ERROR_KEYS: Record<PondSettingsErrorCode, string> = {
	rate_min: "errors.rateMin",
	rate_max: "errors.rateMax",
	feeds_min: "errors.feedsMin",
	feeds_max: "errors.feedsMax",
	interval_min: "errors.intervalMin",
	interval_max: "errors.intervalMax",
	population_min: "errors.populationMin",
	population_max: "errors.populationMax",
	area_invalid: "errors.areaInvalid",
	depth_invalid: "errors.depthInvalid",
	price_invalid: "errors.priceInvalid",
	invalid_number: "errors.invalidNumber",
};

export function pondFieldError(
	field: PondSettingsField,
	code: PondSettingsErrorCode,
	message: string,
): PondSettingsFieldError {
	return { field, code, message };
}
