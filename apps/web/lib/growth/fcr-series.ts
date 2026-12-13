import { computeFcr, feedWindowForSamples } from "@/lib/analytics/fcr";
import { startOfDayInTimeZone } from "@/lib/chart-windows";
import { PH_TZ } from "@/lib/constants";

/**
 * The FCR trend series for the growth dashboard.
 *
 * The chart used to plot stored `FcrReport` rows, but the in-app flow derives
 * FCR from feed and biomass logs and never writes those rows, so the chart went
 * empty (and, before that, showed only historical imports). A trend needs one
 * value per *sampling interval*: the biomass gain between two consecutive
 * samples against the feed dispensed in that same interval.
 *
 * Everything here consumes `lib/analytics/fcr.ts` rather than restating the
 * formula, so the chart and the headline number cannot disagree about what FCR
 * means. Nothing here writes `FcrReport` rows.
 */
export interface FcrSeriesSample {
	recordedAt: Date;
	/** Average body weight per fish, in kilograms. */
	avgWeightKg: number;
}

/** A half-open feed window: `from` inclusive, `toExclusive` exclusive. */
export interface FcrIntervalWindow {
	from: Date;
	toExclusive: Date;
}

export interface FcrSeriesPoint {
	/** The sampling that opens the interval. */
	from: Date;
	/** The sampling that closes the interval. */
	to: Date;
	/**
	 * Interval FCR, or null when the interval gained no biomass (a flat or
	 * shrinking pond has no ratio, exactly as `computeFcr` decides).
	 */
	fcr: number | null;
	/** Feed dispensed inside the interval, in kilograms. */
	feedGivenKg: number;
	/** Biomass gained inside the interval, in kilograms. */
	biomassGainKg: number;
}

/**
 * Split the overall feed window (first sampling day through the whole last
 * sampling day, `feedWindowForSamples`) into one window per interval.
 *
 * The windows tile the overall window exactly — each starts where the previous
 * one ends — so the interval feed sums to the feed the headline FCR uses. A
 * per-interval `feedWindowForSamples` pair would count each interior sampling
 * day twice.
 */
export function fcrIntervalWindows(
	samples: readonly FcrSeriesSample[],
	timeZone: string = PH_TZ,
): FcrIntervalWindow[] {
	if (samples.length < 2) return [];
	const overall = feedWindowForSamples(samples, timeZone);
	if (!overall) return [];

	const boundaries: Date[] = [overall.from];
	// Interior sampling days cut the tiling; the last window keeps the whole
	// closing day, which is why it ends at `toExclusive`.
	for (let index = 1; index < samples.length - 1; index += 1) {
		boundaries.push(startOfDayInTimeZone(samples[index].recordedAt, timeZone));
	}
	boundaries.push(overall.toExclusive);

	const windows: FcrIntervalWindow[] = [];
	for (let index = 0; index < boundaries.length - 1; index += 1) {
		windows.push({ from: boundaries[index], toExclusive: boundaries[index + 1] });
	}
	return windows;
}

/**
 * One point per consecutive pair of samples: N samples produce N-1 intervals.
 * `population` is the pond's live count, applied to both ends of the interval,
 * so the gain is the whole-pond biomass change rather than the handful of fish
 * that happened to be weighed.
 */
export async function fcrSeriesFromSamples(
	samples: readonly FcrSeriesSample[],
	population: number | null,
	feedGivenKgInWindow: (window: FcrIntervalWindow, index: number) => number | Promise<number>,
): Promise<FcrSeriesPoint[]> {
	const windows = fcrIntervalWindows(samples);
	const populationCount =
		population !== null && Number.isFinite(population) ? Math.max(0, population) : null;
	const feedPerInterval = await Promise.all(
		windows.map((window, index) => feedGivenKgInWindow(window, index)),
	);

	return samples.slice(0, -1).map((first, index) => {
		const last = samples[index + 1];
		const computation = computeFcr(
			feedPerInterval[index],
			populationCount === null ? null : { avgWeightKg: first.avgWeightKg, count: populationCount },
			populationCount === null ? null : { avgWeightKg: last.avgWeightKg, count: populationCount },
		);
		return {
			from: first.recordedAt,
			to: last.recordedAt,
			fcr: computation.fcr,
			feedGivenKg: computation.feedGivenKg,
			biomassGainKg: computation.biomassGainKg,
		};
	});
}

// ---------------------------------------------------------------------------
// Chart scale
// ---------------------------------------------------------------------------

/**
 * Padding is 10 % of the spread, and an absolute 0.1 when every value is the
 * same so a flat series still renders at mid height instead of dividing by a
 * zero span.
 */
export const FCR_CHART_PAD_FRACTION = 0.1;
export const FCR_CHART_MIN_PAD = 0.1;

export interface FcrChartDomain {
	min: number;
	max: number;
}

/**
 * The normalised domain: the series minimum/maximum with padding, never zero.
 * A zero-based axis compressed 1.1–1.8 into a few pixels, which is why every
 * bar looked the same height. The caller must show `min`/`max` as axis labels
 * so the reader is never misled about the baseline.
 */
export function fcrChartDomain(values: readonly number[]): FcrChartDomain | null {
	const finite = values.filter((value) => Number.isFinite(value));
	if (finite.length === 0) return null;
	const min = Math.min(...finite);
	const max = Math.max(...finite);
	const spread = max - min;
	const pad = spread > 0 ? spread * FCR_CHART_PAD_FRACTION : FCR_CHART_MIN_PAD;
	return { min: min - pad, max: max + pad };
}

/**
 * Height of a bar as a percentage of the bar area: the value's position inside
 * the normalised domain. The padding keeps the lowest value at roughly 8 % of
 * the area, so no bar collapses to nothing.
 */
export function fcrBarHeightPct(value: number, domain: FcrChartDomain): number {
	if (!Number.isFinite(value)) return 0;
	const span = domain.max - domain.min;
	if (!(span > 0)) return 0;
	const pct = ((value - domain.min) / span) * 100;
	return Math.min(100, Math.max(0, pct));
}
