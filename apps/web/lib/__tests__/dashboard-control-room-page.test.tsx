import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Renders the dashboard home page in the control-room layout (E14).
 *
 * The page is the one place where the shell, the pond canvas, the charts and
 * the right rail are assembled, so this test proves the composition works with
 * the real loaders mocked out and that the tour/help anchors survive.
 */

vi.mock("next-intl/server", async () => {
	const { createTranslator } = await import("./helpers/messages");
	const withRich = (namespace: string) => {
		const translate = createTranslator(namespace);
		return Object.assign(
			(key: string, values?: Record<string, string | number>) => translate(key, values),
			{
				rich: (key: string, values?: Record<string, string | number>) => translate(key, values),
				has: translate.has,
			},
		);
	};
	return {
		getTranslations: async (namespace: string) => withRich(namespace),
		getLocale: async () => "en",
	};
});

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	const withRich = (namespace: string) => {
		const translate = createTranslator(namespace);
		return Object.assign(
			(key: string, values?: Record<string, string | number>) => translate(key, values),
			{
				rich: (key: string, values?: Record<string, string | number>) => translate(key, values),
				has: translate.has,
			},
		);
	};
	return { useTranslations: (namespace: string) => withRich(namespace), useLocale: () => "en" };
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
	getPathname: ({ href }: { href: string }) => href,
	usePathname: () => "/dashboard",
	useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
	redirect: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

// The page now reads the derived live count (#430/#452). This test is about the
// control-room composition, so stub the count rather than teaching the Prisma
// mock about CropCycle and MortalityLog.
vi.mock("@/lib/growth/live-count", () => ({
	getLiveCountForPond: vi.fn(async () => ({
		stocked: 1200,
		dead: 0,
		live: 1200,
		source: "legacy_population",
	})),
	mortalityRatePct: (dead: number, stocked: number | null) =>
		stocked !== null && stocked > 0 ? Math.min(100, (dead / stocked) * 100) : null,
}));

vi.mock("@/lib/auth/session", () => ({
	canWrite: vi.fn(async () => true),
	getCurrentUser: vi.fn(async () => ({ displayName: "Nong Juan" })),
	getCurrentPondOwnerId: vi.fn(async () => "farm-1"),
}));

vi.mock("@/lib/auth/permissions", () => ({
	getCurrentPermissions: vi.fn(
		async () => new Set(["control_feeder", "manage_schedule", "view_dashboard"]),
	),
	writeCapabilities: (writeAccess: boolean, held: Set<string>) => ({
		canControlFeeder: writeAccess && held.has("control_feeder"),
		canManageSchedule: writeAccess && held.has("manage_schedule"),
		canManageCropCycle: writeAccess && held.has("manage_crop_cycle"),
		canClaimFeeder: writeAccess && held.has("claim_feeder"),
		canManageFarmsPonds: writeAccess && held.has("manage_farms_ponds"),
		canManageMembers: writeAccess && held.has("manage_members"),
	}),
}));

vi.mock("@/lib/pond-selection", () => ({
	getActivePond: vi.fn(async () => ({
		id: "pond-1",
		name: "Demo Pond",
		ownerId: "farmer-slug",
		farmId: "farm-row-1",
		population: 1200,
		feedsPerDay: 3,
		feedingRatePct: 3,
		scheduleStart: new Date("2026-10-27T06:00:00Z"),
		scheduleEnd: new Date("2026-10-27T18:00:00Z"),
		isFallow: false,
		sampleIntervalDays: 14,
		energyDevices: [{ id: "dev-1", label: "CICT Feeder" }],
	})),
}));

vi.mock("@/lib/schedule/resolve-current", () => ({
	resolveCurrentSchedule: vi.fn(async () => null),
}));

// The low-hopper alert threshold is an org setting (#190); the page reads it
// through the farm → org chain. Keep the page test off the database.
vi.mock("@/lib/settings/org", async () => {
	const { ORG_SETTINGS_DEFAULTS } = await import("@/lib/settings/org-shared");
	return {
		ORG_SETTINGS_DEFAULTS,
		getOrgSettingsForFarm: vi.fn(async () => ({
			orgId: "org-1",
			settings: { ...ORG_SETTINGS_DEFAULTS },
		})),
	};
});

