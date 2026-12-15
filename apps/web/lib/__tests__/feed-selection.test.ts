import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => ({
	db: {
		deviceStateEvent: { findFirst: vi.fn() },
		feedProfile: { findMany: vi.fn() },
		biomassLog: { findMany: vi.fn() },
		feedingSchedule: { findFirst: vi.fn() },
	},
}));

vi.mock("@/lib/prisma", () => ({ default: db }));

import {
	DEFAULT_FEED_SELECTION,
	FEED_MODE_EVENT,
	loadActiveFeedType,
	loadFeedSelection,
	parseFeedSelection,
	resolveActiveFeedType,
} from "@/lib/feeding/feed-selection";

const PROFILES = [
	{ id: "p-smass", name: "SMASS", classification: "SMASS", minAvgWeightG: 0, maxAvgWeightG: 10 },
	{
		id: "p-starter",
		name: "Starter",
		classification: "Starter",
		minAvgWeightG: 10,
		maxAvgWeightG: 100,
	},
	{
		id: "p-grower",
		name: "Grower",
		classification: "Grower",
		minAvgWeightG: 100,
		maxAvgWeightG: 500,
	},
	{
		id: "p-finisher",
		name: "Finisher",
		classification: "Finisher",
		minAvgWeightG: 500,
		maxAvgWeightG: null,
	},
	{
		id: "p-custom",
		name: "Custom mix",
		classification: "special",
		minAvgWeightG: 150,
		maxAvgWeightG: 300,
	},
];

beforeEach(() => {
	vi.clearAllMocks();
});

describe("parseFeedSelection", () => {
	it("defaults to automatic with no profile", () => {
		expect(parseFeedSelection(null)).toEqual(DEFAULT_FEED_SELECTION);
		expect(parseFeedSelection("garbage")).toEqual(DEFAULT_FEED_SELECTION);
		expect(parseFeedSelection({ mode: "unknown" })).toEqual({
			mode: "automatic",
			feedProfileId: null,
		});
	});

	it("reads a manual pick", () => {
		expect(parseFeedSelection({ mode: "manual", feedProfileId: "p-1" })).toEqual({
			mode: "manual",
			feedProfileId: "p-1",
		});
	});
});

describe("resolveActiveFeedType", () => {
	it("shows the farmer's manual pick verbatim", () => {
		const active = resolveActiveFeedType({
			selection: { mode: "manual", feedProfileId: "p-finisher" },
			profiles: PROFILES,
			avgWeightG: 20,
			scheduleProfileId: "p-grower",
		});
		expect(active).toMatchObject({
			feedProfileId: "p-finisher",
			label: "Finisher",
			source: "manual",
		});
	});

	it("keeps an unmatched custom profile's own name", () => {
		const active = resolveActiveFeedType({
			selection: { mode: "manual", feedProfileId: "p-custom" },
			profiles: PROFILES,
			avgWeightG: 600,
			scheduleProfileId: null,
		});
		expect(active).toMatchObject({
			feedProfileId: "p-custom",
			label: "Custom mix",
			source: "manual",
		});
	});

	it("falls back to the growth recommendation when the manual pick is archived", () => {
		const active = resolveActiveFeedType({
			selection: { mode: "manual", feedProfileId: "gone" },
			profiles: PROFILES,
			avgWeightG: 650,
			scheduleProfileId: null,
		});
		expect(active).toMatchObject({ feedProfileId: "p-finisher", source: "growth" });
	});

	it("recommends from growth in automatic mode", () => {
		const active = resolveActiveFeedType({
			selection: { mode: "automatic", feedProfileId: "p-finisher" },
			profiles: PROFILES,
			avgWeightG: 5,
			scheduleProfileId: "p-grower",
		});
		expect(active).toMatchObject({
			feedProfileId: "p-smass",
			label: "SMASS",
			source: "growth",
		});
	});

	it("shows no active type when the farm has no profiles", () => {
		const active = resolveActiveFeedType({
			selection: { mode: "automatic", feedProfileId: null },
			profiles: [],
			avgWeightG: 150,
			scheduleProfileId: null,
		});
		expect(active).toMatchObject({
			feedProfileId: null,
			label: "No feed type",
			source: "default",
		});
	});

	it("falls back to the enabled schedule, then to the first active type", () => {
		const scheduled = resolveActiveFeedType({
			selection: { mode: "automatic", feedProfileId: null },
			profiles: PROFILES,
			avgWeightG: null,
			scheduleProfileId: "p-starter",
		});
		expect(scheduled).toMatchObject({ feedProfileId: "p-starter", source: "schedule" });

		const fallback = resolveActiveFeedType({
			selection: { mode: "automatic", feedProfileId: null },
			profiles: PROFILES,
			avgWeightG: null,
			scheduleProfileId: null,
		});
		expect(fallback).toMatchObject({ feedProfileId: "p-smass", source: "default" });
	});
});

describe("loadFeedSelection", () => {
	it("returns the default when the device never changed the mode", async () => {
		db.deviceStateEvent.findFirst.mockResolvedValueOnce(null);
		await expect(loadFeedSelection("dev-1")).resolves.toEqual(DEFAULT_FEED_SELECTION);
		expect(db.deviceStateEvent.findFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { deviceId: "dev-1", eventType: FEED_MODE_EVENT },
			}),
		);
	});

	it("reads the newest event's metadata", async () => {
		db.deviceStateEvent.findFirst.mockResolvedValueOnce({
			metadata: { mode: "manual", feedProfileId: "p-grower" },
		});
		await expect(loadFeedSelection("dev-1")).resolves.toEqual({
			mode: "manual",
			feedProfileId: "p-grower",
		});
	});
});

describe("loadActiveFeedType", () => {
	it("resolves the recommendation from a validated growth sample", async () => {
		db.deviceStateEvent.findFirst.mockResolvedValueOnce(null);
		db.feedProfile.findMany.mockResolvedValueOnce(PROFILES);
		db.biomassLog.findMany.mockResolvedValueOnce([{ avgWeightKg: 0.6 }]);
		db.feedingSchedule.findFirst.mockResolvedValueOnce(null);

		const summary = await loadActiveFeedType({
			deviceId: "dev-1",
			pondId: "pond-1",
			farmId: "farm-1",
		});

		expect(summary.recommendedProfileId).toBe("p-finisher");
		expect(summary.recommendedLabel).toBe("Finisher");
		expect(summary.active).toMatchObject({ label: "Finisher", source: "growth" });
		expect(db.biomassLog.findMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { pondId: "pond-1", validatedAt: { not: null } },
			}),
		);
	});

	it("skips the profile query when the caller already has the profiles", async () => {
		db.deviceStateEvent.findFirst.mockResolvedValueOnce({
			metadata: { mode: "manual", feedProfileId: "p-starter" },
		});
		db.biomassLog.findMany.mockResolvedValueOnce([]);
		db.feedingSchedule.findFirst.mockResolvedValueOnce(null);

		const summary = await loadActiveFeedType({
			deviceId: "dev-1",
			pondId: "pond-1",
			farmId: "farm-1",
			profiles: PROFILES,
		});

		expect(summary.active).toMatchObject({ label: "Starter", source: "manual" });
		expect(db.feedProfile.findMany).not.toHaveBeenCalled();
	});
});
