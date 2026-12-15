import { MAX_ACCEPTED_FEED_GRAMS } from "@/lib/limits-core";

/**
 * How many grams "Dispense All" may queue (issue #1046).
 *
 * The button empties the hopper, but it never gets to ignore the safety rails
 * the dose path already enforces, so the amount is the *smallest* of:
 *
 * 1. the estimated feed left in the hopper (capacity x level %);
 * 2. what the relay can physically move inside `maxDispenseMs` at the
 *    calibrated rate;
 * 3. the per-request sanity bound (`MAX_ACCEPTED_FEED_GRAMS`).
 *
 * There is no daily gram ceiling (removed in #1053). The result is floored to
 * whole grams. It is computed here, as a pure function, so the dialog, the
 * tests and the server action cannot disagree — and so the number can be
 * unit-tested without a database. The action still re-runs the command path's
 * own relay-time, offline, safe-mode and duplicate checks before anything is
 * written.
 */

export interface DispenseAllInput {
	/** Hopper level 0-100; null when the device never reported one. */
	hopperLevelPercent: number | null;
	/** Calibrated hopper capacity in grams; null when not calibrated. */
	hopperCapacityG: number | null;
	/** Calibrated dispense rate; null/0 means the relay cap is not applied. */
	gramsPerSecond: number | null;
	/** Relay window cap in milliseconds (limits.maxDispenseMs). */
	maxDispenseMs: number;
}

export type DispenseAllFailureCode = "empty_hopper" | "below_minimum";

export type DispenseAllResult =
	| { ok: true; grams: number }
	| { ok: false; code: DispenseAllFailureCode; error: string };

/** True when the hopper reads empty; a null reading is *unknown*, not empty. */
export function isHopperEmpty(hopperLevelPercent: number | null): boolean {
	return typeof hopperLevelPercent === "number" && Number.isFinite(hopperLevelPercent)
		? hopperLevelPercent <= 0
		: false;
}

export function computeDispenseAllGrams(input: DispenseAllInput): DispenseAllResult {
	if (isHopperEmpty(input.hopperLevelPercent)) {
		return {
			ok: false,
			code: "empty_hopper",
			error: "The hopper is empty — refill it before dispensing all feed.",
		};
	}

	// Unknown hopper level/capacity means "cannot estimate", so it does not
	// clamp the dose: the relay cap and request sanity bound still do.
	const hopperG =
		typeof input.hopperCapacityG === "number" &&
		Number.isFinite(input.hopperCapacityG) &&
		input.hopperCapacityG > 0 &&
		typeof input.hopperLevelPercent === "number" &&
		Number.isFinite(input.hopperLevelPercent)
			? (input.hopperCapacityG * Math.min(100, Math.max(0, input.hopperLevelPercent))) / 100
			: Number.POSITIVE_INFINITY;

	const rateG =
		typeof input.gramsPerSecond === "number" &&
		Number.isFinite(input.gramsPerSecond) &&
		input.gramsPerSecond > 0 &&
		Number.isFinite(input.maxDispenseMs) &&
		input.maxDispenseMs > 0
			? input.gramsPerSecond * (input.maxDispenseMs / 1000)
			: Number.POSITIVE_INFINITY;

	const grams = Math.floor(Math.min(hopperG, rateG, MAX_ACCEPTED_FEED_GRAMS));

	if (grams < 1) {
		return {
			ok: false,
			code: "below_minimum",
			error: "There is not enough feed left to dispense (minimum 1 g).",
		};
	}

	return { ok: true, grams };
}
