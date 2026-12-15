import { Prisma, type PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { buildFeedEventMetadata, classificationForSource } from "@/lib/feeding/feed-event-metadata";

function mockPrisma(overrides: Record<string, unknown> = {}): PrismaClient {
	const base = {
		energyDevice: {
			findUnique: vi.fn().mockResolvedValue({ pond: { farmId: "farm-1" } }),
		},
		feedingSchedule: { findFirst: vi.fn().mockResolvedValue(null) },
		feedRequest: { findUnique: vi.fn().mockResolvedValue(null) },
		feedProfile: { findUnique: vi.fn().mockResolvedValue(null) },
		calibrationRun: { findFirst: vi.fn().mockResolvedValue(null) },
	};
	return { ...base, ...overrides } as unknown as PrismaClient;
}

describe("feed event classification", () => {
	it("maps each trigger source to its stored classification", () => {
		expect(classificationForSource("scheduled")).toBe("scheduled");
		expect(classificationForSource("dashboard")).toBe("manual");
		expect(classificationForSource("button")).toBe("manual");
		expect(classificationForSource("calibration")).toBe("calibration");
	});

	it("stores calibration provenance without a request lookup", async () => {
		const prisma = mockPrisma();
		const metadata = await buildFeedEventMetadata(prisma, {
			deviceId: "device-1",
			source: "calibration",
			grams: 42,
			targetDurationMs: 10_500,
			actualDurationMs: 10_420,
			actualGrams: 41.5,
			executionKey: "exec-1",
		});
		expect(metadata).toEqual({
			classification: "calibration",
			feedProfileId: null,
			feedingScheduleId: null,
			calibrationRunId: null,
			targetGrams: 42,
			targetDurationMs: 10_500,
			actualDurationMs: 10_420,
			actualGrams: 41.5,
			initiatedById: null,
			executionKey: "exec-1",
			deviceResponse: null,
			feedProfileSnapshot: Prisma.JsonNull,
		});
		expect(prisma.feedRequest.findUnique).not.toHaveBeenCalled();
	});

	it("links provenance through the feed request and snapshots the profile and calibration", async () => {
		const createdAt = new Date("2026-12-15T08:00:00.000Z");
		const prisma = mockPrisma({
			feedRequest: {
				findUnique: vi.fn().mockResolvedValue({
					feedProfileId: "profile-1",
					calibrationRuns: [{ id: "cal-1", feedProfileId: "profile-1" }],
				}),
			},
			feedProfile: {
				findUnique: vi.fn().mockResolvedValue({
					id: "profile-1",
					name: "Grower",
					classification: "grower",
					pelletSizeMm: 2.5,
				}),
			},
			calibrationRun: {
				findFirst: vi.fn().mockResolvedValue({
					id: "cal-1",
					durationMs: 10_000,
					measuredGrams: 40,
					gramsPerSecondAfter: 4,
					createdAt,
				}),
			},
		});
		const metadata = await buildFeedEventMetadata(prisma, {
			deviceId: "device-1",
			source: "dashboard",
			grams: 150,
			feedRequestId: "req-1",
		});
		expect(metadata).toMatchObject({
			classification: "manual",
			feedProfileId: "profile-1",
			calibrationRunId: "cal-1",
			executionKey: "request:req-1",
			feedProfileSnapshot: {
				id: "profile-1",
				name: "Grower",
				classification: "grower",
				pelletSizeMm: 2.5,
				calibration: {
					id: "cal-1",
					durationMs: 10_000,
					measuredGrams: 40,
					rateGPerSecond: 4,
					createdAt: createdAt.toISOString(),
				},
			},
		});
		expect(prisma.feedRequest.findUnique).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { id: "req-1", deviceId: "device-1" },
			}),
		);
	});

	it("uses the latest accepted calibration for this feeder and feed profile", async () => {
		const prisma = mockPrisma({
			feedRequest: {
				findUnique: vi.fn().mockResolvedValue({
					feedProfileId: "profile-1",
					calibrationRuns: [],
				}),
			},
			feedProfile: {
				findUnique: vi.fn().mockResolvedValue({
					id: "profile-1",
					name: "Grower",
					classification: "grower",
					pelletSizeMm: null,
				}),
			},
			calibrationRun: {
				findFirst: vi.fn().mockResolvedValue({
					id: "cal-latest",
					durationMs: 5_000,
					measuredGrams: 20,
					gramsPerSecondAfter: 4,
					createdAt: new Date("2026-12-14T08:00:00.000Z"),
				}),
			},
		});
		const metadata = await buildFeedEventMetadata(prisma, {
			deviceId: "device-1",
			source: "scheduled",
			grams: 100,
			feedRequestId: "req-2",
			feedProfileId: "profile-1",
		});
		expect(metadata.calibrationRunId).toBe("cal-latest");
		expect(metadata.classification).toBe("scheduled");
		expect(prisma.calibrationRun.findFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { deviceId: "device-1", feedProfileId: "profile-1", accepted: true },
			}),
		);
	});

	it("discards foreign or unverified provenance identifiers", async () => {
		const prisma = mockPrisma({
			feedRequest: { findUnique: vi.fn().mockRejectedValue(new Error("db down")) },
			feedProfile: { findUnique: vi.fn().mockResolvedValue(null) },
			feedingSchedule: { findFirst: vi.fn().mockResolvedValue(null) },
		});
		const metadata = await buildFeedEventMetadata(prisma, {
			deviceId: "device-1",
			source: "scheduled",
			grams: 100,
			feedRequestId: "req-3",
			feedProfileId: "foreign-profile",
			feedingScheduleId: "foreign-schedule",
			calibrationRunId: "foreign-calibration",
		});
		expect(metadata).toMatchObject({
			classification: "scheduled",
			feedProfileId: null,
			feedingScheduleId: null,
			calibrationRunId: null,
			executionKey: "request:req-3",
			feedProfileSnapshot: Prisma.JsonNull,
		});
	});

	it("discards every provenance link when the device has no farm scope", async () => {
		const prisma = mockPrisma({
			energyDevice: { findUnique: vi.fn().mockResolvedValue({ pond: null }) },
		});
		const metadata = await buildFeedEventMetadata(prisma, {
			deviceId: "device-1",
			source: "scheduled",
			grams: 100,
			feedProfileId: "profile-1",
			feedingScheduleId: "sched-1",
		});
		expect(metadata).toMatchObject({
			feedProfileId: null,
			feedingScheduleId: null,
			calibrationRunId: null,
			feedProfileSnapshot: Prisma.JsonNull,
		});
	});
});
