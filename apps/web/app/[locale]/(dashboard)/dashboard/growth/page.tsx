import { DataExportButton, DataImportDialog } from "@/components/DataImportExport";
import { FcrCalculator } from "@/components/FcrCalculator";
import { FeedingPredictionCard } from "@/components/FeedingPredictionCard";
import type { SparseChartPoint } from "@/components/charts/chart-data";
import type { ChartLabels } from "@/components/charts/chart-frame";
import { LazyLineTrend } from "@/components/charts/lazy";
import {
	DashboardCard,
	DashboardCardList,
	DashboardCardRow,
	DashboardTHead,
	DashboardTable,
	DashboardTd,
	DashboardTh,
	DashboardTr,
} from "@/components/dashboard/dashboard-table";
import {
	DashboardEmptyState,
	DashboardPageHeader,
	DashboardPageShell,
	DashboardSection,
	ReadOnlyNotice,
	dashboardSectionLink,
} from "@/components/dashboard/dashboard-ui";
import { TermInfo } from "@/components/dashboard/term-info";
import { GrowthPlanCard } from "@/components/growth/GrowthPlanCard";
import { SgrKpi, type SgrKpiLabels } from "@/components/growth/SgrKpi";
import { MortalityForm } from "@/components/growth/mortality-form";
import { SnapshotWriter } from "@/components/pwa/snapshot-writer";
import { Link } from "@/i18n/routing";
import {
	activeWindowForPond,
	biomassSamplesInWindow,
	computeFcrFromLogs,
	feedGivenKgInWindow,
	feedWindowForSamples,
	loadStoredFcrAssessments,
	resolveFcrDisplay,
	verifiedFcrValue,
} from "@/lib/analytics/fcr";
import { canWrite } from "@/lib/auth/session";
import { todayDateOnly } from "@/lib/crop-cycle/dates";
import { toPredictionCycleContext } from "@/lib/crop-cycle/prediction-context";
import { formatFarmDateTime } from "@/lib/date-local";
import { loadGrowthPlanForPond } from "@/lib/growth-plan-loader";
import { fcrTrendDirection } from "@/lib/growth/fcr-trend";
import {
	fcrBarHeightPct,
	fcrChartDomain,
	fcrSeriesFromSamples,
	type FcrSeriesPoint,
} from "@/lib/growth/fcr-series";
import { getLiveCountForPond, mortalityRatePct } from "@/lib/growth/live-count";
import type { GrowthSnapshotData } from "@/lib/offline/snapshots";
import { getHopperLevelSeries } from "@/lib/pond-charts";
import { parsePondProfile } from "@/lib/pond-profile";
import { getActivePond } from "@/lib/pond-selection";
import { computeDeterministicPrediction } from "@/lib/prediction";
import prisma from "@/lib/prisma";
import { resolveCurrentSchedule } from "@/lib/schedule/resolve-current";
import { averageDailyGain, overallSgr, sgrSeries, sgrUnavailableReason } from "@/lib/sgr";
import { Activity, ChevronRight, Fish, Package, Scale, TrendingUp, Wheat } from "lucide-react";
import { getTranslations } from "next-intl/server";

export const revalidate = 0;

const PREVIEW_ROWS = 5;
const GROWTH_PREVIEW_ROWS = 6;
/**
 * FCR trend bars: one per sampling interval. Only the most recent intervals are
 * drawn (and only those cost a feed query), so a long cycle cannot turn one
 * page render into dozens of aggregates.
 */
const FCR_CHART_MAX_INTERVALS = 8;
/**
 * Pixel height of a bar that sits at the top of the normalised domain. Must
 * stay equal to the bar row's `h-20` (80px): the axis labels span that row, so
 * a mismatch would misplace the domain ends.
 */
const FCR_BAR_MAX_PX = 80;
/** A bar never disappears entirely, even at the domain floor. */
const FCR_BAR_MIN_PX = 4;

