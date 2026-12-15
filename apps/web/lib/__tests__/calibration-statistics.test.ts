import { describe, expect, it } from "vitest";
import {
	CALIBRATION_RECOMMENDED_RATE_STRATEGY,
	computeCalibrationSeriesStatistics,
	selectCalibrationSeriesGrams,
	selectCalibrationSeriesRate,
} from "@/lib/calibration/statistics";

/**
 * Regression series from docs/calibrations/2026-12-15-demo-pond-2.md:
 * Demo Pond 2 Finisher, 10 s fixed-duration test, 8 weighed outputs.
 *
 * The record approximated the spread as 21.5 g (±16 %). The exact sample
 * standard deviation (n − 1) is sqrt(500) ≈ 22.3607 g and 15.97 % of the 140 g
 * mean — matching the record's ±16 %; the population value (n) would be
 * ≈ 20.9163 g. The module intentionally uses the n − 1 convention.
 */
const DEMO_SAMPLES = [100, 145, 120, 125, 160, 155, 160, 155];
const DEMO_DURATION_SECONDS = 10;

describe("computeCalibrationSeriesStatistics — 10 s / 8-sample demo series", () => {
	const stats = computeCalibrationSeriesStatistics(DEMO_SAMPLES, DEMO_DURATION_SECONDS);

	it("computes the required gram statistics", () => {
		expect(stats.sampleCount).toBe(8);
		expect(stats.totalGrams).toBe(1120);
		expect(stats.meanGrams).toBe(140);
		expect(stats.medianGrams).toBe(150);
		expect(stats.minGrams).toBe(100);
		expect(stats.maxGrams).toBe(160);
		expect(stats.rangeGrams).toBe(60);
	});

	it("computes the sample standard deviation (n − 1) and derived spread", () => {
		expect(stats.sampleStdDevGrams).not.toBeNull();
		expect(stats.sampleStdDevGrams ?? 0).toBeCloseTo(22.360679775, 9);
		expect(stats.coefficientOfVariationPct ?? 0).toBeCloseTo(15.971914125, 9);
		expect(stats.standardErrorGrams ?? 0).toBeCloseTo(7.90569415, 9);
		expect(stats.confidence95HalfWidthGrams ?? 0).toBeCloseTo(18.693996117, 6);
		expect(stats.plusMinusGrams).toBeCloseTo(22.360679775, 9);
		expect(stats.plusMinusPctOfMean ?? 0).toBeCloseTo(15.971914125, 9);
	});

	it("computes mean, median, min/max and spread rates", () => {
		expect(stats.meanRateGPerSecond).toBe(14);
		expect(stats.medianRateGPerSecond).toBe(15);
		expect(stats.minRateGPerSecond).toBe(10);
		expect(stats.maxRateGPerSecond).toBe(16);
		expect(stats.rangeRateGPerSecond).toBe(6);
		expect(stats.sampleStdDevRateGPerSecond ?? 0).toBeCloseTo(2.2360679775, 9);
		expect(stats.plusMinusRateGPerSecond ?? 0).toBeCloseTo(2.2360679775, 9);
	});

	it("recommends the median rate so one outlier cannot dominate the save", () => {
		expect(stats.recommendedStrategy).toBe(CALIBRATION_RECOMMENDED_RATE_STRATEGY);
		expect(stats.recommendedStrategy).toBe("median");
		expect(stats.recommendedRateGPerSecond).toBe(15);
	});

	it("preserves sample order and reports per-sample rate and deviations from the mean", () => {
		expect(stats.samples.map((sample) => sample.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
		expect(stats.samples.map((sample) => sample.measuredGrams)).toEqual(DEMO_SAMPLES);

		const first = stats.samples[0];
		expect(first.rateGPerSecond).toBe(10);
		expect(first.deviationGrams).toBe(-40);
		expect(first.deviationRateGPerSecond).toBe(-4);
		expect(first.deviationPctOfMean).toBeCloseTo(-28.571428571, 6);

		const last = stats.samples[7];
		expect(last.measuredGrams).toBe(155);
		expect(last.rateGPerSecond).toBe(15.5);
		expect(last.deviationGrams).toBe(15);
		expect(last.deviationRateGPerSecond).toBe(1.5);

		// Deviations sum to zero around the mean.
		const sum = stats.samples.reduce((total, sample) => total + sample.deviationGrams, 0);
		expect(sum).toBeCloseTo(0, 10);
	});
});

describe("computeCalibrationSeriesStatistics — edge cases", () => {
	it("defines spread as null for a single sample instead of inventing zero", () => {
		const stats = computeCalibrationSeriesStatistics([120], 10);
		expect(stats.sampleCount).toBe(1);
		expect(stats.meanGrams).toBe(120);
		expect(stats.medianGrams).toBe(120);
		expect(stats.minGrams).toBe(120);
		expect(stats.maxGrams).toBe(120);
		expect(stats.rangeGrams).toBe(0);
		expect(stats.sampleStdDevGrams).toBeNull();
		expect(stats.sampleStdDevRateGPerSecond).toBeNull();
		expect(stats.plusMinusGrams).toBeNull();
		expect(stats.plusMinusRateGPerSecond).toBeNull();
		expect(stats.plusMinusPctOfMean).toBeNull();
		expect(stats.coefficientOfVariationPct).toBeNull();
		expect(stats.standardErrorGrams).toBeNull();
		expect(stats.confidence95HalfWidthGrams).toBeNull();
		expect(stats.meanRateGPerSecond).toBe(12);
		expect(stats.medianRateGPerSecond).toBe(12);
		expect(stats.recommendedRateGPerSecond).toBe(12);
		expect(stats.samples[0]).toMatchObject({
			index: 1,
			measuredGrams: 120,
			rateGPerSecond: 12,
			deviationGrams: 0,
			deviationRateGPerSecond: 0,
			deviationPctOfMean: 0,
		});
	});

	it("reports zero spread for duplicate values with two or more samples", () => {
		const stats = computeCalibrationSeriesStatistics([50, 50, 50], 10);
		expect(stats.meanGrams).toBe(50);
		expect(stats.medianGrams).toBe(50);
		expect(stats.sampleStdDevGrams).toBe(0);
		expect(stats.plusMinusGrams).toBe(0);
		expect(stats.plusMinusRateGPerSecond).toBe(0);
		expect(stats.plusMinusPctOfMean).toBe(0);
		expect(stats.coefficientOfVariationPct).toBe(0);
		expect(stats.standardErrorGrams).toBe(0);
		expect(stats.confidence95HalfWidthGrams).toBe(0);
		expect(stats.recommendedRateGPerSecond).toBe(5);
		expect(stats.samples.every((sample) => sample.deviationGrams === 0)).toBe(true);
	});

	it("uses the middle value or the mean of the two middle values for the median", () => {
		expect(computeCalibrationSeriesStatistics([30, 10, 20], 10).medianGrams).toBe(20);
		expect(computeCalibrationSeriesStatistics([40, 10, 30, 20], 10).medianGrams).toBe(25);
		expect(computeCalibrationSeriesStatistics([20, 10], 10).medianGrams).toBe(15);
	});

	it("keeps full precision instead of rounding the saved rates or statistics", () => {
		const even = computeCalibrationSeriesStatistics([10.1, 10.2], 3);
		const expectedGrams = (10.1 + 10.2) / 2;
		expect(even.meanGrams).toBe(expectedGrams);
		expect(even.medianGrams).toBe(expectedGrams);
		expect(even.medianRateGPerSecond).toBe(expectedGrams / 3);
		expect(even.meanRateGPerSecond).toBe(expectedGrams / 3);

		const awkward = computeCalibrationSeriesStatistics([1, 2, 2], 7);
		const expectedMean = 5 / 3 / 7;
		expect(awkward.meanRateGPerSecond).toBe(expectedMean);
		expect(awkward.recommendedRateGPerSecond).toBe(2 / 7);
	});

	it("reports absolute and percentage error against an optional nominal rate", () => {
		const stats = computeCalibrationSeriesStatistics(DEMO_SAMPLES, DEMO_DURATION_SECONDS, {
			nominalRateGPerSecond: 15.5,
		});
		expect(stats.nominalRateGPerSecond).toBe(15.5);
		expect(stats.expectedGrams).toBe(155);
		expect(stats.meanErrorVsNominalPct).toBeCloseTo(((14 - 15.5) / 15.5) * 100, 10);
		expect(stats.recommendedErrorVsNominalPct).toBeCloseTo(((15 - 15.5) / 15.5) * 100, 10);

		const withoutNominal = computeCalibrationSeriesStatistics(DEMO_SAMPLES, 10);
		expect(withoutNominal.nominalRateGPerSecond).toBeNull();
		expect(withoutNominal.expectedGrams).toBeNull();
		expect(withoutNominal.meanErrorVsNominalPct).toBeNull();
		expect(withoutNominal.recommendedErrorVsNominalPct).toBeNull();
	});

	it("rejects empty, non-positive, non-finite and invalid-duration inputs", () => {
		expect(() => computeCalibrationSeriesStatistics([], 10)).toThrow(/at least one sample/);
		expect(() => computeCalibrationSeriesStatistics([0], 10)).toThrow(/Sample 1/);
		expect(() => computeCalibrationSeriesStatistics([1, -2], 10)).toThrow(/Sample 2/);
		expect(() => computeCalibrationSeriesStatistics([Number.NaN], 10)).toThrow(/Sample 1/);
		expect(() => computeCalibrationSeriesStatistics([Number.POSITIVE_INFINITY], 10)).toThrow(
			/Sample 1/,
		);
		expect(() => computeCalibrationSeriesStatistics([10], 0)).toThrow(/Test duration/);
		expect(() => computeCalibrationSeriesStatistics([10], -5)).toThrow(/Test duration/);
		expect(() => computeCalibrationSeriesStatistics([10], Number.NaN)).toThrow(/Test duration/);
		expect(() =>
			computeCalibrationSeriesStatistics([10], 10, { nominalRateGPerSecond: 0 }),
		).toThrow(/Nominal rate/);
		expect(() =>
			computeCalibrationSeriesStatistics([10], 10, { nominalRateGPerSecond: -1 }),
		).toThrow(/Nominal rate/);
	});

	it("keeps statistics deterministic across repeated calls", () => {
		expect(computeCalibrationSeriesStatistics(DEMO_SAMPLES, 10)).toEqual(
			computeCalibrationSeriesStatistics(DEMO_SAMPLES, 10),
		);
	});
});

describe("selectCalibrationSeriesRate / selectCalibrationSeriesGrams", () => {
	const stats = computeCalibrationSeriesStatistics(DEMO_SAMPLES, DEMO_DURATION_SECONDS);

	it("selects the requested statistic without re-rounding", () => {
		expect(selectCalibrationSeriesRate(stats, "median")).toBe(15);
		expect(selectCalibrationSeriesRate(stats, "mean")).toBe(14);
		expect(selectCalibrationSeriesGrams(stats, "median")).toBe(150);
		expect(selectCalibrationSeriesGrams(stats, "mean")).toBe(140);
	});

	it("selects the same value for a single sample under either strategy", () => {
		const single = computeCalibrationSeriesStatistics([12.3], 3);
		expect(selectCalibrationSeriesRate(single, "median")).toBe(12.3 / 3);
		expect(selectCalibrationSeriesRate(single, "mean")).toBe(12.3 / 3);
		expect(selectCalibrationSeriesGrams(single, "median")).toBe(12.3);
		expect(selectCalibrationSeriesGrams(single, "mean")).toBe(12.3);
	});
});
