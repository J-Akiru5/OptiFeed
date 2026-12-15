/**
 * Pure statistics for a multi-sample timed feed-test calibration series.
 *
 * A series is an ordered list of weighed outputs (grams) from repeated test
 * doses of the same known duration, e.g. a 10 s test with 8–10 samples. This
 * module has no database, UI or framework imports so both the admin form and
 * the server action compute the same numbers from the same samples.
 *
 * Conventions (kept consistent everywhere):
 * - Rates are `grams / durationSeconds`; no rounding is applied here. Callers
 *   round only for display, so the saved rate keeps the precision the samples
 *   support.
 * - Standard deviation is the **sample** standard deviation with the n − 1
 *   denominator (Bessel's correction). For a single sample it is undefined and
 *   reported as `null`; derived spread values (± error, CV, standard error and
 *   95% CI) are `null` too. They are never silently reported as zero.
 * - The 95% confidence interval half-width for the mean uses the two-sided
 *   Student t critical value for df = n − 1 (table below covers df 1–19, the
 *   range allowed by the 20-sample maximum; a 1.96 normal approximation is
 *   used only if the module is called with more than 20 samples).
 * - The recommended rate is the **median rate**. The median is robust to a
 *   single unusually high or low outlier sample, which is the failure the demo
 *   10 s record showed (a saved 15.5 g/s sat near the top of a ±16 % spread).
 *   The operator can still explicitly choose the mean; the server recomputes
 *   whichever statistic was chosen from the recorded samples.
 */

export const CALIBRATION_RATE_STRATEGIES = ["mean", "median"] as const;

export type CalibrationRateStrategy = (typeof CALIBRATION_RATE_STRATEGIES)[number];

/** The statistic the calibration flow recommends saving. */
export const CALIBRATION_RECOMMENDED_RATE_STRATEGY: CalibrationRateStrategy = "median";

export interface CalibrationSampleStatistics {
	/** 1-based position in the recorded series. */
	index: number;
	measuredGrams: number;
	rateGPerSecond: number;
	/** measuredGrams − meanGrams (positive means above the series mean). */
	deviationGrams: number;
	/** rateGPerSecond − meanRateGPerSecond. */
	deviationRateGPerSecond: number;
	/** deviationGrams / meanGrams × 100. */
	deviationPctOfMean: number;
}

export interface CalibrationSeriesStatistics {
	durationSeconds: number;
	sampleCount: number;
	totalGrams: number;
	meanGrams: number;
	medianGrams: number;
	minGrams: number;
	maxGrams: number;
	rangeGrams: number;
	/** Sample standard deviation (n − 1). null for a single sample. */
	sampleStdDevGrams: number | null;
	/** sampleStdDevGrams / meanGrams × 100. null for a single sample. */
	coefficientOfVariationPct: number | null;
	/** sampleStdDevGrams / sqrt(sampleCount). null for a single sample. */
	standardErrorGrams: number | null;
	/** Two-sided 95% Student-t half-width for the mean. null for a single sample. */
	confidence95HalfWidthGrams: number | null;
	meanRateGPerSecond: number;
	medianRateGPerSecond: number;
	minRateGPerSecond: number;
	maxRateGPerSecond: number;
	rangeRateGPerSecond: number;
	/** sampleStdDevGrams / durationSeconds. null for a single sample. */
	sampleStdDevRateGPerSecond: number | null;
	/** ± error around the mean: one sample standard deviation in grams. */
	plusMinusGrams: number | null;
	/** ± error around the mean rate: one sample standard deviation in g/s. */
	plusMinusRateGPerSecond: number | null;
	/** ± error as a percentage of the mean (= coefficient of variation). */
	plusMinusPctOfMean: number | null;
	nominalRateGPerSecond: number | null;
	expectedGrams: number | null;
	/** (meanRate − nominalRate) / nominalRate × 100. null without a nominal rate. */
	meanErrorVsNominalPct: number | null;
	/** (recommendedRate − nominalRate) / nominalRate × 100. null without a nominal rate. */
	recommendedErrorVsNominalPct: number | null;
	recommendedStrategy: CalibrationRateStrategy;
	recommendedRateGPerSecond: number;
	samples: CalibrationSampleStatistics[];
}

export interface CalibrationSeriesOptions {
	/**
	 * Optional nominal/expected rate (for example the previously accepted
	 * calibration rate). When supplied, absolute error against the nominal rate
	 * is reported without changing any of the series statistics.
	 */
	nominalRateGPerSecond?: number | null;
}

/** Two-sided 95% Student t critical values for df = 1..19. */
const T_CRITICAL_95: readonly number[] = [
	12.706204736, 4.30265273, 3.182446305, 2.776445105, 2.570581836, 2.446911851, 2.364624252,
	2.306004135, 2.262157163, 2.228138852, 2.20098516, 2.17881283, 2.160368656, 2.144786688,
	2.131449546, 2.119905299, 2.109815578, 2.10092204, 2.093024054,
];

function tCritical95(degreesOfFreedom: number): number {
	if (degreesOfFreedom < 1) {
		throw new Error("Degrees of freedom must be at least 1.");
	}
	return T_CRITICAL_95[degreesOfFreedom - 1] ?? 1.96;
}

function assertPositiveFinite(value: number, label: string): void {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new Error(`${label} must be a finite number greater than zero.`);
	}
}

