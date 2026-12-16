import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => ({
	db: {
		feedProfile: { findMany: vi.fn() },
		deviceStateEvent: { findFirst: vi.fn() },
		biomassLog: { findMany: vi.fn() },
		feedingSchedule: { findFirst: vi.fn() },
		calibrationRun: { findFirst: vi.fn() },
		calibrationTestSeries: { findFirst: vi.fn() },
	},
}));

vi.mock("next-intl/server", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return {
		getTranslations: async (namespace: string) => createTranslator(namespace),
		getLocale: async () => "en",
	};
});

vi.mock("@/i18n/routing", () => ({
	Link: ({
		href,
		children,
		...rest
	}: {
		href: string | { pathname?: string };
		children?: ReactNode;
	} & Record<string, unknown>) => (
		<a href={typeof href === "string" ? href : (href?.pathname ?? "#")} {...rest}>
			{children}
		</a>
	),
}));

vi.mock("@/lib/prisma", () => ({ default: db }));

import {
	ActiveFeedTypeCalibrationSummary,
	loadActiveFeedTypeCalibrationSummary,
} from "@/components/calibration/ActiveFeedTypeCalibrationSummary";
import { formatFarmDateTime } from "@/lib/date-local";
import { createTranslator } from "./helpers/messages";

const PROFILES = [
	{
		id: "profile-grower",
		name: "Grower",
		classification: "Grower",
		minAvgWeightG: 100,
		maxAvgWeightG: 500,
	},
	{
		id: "profile-starter",
		name: "Starter",
		classification: "Starter",
		minAvgWeightG: 10,
		maxAvgWeightG: 100,
	},
];

const INPUT = {
	deviceId: "dev-1",
	pondId: "pond-1",
	farmId: "farm-row-1",
	ownerId: "owner-1",
};

const ACCEPTED_RUN = {
	id: "run-1",
	deviceId: "dev-1",
	feedProfileId: "profile-starter",
	durationMs: 10_000,
	measuredGrams: 142.5,
	gramsPerSecondAfter: 14.25,
	accepted: true,
	createdById: "user-1",
	createdAt: new Date("2026-12-10T08:00:00.000Z"),
};

beforeEach(() => {
	vi.clearAllMocks();
	db.feedProfile.findMany.mockResolvedValue([]);
	db.deviceStateEvent.findFirst.mockResolvedValue(null);
	db.biomassLog.findMany.mockResolvedValue([]);
	db.feedingSchedule.findFirst.mockResolvedValue(null);
	db.calibrationRun.findFirst.mockResolvedValue(null);
	db.calibrationTestSeries.findFirst.mockResolvedValue(null);
});