export default async function GrowthPage() {
	const [t, tSch, tHarvest, tDates, tCommon, tProvenance, pond] = await Promise.all([
		getTranslations("dashboard.growth"),
		getTranslations("dashboard.schedule"),
		getTranslations("dashboard.harvest.summary"),
		getTranslations("dates"),
		getTranslations("dashboard.common"),
		getTranslations("dashboard.fcrProvenance"),
		getActivePond(),
	]);

	if (!pond) {
		return (
			<div className="mx-auto max-w-2xl py-10">
				<DashboardEmptyState
					icon={Fish}
					mascot="idle"
					title={tSch("noPondData")}
					description={tSch("noDeviceDesc")}
				/>
			</div>
		);
	}

	// Live count derived from the mortality log (issue #452): stocking count
	// (active cycle) minus mortalities recorded; falls back to the legacy
	// hand-typed Pond.population when no cycle exists. The dose path still
	// reads Pond.population — this only changes what this page displays/
	// predicts.
	const liveCount = await getLiveCountForPond(pond.id);
	const livePopulation = liveCount.live ?? pond.population;
	const mortalityPct = mortalityRatePct(liveCount.dead, liveCount.stocked);

	// In-app FCR (issue #453): feed given / biomass gained inside the active
	// cycle window; read-only — never writes FcrReport. When the cycle inputs
	// are missing the page keeps the stored-report fallback.
	const fcrWindow = await activeWindowForPond(pond.id);
	const fcrSamples = await biomassSamplesInWindow(pond.id, fcrWindow);
	// The feed window must cover exactly the same days as the gain window:
	// first sample's Asia/Manila day through the whole last sampling day.
	const fcrFeedWindow = feedWindowForSamples(fcrSamples);
	const feedGivenKg = fcrFeedWindow ? await feedGivenKgInWindow(pond.id, fcrFeedWindow) : 0;
	const derivedFcr = computeFcrFromLogs(feedGivenKg, fcrSamples, liveCount);

	// Bound the chart/table payloads: a decade of logs must not be serialized on
	// every visit. The history page remains the unbounded, paginated view.
	const [
		writeAccess,
		biomassDesc,
		earliestBiomass,
		fcrDesc,
		energyDevice,
		activeCycle,
		loadedPlan,
	] = await Promise.all([
		canWrite(),
		prisma.biomassLog.findMany({
			where: { pondId: pond.id },
			orderBy: { recordedAt: "desc" },
			take: 60,
			include: {
				fishSamples: { select: { id: true, weightGrams: true, lengthCm: true } },
			},
		}),
		// "Overall since the first sampling" must not be limited to the 60-row
		// chart window, so fetch only the oldest sample (bounded, pond-scoped).
		prisma.biomassLog.findFirst({
			where: { pondId: pond.id },
			orderBy: [{ recordedAt: "asc" }, { id: "asc" }],
			select: { recordedAt: true, avgWeightKg: true },
		}),
		prisma.fcrReport.findMany({
			where: { pondId: pond.id },
			orderBy: { periodEnd: "desc" },
			take: 12,
		}),
		prisma.energyDevice.findFirst({
			where: { pondId: pond.id },
			orderBy: { createdAt: "asc" },
			select: { id: true, gramsPerFeeding: true, hopperCapacityG: true },
		}),
		prisma.cropCycle.findFirst({
			where: { pondId: pond.id, status: "ACTIVE" },
			select: {
				id: true,
				label: true,
				stockingDate: true,
				stockingCount: true,
				growOutDays: true,
				targetHarvestDate: true,
				targetHarvestWeightG: true,
				expectedSurvivalPct: true,
			},
		}),
		loadGrowthPlanForPond(pond.id, { ownerId: pond.ownerId }),
	]);

	const biomassLogs = biomassDesc.slice().reverse();
	const fcrReports = fcrDesc.slice().reverse();

	// Issue #875: the computed value wins; a stored report is only a labelled
	// fallback, and its coverage is derived from the logs in its own period.
	// `fcrDesc` is newest-first, which is what the resolver expects.
	const storedFcrAssessments = await loadStoredFcrAssessments(pond.id, fcrDesc);
	const fcrDisplay = resolveFcrDisplay(derivedFcr.fcr, storedFcrAssessments);
	// Predictions and the PWA snapshot only consume a value the logs support.
	const usableFcr = verifiedFcrValue(fcrDisplay);

	// FCR trend: one point per sampling interval, derived from the same feed and
	// biomass logs as the headline number. Stored FcrReport rows are a fallback
	// only — the current flow never writes them, so plotting them left the card
	// with whatever historical imports happened to exist.
	const trendSampleWindow = fcrSamples.slice(-(FCR_CHART_MAX_INTERVALS + 1));
	const derivedTrendPoints =
		trendSampleWindow.length >= 2
			? await fcrSeriesFromSamples(trendSampleWindow, livePopulation, (window) =>
					feedGivenKgInWindow(pond.id, window),
				)
			: [];
	const storedTrendPoints: FcrSeriesPoint[] = fcrReports.map((report) => ({
		from: report.periodStart,
		to: report.periodEnd,
		fcr: Number.isFinite(report.fcrValue) ? report.fcrValue : null,
		feedGivenKg: report.totalFeedKg,
		biomassGainKg: report.biomassGainKg,
	}));
	// Fewer than two samples cannot produce an interval, so only then do stored
	// rows stand in for the series (and they are labelled as stored).
	const fcrTrendPoints = derivedTrendPoints.length > 0 ? derivedTrendPoints : storedTrendPoints;
	const fcrTrendIsDerived = derivedTrendPoints.length > 0;
	const fcrBarPoints = fcrTrendPoints.filter(
		(point): point is FcrSeriesPoint & { fcr: number } => point.fcr !== null,
	);
	const fcrChartScale = fcrChartDomain(fcrBarPoints.map((point) => point.fcr));

	// Newest first, with the period-over-period gains precomputed once. The
	// compact card and the growth-history page share the same calculation.
	const growthRows = biomassDesc.map((log, index) => {
		const previous = biomassDesc[index + 1] ?? null;
		const weightGain = previous ? log.avgWeightKg * 1000 - previous.avgWeightKg * 1000 : null;
		const lengthGain = previous ? log.sampleLengthCm - previous.sampleLengthCm : null;
		const daysSinceLast = previous
			? Math.round((log.recordedAt.getTime() - previous.recordedAt.getTime()) / 86_400_000)
			: null;
		return { log, weightGain, lengthGain, daysSinceLast };
	});

	// SGR (capstone objective). Biomass logs are already ascending for the chart,
	// so the series is oldest interval first and the last point is the latest one.
	const sgrSamples = biomassLogs.map((log) => ({
		recordedAt: log.recordedAt,
		avgWeightKg: log.avgWeightKg,
	}));
	const sgrPoints = sgrSeries(sgrSamples);
	const latestSgrPctPerDay = sgrPoints.at(-1)?.sgrPctPerDay ?? null;
	// Prefer the real first sampling for "overall"; fall back to the loaded set
	// (correct whenever the pond has 60 samples or fewer, which is the common case).
	const firstSgrSample = earliestBiomass
		? { recordedAt: earliestBiomass.recordedAt, avgWeightKg: earliestBiomass.avgWeightKg }
		: (sgrSamples[0] ?? null);
	const latestSgrSample = sgrSamples.at(-1) ?? null;
	const overallSgrSamples =
		sgrSamples.length >= 2 && firstSgrSample && latestSgrSample
			? [firstSgrSample, latestSgrSample]
			: sgrSamples;
	const overallSgrPctPerDay = overallSgr(overallSgrSamples);
	const sgrAverageDailyGainG = averageDailyGain(overallSgrSamples);
	const sgrReason = sgrUnavailableReason(overallSgrSamples);

	const effectiveTargetWeightG =
		loadedPlan?.plan.targetWeightG ?? activeCycle?.targetHarvestWeightG ?? null;
	// The Growth page shows the plan's effective target, which may come from
	// the calculator rather than the cycle (issue #304). Passing it into the
	// context keeps the prediction card's target and projected biomass in step
	// with the plan.
	const cycleContext = activeCycle
		? toPredictionCycleContext(
				{ ...activeCycle, targetHarvestWeightG: effectiveTargetWeightG },
				todayDateOnly(),
			)
		: null;

	// Deterministic prediction shown instantly; the client card refines it
	// with the AI provider in the background.
	const currentConfig = await resolveCurrentSchedule(pond.id, energyDevice?.id ?? null);
	const initialPrediction = computeDeterministicPrediction({
		feedingRatePct: currentConfig?.feedingRatePct ?? pond.feedingRatePct,
		feedsPerDay: currentConfig?.feedsPerDay ?? pond.feedsPerDay,
		population: livePopulation,
		avgWeightKg: biomassLogs.length > 0 ? biomassLogs[biomassLogs.length - 1].avgWeightKg : null,
		latestFcr: usableFcr,
		currentGrams: energyDevice?.gramsPerFeeding ?? null,
		hopperCapacityG: energyDevice?.hopperCapacityG ?? null,
		lastSampleAt: biomassLogs.length > 0 ? biomassLogs[biomassLogs.length - 1].recordedAt : null,
		isFallow: pond.isFallow,
		cycle: cycleContext,
	});
	const feedPricePerKg = parsePondProfile(pond.notificationPrefs).feedPricePerKg;

	let feedLevelPoints: SparseChartPoint[] = [];
	let feedLevelPreview: {
		id: string;
		recordedAt: Date;
		levelPercent: number;
		distanceCm: number;
	}[] = [];
	if (energyDevice) {
		const [points, preview] = await Promise.all([
			// Chart the same 30-day, gap-aware series as the History page. The
			// previous query took the last 30 rows regardless of age, which put
			// every point in one afternoon and hid the rest of the month.
			getHopperLevelSeries([energyDevice.id], 30),
			prisma.feedLevelLog.findMany({
				where: { deviceId: energyDevice.id },
				orderBy: { recordedAt: "desc" },
				take: PREVIEW_ROWS,
				select: { id: true, recordedAt: true, levelPercent: true, distanceCm: true },
			}),
		]);
		feedLevelPoints = points;
		feedLevelPreview = preview;
	}

	// Computed in-app from feed + biomass (issue #453). When that is impossible
	// the latest stored report is shown.
	const latestFcr = fcrDisplay?.value ?? null;

	const latestSample = biomassDesc[0] ?? null;
	const latestBiomass = latestSample?.avgWeightKg ?? null;
	const previousBiomass = biomassDesc[1]?.avgWeightKg ?? null;

	const biomassGrowthPct =
		latestBiomass !== null && previousBiomass !== null && previousBiomass > 0
			? ((latestBiomass - previousBiomass) / previousBiomass) * 100
			: null;

	// A trend may only compare values the logs reproduce (issue #875): mixing in
	// an imported number would let a fabrication decide "trending down".
	const fcrTrendValues = storedFcrAssessments
		.filter((assessment) => assessment.verified)
		.map((assessment) => assessment.report.fcrValue)
		.reverse();
	if (derivedFcr.fcr !== null) fcrTrendValues.push(derivedFcr.fcr);
	// #752: a direction needs two comparable points. One report (or none) must
	// not claim "trending down".
	const fcrTrend = fcrTrendDirection(fcrTrendValues);

	const formatDate = (d: Date) => formatFarmDateTime(d, tDates).date;

	// Chart inputs (#947): the ABW card plots every loaded sample, and the feed
	// level card plots the same 30-day series the History page uses. Both feed
	// the shared line chart so axes, tooltips and the hidden data table exist.
	const chartLabels: ChartLabels = {
		period: tCommon("charts.period"),
		value: tCommon("charts.value"),
		name: tCommon("charts.name"),
		empty: tCommon("charts.empty"),
	};
	const biomassChartPoints = biomassLogs.map((log) => ({
		label: formatDate(log.recordedAt),
		value: Math.round(log.avgWeightKg * 1000 * 10) / 10,
	}));
	const latestBiomassLabel = latestBiomass === null ? "—" : (latestBiomass * 1000).toFixed(1);
	const latestBiomassDate = latestSample ? formatDate(latestSample.recordedAt) : "—";
	const feedLevelReadings = feedLevelPoints.filter((point) => point.value !== null).length;
	const feedLevelLatest =
		[...feedLevelPoints].reverse().find((point) => point.value !== null)?.value ?? null;

	const growthSnapshot: GrowthSnapshotData = {
		pondName: pond.name,
		latestAbwG: latestSample ? latestSample.avgWeightKg * 1000 : null,
		// The offline snapshot has no room for the provenance label, so only a
		// log-backed value is cached; an unverified stored value is not.
		latestFcr: usableFcr,
		latestSampleAt: latestSample?.recordedAt.toISOString() ?? null,
		cycleLabel: activeCycle?.label ?? null,
		targetWeightG: loadedPlan?.plan.targetWeightG ?? activeCycle?.targetHarvestWeightG ?? null,
		targetDate: loadedPlan?.plan.targetDate ?? null,
		track: loadedPlan?.plan.track ?? null,
		currentWeightG: loadedPlan?.plan.currentWeightG ?? null,
		expectedWeightG: loadedPlan?.plan.expectedWeightG ?? null,
		projectedHarvestG: loadedPlan?.plan.projectedHarvestWeightG ?? null,
		recommendedGrams: loadedPlan?.plan.recommendedGramsPerFeeding ?? null,
		adjustmentAllowed: loadedPlan?.plan.adjustmentAllowed ?? null,
		nextAdjustmentDate: loadedPlan?.plan.nextAdjustmentDate ?? null,
		confidence: loadedPlan?.plan.confidence ?? null,
		samples: biomassDesc.slice(0, 10).map((log) => ({
			date: log.recordedAt.toISOString(),
			avgWeightG: log.avgWeightKg * 1000,
			lengthCm: log.sampleLengthCm,
			batchLabel: log.batchLabel,
		})),
	};

	const sgrLabels: SgrKpiLabels = {
		title: t("sgrTitle"),
		overall: t("sgrOverall"),
		latest: t("sgrLatest"),
		averageGain: t("sgrAverageGain"),
		unit: t("sgrUnit"),
		explanation: t("sgrExplain"),
		reasons: {
			insufficientSamples: t("sgrReasons.insufficientSamples"),
			invalidWeight: t("sgrReasons.invalidWeight"),
			intervalTooShort: t("sgrReasons.intervalTooShort"),
		},
	};

	return (
		<DashboardPageShell className="space-y-8 pb-20 animate-in fade-in duration-150">
			<SnapshotWriter
				page="growth"
				scope={pond.ownerId}
				pondId={pond.id}
				pondName={pond.name}
				data={growthSnapshot}
			/>
			{/* Header with import/export buttons */}
			<DashboardPageHeader
				icon={TrendingUp}
				title={t("title")}
				description={t("desc", { pond: pond.name })}
				actions={
					<>
						<DataImportDialog canWrite={writeAccess} />
						<DataExportButton />
					</>
				}
			/>

			{!writeAccess && (
				<ReadOnlyNotice title={tCommon("readOnlyTitle")} description={tCommon("readOnlyDesc")} />
			)}

			{/* FCR big glance box from Prototype */}
			<div className="bg-[#0A3D62] text-white p-6 md:p-8 rounded-3xl shadow-lg relative overflow-hidden">
				<div
					aria-hidden="true"
					className="absolute top-0 right-0 w-48 h-48 bg-white/5 rounded-full translate-x-12 -translate-y-12"
				/>
				<div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 relative z-10">
					<div>
						<span className="text-xs uppercase font-extrabold text-blue-200 tracking-wider">
							{t("fcrEyebrow")}
						</span>
						<div className="text-5xl md:text-6xl font-black mt-2 tracking-tight">
							{latestFcr === null ? "—" : latestFcr.toFixed(2)}
						</div>
						{latestFcr === null ? (
							<p className="text-xs text-blue-100 mt-2 max-w-md">{t("fcrNoData")}</p>
						) : fcrDisplay?.source === "computed" ? (
							<p className="text-xs text-blue-100 mt-2 max-w-md">
								{t.rich("fcrExplain", {
									value: latestFcr.toFixed(2),
									bold: (chunks) => <strong>{chunks}</strong>,
								})}
							</p>
						) : null}
						{derivedFcr.fcr !== null && (
							<p className="text-[11px] text-blue-200/80 mt-1.5 max-w-md">
								{t("fcrInputs", {
									feed: derivedFcr.feedGivenKg.toFixed(2),
									gain: derivedFcr.biomassGainKg.toFixed(2),
									live: liveCount.live ?? "—",
								})}
							</p>
						)}
					</div>
					{derivedFcr.fcr !== null && (
						<div className="bg-white/10 px-4 py-3 rounded-2xl border border-white/10 shrink-0">
							<p className="text-[10px] text-gray-300 uppercase tracking-widest font-mono">
								{t("stockHealth")}
							</p>
							<p className="text-base font-extrabold text-green-400 flex items-center gap-1.5">
								<TrendingUp className="w-4 h-4" /> {t("stockHealthValue")}
							</p>
						</div>
					)}
				</div>
			</div>

			{/* Grow-out cycle context */}
			{activeCycle && cycleContext && (
				<div className="flex flex-col gap-3 rounded-2xl border border-[#0A3D62]/10 bg-white p-4 shadow-sm dark:border-gray-700/60 dark:bg-gray-900 sm:flex-row sm:items-center sm:justify-between">
					<div className="flex items-center gap-2.5">
						<div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#0A3D62]/5 text-[#0A3D62] dark:bg-white/5 dark:text-[#5b9bd5]">
							<Wheat className="h-5 w-5" />
						</div>
						<div>
							<p className="text-xs font-black text-[#0A3D62] dark:text-[#5b9bd5]">
								{activeCycle.label || tHarvest("cycle")}
							</p>
							<p className="text-[11px] font-semibold text-gray-500 dark:text-gray-400">
								{tHarvest("dayOf", {
									day: cycleContext.growOutDay,
									total: activeCycle.growOutDays,
								})}{" "}
								·{" "}
								{cycleContext.daysToHarvest < 0
									? tHarvest("overdueBy", {
											days: Math.abs(cycleContext.daysToHarvest),
										})
									: tHarvest("harvestIn", { days: cycleContext.daysToHarvest })}
								{effectiveTargetWeightG ? ` · ${effectiveTargetWeightG} g target` : ""}
							</p>
						</div>
					</div>
					<Link
						href="/dashboard/calendar"
						className="inline-flex min-h-11 items-center gap-1 rounded-lg text-xs font-bold text-[#0A3D62] hover:underline focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] dark:text-[#5b9bd5] dark:focus-visible:outline-[#8fc0ea]"
					>
						{tHarvest("progress")} <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
					</Link>
				</div>
			)}

			{loadedPlan && (
				<GrowthPlanCard plan={loadedPlan.plan} pondId={pond.id} canWrite={writeAccess} />
			)}

			{/* AI Feeding Prediction / fallow state */}
			{pond.isFallow ? (
				<div className="flex flex-col gap-4 rounded-3xl border border-dashed border-[#0A3D62]/20 bg-white p-6 dark:border-white/10 dark:bg-gray-900 sm:flex-row sm:items-center sm:justify-between">
					<div className="flex items-start gap-3">
						<div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#0A3D62]/5 text-[#0A3D62] dark:bg-white/5 dark:text-[#5b9bd5]">
							<Wheat aria-hidden="true" className="h-6 w-6" />
						</div>
						<div>
							<p className="text-sm font-black text-gray-900 dark:text-gray-100">
								{tHarvest("fallowTitle")}
							</p>
							<p className="mt-0.5 max-w-xl text-xs text-gray-500 dark:text-gray-400">
								{tHarvest("fallowDesc")}
							</p>
						</div>
					</div>
					<Link
						href="/dashboard/calendar"
						className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[#0A3D62] px-4 py-2.5 text-sm font-bold text-white transition-colors hover:bg-[#164e7c] focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] dark:bg-[#1f66a0] dark:focus-visible:outline-[#8fc0ea]"
					>
						{tHarvest("startCycle")} <ChevronRight aria-hidden="true" className="h-4 w-4" />
					</Link>
				</div>
			) : (
				energyDevice && (
					<FeedingPredictionCard
						deviceId={energyDevice.id}
						initialPrediction={initialPrediction}
						canWrite={writeAccess}
						pondName={pond.name}
						feedPricePerKg={feedPricePerKg}
					/>
				)
			)}

			{/* FCR Calculator */}
			<FcrCalculator
				latestFcr={latestFcr}
				pondId={pond.id}
				population={livePopulation}
				feedsPerDay={currentConfig?.feedsPerDay ?? pond.feedsPerDay}
				canSetTarget={Boolean(activeCycle)}
			/>

			{/* Fish mortality recorder (issue #452) */}
			<MortalityForm
				pondId={pond.id}
				canWrite={writeAccess}
				population={livePopulation}
				dead={liveCount.dead}
				stocked={liveCount.stocked}
				mortalityPct={mortalityPct}
			/>

			<div
				className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6"
				data-help="growth-charts"
			>
				{/* Latest ABW Card */}
				<div className="bg-white dark:bg-gray-900 rounded-3xl p-6 shadow-sm border border-gray-100 dark:border-gray-700/50 flex flex-col justify-between relative overflow-hidden">
					<div className="flex justify-between items-start mb-4 relative z-10">
						<div>
							<p className="text-sm font-semibold text-gray-600 dark:text-gray-400 uppercase tracking-wider">
								<TermInfo
									label={t("latestAbw")}
									hint={tCommon("terminology.aboutAbw")}
									description={tCommon("terminology.abw")}
								/>
							</p>
							<p className="text-4xl font-extrabold text-[var(--ofd-base-deep)] mt-1">
								{latestBiomassLabel}{" "}
								{latestBiomass !== null && (
									<span className="text-lg text-gray-500 font-medium">g</span>
								)}
							</p>
							{latestSample && (
								<p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
									{t("latestSampleOn", { date: latestBiomassDate })}
								</p>
							)}
							{biomassGrowthPct !== null && biomassGrowthPct > 0 && (
								<p className="text-sm text-green-700 font-medium mt-1 flex items-center gap-1 dark:text-green-400">
									<TrendingUp aria-hidden="true" className="h-4 w-4" />{" "}
									{t("vsLastSample", { pct: biomassGrowthPct.toFixed(1) })}
								</p>
							)}
						</div>
						<div className="h-14 w-14 rounded-2xl bg-teal-50 text-teal-600 flex items-center justify-center dark:bg-teal-500/15 dark:text-teal-300">
							<Fish aria-hidden="true" className="h-7 w-7" />
						</div>
					</div>

					{/* Biomass Chart (#947): axes, hover values and the latest point label. */}
					<div className="mt-4 flex-1">
						<LazyLineTrend
							className="h-full border-0 bg-transparent p-0 shadow-none max-xl:border-0 max-xl:border-b-0 max-xl:p-0 max-xl:pb-0 dark:bg-transparent"
							title={t("biomassChartLabel")}
							description={t("biomassChartDesc")}
							summary={t("abwChartSummary", {
								count: biomassLogs.length,
								latest: latestBiomassLabel,
								date: latestBiomassDate,
							})}
							labels={{ ...chartLabels, empty: t("noSamples") }}
							points={biomassChartPoints}
							unit="g"
							decimals={1}
							height={160}
							color="var(--ofd-action)"
							showDots
							markLatest
						/>
					</div>
				</div>

				{/* Latest FCR Card */}
				<div className="bg-white dark:bg-gray-900 rounded-3xl p-6 shadow-sm border border-gray-100 dark:border-gray-700/50 flex flex-col justify-between">
					<div className="flex justify-between items-start mb-4">
						<div>
							<p className="text-sm font-semibold text-gray-600 dark:text-gray-400 uppercase tracking-wider">
								<TermInfo
									label={t("currentFcr")}
									hint={tCommon("terminology.aboutFcr")}
									description={tCommon("terminology.fcr")}
								/>
							</p>
							<p className="text-4xl font-extrabold text-[var(--ofd-base-deep)] mt-1">
								{latestFcr === null ? "—" : latestFcr.toFixed(2)}
							</p>
							{fcrTrend === -1 && (
								<p className="text-sm text-green-700 font-medium mt-1 flex items-center gap-1 dark:text-green-400">
									{t("trendingDown")} <Activity aria-hidden="true" className="h-4 w-4" />
								</p>
							)}
							{fcrTrend === 1 && (
								<p className="text-sm text-amber-700 font-medium mt-1 flex items-center gap-1 dark:text-amber-400">
									{t("trendingUp")} <TrendingUp aria-hidden="true" className="h-4 w-4" />
								</p>
							)}
							{fcrTrend === 0 && (
								<p className="text-sm text-gray-600 font-medium mt-1 flex items-center gap-1 dark:text-gray-400">
									{t("trendingStable")} <Activity aria-hidden="true" className="h-4 w-4" />
								</p>
							)}
						</div>
						<div className="h-14 w-14 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center dark:bg-blue-500/15 dark:text-blue-300">
							<Scale aria-hidden="true" className="h-7 w-7" />
						</div>
					</div>

					{/* FCR trend: one bar per sampling interval on a zoomed axis. */}
					{fcrChartScale === null ? (
						<p className="mt-4 flex h-24 items-center text-sm text-gray-500 dark:text-gray-400">
							{t("fcrChartEmpty")}
						</p>
					) : (
						<figure className="mt-4">
							<div className="flex gap-2" aria-hidden="true">
								{/* Axis labels: the reader must be able to see the baseline. The
								    column is exactly as tall as the bar area so the labels sit at
								    the domain ends, not above the tallest bar. */}
								<div className="flex w-8 shrink-0 flex-col text-right text-[10px] font-semibold tabular-nums text-gray-500 dark:text-gray-400">
									<div className="h-4" />
									<div className="flex h-20 flex-col justify-between">
										<span>{fcrChartScale.max.toFixed(2)}</span>
										<span>{fcrChartScale.min.toFixed(2)}</span>
									</div>
									<div className="mt-1.5 h-4" />
								</div>
								<div className="min-w-0 flex-1">
									<div className="flex gap-2">
										{fcrBarPoints.map((point) => (
											<div
												key={`value-${point.to.toISOString()}-${point.fcr}`}
												className="h-4 flex-1 truncate text-center text-[10px] font-bold leading-4 text-gray-600 dark:text-gray-300"
											>
												{point.fcr.toFixed(2)}
											</div>
										))}
									</div>
									<div className="flex h-20 items-end gap-2">
										{fcrBarPoints.map((point) => {
											const heightPx = Math.max(
												FCR_BAR_MIN_PX,
												Math.round(
													(fcrBarHeightPct(point.fcr, fcrChartScale) / 100) * FCR_BAR_MAX_PX,
												),
											);
											return (
												<div
													key={`bar-${point.to.toISOString()}-${point.fcr}`}
													className="min-w-0 flex-1"
												>
													<div
														className="group relative w-full rounded-t-lg bg-blue-100 transition-colors hover:bg-blue-300 dark:bg-blue-500/15 dark:hover:bg-blue-500/25"
														style={{ height: `${heightPx}px` }}
													>
														<div className="absolute bottom-0 h-1 w-full rounded-t-lg bg-blue-500 transition-all" />
													</div>
												</div>
											);
										})}
									</div>
									<div className="mt-1.5 flex gap-2">
										{fcrBarPoints.map((point) => (
											<div
												key={`date-${point.to.toISOString()}-${point.fcr}`}
												className="h-4 flex-1 truncate text-center text-[10px] leading-4 font-medium text-gray-500 dark:text-gray-400"
											>
												{formatDate(point.to)}
											</div>
										))}
									</div>
								</div>
							</div>
							<figcaption className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-gray-500 dark:text-gray-400">
								<span>{t("fcrChartScale")}</span>
								{!fcrTrendIsDerived && (
									<span className="rounded-full bg-gray-100 px-2 py-0.5 font-semibold text-gray-600 dark:bg-white/10 dark:text-gray-300">
										{tProvenance("badge")}
									</span>
								)}
							</figcaption>
						</figure>
					)}
					{fcrChartScale !== null && (
						<span className="sr-only">
							{t("fcrSeriesSummary", {
								count: fcrBarPoints.length,
								min: fcrChartScale.min.toFixed(2),
								max: fcrChartScale.max.toFixed(2),
								latest: (fcrBarPoints.at(-1)?.fcr ?? latestFcr ?? 0).toFixed(2),
							})}
						</span>
					)}
				</div>

				{/* Specific Growth Rate (capstone objective) */}
				<SgrKpi
					latestSgrPctPerDay={latestSgrPctPerDay}
					overallSgrPctPerDay={overallSgrPctPerDay}
					averageDailyGainG={sgrAverageDailyGainG}
					reason={sgrReason}
					labels={sgrLabels}
				/>
			</div>

			{/* Feed Level Trend (30-day, gap-aware; axes and hover values are visible). */}
			{feedLevelReadings > 0 && (
				<LazyLineTrend
					title={t("feedLevelTitle")}
					description={t("feedLevelDesc")}
					summary={t("feedChartSummary", {
						count: feedLevelReadings,
						latest: feedLevelLatest === null ? "—" : Math.round(feedLevelLatest),
					})}
					labels={{ ...chartLabels, empty: t("noFeedLevel") }}
					points={feedLevelPoints}
					unit="%"
					decimals={1}
					height={180}
					color="#f97316"
					showDots
					markLatest
				/>
			)}

			{/* Feed Level Log preview */}
			<div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
				{energyDevice && feedLevelPreview.length > 0 && (
					<DashboardSection
						icon={Package}
						title={t("feedLevelTableTitle")}
						action={
							<Link href="/dashboard/growth/history?tab=feed" className={dashboardSectionLink}>
								{t("viewAll")}
								<ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
							</Link>
						}
						flush
					>
						<ul
							aria-label={t("feedLevelTableCaption")}
							className="divide-y divide-gray-100 px-4 dark:divide-gray-700/50 sm:px-6"
						>
							{feedLevelPreview.map((log) => (
								<li key={log.id} className="flex items-center justify-between gap-3 py-3.5">
									<div className="whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">
										{formatFarmDateTime(log.recordedAt, tDates).fullDate}
									</div>
									<div>
										<span
											className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold ${
												log.levelPercent <= 5
													? "bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300"
													: log.levelPercent <= 20
														? "bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300"
														: "bg-green-100 text-green-700 dark:bg-green-500/15 dark:text-green-300"
											}`}
										>
											{Math.round(log.levelPercent)}%
										</span>
									</div>
									<div className="font-mono text-gray-600 dark:text-gray-300">
										{log.distanceCm.toFixed(1)} cm
									</div>
								</li>
							))}
						</ul>
					</DashboardSection>
				)}

				{/* Growth Summary Table */}
				{growthRows.length >= 2 && (
					<DashboardSection
						title={t("summaryTitle")}
						description={t("summaryDesc")}
						action={
							<Link
								href="/dashboard/growth/history?tab=growth"
								data-help="growth-history"
								className={dashboardSectionLink}
							>
								{t("viewAll")}
								<ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
							</Link>
						}
						flush
					>
						<DashboardTable caption={t("tableCaption")} minWidth="min-w-[36rem]">
							<DashboardTHead>
								<DashboardTh>{t("dateCol")}</DashboardTh>
								<DashboardTh align="right">{t("history.columns.avgWeight")}</DashboardTh>
								<DashboardTh align="right">{t("avgLengthCol")}</DashboardTh>
								<DashboardTh align="right">{t("history.columns.weightGain")}</DashboardTh>
								<DashboardTh align="right">{t("history.columns.lengthGain")}</DashboardTh>
								<DashboardTh align="right">{t("history.columns.daysSince")}</DashboardTh>
							</DashboardTHead>
							<tbody className="divide-y divide-gray-100 dark:divide-gray-700/50">
								{growthRows
									.slice(0, GROWTH_PREVIEW_ROWS)
									.map(({ log, weightGain, lengthGain, daysSinceLast }) => (
										<DashboardTr key={log.id}>
											<DashboardTd className="whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">
												{formatFarmDateTime(log.recordedAt, tDates).fullDate}
											</DashboardTd>
											<DashboardTd className="text-right">
												{(log.avgWeightKg * 1000).toFixed(1)} g
											</DashboardTd>
											<DashboardTd className="text-right">
												{log.sampleLengthCm.toFixed(1)} cm
											</DashboardTd>
											<DashboardTd className="text-right font-bold">
												{weightGain !== null ? (
													<span
														className={
															weightGain >= 0
																? "text-green-700 dark:text-green-400"
																: "text-red-600 dark:text-red-400"
														}
													>
														{weightGain >= 0 ? "+" : ""}
														{weightGain.toFixed(1)}
													</span>
												) : (
													<span className="text-gray-400">—</span>
												)}
											</DashboardTd>
											<DashboardTd className="text-right font-bold">
												{lengthGain !== null ? (
													<span
														className={
															lengthGain >= 0
																? "text-green-700 dark:text-green-400"
																: "text-red-600 dark:text-red-400"
														}
													>
														{lengthGain >= 0 ? "+" : ""}
														{lengthGain.toFixed(1)}
													</span>
												) : (
													<span className="text-gray-400">—</span>
												)}
											</DashboardTd>
											<DashboardTd className="text-right">
												{daysSinceLast !== null ? (
													<span className="inline-flex items-center rounded-full bg-blue-50 px-2 py-0.5 text-xs font-bold text-blue-700 dark:bg-blue-500/15 dark:text-blue-300">
														{daysSinceLast}d
													</span>
												) : (
													<span className="text-gray-400">—</span>
												)}
											</DashboardTd>
										</DashboardTr>
									))}
							</tbody>
						</DashboardTable>

						{/* Narrow screens: the same rows as cards, no horizontal scroll. */}
						<DashboardCardList label={t("tableCaption")} className="p-4">
							{growthRows.slice(0, GROWTH_PREVIEW_ROWS).map(({ log, weightGain, lengthGain }) => (
								<DashboardCard key={log.id}>
									<p className="text-xs font-black text-[#0A3D62] dark:text-[#5b9bd5]">
										{formatFarmDateTime(log.recordedAt, tDates).fullDate}
									</p>
									<div className="mt-2">
										<DashboardCardRow label={t("history.columns.avgWeight")}>
											{(log.avgWeightKg * 1000).toFixed(1)} g
										</DashboardCardRow>
										<DashboardCardRow label={t("avgLengthCol")}>
											{log.sampleLengthCm.toFixed(1)} cm
										</DashboardCardRow>
										<DashboardCardRow label={t("history.columns.weightGain")}>
											{weightGain !== null
												? `${weightGain >= 0 ? "+" : ""}${weightGain.toFixed(1)} g`
												: "—"}
										</DashboardCardRow>
										<DashboardCardRow label={t("history.columns.lengthGain")}>
											{lengthGain !== null
												? `${lengthGain >= 0 ? "+" : ""}${lengthGain.toFixed(1)} cm`
												: "—"}
										</DashboardCardRow>
									</div>
								</DashboardCard>
							))}
						</DashboardCardList>
					</DashboardSection>
				)}

				{/* Biomass Log Table */}
				<DashboardSection
					className="xl:col-span-2"
					title={t("historyTitle")}
					action={
						<Link href="/dashboard/growth/history?tab=biomass" className={dashboardSectionLink}>
							{t("viewAll")}
							<ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
						</Link>
					}
					flush
				>
					{biomassDesc.length === 0 ? (
						<div className="p-4 sm:p-6">
							<DashboardEmptyState
								icon={Scale}
								mascot="idle"
								title={t("noSamplesTitle")}
								description={t("noSamplesDesc")}
								action={
									<Link href="/dashboard/log-sample" className={dashboardSectionLink}>
										{t("logSampleAction")}
									</Link>
								}
							/>
						</div>
					) : (
						<>
							<DashboardTable caption={t("biomassTableCaption")} minWidth="min-w-[40rem]">
								<DashboardTHead>
									<DashboardTh>{t("dateCol")}</DashboardTh>
									<DashboardTh>{t("batchCol")}</DashboardTh>
									<DashboardTh>{t("totalWeightCol")}</DashboardTh>
									<DashboardTh>{t("fishCountCol")}</DashboardTh>
									<DashboardTh>{t("avgLengthCol")}</DashboardTh>
									<DashboardTh align="right">
										<TermInfo
											label={t("abwCol")}
											hint={tCommon("terminology.aboutAbw")}
											description={tCommon("terminology.abw")}
										/>
									</DashboardTh>
									<DashboardTh align="right">{t("typeCol")}</DashboardTh>
								</DashboardTHead>
								<tbody className="divide-y divide-gray-100 dark:divide-gray-700/50">
									{biomassDesc.slice(0, PREVIEW_ROWS).map((log) => (
										<DashboardTr key={log.id}>
											<DashboardTd className="whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">
												{formatFarmDateTime(log.recordedAt, tDates).fullDate}
											</DashboardTd>
											<DashboardTd className="whitespace-nowrap">
												{log.batchLabel ?? <span className="text-gray-400">—</span>}
											</DashboardTd>
											<DashboardTd>{log.sampleWeightKg.toFixed(2)} kg</DashboardTd>
											<DashboardTd>{log.sampleCount}</DashboardTd>
											<DashboardTd>{log.sampleLengthCm.toFixed(1)} cm</DashboardTd>
											<DashboardTd className="text-right font-bold text-[var(--ofd-base-deep)]">
												{(log.avgWeightKg * 1000).toFixed(1)} g
											</DashboardTd>
											<DashboardTd className="text-right">
												{log.fishSamples.length > 0 ? (
													<details className="inline-block text-left">
														<summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1 rounded-full bg-teal-50 px-2.5 py-1 text-xs font-bold text-teal-700 transition-colors hover:bg-teal-100 dark:bg-teal-500/15 dark:text-teal-300 dark:hover:bg-teal-500/25">
															<Fish aria-hidden="true" className="w-3 h-3" />
															{t("fishCountBadge", { count: log.fishSamples.length })}
														</summary>
														<div className="mt-2 min-w-[180px] overflow-hidden rounded-xl border border-teal-100 bg-teal-50/50 dark:border-teal-500/20 dark:bg-teal-500/10">
															<div className="flex items-baseline justify-between gap-3 bg-teal-100/70 px-3 py-1.5 text-[10px] font-bold uppercase text-teal-700 dark:bg-teal-500/20 dark:text-teal-200">
																<span className="truncate">
																	{log.batchLabel ?? t("unlabeledBatch")}
																</span>
																<span className="shrink-0 font-medium normal-case text-teal-600 dark:text-teal-300">
																	{formatFarmDateTime(log.recordedAt, tDates).date}
																</span>
															</div>
															<table className="w-full text-xs text-gray-600 dark:text-gray-300">
																<caption className="sr-only">{t("fishSamplesLabel")}</caption>
																<thead>
																	<tr className="text-[10px] uppercase text-teal-700 dark:text-teal-300">
																		<th scope="col" className="px-3 py-1.5 text-left font-bold">
																			#
																		</th>
																		<th scope="col" className="px-3 py-1.5 text-right font-bold">
																			{t("sampleWeightCol")}
																		</th>
																		<th scope="col" className="px-3 py-1.5 text-right font-bold">
																			{t("sampleLengthCol")}
																		</th>
																	</tr>
																</thead>
																<tbody className="divide-y divide-teal-100 dark:divide-teal-500/20">
																	{log.fishSamples.map((sample, sampleIndex) => (
																		<tr key={sample.id}>
																			<td className="px-3 py-1.5 text-gray-500 dark:text-gray-400">
																				{sampleIndex + 1}
																			</td>
																			<td className="px-3 py-1.5 text-right font-medium text-gray-800 dark:text-gray-100">
																				{sample.weightGrams.toFixed(1)} g
																			</td>
																			<td className="px-3 py-1.5 text-right">
																				{sample.lengthCm > 0
																					? `${sample.lengthCm.toFixed(1)} cm`
																					: "—"}
																			</td>
																		</tr>
																	))}
																</tbody>
															</table>
														</div>
													</details>
												) : (
													<span className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-1 text-xs font-bold text-gray-600 dark:bg-white/10 dark:text-gray-300">
														<Scale aria-hidden="true" className="w-3 h-3" />
														{t("avgBadge")}
													</span>
												)}
											</DashboardTd>
										</DashboardTr>
									))}
								</tbody>
							</DashboardTable>

							<DashboardCardList label={t("biomassTableCaption")} className="p-4">
								{biomassDesc.slice(0, PREVIEW_ROWS).map((log) => (
									<DashboardCard key={log.id}>
										<div className="flex items-baseline justify-between gap-3">
											<p className="text-xs font-black text-[#0A3D62] dark:text-[#5b9bd5]">
												{formatFarmDateTime(log.recordedAt, tDates).fullDate}
											</p>
											<p className="text-sm font-black text-[var(--ofd-base-deep)]">
												{(log.avgWeightKg * 1000).toFixed(1)} g
											</p>
										</div>
										<div className="mt-2">
											<DashboardCardRow label={t("batchCol")}>
												{log.batchLabel ?? t("unlabeledBatch")}
											</DashboardCardRow>
											<DashboardCardRow label={t("totalWeightCol")}>
												{log.sampleWeightKg.toFixed(2)} kg
											</DashboardCardRow>
											<DashboardCardRow label={t("fishCountCol")}>
												{log.sampleCount}
											</DashboardCardRow>
											<DashboardCardRow label={t("avgLengthCol")}>
												{log.sampleLengthCm.toFixed(1)} cm
											</DashboardCardRow>
										</div>
									</DashboardCard>
								))}
							</DashboardCardList>
						</>
					)}
				</DashboardSection>
			</div>
		</DashboardPageShell>
	);
}
