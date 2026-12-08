import { describe, expect, it } from "vitest";
import { dailyTotalFeedG, formatFeedGramsGrouped } from "../feed-calc";

/**
 * Issue #992: the dashboard strip used to show one unnamed "feed volume", so a
 * farmer could not tell a per-feeding dose from the day's total. The daily
 * total must come from the device's saved dose — the same number the next
 * feeding dispenses — never from the advisor's recommendation.
 */
describe("dailyTotalFeedG", () => {
	it("multiplies the saved per-meal dose by feeds per day", () => {
		expect(dailyTotalFeedG(2040, 2)).toBe(4080);
		expect(dailyTotalFeedG(29.63, 3)).toBe(88.89);
	});

	it("keeps a zero dose as zero instead of falling back to a recommendation", () => {
		expect(dailyTotalFeedG(0, 3)).toBe(0);
	});

	it("returns null when the saved dose is unknown", () => {
		expect(dailyTotalFeedG(null, 2)).toBeNull();
		expect(dailyTotalFeedG(Number.NaN, 2)).toBeNull();
		expect(dailyTotalFeedG(Number.POSITIVE_INFINITY, 2)).toBeNull();
	});

	it("returns null when feeds per day cannot make a schedule", () => {
		expect(dailyTotalFeedG(2040, 0)).toBeNull();
		expect(dailyTotalFeedG(2040, -2)).toBeNull();
		expect(dailyTotalFeedG(2040, Number.NaN)).toBeNull();
	});
});

describe("formatFeedGramsGrouped", () => {
	it("groups thousands so 2040 is readable as 2,040", () => {
		expect(formatFeedGramsGrouped(2040)).toBe("2,040");
		expect(formatFeedGramsGrouped(4080.25)).toBe("4,080.25");
	});

	it("keeps sub-kilogram precision at two decimals", () => {
		expect(formatFeedGramsGrouped(29.63)).toBe("29.63");
		expect(formatFeedGramsGrouped(0)).toBe("0");
	});

	it("never renders an unknown amount as a number", () => {
		expect(formatFeedGramsGrouped(null)).toBe("—");
		expect(formatFeedGramsGrouped(undefined)).toBe("—");
		expect(formatFeedGramsGrouped(Number.NaN)).toBe("—");
		expect(formatFeedGramsGrouped(Number.POSITIVE_INFINITY)).toBe("—");
	});

	it("clamps a negative amount to zero", () => {
		expect(formatFeedGramsGrouped(-5)).toBe("0");
	});
});
