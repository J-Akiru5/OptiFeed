import { DataExportButton, DataImportDialog } from "@/components/DataImportExport";
import { FeedEventHistoryTable } from "@/components/FeedEventHistoryTable";
import { LogFeedDialog } from "@/components/LogFeedDialog";
import { formatChartNumber } from "@/components/charts/chart-data";
import type { ChartLabels } from "@/components/charts/chart-frame";
import { LazyLineTrend, LazyStackedBars } from "@/components/charts/lazy";
import { DashboardEmptyState, DashboardPageHeader } from "@/components/dashboard/dashboard-ui";
import { FeedLevelDisplay } from "@/components/feed-level-display";
import { SnapshotWriter } from "@/components/pwa/snapshot-writer";
import { Link } from "@/i18n/routing";
import { getFeedEvents } from "@/lib/actions/history";
import { canWrite } from "@/lib/auth/session";
import {
	DEFAULT_HISTORY_HOPPER_RANGE,
	DEFAULT_HISTORY_WATER_TEMP_RANGE,
	FEED_CHART_DAYS,
	HOPPER_RANGE_DAYS,
	WATER_TEMP_RANGES,
	parseHopperRange,
	parseWaterTempRange,
} from "@/lib/chart-windows";
import { formatFarmDateTime } from "@/lib/date-local";
import { toHopperSnapshot } from "@/lib/device-hopper";
import { formatFeedAmount, isDailyTotalSource } from "@/lib/feed-figures";
import { FEED_EVENT_SOURCES, feedSourceKey } from "@/lib/feed-sources";
import type { HistorySnapshotData } from "@/lib/offline/snapshots";
import {
	countBackfilledWaterTemp,
	getFeedHistoryStart,
	getFeedPerDayBySource,
	getFeedTotals,
	getHopperLevelSeries,
	getWaterTempSeries,
	getWaterTempStart,
} from "@/lib/pond-charts";
import { getActivePond } from "@/lib/pond-selection";
import prisma from "@/lib/prisma";
import { getDeviceStatusPolicy } from "@/lib/settings/device-status";
import { getListPageSize } from "@/lib/settings/platform";
import { CalendarDays, CheckCircle2, Clock, Package } from "lucide-react";
import { getTranslations } from "next-intl/server";

export const revalidate = 0;