function medianOfSorted(sorted: readonly number[]): number {
	const mid = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) {
		return sorted[mid];
	}
	return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Compute the full summary statistics and per-sample deviations for an ordered
 * series of weighed outputs. Throws on invalid input so callers never persist
 * NaN/Infinity; schema validation runs before this in the server action.
 */
export function computeCalibrationSeriesStatistics(
	samples: readonly number[],
	durationSeconds: number,
	options: CalibrationSeriesOptions = {},
): CalibrationSeriesStatistics {
	assertPositiveFinite(durationSeconds, "Test duration");
	if (!Array.isArray(samples) || samples.length === 0) {
		throw new Error("A calibration series needs at least one sample.");
	}
	for (let i = 0; i < samples.length; i += 1) {
		assertPositiveFinite(samples[i], `Sample ${i + 1}`);
	}

	const nominal = options.nominalRateGPerSecond;
	if (nominal !== undefined && nominal !== null) {
		assertPositiveFinite(nominal, "Nominal rate");
	}

	const sampleCount = samples.length;
	const sorted = [...samples].sort((a, b) => a - b);

	let totalGrams = 0;
	for (const value of samples) {
		totalGrams += value;
	}
	const meanGrams = totalGrams / sampleCount;
	const medianGrams = medianOfSorted(sorted);
	const minGrams = sorted[0];
	const maxGrams = sorted[sampleCount - 1];
	const rangeGrams = maxGrams - minGrams;

	let sumSquaredDeviations = 0;
	for (const value of samples) {
		const deviation = value - meanGrams;
		sumSquaredDeviations += deviation * deviation;
	}
	const sampleStdDevGrams =
		sampleCount > 1 ? Math.sqrt(sumSquaredDeviations / (sampleCount - 1)) : null;
	const coefficientOfVariationPct =
		sampleStdDevGrams !== null ? (sampleStdDevGrams / meanGrams) * 100 : null;
	const standardErrorGrams =
		sampleStdDevGrams !== null ? sampleStdDevGrams / Math.sqrt(sampleCount) : null;
	const confidence95HalfWidthGrams =
		standardErrorGrams !== null && sampleCount > 1
			? tCritical95(sampleCount - 1) * standardErrorGrams
			: null;

	const meanRateGPerSecond = meanGrams / durationSeconds;
	const medianRateGPerSecond = medianGrams / durationSeconds;
	const minRateGPerSecond = minGrams / durationSeconds;
	const maxRateGPerSecond = maxGrams / durationSeconds;
	const rangeRateGPerSecond = rangeGrams / durationSeconds;
	const sampleStdDevRateGPerSecond =
		sampleStdDevGrams !== null ? sampleStdDevGrams / durationSeconds : null;

	const recommendedStrategy = CALIBRATION_RECOMMENDED_RATE_STRATEGY;
	const recommendedRateGPerSecond = medianRateGPerSecond;

	const sampleStats: CalibrationSampleStatistics[] = samples.map((measuredGrams, position) => {
		const rateGPerSecond = measuredGrams / durationSeconds;
		const deviationGrams = measuredGrams - meanGrams;
		return {
			index: position + 1,
			measuredGrams,
			rateGPerSecond,
			deviationGrams,
			deviationRateGPerSecond: rateGPerSecond - meanRateGPerSecond,
			deviationPctOfMean: (deviationGrams / meanGrams) * 100,
		};
	});

	let nominalRateGPerSecond: number | null = null;
	let expectedGrams: number | null = null;
	let meanErrorVsNominalPct: number | null = null;
	let recommendedErrorVsNominalPct: number | null = null;
	if (nominal !== undefined && nominal !== null) {
		nominalRateGPerSecond = nominal;
		expectedGrams = nominal * durationSeconds;
		meanErrorVsNominalPct = ((meanRateGPerSecond - nominal) / nominal) * 100;
		recommendedErrorVsNominalPct = ((recommendedRateGPerSecond - nominal) / nominal) * 100;
	}

	return {
		durationSeconds,
		sampleCount,
		totalGrams,
		meanGrams,
		medianGrams,
		minGrams,
		maxGrams,
		rangeGrams,
		sampleStdDevGrams,
		coefficientOfVariationPct,
		standardErrorGrams,
		confidence95HalfWidthGrams,
		meanRateGPerSecond,
		medianRateGPerSecond,
		minRateGPerSecond,
		maxRateGPerSecond,
		rangeRateGPerSecond,
		sampleStdDevRateGPerSecond,
		plusMinusGrams: sampleStdDevGrams,
		plusMinusRateGPerSecond: sampleStdDevRateGPerSecond,
		plusMinusPctOfMean: coefficientOfVariationPct,
		nominalRateGPerSecond,
		expectedGrams,
		meanErrorVsNominalPct,
		recommendedErrorVsNominalPct,
		recommendedStrategy,
		recommendedRateGPerSecond,
		samples: sampleStats,
	};
}

/** The grams statistic (`mean` or `median`) chosen to back the saved rate. */
export function selectCalibrationSeriesGrams(
	statistics: CalibrationSeriesStatistics,
	strategy: CalibrationRateStrategy,
): number {
	return strategy === "mean" ? statistics.meanGrams : statistics.medianGrams;
}

/** The rate statistic (`mean` or `median`) chosen to save. */
export function selectCalibrationSeriesRate(
	statistics: CalibrationSeriesStatistics,
	strategy: CalibrationRateStrategy,
): number {
	return strategy === "mean" ? statistics.meanRateGPerSecond : statistics.medianRateGPerSecond;
}
