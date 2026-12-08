import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The History page puts the two charts above the event log (#188, E15). This
 * test pins the wiring: the series come from the pond-scoped query module, the
 * range toggle is a real link, and every chart keeps its accessible summary.
 */

vi.mock("next-intl/server", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return {
		getTranslations: async (namespace: string) => createTranslator(namespace),
		getLocale: async () => "en",
	};
});

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return {
		useTranslations: (namespace: string) => createTranslator(namespace),
		useLocale: () => "en",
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

vi.mock("@/lib/auth/session", () => ({
	canWrite: vi.fn(async () => true),
}));

vi.mock("@/lib/pond-selection", () => ({
	getActivePond: vi.fn(async () => ({ id: "pond-1", name: "Pond 1", ownerId: "farm-1" })),
}));

vi.mock("@/lib/prisma", () => ({
	default: {
		energyDevice: {
			findMany: vi.fn(async () => [
				{
					id: "device-1",
					feedLevelPercent: 82,
					feedLevelUpdatedAt: new Date("2026-10-27T02:00:00.000Z"),
					lastSeenAt: new Date("2026-10-27T04:00:00.000Z"),
					hopperCapacityG: 10000,
					gramsPerFeeding: 400,
				},
			]),
		},
	},
}));

vi.mock("@/lib/settings/platform", () => ({
	getListPageSize: vi.fn(async () => 20),
}));

vi.mock("@/lib/actions/history", () => ({
	getFeedEvents: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 20 })),
}));

vi.mock("@/lib/pond-charts", () => ({
	getFeedPerDayBySource: vi.fn(async () => ({
		dayKeys: ["2026-10-26", "2026-10-27"],
		stack: {
			sources: ["scheduled", "button"],
			rows: [
				{ label: "2026-10-26", scheduled: 400, button: 0 },
				{ label: "2026-10-27", scheduled: 0, button: 120 },
			],
			totalsBySource: { scheduled: 400, button: 120 },
		},
		countsBySource: { scheduled: 1, dashboard: 0, button: 1, hand_fed: 3 },
	})),
	getFeedTotals: vi.fn(async () => ({
		lastMachineFeed: {
			grams: 1045.53,
			source: "dashboard",
			receivedAt: new Date("2026-10-27T08:01:00.000Z"),
		},
		todayGrams: 1045.53,
		todayCount: 1,
		last7DaysGrams: 4000,
		last7DaysCount: 4,
		last7DaysDailyAverageG: 571.428571,
	})),
	getHopperLevelSeries: vi.fn(async () => [
		{ label: "2026-10-26", value: 82 },
		{ label: "2026-10-27", value: 79.5 },
	]),
	getWaterTempSeries: vi.fn(async () => [
		{ label: "2026-10-26", value: 28.4 },
		{ label: "2026-10-27", value: 29.1 },
	]),
	getWaterTempStart: vi.fn(async () => new Date("2026-08-14T04:00:00.000Z")),
	getFeedHistoryStart: vi.fn(async () => new Date("2026-08-14T04:00:00.000Z")),
	countBackfilledWaterTemp: vi.fn(async () => 0),
}));

vi.mock("@/components/DataImportExport", () => ({
	DataExportButton: () => null,
	DataImportDialog: () => null,
}));
vi.mock("@/components/FeedEventHistoryTable", () => ({
	FeedEventHistoryTable: () => <div data-testid="event-table" />,
}));
vi.mock("@/components/pwa/snapshot-writer", () => ({ SnapshotWriter: () => null }));

import HistoryPage from "@/app/[locale]/(dashboard)/dashboard/history/page";
import { getHopperLevelSeries, getWaterTempSeries } from "@/lib/pond-charts";
import { renderPageHtml } from "./helpers/render-page";

beforeEach(() => {
	vi.clearAllMocks();
});

describe("history charts (#188)", () => {
	it("renders feed-per-day and hopper charts above the event log", async () => {
		const html = await renderPageHtml(await HistoryPage({ searchParams: Promise.resolve({}) }));

		expect(html).toContain("Feed per day");
		expect(html).toContain("Hopper level");
		expect(html).toContain('role="img"');
		expect(html).toContain("Feed recorded per day over the last 30 days");
		expect(html).toContain("Scheduled");
		expect(html).toContain('<th scope="row">2026-10-27</th>');
		// The event log is still rendered below the charts.
		expect(html).toContain('data-testid="event-table"');
	});

	it("states the window and unit of every feed figure (#236)", async () => {
		const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({}) }));

		// The newest machine dispense, not a sum of the loaded page.
		expect(html).toContain("Last feed");
		expect(html).toContain("1.05");
		expect(html).toContain("Dashboard · Oct 27, 4:01 PM");
		// Today and the week are explicit windows over all sources.
		expect(html).toContain("Dispensed today");
		expect(html).toContain("since midnight (Asia/Manila)");
		expect(html).toContain("Last 7 days");
		expect(html).toContain("4.00");
		expect(html).toContain("571.4 g per day average");
		// Hand-fed rows are labelled as daily totals, never as dispenses.
		expect(html).toContain("By source · last 30 days");
		expect(html).toContain("(daily totals)");
	});

	it("defaults to the thirty-day hopper window and links to the seven-day one", async () => {
		const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({}) }));

		expect(getHopperLevelSeries).toHaveBeenCalledWith(["device-1"], 30);
		expect(html).toContain('href="/dashboard/history?hopper=7&amp;water=all"');
		expect(html).toContain("Average hopper level over the last 30 days: 2 daily readings");
		expect(html).toContain('aria-current="page"');
		expect(getWaterTempSeries).toHaveBeenCalledWith(
			["device-1"],
			"all",
			expect.any(Date),
			expect.any(Date),
		);
		expect(html).toContain("Water temperature");
	});

	it("reads the seven-day hopper window from the URL", async () => {
		renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ hopper: "7" }) }));

		expect(getHopperLevelSeries).toHaveBeenCalledWith(["device-1"], 7);
	});

	it("ignores an unsupported hopper window", async () => {
		renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ hopper: "365" }) }));

		expect(getHopperLevelSeries).toHaveBeenCalledWith(["device-1"], 30);
	});
});
