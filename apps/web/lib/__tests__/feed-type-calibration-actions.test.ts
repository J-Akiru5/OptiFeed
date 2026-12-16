import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, mocks } = vi.hoisted(() => {
	const db = {
		farm: { findUnique: vi.fn() },
		feedProfile: {
			findMany: vi.fn(),
			findFirst: vi.fn(),
			create: vi.fn(),
			update: vi.fn(),
		},
		calibrationRun: {
			findMany: vi.fn(),
			findFirst: vi.fn(),
			count: vi.fn(),
			create: vi.fn(),
			update: vi.fn(),
		},
		calibrationTestSeries: { findFirst: vi.fn(), create: vi.fn() },
		energyDevice: { findFirst: vi.fn(), findMany: vi.fn() },
		deviceStateEvent: { create: vi.fn() },
		$transaction: vi.fn(),
	};
	db.$transaction.mockImplementation(async (callback: (tx: typeof db) => unknown) => callback(db));
	return {
		db,
		mocks: {
			requireTenantAdmin: vi.fn(),
			requireWriteAccess: vi.fn(),
			requirePermission: vi.fn(),
			getCurrentPondOwnerId: vi.fn(),
			getCurrentUser: vi.fn(),
			revalidatePath: vi.fn(),
		},
	};
});

