import { aggregateFishSamples } from "@/lib/growth/fish-sample-aggregate";
import { describe, expect, it } from "vitest";

/**
 * The batch header must agree with the individual rows after a create, edit or
 * delete. These cases mirror the Log Sample form's individual-mode math.
 */
describe("aggregateFishSamples", () => {
	it("returns zeros for an empty batch", () => {
		expect(aggregateFishSamples([])).toEqual({
			sampleCount: 0,
			sampleWeightKg: 0,
			avgWeightKg: 0,
			sampleLengthCm: 0,
		});
	});

	it("sums grams into kilograms and averages per fish", () => {
		const result = aggregateFishSamples([
			{ weightGrams: 262, lengthCm: 30.3 },
			{ weightGrams: 220, lengthCm: 28.5 },
			{ weightGrams: 298, lengthCm: 31.4 },
		]);

		expect(result.sampleCount).toBe(3);
		expect(result.sampleWeightKg).toBeCloseTo(0.78, 6);
		expect(result.avgWeightKg).toBeCloseTo(0.26, 6);
		expect(result.sampleLengthCm).toBeCloseTo((30.3 + 28.5 + 31.4) / 3, 6);
	});

	it("ignores unmeasured lengths but still counts the fish", () => {
		const result = aggregateFishSamples([
			{ weightGrams: 100, lengthCm: 0 },
			{ weightGrams: 200, lengthCm: 20 },
			{ weightGrams: 300, lengthCm: 30 },
		]);

		expect(result.sampleCount).toBe(3);
		expect(result.sampleWeightKg).toBeCloseTo(0.6, 6);
		expect(result.avgWeightKg).toBeCloseTo(0.2, 6);
		expect(result.sampleLengthCm).toBeCloseTo(25, 6);
	});

	it("reports zero length when no fish was measured", () => {
		const result = aggregateFishSamples([{ weightGrams: 150, lengthCm: 0 }]);

		expect(result.sampleLengthCm).toBe(0);
		expect(result.avgWeightKg).toBeCloseTo(0.15, 6);
	});

	it("matches the form after one row is removed", () => {
		const rows = [
			{ weightGrams: 200, lengthCm: 28 },
			{ weightGrams: 300, lengthCm: 30 },
			{ weightGrams: 400, lengthCm: 32 },
		];
		const withoutMiddle = rows.filter((row) => row.weightGrams !== 300);
		const result = aggregateFishSamples(withoutMiddle);

		expect(result.sampleCount).toBe(2);
		expect(result.sampleWeightKg).toBeCloseTo(0.6, 6);
		expect(result.avgWeightKg).toBeCloseTo(0.3, 6);
		expect(result.sampleLengthCm).toBeCloseTo(30, 6);
	});
});