vi.mock("@/lib/pond-charts", () => ({
	getFeedPerDayBySource: vi.fn(async () => ({
		dayKeys: [],
		stack: { sources: [], rows: [], totalsBySource: {} },
	})),
	getHopperLevelSeries: vi.fn(async () => []),
	getWaterTempSeries: vi.fn(async () => []),
	getWaterTempStart: vi.fn(async () => new Date("2026-08-14T04:00:00.000Z")),
	countBackfilledWaterTemp: vi.fn(async () => 0),
}));

vi.mock("@/lib/actions/energy", () => ({ requestFeed: vi.fn() }));
vi.mock("@/lib/actions/feed-selection", () => ({
	dispenseAllFeed: vi.fn(),
	getDispenseAllPreview: vi.fn(),
	getFeedRequestState: vi.fn(),
	cancelPendingFeedRequest: vi.fn(),
	setFeedSelectionMode: vi.fn(),
	setManualFeedProfile: vi.fn(),
}));
vi.mock("@/lib/actions/time", () => ({ setDeviceTime: vi.fn() }));
vi.mock("@/lib/actions/prediction", () => ({ applyPredictedGrams: vi.fn() }));

vi.mock("@/lib/prisma", () => ({
	default: {
		energyDevice: {
			findMany: vi.fn(async () => [
				{
					id: "dev-1",
					mac: "68:09:47:25:E1:80",
					label: "CICT Feeder",
					rtcOk: true,
					feederActive: true,
					isPaused: false,
					gramsPerFeeding: 330,
					gramsPerSecond: 12.5,
					lastSeenAt: new Date(),
					feedLevelPercent: 82,
					feedLevelUpdatedAt: new Date(),
					hopperCapacityG: 25000,
					lastCalibratedAt: new Date(),
					recalibrationIntervalDays: 30,
					tempOffsetC: -0.6,
					waterTempC: 28.4,
					waterTempOk: true,
					waterTempUpdatedAt: new Date(),
				},
			]),
		},
		biomassLog: { findMany: vi.fn(async () => []) },
		deviceStateEvent: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
		feedProfile: { findMany: vi.fn(async () => []) },
		feedingSchedule: {
			findMany: vi.fn(async () => []),
			findFirst: vi.fn(async () => null),
		},
		fcrReport: { findMany: vi.fn(async () => []) },
		cropCycle: { findFirst: vi.fn(async () => null) },
		feedEvent: {
			findMany: vi.fn(async () => []),
			aggregate: vi.fn(async () => ({ _sum: { grams: 0 } })),
		},
		feedLevelLog: { findMany: vi.fn(async () => []) },
		feedRequest: { count: vi.fn(async () => 0) },
		$queryRaw: vi.fn(async () => []),
	},
}));

vi.mock("@/lib/device-health", async () => {
	const model = await import("@/lib/device-health-model");
	return { ...model, getDeviceHealthSafe: vi.fn(async () => model.HEALTHY_VIEW) };
});

import DashboardHomePage from "@/app/[locale]/(dashboard)/dashboard/page";
import { getDeviceHealthSafe } from "@/lib/device-health";
import { HEALTHY_VIEW } from "@/lib/device-health-model";
import prisma from "@/lib/prisma";
import { renderPageHtml } from "./helpers/render-page";

beforeEach(() => {
	vi.clearAllMocks();
});

