import { Link } from "@/i18n/routing";
import { formatFarmDateTime } from "@/lib/date-local";
import { type FeedTypeSource, loadActiveFeedType } from "@/lib/feeding/feed-selection";
import { loadLatestAcceptedCalibration } from "@/lib/feeding/profiles";
import prisma from "@/lib/prisma";
import { ArrowRight } from "lucide-react";
import { getTranslations } from "next-intl/server";

/**
 * Farmer-side active feed-type calibration readout (hardware settings page).
 *
 * The legacy `DurationCalibrationForm` below edits `EnergyDevice.gramsPerSecond`,
 * which is the scalar manual and legacy feeding use. Feed-type calibration saves
 * `CalibrationRun` rows keyed by `feedProfileId` and does not touch that scalar,
 * so the hardware page used to look stale after an admin/feed-type calibration.
 * This server-rendered summary shows the calibration that actually applies to
 * the active feed type: the newest accepted run for that profile and feeder,
 * with the stored test series statistics when the run came from a series.
 */

export interface ActiveFeedTypeCalibrationSeriesSummary {
	sampleCount: number;
	meanGrams: number;
	medianGrams: number;
	plusMinusGrams: number | null;
	plusMinusPctOfMean: number | null;
}

export interface ActiveFeedTypeCalibrationData {
	state: "calibrated" | "uncalibrated" | "missing_profile";
	activeFeedType: string | null;
	source: FeedTypeSource | null;
	rateGPerSecond: number | null;
	lastCalibratedAt: string | null;
	testDurationMs: number | null;
	testMeasuredGrams: number | null;
	series: ActiveFeedTypeCalibrationSeriesSummary | null;
}

export interface LoadActiveFeedTypeCalibrationInput {
	deviceId: string;
	pondId: string;
	farmId: string;
	/** Pond owner (`Pond.ownerId`, the login/farm slug) used for tenant scoping. */
	ownerId: string;
}

function emptySeries(): Pick<
	ActiveFeedTypeCalibrationData,
	"rateGPerSecond" | "lastCalibratedAt" | "testDurationMs" | "testMeasuredGrams" | "series"
> {
	return {
		rateGPerSecond: null,
		lastCalibratedAt: null,
		testDurationMs: null,
		testMeasuredGrams: null,
		series: null,
	};
}

export async function loadActiveFeedTypeCalibrationSummary(
	input: LoadActiveFeedTypeCalibrationInput,
): Promise<ActiveFeedTypeCalibrationData> {
	// Active profiles are farm-scoped. The pond was resolved from the caller's
	// guarded active-pond list, so passing its farm's profiles keeps the same
	// scoping as the dashboard and avoids querying them again inside
	// loadActiveFeedType.
	const profiles = await prisma.feedProfile.findMany({
		where: { farmId: input.farmId, archivedAt: null },
		orderBy: [{ name: "asc" }, { id: "asc" }],
		select: {
			id: true,
			name: true,
			classification: true,
			minAvgWeightG: true,
			maxAvgWeightG: true,
		},
	});
	const feedSelection = await loadActiveFeedType({
		deviceId: input.deviceId,
		pondId: input.pondId,
		farmId: input.farmId,
		profiles,
	});
	const active = feedSelection.active;
	if (!active.feedProfileId) {
		return {
			state: "missing_profile",
			activeFeedType: null,
			source: null,
			...emptySeries(),
		};
	}

	// loadLatestAcceptedCalibration scopes the run by the profile's farm and the
	// device's pond owner, picks the newest accepted run deterministically, and
	// only maps rows that carry a feedProfileId (toCalibrationRunDto throws when
	// it is null).
	const latestRun = await loadLatestAcceptedCalibration({
		ownerId: input.ownerId,
		farmId: input.farmId,
		feedProfileId: active.feedProfileId,
		deviceId: input.deviceId,
	});
	const rate = latestRun?.gramsPerSecond ?? null;
	if (!latestRun || rate === null || !(rate > 0)) {
		return {
			state: "uncalibrated",
			activeFeedType: active.label,
			source: active.source,
			...emptySeries(),
		};
	}

	const series = await prisma.calibrationTestSeries.findFirst({
		where: { calibrationRunId: latestRun.id },
		select: {
			sampleCount: true,
			meanGrams: true,
			medianGrams: true,
			plusMinusGrams: true,
			plusMinusPctOfMean: true,
		},
	});

	return {
		state: "calibrated",
		activeFeedType: active.label,
		source: active.source,
		rateGPerSecond: rate,
		lastCalibratedAt: latestRun.createdAt,
		testDurationMs: latestRun.durationMs,
		testMeasuredGrams: latestRun.measuredGrams,
		series: series
			? {
					sampleCount: series.sampleCount,
					meanGrams: series.meanGrams,
					medianGrams: series.medianGrams,
					plusMinusGrams: series.plusMinusGrams,
					plusMinusPctOfMean: series.plusMinusPctOfMean,
				}
			: null,
	};
}

