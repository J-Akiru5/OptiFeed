import { describe, expect, it } from "vitest";
import {
	DEFAULT_FEED_TYPE_SEEDS,
	defaultFeedTypeInput,
	getDefaultFeedType,
	missingDefaultFeedTypes,
	recommendFeedProfile,
} from "@/lib/feeding/feed-types";

const BANDED = DEFAULT_FEED_TYPE_SEEDS.map((seed) => ({
	id: seed.key,
	name: seed.label,
	minAvgWeightG: seed.minAvgWeightG,
	maxAvgWeightG: seed.maxAvgWeightG,
}));

describe("default feed types (#1055)", () => {
	it("ships the four starting points, not a fixed catalogue", () => {
		expect(DEFAULT_FEED_TYPE_SEEDS.map((seed) => seed.key)).toEqual([
			"smass",
			"starter",
			"grower",
			"finisher",
		]);
		expect(DEFAULT_FEED_TYPE_SEEDS.map((seed) => seed.label)).toEqual([
			"SMASS",
			"Starter",
			"Grower",
			"Finisher",
		]);
	});

	it("produces editable seed inputs with bands", () => {
		for (const seed of DEFAULT_FEED_TYPE_SEEDS) {
			const input = defaultFeedTypeInput(seed.key);
			expect(input.name).toBe(seed.label);
			expect(input.classification).toBe(seed.label);
			expect(input.minAvgWeightG).toBe(seed.minAvgWeightG);
			expect(input.maxAvgWeightG).toBe(seed.maxAvgWeightG);
		}
		expect(getDefaultFeedType("grower").label).toBe("Grower");
	});

	it("lists only the defaults not already covered by name or classification", () => {
		const missing = missingDefaultFeedTypes([
			{ name: "Grower", classification: "Grower" },
			{ name: "Starter feed", classification: "starter" },
		]);
		expect(missing).toEqual(["smass", "finisher"]);
		expect(missingDefaultFeedTypes([])).toEqual(["smass", "starter", "grower", "finisher"]);
	});
});

describe("recommendFeedProfile", () => {
	it.each([
		[0, "smass"],
		[9.99, "smass"],
		[10, "starter"],
		[99.9, "starter"],
		[100, "grower"],
		[499.9, "grower"],
		[500, "finisher"],
		[2500, "finisher"],
	] as const)("recommends %s g → %s", (grams, expected) => {
		expect(recommendFeedProfile(BANDED, grams)?.id).toBe(expected);
	});

	it("prefers a narrower custom band over an overlapping broad band", () => {
		const custom = {
			id: "custom",
			name: "Grower Plus",
			minAvgWeightG: 150,
			maxAvgWeightG: 300,
		};
		expect(recommendFeedProfile([...BANDED, custom], 200)?.id).toBe("custom");
	});

	it("ignores types without a band and unusable weights", () => {
		expect(
			recommendFeedProfile(
				[{ id: "no-band", name: "Custom", minAvgWeightG: null, maxAvgWeightG: null }],
				200,
			),
		).toBeNull();
		expect(recommendFeedProfile(BANDED, null)).toBeNull();
		expect(recommendFeedProfile(BANDED, undefined)).toBeNull();
		expect(recommendFeedProfile(BANDED, Number.NaN)).toBeNull();
		expect(recommendFeedProfile(BANDED, -1)).toBeNull();
	});
});