vi.mock("@/lib/prisma", () => ({ default: db }));
vi.mock("@/lib/auth/tenant-admin", () => ({ requireTenantAdmin: mocks.requireTenantAdmin }));
vi.mock("@/lib/auth/permissions", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/auth/session", () => ({
	getCurrentPondOwnerId: mocks.getCurrentPondOwnerId,
	getCurrentUser: mocks.getCurrentUser,
	requireWriteAccess: mocks.requireWriteAccess,
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

import { ActionDeniedError } from "@/lib/auth/action-denial";
import {
	listFeedTypeCalibrations,
	saveFeedTypeCalibration,
	saveFeedTypeCalibrationSeries,
} from "@/lib/actions/feed-profiles";
import type {
	CalibrationRunRecord,
	CalibrationTestSeriesRecord,
	FeedProfileRecord,
	FeedTypeCalibrationSeriesInput,
} from "@/lib/feeding/profiles";

const CREATED = new Date("2026-12-01T00:00:00.000Z");
const RUN_AT = new Date("2026-12-10T08:00:00.000Z");

function profileRecord(overrides: Partial<FeedProfileRecord> = {}): FeedProfileRecord {
	return {
		id: "profile-grower",
		farmId: "farm-1",
		name: "Grower",
		classification: "grower",
		minAvgWeightG: 100,
		maxAvgWeightG: 500,
		pelletSizeMm: 2.5,
		description: null,
		archivedAt: null,
		createdAt: CREATED,
		updatedAt: CREATED,
		...overrides,
	};
}

function calibrationRecord(overrides: Partial<CalibrationRunRecord> = {}): CalibrationRunRecord {
	return {
		id: "run-1",
		deviceId: "device-1",
		feedProfileId: "profile-grower",
		durationMs: 3_000,
		measuredGrams: 25,
		gramsPerSecondAfter: 25 / 3,
		accepted: true,
		createdById: "user-1",
		createdAt: RUN_AT,
		...overrides,
	};
}

const growerProfile = profileRecord();
const smassProfile = profileRecord({
	id: "profile-smass",
	name: "SMASS",
	classification: "SMASS",
});

const SERIES_CREATED_AT = new Date("2026-12-15T10:00:00.000Z");

function seriesRecord(
	overrides: Partial<CalibrationTestSeriesRecord> = {},
): CalibrationTestSeriesRecord {
	return {
		id: "series-old",
		calibrationRunId: "run-old",
		sampleCount: 8,
		meanGrams: 140,
		medianGrams: 150,
		minGrams: 100,
		maxGrams: 160,
		rangeGrams: 60,
		sampleStdDevGrams: 22.360679775,
		meanRateGPerSecond: 14,
		medianRateGPerSecond: 15,
		minRateGPerSecond: 10,
		maxRateGPerSecond: 16,
		sampleStdDevRateGPerSecond: 2.2360679775,
		plusMinusGrams: 22.360679775,
		plusMinusRateGPerSecond: 2.2360679775,
		plusMinusPctOfMean: 15.971914125,
		recommendedRateGPerSecond: 15,
		selectedRateGPerSecond: 15,
		rateStrategy: "median",
		createdAt: SERIES_CREATED_AT,
		samples: [
			{
				sampleIndex: 1,
				measuredGrams: 100,
				rateGPerSecond: 10,
				deviationGrams: -40,
				deviationRateGPerSecond: -4,
			},
		],
		...overrides,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	db.$transaction.mockImplementation(async (callback: (tx: typeof db) => unknown) => callback(db));
	mocks.requireTenantAdmin.mockResolvedValue(undefined);
	mocks.requireWriteAccess.mockResolvedValue(undefined);
	mocks.requirePermission.mockResolvedValue(undefined);
	mocks.getCurrentPondOwnerId.mockResolvedValue("owner-1");
	mocks.getCurrentUser.mockResolvedValue({ id: "user-1" });
	db.farm.findUnique.mockResolvedValue({ id: "farm-1" });
	db.feedProfile.findMany.mockResolvedValue([growerProfile, smassProfile]);
	db.feedProfile.findFirst.mockResolvedValue(smassProfile);
	db.feedProfile.update.mockResolvedValue(growerProfile);
	db.calibrationRun.findMany.mockResolvedValue([]);
	db.calibrationRun.findFirst.mockResolvedValue(null);
	db.calibrationRun.count.mockResolvedValue(0);
	db.calibrationRun.update.mockResolvedValue(calibrationRecord());
	db.calibrationRun.create.mockImplementation(async ({ data }: { data: CalibrationRunRecord }) => ({
		id: "run-new",
		deviceId: data.deviceId,
		feedProfileId: data.feedProfileId,
		durationMs: data.durationMs,
		measuredGrams: data.measuredGrams,
		gramsPerSecondAfter: data.gramsPerSecondAfter,
		accepted: data.accepted,
		createdById: data.createdById,
		createdAt: new Date("2026-12-15T10:00:00.000Z"),
	}));
	db.calibrationTestSeries.findFirst.mockResolvedValue(null);
	db.calibrationTestSeries.create.mockImplementation(
		async ({
			data,
		}: {
			data: Record<string, unknown> & {
				samples: { create: CalibrationTestSeriesRecord["samples"] };
			};
		}) => ({
			id: "series-new",
			...data,
			samples: data.samples.create,
			createdAt: SERIES_CREATED_AT,
		}),
	);
	db.energyDevice.findFirst.mockResolvedValue({ id: "device-1" });
	db.energyDevice.findMany.mockResolvedValue([
		{ id: "device-1", label: "Feeder A" },
		{ id: "device-2", label: "Feeder B" },
	]);
	db.deviceStateEvent.create.mockResolvedValue({});
});

describe("listFeedTypeCalibrations", () => {
	it("is admin-only and fails closed before reading farm data", async () => {
		mocks.requireTenantAdmin.mockRejectedValue(new ActionDeniedError("wrong_role"));

		const result = await listFeedTypeCalibrations();

		expect(mocks.requireTenantAdmin).toHaveBeenCalledWith({ onDenied: "throw" });
		expect(result).toEqual({
			success: false,
			code: "wrong_role",
			error: "You do not have permission to make this change.",
		});
		expect(db.farm.findUnique).not.toHaveBeenCalled();
		expect(db.feedProfile.findMany).not.toHaveBeenCalled();
		expect(db.calibrationRun.findMany).not.toHaveBeenCalled();
	});

	it("returns every active profile with calibrated and uncalibrated rows", async () => {
		db.feedProfile.findMany.mockResolvedValue([
			growerProfile,
			smassProfile,
			profileRecord({ id: "profile-starter", name: "Starter feed", classification: "starter" }),
		]);
		db.calibrationRun.findMany.mockImplementation(
			async ({ where }: { where: { feedProfileId: string } }) => {
				if (where.feedProfileId === "profile-grower") {
					return [calibrationRecord({ feedProfileId: "profile-grower" })];
				}
				return [];
			},
		);
		db.calibrationRun.count.mockImplementation(
			async ({ where }: { where: { feedProfileId: string } }) =>
				where.feedProfileId === "profile-starter" ? 2 : 0,
		);

		const result = await listFeedTypeCalibrations();

		expect(mocks.requireTenantAdmin).toHaveBeenCalledWith({ onDenied: "throw" });
		expect(mocks.requirePermission).toHaveBeenCalledWith("view_dashboard");
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.devices).toEqual([
			{ id: "device-1", label: "Feeder A" },
			{ id: "device-2", label: "Feeder B" },
		]);
		expect(result.rows.map((row) => row.feedType)).toEqual(["Grower", "SMASS", "Starter feed"]);
		expect(result.rows.map((row) => row.status)).toEqual([
			"calibrated",
			"uncalibrated",
			"uncalibrated",
		]);
		const [grower, smass, starter] = result.rows;
		expect(grower).toMatchObject({
			feedProfileId: "profile-grower",
			profile: expect.objectContaining({ id: "profile-grower" }),
			status: "calibrated",
			rateGPerSecond: 25 / 3,
			testDurationMs: 3_000,
			testMeasuredGrams: 25,
			calibratedDeviceCount: 1,
			deviceCount: 2,
		});
		expect(smass).toMatchObject({
			feedProfileId: "profile-smass",
			profile: expect.objectContaining({ id: "profile-smass" }),
			rateGPerSecond: null,
			deviceCount: 2,
		});
		expect(starter).toMatchObject({
			feedProfileId: "profile-starter",
			profile: expect.objectContaining({ id: "profile-starter" }),
			pendingCount: 2,
		});
	});

	it("returns the saved series behind the newest accepted calibration for display and audit", async () => {
		db.feedProfile.findMany.mockResolvedValue([growerProfile]);
		db.calibrationRun.findMany.mockResolvedValue([
			calibrationRecord({
				id: "run-series",
				feedProfileId: "profile-grower",
				durationMs: 10_000,
				measuredGrams: 150,
				gramsPerSecondAfter: 15,
			}),
		]);
		db.calibrationTestSeries.findFirst.mockResolvedValue(
			seriesRecord({ calibrationRunId: "run-series" }),
		);

		const result = await listFeedTypeCalibrations();

		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(db.calibrationTestSeries.findFirst).toHaveBeenCalledWith({
			where: { calibrationRunId: "run-series" },
			select: expect.any(Object),
		});
		expect(result.rows[0]).toMatchObject({
			status: "calibrated",
			rateGPerSecond: 15,
			testDurationMs: 10_000,
			testMeasuredGrams: 150,
			latestSeries: {
				id: "series-old",
				calibrationRunId: "run-series",
				sampleCount: 8,
				meanGrams: 140,
				medianGrams: 150,
				rateStrategy: "median",
				selectedRateGPerSecond: 15,
				recommendedRateGPerSecond: 15,
			},
		});
		if (!result.success) return;
		expect(result.rows[0].latestSeries?.samples).toHaveLength(1);
	});
});

