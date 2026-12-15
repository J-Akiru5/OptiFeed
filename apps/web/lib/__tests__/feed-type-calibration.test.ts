import { describe, expect, it } from "vitest";
import {
	type CalibrationRunDto,
	type FeedProfileDto,
	feedProfileInputSchema,
	feedTypeCalibrationInputSchema,
	isDispenseRateWithinEnvelope,
	summarizeFeedTypeCalibration,
	validateGrowthBand,
} from "@/lib/feeding/profiles";
import {
	CALIBRATION_ACTUAL_GRAMS_MAX,
	GRAMS_PER_SECOND_MAX,
	GRAMS_PER_SECOND_MIN,
} from "@/lib/limits";

function profile(overrides: Partial<FeedProfileDto> = {}): FeedProfileDto {
	return {
		id: "profile-1",
		farmId: "farm-1",
		name: "Grower",
		classification: "Grower",
		minAvgWeightG: 100,
		maxAvgWeightG: 500,
		pelletSizeMm: 2.5,
		description: null,
		archivedAt: null,
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: "2026-12-01T00:00:00.000Z",
		...overrides,
	};
}

function run(overrides: Partial<CalibrationRunDto> = {}): CalibrationRunDto {
	return {
		id: "run-1",
		deviceId: "device-1",
		feedProfileId: "profile-1",
		durationMs: 3_000,
		measuredGrams: 25,
		gramsPerSecond: 25 / 3,
		accepted: true,
		createdById: "user-1",
		createdAt: "2026-12-10T08:00:00.000Z",
		...overrides,
	};
}

describe("editable feed-type growth bands (#1055)", () => {
	it("allows a type with no band, or a full band", () => {
		expect(validateGrowthBand(null, null)).toBeNull();
		expect(validateGrowthBand(100, 500)).toBeNull();
		expect(validateGrowthBand(500, null)).toBeNull();
	});

	it("requires a minimum when a maximum is supplied, and a strict maximum", () => {
		expect(validateGrowthBand(100, null)).toBeNull();
		expect(validateGrowthBand(null, 500)).toMatch(/both growth-band values/i);
		expect(validateGrowthBand(500, 500)).toMatch(/greater than the minimum/i);
		expect(validateGrowthBand(500, 100)).toMatch(/greater than the minimum/i);
	});

	it("accepts optional band fields on the profile form", () => {
		const parsed = feedProfileInputSchema.parse({
			name: "Custom mix",
			classification: "Custom",
			minAvgWeightG: 150,
			maxAvgWeightG: 300,
			pelletSizeMm: 2,
			description: null,
		});
		expect(parsed.minAvgWeightG).toBe(150);
		expect(parsed.maxAvgWeightG).toBe(300);

		const blank = feedProfileInputSchema.parse({
			name: "No band",
			classification: "Custom",
		});
		expect(blank.minAvgWeightG).toBeNull();
		expect(blank.maxAvgWeightG).toBeNull();
	});
});

