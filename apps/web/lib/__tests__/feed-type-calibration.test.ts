import { describe, expect, it } from "vitest";
import {
	FEED_TYPES,
	type CalibrationRunDto,
	type FeedProfileDto,
	feedTypeCalibrationInputSchema,
	feedTypeSchema,
	isDispenseRateWithinEnvelope,
	isFeedType,
	matchFeedType,
	selectProfileForFeedType,
	summarizeFeedTypeCalibration,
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
		classification: "grower",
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

describe("feed-type catalogue (#1047)", () => {
	it("lists the four feed types in display order", () => {
		expect(FEED_TYPES).toEqual(["SMASS", "Starter", "Finisher", "Grower"]);
	});

	it("validates catalogue values only", () => {
		for (const feedType of FEED_TYPES) {
			expect(isFeedType(feedType)).toBe(true);
			expect(feedTypeSchema.parse(feedType)).toBe(feedType);
		}
		expect(isFeedType("grower")).toBe(false);
		expect(isFeedType(" Layer ")).toBe(false);
		expect(isFeedType(null)).toBe(false);
		expect(() => feedTypeSchema.parse("Layer")).toThrow();
	});

	it("matches names case-insensitively after trimming", () => {
		expect(matchFeedType("Grower")).toBe("Grower");
		expect(matchFeedType("  grower  ")).toBe("Grower");
		expect(matchFeedType("SMASS")).toBe("SMASS");
		expect(matchFeedType("smass")).toBe("SMASS");
		expect(matchFeedType("Finisher")).toBe("Finisher");
		expect(matchFeedType("Starter")).toBe("Starter");
		expect(matchFeedType("Layer")).toBeNull();
		expect(matchFeedType("Grower pellets")).toBeNull();
	});
});

describe("selectProfileForFeedType", () => {
	it("prefers an exact name match over a classification-only match", () => {
		const byClassification = profile({
			id: "profile-a",
			name: "Finisher feed",
			classification: "Grower",
		});
		const byName = profile({ id: "profile-z", name: " grower ", classification: "other" });
		expect(selectProfileForFeedType([byClassification, byName], "Grower")?.id).toBe("profile-z");
	});

	it("falls back to a classification match when no name matches", () => {
		const candidate = profile({
			id: "profile-a",
			name: "Finisher feed",
			classification: "  GROWER ",
		});
		expect(selectProfileForFeedType([candidate], "Grower")?.id).toBe("profile-a");
	});

	it("returns null when the farm has no matching profile", () => {
		const grower = profile({ id: "profile-g", name: "Grower", classification: "grower" });
		expect(selectProfileForFeedType([grower], "SMASS")).toBeNull();
		expect(selectProfileForFeedType([], "Grower")).toBeNull();
	});

	it("is deterministic when two profiles match at the same level", () => {
		const b = profile({ id: "profile-b", name: "Starter", classification: "starter" });
		const a = profile({ id: "profile-a", name: "starter", classification: "starter" });
		expect(selectProfileForFeedType([b, a], "Starter")?.id).toBe("profile-a");
	});
});

describe("summarizeFeedTypeCalibration", () => {
	it("flags a missing profile before anything else", () => {
		const result = summarizeFeedTypeCalibration({
			feedType: "Finisher",
			profile: null,
			runs: [run({ id: "orphan" })],
			pendingCount: 2,
			deviceCount: 3,
		});
		expect(result).toMatchObject({
			feedType: "Finisher",
			profile: null,
			status: "missing_profile",
			rateGPerSecond: null,
			lastCalibratedAt: null,
			testDurationMs: null,
			testMeasuredGrams: null,
			calibratedDeviceCount: 0,
			deviceCount: 3,
			pendingCount: 2,
		});
	});

	it("reports uncalibrated when only unaccepted or zero-rate runs exist", () => {
		const acceptedWithZeroRate = run({
			id: "run-zero",
			accepted: true,
			gramsPerSecond: 0,
		});
		const pendingOnly = summarizeFeedTypeCalibration({
			feedType: "SMASS",
			profile: profile({ name: "SMASS", classification: "smass" }),
			runs: [run({ id: "run-pending", accepted: false })],
			pendingCount: 1,
			deviceCount: 2,
		});
		expect(pendingOnly.status).toBe("uncalibrated");
		expect(pendingOnly.rateGPerSecond).toBeNull();
		expect(pendingOnly.pendingCount).toBe(1);

		const zeroRate = summarizeFeedTypeCalibration({
			feedType: "SMASS",
			profile: profile({ name: "SMASS", classification: "smass" }),
			runs: [acceptedWithZeroRate],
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

	it("breaks timestamp ties on run id, mirroring selectLatestAcceptedCalibration", () => {
		const low = run({ id: "run-a", gramsPerSecond: 3 });
		const high = run({ id: "run-z", gramsPerSecond: 7 });
		const result = summarizeFeedTypeCalibration({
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

describe("feedTypeCalibrationInputSchema", () => {
	const valid = { feedType: "Grower", durationMs: 3_000, measuredGrams: 25 };

	it("accepts a positive whole-millisecond test", () => {
		expect(feedTypeCalibrationInputSchema.parse(valid)).toEqual(valid);
		expect(
			feedTypeCalibrationInputSchema.parse({ ...valid, deviceId: " device-1 " }).deviceId,
		).toBe("device-1");
	});

	it("rejects zero and negative duration or measured grams", () => {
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
	});

	it("rejects out-of-range grams and unknown feed types", () => {
		expect(
			feedTypeCalibrationInputSchema.safeParse({
				...valid,
				measuredGrams: CALIBRATION_ACTUAL_GRAMS_MAX + 0.1,
			}).success,
		).toBe(false);
		expect(feedTypeCalibrationInputSchema.safeParse({ ...valid, feedType: "Layer" }).success).toBe(
			false,
		);
	});
});
