import { describe, expect, it } from "vitest";
import {
	STANDARD_FEED_TYPES,
	getStandardFeedType,
	matchFeedType,
	missingStandardFeedTypes,
	recommendFeedType,
	standardFeedTypeInput,
} from "@/lib/feeding/feed-types";

describe("standard feed types (#1046)", () => {
	it("ships SMASS, Starter, Grower and Finisher", () => {
		expect(STANDARD_FEED_TYPES.map((type) => type.key)).toEqual([
			"smass",
			"starter",
			"grower",
			"finisher",
		]);
		expect(STANDARD_FEED_TYPES.map((type) => type.label)).toEqual([
			"SMASS",
			"Starter",
			"Grower",
			"Finisher",
		]);
	});
});

describe("recommendFeedType", () => {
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
		expect(recommendFeedType(grams)).toBe(expected);
	});

	it("returns null when there is no usable weight", () => {
		expect(recommendFeedType(null)).toBeNull();
		expect(recommendFeedType(undefined)).toBeNull();
		expect(recommendFeedType(Number.NaN)).toBeNull();
		expect(recommendFeedType(-1)).toBeNull();
	});
});

describe("matchFeedType", () => {
	it("matches classification first, then name, case-insensitively", () => {
		expect(matchFeedType({ name: "Any", classification: "Finisher" })).toBe("finisher");
		expect(matchFeedType({ name: "Starter pellets", classification: "crumble" })).toBe("starter");
		expect(matchFeedType({ name: "SMASS", classification: "powder" })).toBe("smass");
		expect(matchFeedType({ name: "Grower 3mm", classification: "" })).toBe("grower");
	});

	it("returns null for custom profiles", () => {
		expect(matchFeedType({ name: "Custom mix", classification: "special" })).toBeNull();
		expect(matchFeedType({})).toBeNull();
	});
});

describe("standardFeedTypeInput", () => {
	it("produces a matchable profile input for each type", () => {
		for (const type of STANDARD_FEED_TYPES) {
			const input = standardFeedTypeInput(type.key);
			expect(input.name).toBe(type.label);
			expect(input.classification).toBe(type.label);
			expect(matchFeedType(input)).toBe(type.key);
			expect(input.description.length).toBeGreaterThan(0);
		}
		expect(getStandardFeedType("grower").label).toBe("Grower");
	});
});

describe("missingStandardFeedTypes", () => {
	it("lists only the standard types not already covered", () => {
		const missing = missingStandardFeedTypes([
			{ name: "Grower", classification: "Grower" },
			{ name: "Starter", classification: "starter pellets" },
		]);
		expect(missing).toEqual(["smass", "finisher"]);
	});

	it("reports all four when no profiles exist", () => {
		expect(missingStandardFeedTypes([])).toEqual(["smass", "starter", "grower", "finisher"]);
	});
});