describe("summarizeFeedTypeCalibration", () => {
	it("flags a missing profile before anything else", () => {
		const result = summarizeFeedTypeCalibration({
			feedProfileId: "missing",
			feedType: "Custom",
			profile: null,
			runs: [run({ id: "orphan" })],
			pendingCount: 2,
			deviceCount: 3,
		});
		expect(result).toMatchObject({
			feedProfileId: "missing",
			feedType: "Custom",
			profile: null,
			status: "missing_profile",
			rateGPerSecond: null,
			calibratedDeviceCount: 0,
			deviceCount: 3,
			pendingCount: 2,
		});
	});

	it("reports uncalibrated when only unaccepted or zero-rate runs exist", () => {
		const pendingOnly = summarizeFeedTypeCalibration({
			feedProfileId: "profile-1",
			feedType: "Grower",
			profile: profile(),
			runs: [run({ id: "run-pending", accepted: false })],
			pendingCount: 1,
			deviceCount: 2,
		});
		expect(pendingOnly.status).toBe("uncalibrated");
		expect(pendingOnly.rateGPerSecond).toBeNull();
		expect(pendingOnly.pendingCount).toBe(1);

		const zeroRate = summarizeFeedTypeCalibration({
			feedProfileId: "profile-1",
			feedType: "Grower",
			profile: profile(),
			runs: [run({ id: "run-zero", gramsPerSecond: 0 })],
			pendingCount: 0,
			deviceCount: 2,
		});
		expect(zeroRate.status).toBe("uncalibrated");
		expect(zeroRate.rateGPerSecond).toBeNull();
	});

	it("uses the newest accepted run and ignores newer pending ones", () => {
		const newerPending = run({
			id: "run-z",
			accepted: false,
			createdAt: "2026-12-12T08:00:00.000Z",
			gramsPerSecond: 40,
		});
		const newestAccepted = run({
			id: "run-b",
			deviceId: "device-2",
			createdAt: "2026-12-11T08:00:00.000Z",
			durationMs: 2_000,
			measuredGrams: 10,
			gramsPerSecond: 5,
		});
		const olderAccepted = run({
			id: "run-a",
			createdAt: "2026-12-10T08:00:00.000Z",
			gramsPerSecond: 4,
		});
		const result = summarizeFeedTypeCalibration({
			feedProfileId: "profile-1",
			feedType: "Grower",
			profile: profile(),
			runs: [newestAccepted, olderAccepted, newerPending],
			pendingCount: 1,
			deviceCount: 3,
		});
		expect(result).toMatchObject({
			status: "calibrated",
			rateGPerSecond: 5,
			lastCalibratedAt: "2026-12-11T08:00:00.000Z",
			testDurationMs: 2_000,
			testMeasuredGrams: 10,
			calibratedDeviceCount: 2,
			deviceCount: 3,
			pendingCount: 1,
		});
	});

	it("breaks timestamp ties on run id", () => {
		const low = run({ id: "run-a", gramsPerSecond: 3 });
		const high = run({ id: "run-z", gramsPerSecond: 7 });
		const result = summarizeFeedTypeCalibration({
			feedProfileId: "profile-1",
			feedType: "Grower",
			profile: profile(),
			runs: [low, high],
			pendingCount: 0,
			deviceCount: 1,
		});
		expect(result.rateGPerSecond).toBe(7);
		expect(result.calibratedDeviceCount).toBe(1);
	});
});

describe("feedTypeCalibrationInputSchema", () => {
	const valid = { feedProfileId: "profile-1", durationMs: 3_000, measuredGrams: 25 };

	it("accepts a profile id and trims the optional device id", () => {
		expect(feedTypeCalibrationInputSchema.parse(valid)).toEqual(valid);
		expect(
			feedTypeCalibrationInputSchema.parse({ ...valid, deviceId: " device-1 " }).deviceId,
		).toBe("device-1");
	});

	it("rejects a missing profile id, zero/negative values and out-of-range grams", () => {
		expect(feedTypeCalibrationInputSchema.safeParse({ ...valid, feedProfileId: " " }).success).toBe(
			false,
		);
		for (const durationMs of [0, -1, 1.5, Number.NaN]) {
			expect(feedTypeCalibrationInputSchema.safeParse({ ...valid, durationMs }).success).toBe(
				false,
			);
		}
		for (const measuredGrams of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(feedTypeCalibrationInputSchema.safeParse({ ...valid, measuredGrams }).success).toBe(
				false,
			);
		}
		expect(
			feedTypeCalibrationInputSchema.safeParse({
				...valid,
				measuredGrams: CALIBRATION_ACTUAL_GRAMS_MAX + 0.1,
			}).success,
		).toBe(false);
	});
});

describe("isDispenseRateWithinEnvelope", () => {
	it("accepts the inclusive bounds feeding can compile", () => {
		expect(isDispenseRateWithinEnvelope(GRAMS_PER_SECOND_MIN)).toBe(true);
		expect(isDispenseRateWithinEnvelope(GRAMS_PER_SECOND_MAX)).toBe(true);
		expect(isDispenseRateWithinEnvelope(8.33)).toBe(true);
	});

	it("rejects zero, negative, out-of-range and non-finite rates", () => {
		expect(isDispenseRateWithinEnvelope(0)).toBe(false);
		expect(isDispenseRateWithinEnvelope(-1)).toBe(false);
		expect(isDispenseRateWithinEnvelope(GRAMS_PER_SECOND_MIN - 0.01)).toBe(false);
		expect(isDispenseRateWithinEnvelope(GRAMS_PER_SECOND_MAX + 0.01)).toBe(false);
		expect(isDispenseRateWithinEnvelope(Number.NaN)).toBe(false);
		expect(isDispenseRateWithinEnvelope(Number.POSITIVE_INFINITY)).toBe(false);
	});
});