describe("saveFeedTypeCalibration", () => {
	const input = {
		feedProfileId: "profile-smass",
		durationMs: 3_000,
		measuredGrams: 25,
		deviceId: "device-1",
	};

	it("is admin-only, then write-gated and permission-gated on manage_schedule", async () => {
		const order: string[] = [];
		mocks.requireTenantAdmin.mockImplementation(async () => {
			order.push("tenantAdmin");
		});
		mocks.requireWriteAccess.mockImplementation(async () => {
			order.push("writeAccess");
		});
		mocks.requirePermission.mockImplementation(async () => {
			order.push("permission");
		});

		const result = await saveFeedTypeCalibration(input);

		expect(result.success).toBe(true);
		expect(order).toEqual(["tenantAdmin", "writeAccess", "permission"]);
		expect(mocks.requireTenantAdmin).toHaveBeenCalledWith({ onDenied: "throw" });
		expect(mocks.requirePermission).toHaveBeenCalledWith("manage_schedule");
	});

	it("refuses a non-admin before any write or database read", async () => {
		mocks.requireTenantAdmin.mockRejectedValue(new ActionDeniedError("wrong_role"));

		const result = await saveFeedTypeCalibration(input);

		expect(result).toEqual({
			success: false,
			code: "wrong_role",
			error: "You do not have permission to make this change.",
		});
		expect(mocks.requireWriteAccess).not.toHaveBeenCalled();
		expect(db.$transaction).not.toHaveBeenCalled();
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
	});

	it("returns a forbidden denial when manage_schedule is missing", async () => {
		mocks.requirePermission.mockRejectedValue(new Error("Forbidden"));

		const result = await saveFeedTypeCalibration(input);

		expect(result).toEqual({
			success: false,
			code: "forbidden",
			error: "You do not have permission to do that.",
		});
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
	});

	it("rejects zero, negative and out-of-envelope tests without writing a run", async () => {
		const cases = [
			{ ...input, measuredGrams: 0 },
			{ ...input, measuredGrams: -5 },
			{ ...input, durationMs: 0 },
			{ ...input, durationMs: -3_000 },
			{ ...input, durationMs: 2_500, measuredGrams: 1 }, // 0.4 g/s, below 0.5
			{ ...input, durationMs: 1_000, measuredGrams: 200 }, // 200 g/s, above 50
		];
		for (const candidate of cases) {
			const result = await saveFeedTypeCalibration(candidate);
			expect(result.success, JSON.stringify(candidate)).toBe(false);
		}
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
		expect(db.deviceStateEvent.create).not.toHaveBeenCalled();
	});

	it("names the measured rate when rejecting an out-of-range test", async () => {
		const result = await saveFeedTypeCalibration({
			...input,
			durationMs: 2_500,
			measuredGrams: 1,
		});
		expect(result).toEqual({
			success: false,
			error: expect.stringContaining("0.4 g/s is outside the supported 0.5–50 g/s range"),
		});
	});

	it("refuses when the selected feed type is missing or archived", async () => {
		db.feedProfile.findFirst.mockResolvedValue(null);

		const result = await saveFeedTypeCalibration(input);

		expect(result).toEqual({
			success: false,
			error: expect.stringContaining("Feed type not found or archived"),
		});
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
	});

	it("refuses a feeder that is not on the caller's farm", async () => {
		db.energyDevice.findFirst.mockResolvedValue(null);

		const result = await saveFeedTypeCalibration(input);

		expect(result).toEqual({ success: false, error: "Feeder not found for this farm." });
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
	});

	it("appends one accepted run for the selected feed type only, leaving other calibrations intact", async () => {
		const result = await saveFeedTypeCalibration(input);

		expect(result).toMatchObject({
			success: true,
			feedType: "SMASS",
			rateGPerSecond: 25 / 3,
			calibration: expect.objectContaining({
				id: "run-new",
				feedProfileId: "profile-smass",
				deviceId: "device-1",
				durationMs: 3_000,
				measuredGrams: 25,
				accepted: true,
			}),
		});
		expect(db.calibrationRun.create).toHaveBeenCalledOnce();
		expect(db.calibrationRun.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				deviceId: "device-1",
				feedProfileId: "profile-smass",
				sessionId: expect.any(String),
				attempt: 1,
				kind: "RATE_TEST",
				durationMs: 3_000,
				measuredGrams: 25,
				gramsPerSecondBefore: 0,
				gramsPerSecondAfter: 25 / 3,
				errorPct: null,
				accepted: true,
				createdById: "user-1",
			}),
			select: expect.any(Object),
		});
		// Never updates an existing run, a profile, or the Grower calibration.
		expect(db.calibrationRun.update).not.toHaveBeenCalled();
		expect(db.feedProfile.update).not.toHaveBeenCalled();
		expect(db.energyDevice.findFirst).toHaveBeenCalledWith({
			where: { id: "device-1", pond: { ownerId: "owner-1" } },
			orderBy: { createdAt: "asc" },
			select: { id: true },
		});
	});

	it("records the feed type, test basis and previous rate in the audit event", async () => {
		db.calibrationRun.findFirst.mockResolvedValue({
			id: "run-prev",
			gramsPerSecondAfter: 5,
		});

		const result = await saveFeedTypeCalibration(input);

		expect(result).toMatchObject({
			success: true,
			calibration: expect.objectContaining({ id: "run-new" }),
		});
		expect(db.calibrationRun.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				gramsPerSecondBefore: 5,
				errorPct: 66.67,
			}),
			select: expect.any(Object),
		});
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				deviceId: "device-1",
				eventType: "feed_calibration_created",
				source: "user",
				actorId: "user-1",
				farmId: "farm-1",
				metadata: expect.objectContaining({
					calibrationRunId: "run-new",
					feedProfileId: "profile-smass",
					feedType: "SMASS",
					durationMs: 3_000,
					measuredGrams: 25,
					gramsPerSecond: 25 / 3,
					accepted: true,
					method: "admin_feed_type",
					previousCalibrationRunId: "run-prev",
					previousGramsPerSecond: 5,
				}),
			}),
		});
	});

	it("revalidates the schedule, hardware and admin calibration pages", async () => {
		await saveFeedTypeCalibration(input);

		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(dashboard)/dashboard/schedule",
			"page",
		);
		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(dashboard)/dashboard/settings/hardware",
			"page",
		);
		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(admin)/admin/settings/calibration",
			"page",
		);
	});
});