describe("active feed-type calibration summary", () => {
	it("shows the accepted feed-type rate, its run date and test series statistics", async () => {
		db.feedProfile.findMany.mockResolvedValue(PROFILES);
		db.deviceStateEvent.findFirst.mockResolvedValue({
			metadata: { mode: "manual", feedProfileId: "profile-starter" },
		});
		db.calibrationRun.findFirst.mockResolvedValue(ACCEPTED_RUN);
		db.calibrationTestSeries.findFirst.mockResolvedValue({
			sampleCount: 8,
			meanGrams: 140,
			medianGrams: 150,
			plusMinusGrams: 22.36,
			plusMinusPctOfMean: 15.97,
		});

		const data = await loadActiveFeedTypeCalibrationSummary(INPUT);
		const html = renderToStaticMarkup(
			await ActiveFeedTypeCalibrationSummary({ data, showAdminLink: false }),
		);
		const expectedDate = formatFarmDateTime(
			ACCEPTED_RUN.createdAt,
			createTranslator("dates"),
		).fullDate;

		expect(data).toMatchObject({
			state: "calibrated",
			activeFeedType: "Starter",
			source: "manual",
			rateGPerSecond: 14.25,
			lastCalibratedAt: ACCEPTED_RUN.createdAt.toISOString(),
		});
		expect(db.feedProfile.findMany).toHaveBeenCalledTimes(1);
		expect(db.feedProfile.findMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { farmId: "farm-row-1", archivedAt: null },
			}),
		);
		expect(db.calibrationRun.findFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					feedProfileId: "profile-starter",
					deviceId: "dev-1",
					accepted: true,
					feedProfile: { farmId: "farm-row-1" },
					device: { pond: { ownerId: "owner-1" } },
				},
			}),
		);
		expect(db.calibrationTestSeries.findFirst).toHaveBeenCalledWith(
			expect.objectContaining({ where: { calibrationRunId: "run-1" } }),
		);
		expect(html).toContain("Active feed type");
		expect(html).toContain("Starter");
		expect(html).toContain("Your manual selection");
		expect(html).toContain("14.25 g/s");
		expect(html).toContain(expectedDate);
		expect(html).toContain("142.5 g over 10 s");
		expect(html).toContain("8 samples · mean 140 g · median 150 g · ± 22.4 g (± 16%)");
		expect(html).toContain('href="/dashboard"');
		expect(html).toContain('href="/dashboard/schedule"');
		expect(html).not.toContain("/admin/settings/calibration");
	});

	it("reports an uncalibrated feed type instead of borrowing the legacy device rate", async () => {
		db.feedProfile.findMany.mockResolvedValue(PROFILES);
		db.deviceStateEvent.findFirst.mockResolvedValue({
			metadata: { mode: "manual", feedProfileId: "profile-grower" },
		});

		const data = await loadActiveFeedTypeCalibrationSummary(INPUT);
		const html = renderToStaticMarkup(
			await ActiveFeedTypeCalibrationSummary({ data, showAdminLink: false }),
		);

		expect(data).toMatchObject({
			state: "uncalibrated",
			activeFeedType: "Grower",
			rateGPerSecond: null,
			lastCalibratedAt: null,
		});
		expect(db.calibrationRun.findFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					feedProfileId: "profile-grower",
					accepted: true,
				}),
			}),
		);
		expect(html).toContain("Not calibrated");
		expect(html).toContain("Not calibrated for this feed type");
		expect(html).not.toContain("Approved rate");
		expect(html).not.toContain("12.5 g/s");
		expect(html).toContain('href="/dashboard/schedule"');
	});

	it("shows the missing-profile state and skips the calibration query when no feed type exists", async () => {
		const data = await loadActiveFeedTypeCalibrationSummary(INPUT);
		const html = renderToStaticMarkup(
			await ActiveFeedTypeCalibrationSummary({ data, showAdminLink: false }),
		);

		expect(data).toMatchObject({
			state: "missing_profile",
			activeFeedType: null,
			rateGPerSecond: null,
		});
		expect(db.calibrationRun.findFirst).not.toHaveBeenCalled();
		expect(html).toContain("No feed type");
		expect(html).toContain("No active feed type is set for this farm yet.");
		expect(html).toContain('href="/dashboard"');
	});

	it("resolves the automatic recommendation from a validated growth sample", async () => {
		db.feedProfile.findMany.mockResolvedValue(PROFILES);
		db.biomassLog.findMany.mockResolvedValue([{ avgWeightKg: 0.06 }]);
		db.calibrationRun.findFirst.mockResolvedValue({
			...ACCEPTED_RUN,
			feedProfileId: "profile-starter",
		});

		const data = await loadActiveFeedTypeCalibrationSummary(INPUT);
		const html = renderToStaticMarkup(
			await ActiveFeedTypeCalibrationSummary({ data, showAdminLink: false }),
		);

		expect(data).toMatchObject({
			state: "calibrated",
			activeFeedType: "Starter",
			source: "growth",
		});
		expect(html).toContain("Recommended from the latest growth sample");
	});

	it("shows the admin calibration link only when the tenant-admin check passes", async () => {
		const data = await loadActiveFeedTypeCalibrationSummary(INPUT);
		const html = renderToStaticMarkup(
			await ActiveFeedTypeCalibrationSummary({ data, showAdminLink: true }),
		);

		expect(html).toContain('href="/admin/settings/calibration"');
		expect(html).toContain("Open admin calibration");
	});
});
