import { describe, expect, it } from "vitest";
import {
	calculateGramsPerSecond,
	calibrationRunInputSchema,
	feedProfileInputSchema,
	selectLatestAcceptedCalibration,
} from "@/lib/feeding/profiles";

const validProfile = {
	name: "  Grower pellets  ",
	classification: "  grower  ",
	pelletSizeMm: 2.5,
	description: "  For the current crop.  ",
};

describe("feed profile validation", () => {
	it("trims required text and optional description", () => {
		const result = feedProfileInputSchema.parse(validProfile);
		expect(result).toEqual({
			name: "Grower pellets",
			classification: "grower",
			minAvgWeightG: null,
			maxAvgWeightG: null,
			pelletSizeMm: 2.5,
			description: "For the current crop.",
		});
	});

	it.each([
		["name", { ...validProfile, name: "   " }],
		["classification", { ...validProfile, classification: "" }],
	])("requires %s", (_field, input) => {
		expect(feedProfileInputSchema.safeParse(input).success).toBe(false);
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
		"rejects invalid pellet size %s",
		(pelletSizeMm) => {
			expect(feedProfileInputSchema.safeParse({ ...validProfile, pelletSizeMm }).success).toBe(
				false,
			);
		},
	);

	it("allows omitted optional fields and normalizes blank description", () => {
		expect(
			feedProfileInputSchema.parse({
				name: "Starter",
				classification: "starter",
				description: "   ",
			}),
		).toEqual({
			name: "Starter",
			classification: "starter",
			minAvgWeightG: null,
			maxAvgWeightG: null,
			description: null,
			pelletSizeMm: null,
		});
	});

	it("accepts a minimum-only band and normalizes blank bands", () => {
		const openEnded = feedProfileInputSchema.parse({
			...validProfile,
			minAvgWeightG: 500,
			maxAvgWeightG: null,
		});
		expect(openEnded.minAvgWeightG).toBe(500);
		expect(openEnded.maxAvgWeightG).toBeNull();

		const full = feedProfileInputSchema.parse({
			...validProfile,
			minAvgWeightG: 100,
			maxAvgWeightG: 500,
		});
		expect(full.minAvgWeightG).toBe(100);
		expect(full.maxAvgWeightG).toBe(500);
	});

	it("does not accept a client-supplied farm as profile data", () => {
		const parsed = feedProfileInputSchema.parse({ ...validProfile, farmId: "another-farm" });
		expect(parsed).not.toHaveProperty("farmId");
	});
});

describe("calibration validation and calculation", () => {
	const validCalibration = {
		deviceId: "device-1",
		feedProfileId: "profile-1",
		durationMs: 3_000,
		measuredGrams: 25,
	};

	it("uses measured grams divided by duration seconds without rounding", () => {
		expect(calculateGramsPerSecond(3_000, 25)).toBe(25 / 3);
		expect(calculateGramsPerSecond(10_000, 12.5)).toBe(1.25);
	});

	it.each([0, -1, 1.5, Number.NaN])("rejects duration %s", (durationMs) => {
		expect(calibrationRunInputSchema.safeParse({ ...validCalibration, durationMs }).success).toBe(
			false,
		);
		expect(() => calculateGramsPerSecond(durationMs, 25)).toThrow();
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
		"rejects measured grams %s",
		(measuredGrams) => {
			expect(
				calibrationRunInputSchema.safeParse({ ...validCalibration, measuredGrams }).success,
			).toBe(false);
			expect(() => calculateGramsPerSecond(3_000, measuredGrams)).toThrow();
		},
	);

	it("requires both the feed profile and device", () => {
		expect(
			calibrationRunInputSchema.safeParse({ ...validCalibration, feedProfileId: "" }).success,
		).toBe(false);
		expect(
			calibrationRunInputSchema.safeParse({ ...validCalibration, deviceId: " " }).success,
		).toBe(false);
	});

	it("does not inherit an accepted flag from client input", () => {
		const parsed = calibrationRunInputSchema.parse({ ...validCalibration, accepted: true });
		expect(parsed).not.toHaveProperty("accepted");
	});
});

describe("latest accepted calibration selection", () => {
	const run = (id: string, createdAt: string, accepted: boolean) => ({
		id,
		createdAt: new Date(createdAt),
		accepted,
	});

	it("ignores newer unaccepted attempts", () => {
		const accepted = run("accepted", "2026-12-14T08:00:00.000Z", true);
		const runs = [
			run("older", "2026-12-13T08:00:00.000Z", true),
			run("pending", "2026-12-15T08:00:00.000Z", false),
			accepted,
		];
		expect(selectLatestAcceptedCalibration(runs)).toBe(accepted);
		expect(runs[2]).toBe(accepted);
	});

	it("uses the id as a deterministic tie-breaker", () => {
		const first = run("run-a", "2026-12-14T08:00:00.000Z", true);
		const second = run("run-b", "2026-12-14T08:00:00.000Z", true);
		expect(selectLatestAcceptedCalibration([first, second])).toBe(second);
		expect(selectLatestAcceptedCalibration([second, first])).toBe(second);
	});

	it("returns null instead of inventing a rate when none is accepted", () => {
		expect(
			selectLatestAcceptedCalibration([run("pending", "2026-12-15T08:00:00.000Z", false)]),
		).toBeNull();
		expect(selectLatestAcceptedCalibration([])).toBeNull();
	});
});