describe("dashboard control room page", () => {
	it("assembles the viewport layout with the pond overview, charts and rail", async () => {
		// The three charts are split through `charts/lazy` (#707), so the page is
		// rendered with the streaming renderer: the static one stops at the
		// skeleton and would only assert the placeholder classes.
		const html = await renderPageHtml(
			await DashboardHomePage({ searchParams: Promise.resolve({}) }),
		);

		// One viewport shell and its independently scrolling rail. The height
		// lives in `ofd-control-room` (globals.css): viewport minus the header
		// and pane padding, with height-based density tiers (#399).
		expect(html).toContain("ofd-control-room");
		expect(html).toContain('aria-label="Pond controls"');
		expect(html).toContain("ofd-chart-card");
		expect(html).not.toContain("xl:h-[calc(100dvh-8rem)]");

		// Feeding strip first, with the tour and help anchors.
		expect(html).toContain('data-onboard="next-feeding"');
		expect(html).toContain('data-help="next-feeding"');

		// Pond canvas with the feeder pin.
		expect(html).toContain("Demo Pond");
		expect(html).toContain("CICT Feeder");
		expect(html).toContain("28.4 °C");

		// The three charts and the water-temperature range control.
		expect(html).toContain("Feed per day");
		expect(html).toContain("Hopper level");
		expect(html).toContain("Water temperature trend");
		expect(html).toContain('aria-label="Water temperature period"');

		// Rail sections and the surviving anchors.
		expect(html).toContain("Feed Level");
		expect(html).toContain("Water Temperature");
		expect(html).toContain("Pond at a glance");
		expect(html).toContain("Recent feedings");
		expect(html).toContain('data-help="fcr"');
		expect(html).toContain('data-help="dashboard-feed-log"');
		expect(html).toContain('data-help="feed-now"');
		expect(html).toContain('data-help="dashboard-hopper"');
		expect(html).toContain('data-help="dashboard-water-temp"');
		expect(html).toContain('data-help="ai-advisor"');

		// The feed-type selector is on the farmer dashboard, directly below
		// Feed Now (same control as the schedule page).
		expect(html).toContain('data-help="feed-selection"');
		expect(html).toContain("Feed selection");
		expect(html.indexOf('data-help="feed-selection"')).toBeGreaterThan(
			html.indexOf('data-help="feed-now"'),
		);
		expect(html.indexOf('data-help="feed-selection"')).toBeLessThan(
			html.indexOf('data-help="dashboard-hopper"'),
		);

		// Two "Feed now" surfaces are not duplicated: the header renders one,
		// the rail's block is the same component.
		expect(html.match(/data-help="feed-now"/g)).toHaveLength(1);
	});

	it("renders the manual feed-type selector on the dashboard with the farm's active types", async () => {
		vi.mocked(prisma.feedProfile.findMany).mockResolvedValueOnce([
			{
				id: "profile-grower",
				name: "Grower",
				classification: "grower",
				minAvgWeightG: 100,
				maxAvgWeightG: 500,
			},
			{
				id: "profile-finisher",
				name: "Finisher",
				classification: "finisher",
				minAvgWeightG: 500,
				maxAvgWeightG: null,
			},
		] as never);
		vi.mocked(prisma.deviceStateEvent.findFirst).mockResolvedValueOnce({
			metadata: { mode: "manual", feedProfileId: "profile-grower" },
		} as never);

		const html = renderToStaticMarkup(
			await DashboardHomePage({ searchParams: Promise.resolve({}) }),
		);

		expect(prisma.feedProfile.findMany).toHaveBeenCalledWith(
			expect.objectContaining({ where: { farmId: "farm-row-1", archivedAt: null } }),
		);
		expect(html).toContain('data-help="feed-selection"');
		expect(html).toContain("Your manual selection");
		expect(html).toContain("<select");
		expect(html).toContain("Grower");
		expect(html).toContain('value="profile-grower"');
		expect(html).toContain("Finisher");
	});

	it("keeps the Time Calibration controls inside the rail without sideways overflow", async () => {
		const html = renderToStaticMarkup(
			await DashboardHomePage({ searchParams: Promise.resolve({}) }),
		);

		// The rail scrolls on its own, vertically only (#269).
		expect(html).toContain("xl:overflow-y-auto");
		expect(html).toContain("xl:overflow-x-hidden");

		// The card's two controls are present and the row follows the card width
		// instead of the viewport, so it stacks in the 22 rem rail.
		expect(html).toContain("Time Calibration");
		expect(html).toContain("Select Date &amp; Time");
		expect(html).toContain('id="device-time"');
		expect(html).toContain('type="datetime-local"');
		expect(html).toContain("Set Device Time");
		expect(html).toContain("@sm:flex-row");
		expect(html).not.toContain("flex flex-col sm:flex-row gap-4");
	});

	it("says nothing about device health while the feeder is healthy", async () => {
		const html = renderToStaticMarkup(
			await DashboardHomePage({ searchParams: Promise.resolve({}) }),
		);

		expect(html).not.toContain("feeder-hero-health");
	});

	it("keeps the unit's safe mode in the mobile alert block (#819)", async () => {
		vi.mocked(getDeviceHealthSafe).mockResolvedValueOnce({
			...HEALTHY_VIEW,
			safeMode: true,
			resetReasons: "brownout",
			abnormalResets: 3,
			since: new Date(),
		});

		const html = renderToStaticMarkup(
			await DashboardHomePage({ searchParams: Promise.resolve({}) }),
		);

		expect(html).toContain("Safe mode: doses are refused");
		expect(html).toContain('role="alert"');
	});

	it("shows the stored water temperature once, not the offset twice (#622)", async () => {
		// The mock device stores 28.4 °C with a -0.6 offset; the firmware already
		// sent 29.0 - 0.6. Adding it again would render 29.0.
		const html = renderToStaticMarkup(
			await DashboardHomePage({ searchParams: Promise.resolve({}) }),
		);

		expect(html).toContain("28.4°C");
		expect(html).not.toContain("29.0°C");
	});

	it("reads every device on the pond so the canvas can pin each feeder", async () => {
		await DashboardHomePage({ searchParams: Promise.resolve({}) });

		expect(prisma.energyDevice.findMany).toHaveBeenCalledWith(
			expect.objectContaining({ where: { pondId: "pond-1" } }),
		);
	});

	it("uses the org's low-hopper threshold, not the hard-coded default", async () => {
		// 82 % is well above the 20 % default, but this farm raises the warning
		// threshold to 90 %, so the alert must appear.
		vi.mocked(prisma.energyDevice.findMany).mockResolvedValueOnce([
			{ id: "dev-1", label: "CICT Feeder", feedLevelPercent: 82 },
		] as never);
		const { getOrgSettingsForFarm } = await import("@/lib/settings/org");
		const { ORG_SETTINGS_DEFAULTS } = await import("@/lib/settings/org-shared");
		vi.mocked(getOrgSettingsForFarm).mockResolvedValueOnce({
			orgId: "org-1",
			settings: { ...ORG_SETTINGS_DEFAULTS, hopperLowPct: 90 },
		});

		const html = renderToStaticMarkup(
			await DashboardHomePage({ searchParams: Promise.resolve({}) }),
		);

		expect(html).toContain("Hopper low: 82%");
	});

	it("raises the alert at exactly the threshold, like the server (#412)", async () => {
		// The server warns at `level <= hopperLowPct`; the rail used a strict `<`
		// and stayed silent at exactly the threshold. One boundary either side.
		const renderAt = async (levelPercent: number) => {
			vi.mocked(prisma.energyDevice.findMany).mockResolvedValueOnce([
				{ id: "dev-1", label: "CICT Feeder", feedLevelPercent: levelPercent },
			] as never);
			return renderToStaticMarkup(await DashboardHomePage({ searchParams: Promise.resolve({}) }));
		};

		expect(await renderAt(19)).toContain("Hopper low: 19%");
		expect(await renderAt(20)).toContain("Hopper low: 20%");
		expect(await renderAt(21)).not.toContain("Hopper low");
	});

	it("renders the empty state when the pond has no feeder", async () => {
		const pondSelection = await import("@/lib/pond-selection");
		vi.mocked(pondSelection.getActivePond).mockResolvedValueOnce({
			id: "pond-2",
			name: "Empty Pond",
			ownerId: "farm-1",
			energyDevices: [],
		} as unknown as Awaited<ReturnType<typeof pondSelection.getActivePond>>);

		const html = renderToStaticMarkup(
			await DashboardHomePage({ searchParams: Promise.resolve({}) }),
		);

		expect(html).toContain("No pond is assigned yet");
		expect(html).not.toContain("Pond controls");
	});
});