function formatRate(rate: number): string {
	return String(Number(rate.toFixed(2)));
}

function formatGrams(grams: number): string {
	return String(Number(grams.toFixed(1)));
}

function formatSeconds(durationMs: number): string {
	return String(Number((durationMs / 1000).toFixed(1)));
}

function formatPercent(value: number): string {
	return String(Number(Math.abs(value).toFixed(1)));
}

export interface ActiveFeedTypeCalibrationSummaryProps {
	data: ActiveFeedTypeCalibrationData;
	/** Only tenant admins receive the link to the admin calibration console. */
	showAdminLink?: boolean;
}

export async function ActiveFeedTypeCalibrationSummary({
	data,
	showAdminLink = false,
}: ActiveFeedTypeCalibrationSummaryProps) {
	const [t, tFeedSelection, tDates] = await Promise.all([
		getTranslations("dashboard.appSettings"),
		getTranslations("feedSelection"),
		getTranslations("dates"),
	]);

	const sourceLabel =
		data.source === "growth"
			? tFeedSelection("sourceGrowth")
			: data.source === "manual"
				? tFeedSelection("sourceManual")
				: data.source === "schedule"
					? tFeedSelection("sourceSchedule")
					: data.source === "default"
						? tFeedSelection("sourceDefault")
						: null;
	const activeLabel = data.activeFeedType ?? t("feedTypeCalibration.noFeedType");
	const statusLabel = t(`feedTypeCalibration.status.${data.state}`);
	const statusClass =
		data.state === "calibrated"
			? "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300"
			: data.state === "uncalibrated"
				? "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
				: "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300";

	const lastCalibrated =
		data.state === "calibrated" && data.lastCalibratedAt
			? formatFarmDateTime(new Date(data.lastCalibratedAt), tDates).fullDate
			: null;
	const testBasis =
		data.state === "calibrated" &&
		data.testDurationMs !== null &&
		data.testDurationMs > 0 &&
		data.testMeasuredGrams !== null
			? t("feedTypeCalibration.testBasisValue", {
					grams: formatGrams(data.testMeasuredGrams),
					seconds: formatSeconds(data.testDurationMs),
				})
			: null;

	let seriesValue: string | null = null;
	if (data.state === "calibrated" && data.series && data.series.sampleCount > 0) {
		const base = {
			samples: String(data.series.sampleCount),
			mean: formatGrams(data.series.meanGrams),
			median: formatGrams(data.series.medianGrams),
		};
		seriesValue =
			data.series.plusMinusGrams !== null && data.series.plusMinusPctOfMean !== null
				? t("feedTypeCalibration.testSeriesValue", {
						...base,
						plusMinus: formatGrams(Math.abs(data.series.plusMinusGrams)),
						plusMinusPct: formatPercent(data.series.plusMinusPctOfMean),
					})
				: t("feedTypeCalibration.testSeriesValueNoSpread", base);
	}

	const rowLabel = "text-xs font-bold uppercase tracking-wide text-[#3D5568] dark:text-gray-400";
	const rowValue = "mt-0.5 text-sm font-bold text-[#0A3D62] dark:text-gray-100";
	const linkClass =
		"inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-[#0A3D62]/20 bg-white px-3.5 py-2 text-sm font-bold text-[#0A3D62] transition-colors hover:bg-[#F4F7F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0A3D62] dark:border-gray-600 dark:bg-gray-900 dark:text-[#8fc0ea] dark:hover:bg-gray-800";

	return (
		<div className="space-y-4">
			<div className="rounded-xl border border-[#0A3D62]/15 bg-[#F4F7F6] p-4 dark:border-gray-700 dark:bg-gray-800/60">
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0">
						<p className={rowLabel}>{t("feedTypeCalibration.activeFeedType")}</p>
						<p className="mt-0.5 text-base font-black text-[#0A3D62] dark:text-gray-100">
							{activeLabel}
						</p>
						{sourceLabel && (
							<p className="text-xs font-medium text-[#3D5568] dark:text-gray-300">{sourceLabel}</p>
						)}
					</div>
					<span
						className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-bold ${statusClass}`}
					>
						{statusLabel}
					</span>
				</div>

				{data.state === "calibrated" && data.rateGPerSecond !== null ? (
					<dl className="mt-4 grid gap-3 sm:grid-cols-2">
						<div>
							<dt className={rowLabel}>{t("feedTypeCalibration.approvedRate")}</dt>
							<dd className={rowValue}>
								{t("feedTypeCalibration.rateValue", { rate: formatRate(data.rateGPerSecond) })}
							</dd>
						</div>
						{lastCalibrated && (
							<div>
								<dt className={rowLabel}>{t("feedTypeCalibration.lastCalibrated")}</dt>
								<dd className={rowValue}>{lastCalibrated}</dd>
							</div>
						)}
						{testBasis && (
							<div>
								<dt className={rowLabel}>{t("feedTypeCalibration.testBasis")}</dt>
								<dd className={rowValue}>{testBasis}</dd>
							</div>
						)}
						{seriesValue && (
							<div className="sm:col-span-2">
								<dt className={rowLabel}>{t("feedTypeCalibration.testSeries")}</dt>
								<dd className={rowValue}>{seriesValue}</dd>
							</div>
						)}
					</dl>
				) : (
					<div
						role="note"
						className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 dark:border-amber-900/50 dark:bg-amber-900/20"
					>
						<p className="text-sm font-bold text-amber-900 dark:text-amber-200">
							{data.state === "missing_profile"
								? t("feedTypeCalibration.missingProfile")
								: t("feedTypeCalibration.notCalibrated")}
						</p>
						<p className="mt-0.5 text-xs font-medium text-amber-900 dark:text-amber-200">
							{data.state === "missing_profile"
								? t("feedTypeCalibration.missingProfileHint")
								: t("feedTypeCalibration.notCalibratedHint")}
						</p>
					</div>
				)}
			</div>

			<div className="flex flex-wrap gap-2">
				<Link href="/dashboard" className={linkClass}>
					{t("feedTypeCalibration.feedSelectionLink")}
					<ArrowRight aria-hidden="true" className="h-4 w-4" />
				</Link>
				<Link href="/dashboard/schedule" className={linkClass}>
					{t("feedTypeCalibration.scheduleLink")}
					<ArrowRight aria-hidden="true" className="h-4 w-4" />
				</Link>
				{showAdminLink && (
					<Link href="/admin/settings/calibration" className={linkClass}>
						{t("feedTypeCalibration.adminLink")}
						<ArrowRight aria-hidden="true" className="h-4 w-4" />
					</Link>
				)}
			</div>
		</div>
	);
}