interface HistoryPageProps {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function first(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

export default async function HistoryPage({ searchParams }: HistoryPageProps) {
	const t = await getTranslations("dashboard.history");
	const tSch = await getTranslations("dashboard.schedule");
	const tCommon = await getTranslations("dashboard.common");
	const tDates = await getTranslations("dates");
	const params = await searchParams;
	const hopperRange = parseHopperRange(first(params.hopper), DEFAULT_HISTORY_HOPPER_RANGE);
	const waterRange = parseWaterTempRange(first(params.water), DEFAULT_HISTORY_WATER_TEMP_RANGE);
	const feedAll = first(params.feed) === "all";
	const pond = await getActivePond();

	if (!pond) {
		return (
			<div className="mx-auto max-w-2xl py-10">
				<DashboardEmptyState
					icon={CalendarDays}
					mascot="idle"
					title={tSch("noPondData")}
					description={tSch("noDeviceDesc")}
				/>
			</div>
		);
	}

	const energyDevices = await prisma.energyDevice.findMany({
		where: { pondId: pond.id },
		orderBy: { createdAt: "asc" },
		select: {
			id: true,
			feedLevelPercent: true,
			feedLevelUpdatedAt: true,
			waterTempUpdatedAt: true,
			lastSeenAt: true,
			hopperCapacityG: true,
			gramsPerFeeding: true,
			wifiRssiDbm: true,
			wifiRssiUpdatedAt: true,
		},
	});

	const energyDevice = energyDevices[0];
	const deviceIds = energyDevices.map((d) => d.id);
	const now = new Date();
	const waterTempStart = await getWaterTempStart(deviceIds);
	const waterStartAt = waterRange === "all" ? waterTempStart : null;
	const activeCycle = feedAll
		? await prisma.cropCycle.findFirst({
				where: { pondId: pond.id, status: "ACTIVE" },
				select: { stockingDate: true },
			})
		: null;
	const feedStart = feedAll
		? (activeCycle?.stockingDate ?? (await getFeedHistoryStart(deviceIds)))
		: null;

	// Chart series are aggregated in PostgreSQL and scoped to the same device
	// ids as the table, so the charts cannot show another pond's history.
	const pageSize = await getListPageSize();
	const statusPolicy = await getDeviceStatusPolicy();
	const [initialPage, feedChart, hopperPoints, feedTotals, waterPoints, waterBackfill] =
		await Promise.all([
			getFeedEvents({
				deviceIds,
				page: 1,
				pageSize,
			}),
			getFeedPerDayBySource(deviceIds, feedStart ? { from: feedStart } : undefined),
			getHopperLevelSeries(deviceIds, hopperRange),
			getFeedTotals(deviceIds),
			getWaterTempSeries(deviceIds, waterRange, now, waterStartAt),
			countBackfilledWaterTemp(deviceIds, waterRange, now, waterStartAt),
		]);
	const events = initialPage.items;
	const feedDays = feedChart.dayKeys.length;
	const feedWindowDays = feedAll ? feedDays : FEED_CHART_DAYS;

	// Feed figures (#236). Each card names its own window; none of them sum an
	// arbitrary page of rows. `hand_fed` rows are daily totals, so they are never
	// used as "the last feed" and their count is labelled as daily totals.
	const lastFeed = feedTotals.lastMachineFeed;
	const lastFeedAmount = formatFeedAmount(lastFeed?.grams ?? null);
	const todayAmount = formatFeedAmount(feedTotals.todayGrams);
	const weekAmount = formatFeedAmount(feedTotals.last7DaysGrams);
	const weekAverageAmount = formatFeedAmount(feedTotals.last7DaysDailyAverageG);
	const lastFeedTime = lastFeed ? formatFarmDateTime(lastFeed.receivedAt, tDates) : null;

	const sourceLabel = (s: string) => {
		return t(`source_${feedSourceKey(s)}`);
	};

	const chartLabels: ChartLabels = {
		period: tCommon("charts.period"),
		value: tCommon("charts.value"),
		name: tCommon("charts.name"),
		empty: tCommon("charts.empty"),
	};
	const sourceSeriesLabels = Object.fromEntries(
		feedChart.stack.sources.map((source) => [source, sourceLabel(source)]),
	);
	const feedChartTotal = Object.values(feedChart.stack.totalsBySource).reduce(
		(sum, value) => sum + value,
		0,
	);
	// The series keeps every day in the window; gaps are null rather than 0 %.
	// Count only the days that actually reported and take the newest reading.
	const hopperRealReadings = hopperPoints.filter(
		(point) => point.value !== null && !point.estimated,
	).length;
	const hopperEstimated = hopperPoints.filter((point) => point.estimated).length;
	const hopperLatest =
		[...hopperPoints].reverse().find((point) => point.value !== null)?.value ?? null;
	const waterReadings = waterPoints.filter((point) => point.value !== null).length;
	const waterLatest =
		[...waterPoints].reverse().find((point) => point.value !== null)?.value ?? null;
	const waterValues = waterPoints
		.map((point) => point.value)
		.filter((value): value is number => value !== null && Number.isFinite(value));
	const waterDomain: [number, number] =
		waterValues.length > 0
			? [Math.floor(Math.min(...waterValues) - 1), Math.ceil(Math.max(...waterValues) + 1)]
			: [20, 34];
	const waterRangeLabel =
		waterRange === "24h"
			? t("charts.waterRange24h")
			: waterRange === "7d"
				? t("charts.waterRange7d")
				: waterRange === "30d"
					? t("charts.waterRange30d")
					: t("charts.waterRangeAll");
	const waterLastReading = energyDevice?.waterTempUpdatedAt
		? formatFarmDateTime(energyDevice.waterTempUpdatedAt, tDates)
		: null;
	const waterEmptyLabel = waterLastReading
		? t("charts.waterEmptyLast", {
				range: waterRangeLabel,
				date: waterLastReading.date,
				time: waterLastReading.time,
			})
		: t("charts.waterEmpty", { range: waterRangeLabel });

	const writeAccess = await canWrite();
	const hopper = energyDevice ? toHopperSnapshot(energyDevice, new Date(), statusPolicy) : null;
	const feedLevelOffline = hopper?.isOffline ?? true;

	const historySnapshot: HistorySnapshotData = {
		pondName: pond.name,
		todayDispensedG: feedTotals.todayGrams,
		feedLevelPercent: energyDevice?.feedLevelPercent ?? null,
		feedLevelUpdatedAt: energyDevice?.feedLevelUpdatedAt?.toISOString() ?? null,
		events: events.slice(0, 20).map((event) => ({
			at: event.receivedAt.toISOString(),
			grams: event.grams,
			source: event.source,
		})),
	};

	return (
		<div className="space-y-8 pb-20 animate-in fade-in duration-150">
			<SnapshotWriter
				page="history"
				scope={pond.ownerId}
				pondId={pond.id}
				pondName={pond.name}
				data={historySnapshot}
			/>
			<DashboardPageHeader
				icon={CalendarDays}
				title={t("title")}
				description={t("desc", { pond: pond.name })}
				actions={
					<>
						<LogFeedDialog
							deviceId={energyDevice?.id ?? null}
							canWrite={writeAccess}
							defaultGrams={energyDevice?.gramsPerFeeding ?? null}
						/>
						<DataImportDialog canWrite={writeAccess} />
						<DataExportButton />
					</>
				}
			/>

			<h2 className="sr-only">{t("statsLabel")}</h2>
			<div className="grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-4">
				<div className="bg-white dark:bg-gray-900 rounded-3xl p-6 shadow-sm border border-gray-100 dark:border-gray-700/50 flex items-start gap-4">
					<div className="h-14 w-14 shrink-0 rounded-2xl bg-green-50 text-green-600 flex items-center justify-center">
						<CheckCircle2 aria-hidden="true" className="h-7 w-7" />
					</div>
					<div className="min-w-0">
						<p className="text-sm font-semibold text-gray-600 uppercase tracking-wider dark:text-gray-400">
							{t("lastFeedLabel")}
						</p>
						<p className="text-2xl font-extrabold text-[var(--ofd-base-deep)]">
							{lastFeed ? lastFeedAmount.value : "—"}
							{lastFeed && (
								<span className="text-base text-gray-500 font-medium"> {lastFeedAmount.unit}</span>
							)}
						</p>
						<p className="text-xs text-gray-500 mt-0.5 dark:text-gray-400">
							{lastFeed && lastFeedTime
								? t("lastFeedDetail", {
										source: sourceLabel(lastFeed.source),
										date: lastFeedTime.date,
										time: lastFeedTime.time,
									})
								: t("lastFeedNone")}
						</p>
					</div>
				</div>

				<div className="bg-white dark:bg-gray-900 rounded-3xl p-6 shadow-sm border border-gray-100 dark:border-gray-700/50 flex items-start gap-4">
					<div className="h-14 w-14 shrink-0 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center">
						<Clock aria-hidden="true" className="h-7 w-7" />
					</div>
					<div className="min-w-0">
						<p className="text-sm font-semibold text-gray-600 uppercase tracking-wider dark:text-gray-400">
							{t("dispensedTodayLabel")}
						</p>
						<p className="text-2xl font-extrabold text-[var(--ofd-base-deep)]">
							{todayAmount.value}
							<span className="text-base text-gray-500 font-medium"> {todayAmount.unit}</span>
						</p>
						<p className="text-xs text-gray-500 mt-0.5 dark:text-gray-400">
							{t("dispensedTodayDetail", { count: feedTotals.todayCount })}
						</p>
					</div>
				</div>

				<div className="bg-white dark:bg-gray-900 rounded-3xl p-6 shadow-sm border border-gray-100 dark:border-gray-700/50 flex items-start gap-4">
					<div className="h-14 w-14 shrink-0 rounded-2xl bg-purple-50 text-purple-600 flex items-center justify-center">
						<CalendarDays aria-hidden="true" className="h-7 w-7" />
					</div>
					<div className="min-w-0">
						<p className="text-sm font-semibold text-gray-600 uppercase tracking-wider dark:text-gray-400">
							{t("last7DaysLabel")}
						</p>
						<p className="text-2xl font-extrabold text-[var(--ofd-base-deep)]">
							{weekAmount.value}
							<span className="text-base text-gray-500 font-medium"> {weekAmount.unit}</span>
						</p>
						<p className="text-xs text-gray-500 mt-0.5 dark:text-gray-400">
							{t("last7DaysDetail", {
								average: `${weekAverageAmount.value} ${weekAverageAmount.unit}`,
								count: feedTotals.last7DaysCount,
							})}
						</p>
					</div>
				</div>

				<div className="bg-white dark:bg-gray-900 rounded-3xl p-6 shadow-sm border border-gray-100 dark:border-gray-700/50 flex items-start gap-4">
					<div className="h-14 w-14 shrink-0 rounded-2xl bg-orange-50 text-orange-600 flex items-center justify-center">
						<Package aria-hidden="true" className="h-7 w-7" />
					</div>
					<div className="min-w-0">
						<p className="text-sm font-semibold text-gray-600 uppercase tracking-wider dark:text-gray-400">
							{t("feedLevel")}
						</p>
						<FeedLevelDisplay
							levelPercent={hopper?.levelPercent ?? null}
							updatedAt={hopper?.levelUpdatedAt ?? null}
							isOffline={feedLevelOffline}
							showBar={false}
							size="lg"
						/>
						<p className="text-xs text-gray-500 mt-0.5 dark:text-gray-400">{t("feedLevelDesc")}</p>
					</div>
				</div>
			</div>

			<section
				aria-label={t("sourceBreakdown", { days: feedWindowDays })}
				className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-2xl border border-gray-100 bg-white px-4 py-3 text-sm dark:border-gray-700/50 dark:bg-gray-900"
			>
				<p className="text-xs font-black uppercase tracking-wider text-gray-500 dark:text-gray-400">
					{t("sourceBreakdown", { days: feedWindowDays })}
				</p>
				{FEED_EVENT_SOURCES.map((src) => {
					const count = feedChart.countsBySource[src] ?? 0;
					return (
						<p key={src} className="font-bold text-[var(--ofd-base-deep)]">
							{sourceLabel(src)}: {count}
							{isDailyTotalSource(src) && count > 0 ? ` ${t("dailyTotals")}` : ""}
						</p>
					);
				})}
			</section>

			<section
				aria-label={t("charts.label")}
				data-help="history-charts"
				className={`grid grid-cols-1 gap-6 ${feedAll ? "xl:grid-cols-2" : "xl:grid-cols-3"}`}
			>
				<div className={`flex min-w-0 flex-col gap-2 ${feedAll ? "xl:col-span-2" : ""}`}>
					<nav
						aria-label={t("charts.feedRangeLabel")}
						className="flex flex-wrap items-center justify-end gap-1.5"
					>
						<Link
							href={`/dashboard/history?feed=30d&hopper=${hopperRange}&water=${waterRange}`}
							aria-current={feedAll ? undefined : "page"}
							className={`inline-flex min-h-11 min-w-20 items-center justify-center rounded-xl px-3 text-xs font-black transition-colors focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] dark:focus-visible:outline-[#8fc0ea] ${
								feedAll
									? "border border-[#0A3D62]/20 bg-white text-[#0A3D62] hover:bg-[#F4F7F6] dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
									: "bg-[#0A3D62] text-white shadow-sm"
							}`}
						>
							{t("charts.range30")}
						</Link>
						<Link
							href={`/dashboard/history?feed=all&hopper=${hopperRange}&water=${waterRange}`}
							aria-current={feedAll ? "page" : undefined}
							className={`inline-flex min-h-11 min-w-20 items-center justify-center rounded-xl px-3 text-xs font-black transition-colors focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] dark:focus-visible:outline-[#8fc0ea] ${
								feedAll
									? "bg-[#0A3D62] text-white shadow-sm"
									: "border border-[#0A3D62]/20 bg-white text-[#0A3D62] hover:bg-[#F4F7F6] dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
							}`}
						>
							{t("charts.rangeAll")}
						</Link>
					</nav>
					<LazyStackedBars
						className="flex-1"
						title={t("charts.feedTitle")}
						titleHref={
							feedAll
								? undefined
								: `/dashboard/history?feed=all&hopper=${hopperRange}&water=${waterRange}`
						}
						plotHref={
							feedAll
								? undefined
								: `/dashboard/history?feed=all&hopper=${hopperRange}&water=${waterRange}`
						}
						summary={t("charts.feedSummary", {
							days: feedWindowDays,
							total: formatChartNumber(feedChartTotal, "g"),
						})}
						labels={{
							...chartLabels,
							empty: t("charts.feedEmpty", { days: feedWindowDays }),
						}}
						stack={feedChart.stack}
						seriesLabels={sourceSeriesLabels}
						unit="g"
						height={feedAll ? 360 : undefined}
					/>
				</div>

				<div id="hopper-level" className="flex min-w-0 flex-col gap-2 scroll-mt-24">
					<nav
						aria-label={t("charts.hopperRangeLabel")}
						className="flex flex-wrap items-center justify-end gap-1.5"
					>
						{HOPPER_RANGE_DAYS.map((option) => (
							<Link
								key={option}
								href={`/dashboard/history?hopper=${option}&water=${waterRange}`}
								aria-current={option === hopperRange ? "page" : undefined}
								className={`inline-flex min-h-11 min-w-20 items-center justify-center rounded-xl px-3 text-xs font-black transition-colors focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] dark:focus-visible:outline-[#8fc0ea] ${
									option === hopperRange
										? "bg-[#0A3D62] text-white shadow-sm"
										: "border border-[#0A3D62]/20 bg-white text-[#0A3D62] hover:bg-[#F4F7F6] dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
								}`}
							>
								{option === 7 ? t("charts.range7") : t("charts.range30")}
							</Link>
						))}
					</nav>
					<LazyLineTrend
						className="flex-1"
						title={t("charts.hopperTitle")}
						summary={t("charts.hopperSummary", {
							days: hopperRange,
							points: hopperRealReadings,
							latest: hopperLatest ?? "—",
						})}
						description={
							hopperEstimated > 0
								? t("charts.hopperEstimatedNote", { count: hopperEstimated })
								: undefined
						}
						labels={{
							...chartLabels,
							empty: t("charts.hopperEmpty", { days: hopperRange }),
						}}
						points={hopperPoints}
						unit="%"
						decimals={1}
						height={260}
						showDots
						markLatest
					/>
				</div>

				<div id="water-temp" className="flex min-w-0 flex-col gap-2 scroll-mt-24">
					<nav
						aria-label={t("charts.waterRangeLabel")}
						className="flex flex-wrap items-center justify-end gap-1.5"
					>
						{WATER_TEMP_RANGES.map((option) => (
							<Link
								key={option}
								href={`/dashboard/history?water=${option}&hopper=${hopperRange}`}
								aria-current={option === waterRange ? "page" : undefined}
								className={`inline-flex min-h-11 min-w-20 items-center justify-center rounded-xl px-3 text-xs font-black transition-colors focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] dark:focus-visible:outline-[#8fc0ea] ${
									option === waterRange
										? "bg-[#0A3D62] text-white shadow-sm"
										: "border border-[#0A3D62]/20 bg-white text-[#0A3D62] hover:bg-[#F4F7F6] dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
								}`}
							>
								{option === "24h"
									? t("charts.waterRange24h")
									: option === "7d"
										? t("charts.waterRange7d")
										: option === "30d"
											? t("charts.waterRange30d")
											: t("charts.waterRangeAll")}
							</Link>
						))}
					</nav>
					<LazyLineTrend
						className="flex-1"
						title={t("charts.waterTitle")}
						summary={t("charts.waterSummary", {
							range: waterRangeLabel,
							points: waterReadings,
							latest: waterLatest ?? "—",
						})}
						labels={{ ...chartLabels, empty: waterEmptyLabel }}
						points={waterPoints}
						unit="°C"
						decimals={1}
						yDomain={waterDomain}
						height={260}
						showDots
						connectGaps
						markLatest
						aux={
							waterBackfill > 0 ? (
								<p className="mt-2 px-1 text-[11px] leading-snug text-gray-500 dark:text-gray-400">
									{t("charts.waterEstimatedNote", { count: waterBackfill })}
								</p>
							) : undefined
						}
					/>
				</div>
			</section>

			<div
				data-help="history-event-log"
				className="bg-white dark:bg-gray-900 rounded-3xl shadow-sm border border-gray-100 dark:border-gray-700/50 overflow-hidden"
			>
				<div className="p-6 border-b border-gray-100 dark:border-gray-700/50 bg-gray-50/50 dark:bg-gray-800/50">
					<h2 className="font-bold text-gray-800 dark:text-gray-100 flex items-center gap-2">
						<CalendarDays aria-hidden="true" className="h-5 w-5 text-gray-500" /> {t("eventLog")}
					</h2>
				</div>
				<FeedEventHistoryTable
					deviceIds={energyDevices.map((d) => d.id)}
					initialItems={initialPage.items}
					initialTotal={initialPage.total}
					pageSize={initialPage.pageSize}
				/>
			</div>
		</div>
	);
}
