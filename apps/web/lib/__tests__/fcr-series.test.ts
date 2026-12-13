import {
	FCR_CHART_MIN_PAD,
	fcrBarHeightPct,
	fcrChartDomain,
	fcrIntervalWindows,
	fcrSeriesFromSamples,
} from "@/lib/growth/fcr-series";
import { describe, expect, it, vi } from "vitest";

/**
 * The module imports `lib/analytics/fcr.ts` for the formula, which pulls the
 * Prisma client in at import time. Nothing here queries the database: the feed
 * per interval is injected, exactly like the growth page injects
 * `feedGivenKgInWindow`.
 */
vi.mock("@/lib/prisma", () => ({
	default: {
		energyDevice: { findMany: vi.fn() },
		feedEvent: { aggregate: vi.fn() },
	},
}));

/** Nine in the morning in Asia/Manila, on the given August 2026 day. */
const manila = (day: number) => new Date(Date.UTC(2026, 7, day, 1, 0, 0));

const SAMPLES = [
	{ recordedAt: manila(1), avgWeightKg: 0.05 },
	{ recordedAt: manila(8), avgWeightKg: 0.08 },
	{ recordedAt: manila(15), avgWeightKg: 0.1 },
	{ recordedAt: manila(22), avgWeightKg: 0.13 },
	{ recordedAt: manila(29), avgWeightKg: 0.16 },
];

describe("fcrSeriesFromSamples (interval FCR)", () => {
	it("produces N-1 points from N biomass samples", async () => {
		const points = await fcrSeriesFromSamples(SAMPLES, 1000, () => 45);
		expect(points).toHaveLength(SAMPLES.length - 1);
	});

	it("computes feed / whole-pond biomass gain for every interval", async () => {
		// Gains: 0.03, 0.02, 0.03, 0.03 kg per fish × 1 000 fish.
		const feed = [45, 30, 60, 45];
		const points = await fcrSeriesFromSamples(SAMPLES, 1000, (_window, index) => feed[index]);

		expect(points.map((point) => point.biomassGainKg)).toEqual([30, 20, 30, 30]);
		expect(points.map((point) => point.fcr)).toEqual([1.5, 1.5, 2, 1.5]);
	});

	it("hands each interval the tiling feed window and links the samples", async () => {
		const windows: { from: Date; toExclusive: Date }[] = [];
		const points = await fcrSeriesFromSamples(SAMPLES, 1000, (window) => {
			windows.push(window);
			return 0;
		});

		expect(windows).toHaveLength(4);
		// Each window starts where the previous one ends: no double-counted day.
		for (let index = 1; index < windows.length; index += 1) {
			expect(windows[index].from.getTime()).toBe(windows[index - 1].toExclusive.getTime());
		}
		expect(points[0].from).toEqual(SAMPLES[0].recordedAt);
		expect(points[0].to).toEqual(SAMPLES[1].recordedAt);
		expect(points.at(-1)?.to).toEqual(SAMPLES.at(-1)?.recordedAt);
	});

	it("returns no points for fewer than two samples", async () => {
		const feed = vi.fn(() => 10);
		await expect(fcrSeriesFromSamples([], 1000, feed)).resolves.toEqual([]);
		await expect(fcrSeriesFromSamples(SAMPLES.slice(0, 1), 1000, feed)).resolves.toEqual([]);
		expect(feed).not.toHaveBeenCalled();
	});

	it("keeps the interval point but marks a flat pond as having no ratio", async () => {
		const points = await fcrSeriesFromSamples(
			[
				{ recordedAt: manila(1), avgWeightKg: 0.1 },
				{ recordedAt: manila(8), avgWeightKg: 0.1 },
			],
			1000,
			() => 50,
		);

		expect(points).toHaveLength(1);
		expect(points[0].fcr).toBeNull();
		expect(points[0].biomassGainKg).toBe(0);
	});

	it("has no ratio when the live count is unknown", async () => {
		const points = await fcrSeriesFromSamples(SAMPLES.slice(0, 2), null, () => 50);
		expect(points).toHaveLength(1);
		expect(points[0].fcr).toBeNull();
	});
});

