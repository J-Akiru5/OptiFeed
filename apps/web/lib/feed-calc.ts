function round2(n: number): number {
	// Epsilon guards float artifacts on exact half values (17.775 → 17.78).
	return Math.round((n + Math.abs(n) * 1e-9) * 100) / 100;
}

/**
 * Total biomass in grams: population × average body weight.
 *
 * A missing or invalid population returns null instead of assuming a fish
 * count. Amendment A-001 (D8): no automatic feed number may be produced from a
 * phantom population.
 */
export function totalBiomassG(
	population: number | null | undefined,
	avgWeightKg: number,
): number | null {
	if (typeof population !== "number" || !Number.isFinite(population) || population <= 0) {
		return null;
	}
	if (!Number.isFinite(avgWeightKg) || avgWeightKg <= 0) return null;
	return round2(avgWeightKg * 1000 * population);
}

/**
 * Daily Feed (g) = Total Biomass (g) × Feeding Rate (%)
 * e.g. 1,185g × 5% = 59.25g
 */
export function dailyFeedG(biomassG: number | null, feedingRatePct: number): number | null {
	if (biomassG === null) return null;
	return round2(biomassG * (feedingRatePct / 100));
}

/**
 * Feed per Meal (g) = Daily Feed (g) ÷ Feeds Per Day
 * e.g. 59.25g ÷ 2 = 29.63g
 */
export function feedPerMealG(
	biomassG: number | null,
	feedingRatePct: number,
	feedsPerDay: number,
): number | null {
	if (feedsPerDay <= 0) return 0;
	const daily = dailyFeedG(biomassG, feedingRatePct);
	if (daily === null) return null;
	return round2(daily / feedsPerDay);
}

/**
 * Daily total the saved schedule will dispense (#992).
 *
 * This is deliberately the device's own per-meal dose × feeds per day, not the
 * biomass recommendation: the strip pairs the saved dose with the total it
 * actually adds up to, so it never promises a ration the device is not set to
 * dispense. Returns null when the dose is unknown or feeds per day is invalid,
 * so the strip shows an em dash instead of inventing a total.
 */
export function dailyTotalFeedG(perFeedingG: number | null, feedsPerDay: number): number | null {
	if (perFeedingG === null || !Number.isFinite(perFeedingG)) return null;
	if (!Number.isFinite(feedsPerDay) || feedsPerDay <= 0) return null;
	return round2(perFeedingG * feedsPerDay);
}

/**
 * Grams for the control strip: thousands-grouped, at most two decimals, so
 * `2040` reads as `2,040` and the per-feeding and daily figures are easy to
 * compare. Unknown values render as an em dash, never as a made-up zero.
 */
export function formatFeedGramsGrouped(grams: number | null | undefined): string {
	if (typeof grams !== "number" || !Number.isFinite(grams)) return "—";
	return Math.max(0, grams).toLocaleString("en-US", { maximumFractionDigits: 2 });
}