describe("saveFeedTypeCalibrationSeries", () => {
	const demoInput = {
		feedProfileId: "profile-smass",
		durationMs: 10_000,
		samples: [100, 145, 120, 125, 160, 155, 160, 155],
		deviceId: "device-1",
	};

	it("is admin-only, then write-gated and permission-gated on manage_schedule", async () => {
		const order: string[] = [];
		mocks.requireTenantAdmin.mockImplementation(async () => {
			order.push("tenantAdmin");
		});
		mocks.requireWriteAccess.mockImplementation(async () => {
			order.push("writeAccess");
		});
		mocks.requirePermission.mockImplementation(async () => {
			order.push("permission");
		});

		const result = await saveFeedTypeCalibrationSeries(demoInput);

		expect(result.success).toBe(true);
		expect(order).toEqual(["tenantAdmin", "writeAccess", "permission"]);
		expect(mocks.requireTenantAdmin).toHaveBeenCalledWith({ onDenied: "throw" });
		expect(mocks.requirePermission).toHaveBeenCalledWith("manage_schedule");
	});

	it("refuses a non-admin before any read or write", async () => {
		mocks.requireTenantAdmin.mockRejectedValue(new ActionDeniedError("wrong_role"));

		const result = await saveFeedTypeCalibrationSeries(demoInput);

		expect(result).toEqual({
			success: false,
			code: "wrong_role",
			error: "You do not have permission to make this change.",
		});
		expect(mocks.requireWriteAccess).not.toHaveBeenCalled();
		expect(db.$transaction).not.toHaveBeenCalled();
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
		expect(db.calibrationTestSeries.create).not.toHaveBeenCalled();
	});

	it("returns a forbidden denial when manage_schedule is missing", async () => {
		mocks.requirePermission.mockRejectedValue(new Error("Forbidden"));

		const result = await saveFeedTypeCalibrationSeries(demoInput);

		expect(result).toEqual({
			success: false,
			code: "forbidden",
			error: "You do not have permission to do that.",
		});
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
		expect(db.calibrationTestSeries.create).not.toHaveBeenCalled();
	});

	it("rejects invalid samples, counts, durations and strategies without writing", async () => {
		const cases: FeedTypeCalibrationSeriesInput[] = [
			{ ...demoInput, samples: [] },
			{ ...demoInput, samples: Array.from({ length: 21 }, () => 150) },
			{ ...demoInput, samples: [100, 0] },
			{ ...demoInput, samples: [100, -5] },
			{ ...demoInput, samples: [100, Number.NaN] },
			{ ...demoInput, samples: [100, Number.POSITIVE_INFINITY] },
			{ ...demoInput, samples: [100, 6000] },
			{ ...demoInput, durationMs: 2_999 },
			{ ...demoInput, durationMs: 600_001 },
			{ ...demoInput, durationMs: 10_000.5 },
			{ ...demoInput, feedProfileId: " " },
		];
		for (const candidate of cases) {
			const result = await saveFeedTypeCalibrationSeries(candidate);
			expect(result.success, JSON.stringify(candidate)).toBe(false);
		}
		const badStrategy = {
			...demoInput,
			rateStrategy: "max",
		} as unknown as FeedTypeCalibrationSeriesInput;
		expect((await saveFeedTypeCalibrationSeries(badStrategy)).success).toBe(false);
		expect(db.$transaction).not.toHaveBeenCalled();
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
		expect(db.calibrationTestSeries.create).not.toHaveBeenCalled();
		expect(db.deviceStateEvent.create).not.toHaveBeenCalled();
	});

	it("rejects a chosen rate outside the dispense envelope without writing", async () => {
		const result = await saveFeedTypeCalibrationSeries({
			...demoInput,
			durationMs: 10_000,
			samples: [1],
		});

		expect(result).toEqual({
			success: false,
			error: expect.stringContaining(
				"Selected median rate 0.1 g/s is outside the supported 0.5–50 g/s range",
			),
		});
		expect(db.$transaction).not.toHaveBeenCalled();
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
		expect(db.calibrationTestSeries.create).not.toHaveBeenCalled();
	});

	it("refuses a missing/archived feed type or a feeder outside the farm", async () => {
		db.feedProfile.findFirst.mockResolvedValue(null);
		expect(await saveFeedTypeCalibrationSeries(demoInput)).toEqual({
			success: false,
			error: expect.stringContaining("Feed type not found or archived"),
		});

		db.feedProfile.findFirst.mockResolvedValue(smassProfile);
		db.energyDevice.findFirst.mockResolvedValue(null);
		expect(await saveFeedTypeCalibrationSeries(demoInput)).toEqual({
			success: false,
			error: "Feeder not found for this farm.",
		});
		expect(db.calibrationRun.create).not.toHaveBeenCalled();
		expect(db.calibrationTestSeries.create).not.toHaveBeenCalled();
	});

	it("saves the demo series with median as the recommended default and full audited statistics", async () => {
		const result = await saveFeedTypeCalibrationSeries(demoInput);

		expect(result).toMatchObject({
			success: true,
			feedType: "SMASS",
			rateGPerSecond: 15,
			rateStrategy: "median",
			calibration: {
				id: "run-new",
				feedProfileId: "profile-smass",
				deviceId: "device-1",
				durationMs: 10_000,
				measuredGrams: 150,
				gramsPerSecond: 15,
				accepted: true,
			},
			series: {
				id: "series-new",
				calibrationRunId: "run-new",
				sampleCount: 8,
				meanGrams: 140,
				medianGrams: 150,
				minGrams: 100,
				maxGrams: 160,
				rangeGrams: 60,
				meanRateGPerSecond: 14,
				medianRateGPerSecond: 15,
				minRateGPerSecond: 10,
				maxRateGPerSecond: 16,
				recommendedRateGPerSecond: 15,
				selectedRateGPerSecond: 15,
				rateStrategy: "median",
			},
		});
		if (!result.success) return;
		expect(result.series.sampleStdDevGrams ?? 0).toBeCloseTo(22.360679775, 9);
		expect(result.series.plusMinusGrams ?? 0).toBeCloseTo(22.360679775, 9);
		expect(result.series.plusMinusPctOfMean ?? 0).toBeCloseTo(15.971914125, 9);

		expect(db.$transaction).toHaveBeenCalledOnce();
		expect(db.calibrationRun.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				deviceId: "device-1",
				feedProfileId: "profile-smass",
				sessionId: expect.any(String),
				attempt: 1,
				kind: "RATE_TEST",
				durationMs: 10_000,
				measuredGrams: 150,
				gramsPerSecondBefore: 0,
				gramsPerSecondAfter: 15,
				errorPct: null,
				accepted: true,
				createdById: "user-1",
			}),
			select: expect.any(Object),
		});

		expect(db.calibrationTestSeries.create).toHaveBeenCalledOnce();
		const seriesCall = db.calibrationTestSeries.create.mock.calls[0][0] as {
			data: Record<string, unknown> & {
				samples: { create: Array<Record<string, unknown>> };
			};
			select: unknown;
		};
		expect(seriesCall.data).toMatchObject({
			calibrationRunId: "run-new",
			sampleCount: 8,
			meanGrams: 140,
			medianGrams: 150,
			minGrams: 100,
			maxGrams: 160,
			rangeGrams: 60,
			meanRateGPerSecond: 14,
			medianRateGPerSecond: 15,
			minRateGPerSecond: 10,
			maxRateGPerSecond: 16,
			recommendedRateGPerSecond: 15,
			selectedRateGPerSecond: 15,
			rateStrategy: "median",
		});
		expect(seriesCall.data.sampleStdDevGrams as number).toBeCloseTo(22.360679775, 9);
		expect(seriesCall.data.plusMinusPctOfMean as number).toBeCloseTo(15.971914125, 9);
		expect(seriesCall.data.samples.create).toHaveLength(8);
		expect(seriesCall.data.samples.create[0]).toEqual({
			sampleIndex: 1,
			measuredGrams: 100,
			rateGPerSecond: 10,
			deviationGrams: -40,
			deviationRateGPerSecond: -4,
		});
		expect(seriesCall.data.samples.create[7]).toEqual({
			sampleIndex: 8,
			measuredGrams: 155,
			rateGPerSecond: 15.5,
			deviationGrams: 15,
			deviationRateGPerSecond: 1.5,
		});
		expect(seriesCall.select).toEqual(expect.any(Object));

		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				deviceId: "device-1",
				eventType: "feed_calibration_created",
				source: "user",
				actorId: "user-1",
				farmId: "farm-1",
				metadata: expect.objectContaining({
					calibrationRunId: "run-new",
					calibrationSeriesId: "series-new",
					feedProfileId: "profile-smass",
					feedType: "SMASS",
					durationMs: 10_000,
					measuredGrams: 150,
					gramsPerSecond: 15,
					accepted: true,
					method: "admin_feed_type_series",
					rateStrategy: "median",
					sampleCount: 8,
					samples: demoInput.samples,
					meanGrams: 140,
					medianGrams: 150,
					recommendedRateGPerSecond: 15,
					selectedRateGPerSecond: 15,
					previousCalibrationRunId: null,
					previousGramsPerSecond: null,
				}),
			}),
		});
	});

	it("saves the explicitly chosen mean rate and keeps run measuredGrams in sync", async () => {
		const result = await saveFeedTypeCalibrationSeries({
			...demoInput,
			rateStrategy: "mean",
		});

		expect(result).toMatchObject({
			success: true,
			rateGPerSecond: 14,
			rateStrategy: "mean",
			calibration: { measuredGrams: 140, gramsPerSecond: 14 },
			series: {
				selectedRateGPerSecond: 14,
				rateStrategy: "mean",
				recommendedRateGPerSecond: 15,
				meanRateGPerSecond: 14,
				medianRateGPerSecond: 15,
			},
		});
		expect(db.calibrationRun.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				measuredGrams: 140,
				gramsPerSecondAfter: 14,
				accepted: true,
			}),
			select: expect.any(Object),
		});
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				metadata: expect.objectContaining({
					rateStrategy: "mean",
					measuredGrams: 140,
					gramsPerSecond: 14,
					selectedRateGPerSecond: 14,
				}),
			}),
		});
	});

	it("records change against the previous accepted rate and nominal errors in the audit event", async () => {
		db.calibrationRun.findFirst.mockResolvedValue({
			id: "run-prev",
			gramsPerSecondAfter: 10,
		});

		const result = await saveFeedTypeCalibrationSeries(demoInput);

		expect(result).toMatchObject({
			success: true,
			rateGPerSecond: 15,
			calibration: { measuredGrams: 150, gramsPerSecond: 15 },
		});
		expect(db.calibrationRun.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				gramsPerSecondBefore: 10,
				gramsPerSecondAfter: 15,
				errorPct: 50,
			}),
			select: expect.any(Object),
		});
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				metadata: expect.objectContaining({
					previousCalibrationRunId: "run-prev",
					previousGramsPerSecond: 10,
					meanErrorVsNominalPct: 40,
					recommendedErrorVsNominalPct: 50,
				}),
			}),
		});
	});

	it("saves a one-sample series with null spread and still persists its rate", async () => {
		const result = await saveFeedTypeCalibrationSeries({
			feedProfileId: "profile-smass",
			durationMs: 10_000,
			samples: [120],
			deviceId: "device-1",
		});

		expect(result).toMatchObject({
			success: true,
			rateGPerSecond: 12,
			calibration: { measuredGrams: 120, gramsPerSecond: 12, accepted: true },
			series: {
				sampleCount: 1,
				sampleStdDevGrams: null,
				plusMinusGrams: null,
				plusMinusRateGPerSecond: null,
				plusMinusPctOfMean: null,
				meanRateGPerSecond: 12,
				medianRateGPerSecond: 12,
				recommendedRateGPerSecond: 12,
				selectedRateGPerSecond: 12,
				samples: [
					{
						index: 1,
						measuredGrams: 120,
						rateGPerSecond: 12,
						deviationGrams: 0,
						deviationRateGPerSecond: 0,
					},
				],
			},
		});
		const seriesCall = db.calibrationTestSeries.create.mock.calls.at(-1)?.[0] as {
			data: { sampleStdDevGrams: unknown; samples: { create: unknown[] } };
		};
		expect(seriesCall.data.sampleStdDevGrams).toBeNull();
		expect(seriesCall.data.samples.create).toHaveLength(1);
	});

	it("revalidates the schedule, hardware and admin calibration pages", async () => {
		await saveFeedTypeCalibrationSeries(demoInput);

		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(dashboard)/dashboard/schedule",
			"page",
		);
		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(dashboard)/dashboard/settings/hardware",
			"page",
		);
		expect(mocks.revalidatePath).toHaveBeenCalledWith(
			"/[locale]/(admin)/admin/settings/calibration",
			"page",
		);
	});
});