describe("fcrIntervalWindows (Asia/Manila days)", () => {
	it("tiles the same window the headline FCR uses", () => {
		const windows = fcrIntervalWindows(SAMPLES);
		expect(windows).toHaveLength(SAMPLES.length - 1);
		// 00:00 Manila on Aug 1 through 00:00 Manila on Aug 30 (exclusive).
		expect(windows[0].from.toISOString()).toBe("2026-07-31T16:00:00.000Z");
		expect(windows.at(-1)?.toExclusive.toISOString()).toBe("2026-08-29T16:00:00.000Z");
		// The whole closing sampling day belongs to the last interval.
		expect(windows[1].from.toISOString()).toBe("2026-08-07T16:00:00.000Z");
	});

	it("is empty when an interval cannot exist", () => {
		expect(fcrIntervalWindows([])).toEqual([]);
		expect(fcrIntervalWindows(SAMPLES.slice(0, 1))).toEqual([]);
	});
});

describe("fcrChartDomain (normalised scale)", () => {
	it("pads the series range by 10 % of the spread", () => {
		const domain = fcrChartDomain([1.1, 1.8]);
		expect(domain?.min).toBeCloseTo(1.03, 10);
		expect(domain?.max).toBeCloseTo(1.87, 10);
	});

	it("never starts at zero unless the data does", () => {
		expect(fcrChartDomain([1.1, 1.45, 1.8])?.min).toBeGreaterThan(1);
	});

	it("pads equal values by the absolute minimum so they render mid-height", () => {
		const domain = fcrChartDomain([1.5, 1.5]);
		expect(domain?.min).toBeCloseTo(1.5 - FCR_CHART_MIN_PAD, 10);
		expect(domain?.max).toBeCloseTo(1.5 + FCR_CHART_MIN_PAD, 10);
		expect(fcrBarHeightPct(1.5, domain ?? { min: 1.4, max: 1.6 })).toBeCloseTo(50, 10);
	});

	it("handles a single value like a flat series", () => {
		expect(fcrChartDomain([1.7])?.min).toBeCloseTo(1.6, 10);
		expect(fcrChartDomain([1.7])?.max).toBeCloseTo(1.8, 10);
	});

	it("has no domain without a finite value", () => {
		expect(fcrChartDomain([])).toBeNull();
		expect(fcrChartDomain([Number.NaN, Number.POSITIVE_INFINITY])).toBeNull();
	});
});

describe("fcrBarHeightPct (bar geometry)", () => {
	const domain = { min: 1, max: 2 };

	it("maps the domain ends to 0 % and 100 %", () => {
		expect(fcrBarHeightPct(1, domain)).toBe(0);
		expect(fcrBarHeightPct(2, domain)).toBe(100);
		expect(fcrBarHeightPct(1.5, domain)).toBeCloseTo(50, 10);
	});

	it("gives the series minimum a visible, non-zero bar", () => {
		const seriesDomain = fcrChartDomain([1.1, 1.8]) ?? domain;
		const minHeight = fcrBarHeightPct(1.1, seriesDomain);
		expect(minHeight).toBeGreaterThan(0);
		expect(minHeight).toBeCloseTo((0.07 / 0.84) * 100, 6);
	});

	it("keeps different values at visibly different heights", () => {
		const seriesDomain = fcrChartDomain([1.1, 1.8]) ?? domain;
		const low = fcrBarHeightPct(1.15, seriesDomain);
		const high = fcrBarHeightPct(1.75, seriesDomain);
		expect(high - low).toBeGreaterThan(50);
	});

	it("clamps values outside the domain instead of overflowing the card", () => {
		expect(fcrBarHeightPct(0.5, domain)).toBe(0);
		expect(fcrBarHeightPct(9, domain)).toBe(100);
		expect(fcrBarHeightPct(Number.NaN, domain)).toBe(0);
	});

	it("cannot divide by a zero span", () => {
		expect(fcrBarHeightPct(1.5, { min: 1.5, max: 1.5 })).toBe(0);
	});
});
