"use client";

import {
	adminButtonPrimary,
	adminButtonSecondary,
	adminField,
	adminHint,
	adminLabel,
	adminSurface,
} from "@/components/admin/admin-classes";
import {
	CalibrationNumberField,
	type CalibrationNumberRules,
	parseCalibrationNumber,
} from "@/components/calibration/CalibrationNumberField";
import { useRouter } from "@/i18n/routing";
import { runCalibrationTest } from "@/lib/actions/calibration";
import {
	saveFeedTypeCalibration,
	saveFeedTypeCalibrationSeries,
} from "@/lib/actions/feed-profiles";
import {
	type CalibrationRateStrategy,
	type CalibrationSeriesStatistics,
	computeCalibrationSeriesStatistics,
	selectCalibrationSeriesRate,
} from "@/lib/calibration/statistics";
import { formatFarmDateTime } from "@/lib/date-local";
import { isDispenseRateWithinEnvelope } from "@/lib/feeding/calibration-envelope";
import type { CalibrationTestSeriesDto, FeedTypeCalibrationDto } from "@/lib/feeding/profiles";
import {
	CALIBRATION_ACTUAL_GRAMS_MAX,
	CALIBRATION_SERIES_DEFAULT_SAMPLE_COUNT,
	CALIBRATION_SERIES_SAMPLE_COUNT_MAX,
	CALIBRATION_SERIES_SAMPLE_COUNT_MIN,
	CALIBRATION_TEST_SECONDS_MAX,
	CALIBRATION_TEST_SECONDS_MIN,
} from "@/lib/limits";
import { CircleAlert, FlaskConical, Loader2, Save } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";

/**
 * Admin feed-type calibration surface (issue #1047), extended with a timed
 * multi-sample series (for example a 10 s test with 10 weighed outputs).
 *
 * One row per catalogue feed type (SMASS, Starter, Finisher, Grower). The
 * selected type shows its current calibration parameters and status —
 * calibrated, uncalibrated, or profile missing — and the form queues a test
 * dose or saves a measured test. Two entry methods are available:
 *
 * - **Timed series** records the full ordered list of weighed outputs, shows
 *   per-sample deviation and summary statistics (mean, median, min/max, sample
 *   standard deviation, ± error, CV) and lets the operator save the recommended
 *   median rate or explicitly switch to the mean. The server recomputes every
 *   statistic from the samples and rejects an out-of-envelope rate.
 * - **Single weighing** keeps the original one-measurement flow unchanged.
 *
 * Validation runs here for immediate feedback and again inside the server
 * actions; the server is the authority.
 */

interface DeviceOption {
	id: string;
	label: string;
}

interface FeedTypeCalibrationPanelProps {
	rows: FeedTypeCalibrationDto[];
	devices: DeviceOption[];
	/** False when the caller lacks `manage_schedule`: controls stay visible but disabled. */
	canManage: boolean;
	/**
	 * False when the caller also lacks `control_feeder`, which
	 * `runCalibrationTest` requires on top of `manage_schedule`. Saving a
	 * measured test does not need it, so the buttons disable independently.
	 */
	canRunTest: boolean;
}

const DURATION_RULES: CalibrationNumberRules = {
	min: CALIBRATION_TEST_SECONDS_MIN,
	max: CALIBRATION_TEST_SECONDS_MAX,
	decimals: 0,
};

const GRAMS_RULES: CalibrationNumberRules = {
	min: 0.1,
	max: CALIBRATION_ACTUAL_GRAMS_MAX,
	decimals: 1,
};

const SAMPLE_COUNT_RULES: CalibrationNumberRules = {
	min: CALIBRATION_SERIES_SAMPLE_COUNT_MIN,
	max: CALIBRATION_SERIES_SAMPLE_COUNT_MAX,
	decimals: 0,
};

type EntryMethod = "series" | "single";
type Busy = null | "save" | "saveSeries" | "run";
type Feedback = { kind: "success" | "error"; message: string };

function formatRate(rate: number): string {
	return String(Number(rate.toFixed(2)));
}

function formatCount(value: number): string {
	return String(Number(value.toFixed(1)));
}

function formatStat(value: number, digits = 2): string {
	return String(Number(value.toFixed(digits)));
}

function formatSigned(value: number, digits = 2): string {
	const rounded = Number(value.toFixed(digits));
	if (rounded === 0) return "0";
	return `${rounded > 0 ? "+" : ""}${rounded}`;
}

function formatPercentValue(value: number, digits = 1): string {
	return `${value.toFixed(digits)}%`;
}

const SAMPLE_SLOT_KEYS = Array.from(
	{ length: CALIBRATION_SERIES_SAMPLE_COUNT_MAX },
	(_, index) => `feed-type-sample-${index + 1}`,
);

const STATUS_BADGE: Record<FeedTypeCalibrationDto["status"], string> = {
	calibrated: "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300",
	uncalibrated: "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
	missing_profile: "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300",
};

const METHOD_BUTTON_ACTIVE = "bg-[#0A3D62] text-white dark:bg-[#8fc0ea] dark:text-gray-950";
const METHOD_BUTTON_INACTIVE =
	"border border-[#0A3D62]/20 bg-white text-[#0A3D62] hover:bg-[#F4F7F6] dark:border-gray-600 dark:bg-gray-900 dark:text-[#8fc0ea] dark:hover:bg-gray-800";
const METHOD_BUTTON_BASE =
	"min-h-11 rounded-xl px-4 py-2.5 text-sm font-black transition-colors focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] dark:focus-visible:outline-[#8fc0ea]";

function SampleTable({ samples }: { samples: CalibrationTestSeriesDto["samples"] }) {
	const t = useTranslations("dashboard.adminCalibration");
	return (
		<div className="overflow-x-auto">
			<table className="w-full min-w-[34rem] text-left text-xs">
				<caption className="sr-only">{t("sampleTableCaption")}</caption>
				<thead>
					<tr className="border-b border-gray-200 text-[10px] uppercase tracking-wider text-[#3D5568] dark:border-gray-700 dark:text-gray-400">
						<th scope="col" className="px-2 py-2">
							{t("sampleColumns.index")}
						</th>
						<th scope="col" className="px-2 py-2 text-right">
							{t("sampleColumns.measured")}
						</th>
						<th scope="col" className="px-2 py-2 text-right">
							{t("sampleColumns.rate")}
						</th>
						<th scope="col" className="px-2 py-2 text-right">
							{t("sampleColumns.deviationGrams")}
						</th>
						<th scope="col" className="px-2 py-2 text-right">
							{t("sampleColumns.deviationRate")}
						</th>
					</tr>
				</thead>
				<tbody className="divide-y divide-gray-100 dark:divide-gray-700/50">
					{samples.map((sample) => (
						<tr key={sample.index}>
							<td className="px-2 py-1.5 font-mono">{sample.index}</td>
							<td className="px-2 py-1.5 text-right font-mono">
								{formatStat(sample.measuredGrams)}
							</td>
							<td className="px-2 py-1.5 text-right font-mono">
								{formatRate(sample.rateGPerSecond)}
							</td>
							<td className="px-2 py-1.5 text-right font-mono">
								{formatSigned(sample.deviationGrams)}
							</td>
							<td className="px-2 py-1.5 text-right font-mono">
								{formatSigned(sample.deviationRateGPerSecond)}
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

/**
 * Persisted series behind the newest accepted calibration run. Shown in the
 * current-parameters card so an operator can audit the samples, mean/median,
 * sample standard deviation and ± error that produced the saved rate.
 */
function LatestSavedSeries({
	series,
	testDurationMs,
}: {
	series: CalibrationTestSeriesDto;
	testDurationMs: number | null;
}) {
	const t = useTranslations("dashboard.adminCalibration");
	const strategy = t(`rateStrategy.${series.rateStrategy}`);
	const seconds = testDurationMs !== null ? formatCount(testDurationMs / 1000) : "—";
	const spreadUnavailable = series.sampleStdDevGrams === null || series.plusMinusPctOfMean === null;

	return (
		<div className="mt-3 rounded-xl border border-[#0A3D62]/10 bg-white p-3 dark:border-gray-700 dark:bg-gray-900/60">
			<h4 className="text-xs font-black uppercase tracking-wider text-[#3D5568] dark:text-gray-400">
				{t("latestSeriesTitle")}
			</h4>
			<p className="mt-1 text-xs font-bold text-[#0A3D62] dark:text-[#8fc0ea]">
				{t("latestSeriesMeta", {
					samples: String(series.sampleCount),
					seconds,
					strategy,
				})}
			</p>
			<dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
				<div className="flex items-baseline justify-between gap-2">
					<dt className="text-[#3D5568] dark:text-gray-400">{t("stats.mean")}</dt>
					<dd className="font-mono text-[#0A3D62] dark:text-gray-100">
						{formatStat(series.meanGrams)} g · {formatRate(series.meanRateGPerSecond)} g/s
					</dd>
				</div>
				<div className="flex items-baseline justify-between gap-2">
					<dt className="text-[#3D5568] dark:text-gray-400">{t("stats.median")}</dt>
					<dd className="font-mono text-[#0A3D62] dark:text-gray-100">
						{formatStat(series.medianGrams)} g · {formatRate(series.medianRateGPerSecond)} g/s
					</dd>
				</div>
				<div className="flex items-baseline justify-between gap-2">
					<dt className="text-[#3D5568] dark:text-gray-400">{t("stats.stdDev")}</dt>
					<dd className="font-mono text-[#0A3D62] dark:text-gray-100">
						{series.sampleStdDevGrams !== null
							? `${formatStat(series.sampleStdDevGrams)} g${series.sampleStdDevRateGPerSecond !== null ? ` · ${formatStat(series.sampleStdDevRateGPerSecond)} g/s` : ""}`
							: t("needsTwoSamples")}
					</dd>
				</div>
				<div className="flex items-baseline justify-between gap-2">
					<dt className="text-[#3D5568] dark:text-gray-400">{t("stats.plusMinus")}</dt>
					<dd className="font-mono text-[#0A3D62] dark:text-gray-100">
						{!spreadUnavailable && series.plusMinusPctOfMean !== null
							? `± ${formatStat(Math.abs(series.plusMinusGrams ?? 0))} g (± ${formatPercentValue(Math.abs(series.plusMinusPctOfMean))})`
							: t("needsTwoSamples")}
					</dd>
				</div>
				<div className="flex items-baseline justify-between gap-2">
					<dt className="text-[#3D5568] dark:text-gray-400">{t("stats.min")}</dt>
					<dd className="font-mono text-[#0A3D62] dark:text-gray-100">
						{formatStat(series.minGrams)} g · {formatRate(series.minRateGPerSecond)} g/s
					</dd>
				</div>
				<div className="flex items-baseline justify-between gap-2">
					<dt className="text-[#3D5568] dark:text-gray-400">{t("stats.max")}</dt>
					<dd className="font-mono text-[#0A3D62] dark:text-gray-100">
						{formatStat(series.maxGrams)} g · {formatRate(series.maxRateGPerSecond)} g/s
					</dd>
				</div>
				<div className="flex items-baseline justify-between gap-2">
					<dt className="text-[#3D5568] dark:text-gray-400">{t("stats.saved")}</dt>
					<dd className="font-mono font-bold text-[#0A3D62] dark:text-gray-100">
						{formatRate(series.selectedRateGPerSecond)} g/s ({strategy})
					</dd>
				</div>
				<div className="flex items-baseline justify-between gap-2">
					<dt className="text-[#3D5568] dark:text-gray-400">{t("stats.recommended")}</dt>
					<dd className="font-mono text-[#0A3D62] dark:text-gray-100">
						{formatRate(series.recommendedRateGPerSecond)} g/s
					</dd>
				</div>
			</dl>
			<details className="mt-2">
				<summary className="cursor-pointer text-xs font-bold text-[#0A3D62] dark:text-[#8fc0ea]">
					{t("viewSamples")}
				</summary>
				<div className="mt-2">
					<SampleTable samples={series.samples} />
				</div>
			</details>
		</div>
	);
}

function SeriesSummary({
	statistics,
	rateStrategy,
	onRateStrategyChange,
	disabled,
}: {
	statistics: CalibrationSeriesStatistics;
	rateStrategy: CalibrationRateStrategy;
	onRateStrategyChange: (strategy: CalibrationRateStrategy) => void;
	disabled: boolean;
}) {
	const t = useTranslations("dashboard.adminCalibration");
	const spreadAvailable = statistics.sampleStdDevGrams !== null;

	const summaryItems: { key: string; label: string; value: string }[] = [
		{
			key: "mean",
			label: t("stats.mean"),
			value: `${formatStat(statistics.meanGrams)} g · ${formatRate(statistics.meanRateGPerSecond)} g/s`,
		},
		{
			key: "median",
			label: t("stats.median"),
			value: `${formatStat(statistics.medianGrams)} g · ${formatRate(statistics.medianRateGPerSecond)} g/s`,
		},
		{
			key: "min",
			label: t("stats.min"),
			value: `${formatStat(statistics.minGrams)} g · ${formatRate(statistics.minRateGPerSecond)} g/s`,
		},
		{
			key: "max",
			label: t("stats.max"),
			value: `${formatStat(statistics.maxGrams)} g · ${formatRate(statistics.maxRateGPerSecond)} g/s`,
		},
		{
			key: "range",
			label: t("stats.range"),
			value: `${formatStat(statistics.rangeGrams)} g · ${formatRate(statistics.rangeRateGPerSecond)} g/s`,
		},
		{
			key: "stdDev",
			label: t("stats.stdDev"),
			value:
				statistics.sampleStdDevGrams !== null
					? `${formatStat(statistics.sampleStdDevGrams)} g · ${formatStat(statistics.sampleStdDevRateGPerSecond ?? 0)} g/s`
					: t("needsTwoSamples"),
		},
		{
			key: "plusMinus",
			label: t("stats.plusMinus"),
			value:
				spreadAvailable && statistics.plusMinusPctOfMean !== null
					? `± ${formatStat(Math.abs(statistics.plusMinusGrams ?? 0))} g (± ${formatPercentValue(Math.abs(statistics.plusMinusPctOfMean))})`
					: t("needsTwoSamples"),
		},
		{
			key: "cv",
			label: t("stats.cv"),
			value:
				statistics.coefficientOfVariationPct !== null
					? formatPercentValue(statistics.coefficientOfVariationPct, 2)
					: t("needsTwoSamples"),
		},
		{
			key: "standardError",
			label: t("stats.standardError"),
			value:
				statistics.standardErrorGrams !== null
					? `${formatStat(statistics.standardErrorGrams)} g`
					: t("needsTwoSamples"),
		},
		{
			key: "confidence95",
			label: t("stats.confidence95"),
			value:
				statistics.confidence95HalfWidthGrams !== null
					? `± ${formatStat(statistics.confidence95HalfWidthGrams)} g`
					: t("needsTwoSamples"),
		},
		{
			key: "recommended",
			label: t("stats.recommended"),
			value: `${formatRate(statistics.recommendedRateGPerSecond)} g/s`,
		},
	];

	const cardClass =
		"rounded-xl border border-gray-200 bg-[#F4F7F6] px-3 py-2 dark:border-gray-700 dark:bg-gray-800/60";
	const optionClass = (active: boolean) =>
		`flex cursor-pointer items-start gap-2 rounded-xl border p-3 text-sm transition-colors ${
			active
				? "border-[#0A3D62] bg-[#EAF2F8] dark:border-[#8fc0ea] dark:bg-gray-800"
				: "border-gray-200 bg-white dark:border-gray-600 dark:bg-gray-900/60"
		} ${disabled ? "cursor-not-allowed opacity-60" : ""}`;

	return (
		<>
			<section
				aria-labelledby="feed-type-series-stats-title"
				className="rounded-xl border border-gray-200 p-3 dark:border-gray-700"
			>
				<h4
					id="feed-type-series-stats-title"
					className="text-xs font-black uppercase tracking-wider text-[#3D5568] dark:text-gray-400"
				>
					{t("statisticsTitle")}
				</h4>
				<dl className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
					{summaryItems.map((item) => (
						<div key={item.key} className={cardClass}>
							<dt className="text-[10px] font-bold uppercase tracking-wider text-[#3D5568] dark:text-gray-400">
								{item.label}
							</dt>
							<dd className="mt-0.5 font-mono text-sm font-bold text-[#0A3D62] dark:text-gray-100">
								{item.value}
							</dd>
						</div>
					))}
				</dl>
			</section>

			<section
				aria-labelledby="feed-type-series-samples-title"
				className="rounded-xl border border-gray-200 p-3 dark:border-gray-700"
			>
				<h4
					id="feed-type-series-samples-title"
					className="text-xs font-black uppercase tracking-wider text-[#3D5568] dark:text-gray-400"
				>
					{t("sampleTableCaption")}
				</h4>
				<div className="mt-2">
					<SampleTable samples={statistics.samples} />
				</div>
			</section>

			<fieldset className="rounded-xl border border-gray-200 p-3 dark:border-gray-700">
				<legend className={adminLabel}>{t("strategyLegend")}</legend>
				<div className="mt-2 grid gap-2 sm:grid-cols-2">
					<label
						htmlFor="feed-type-strategy-median"
						className={optionClass(rateStrategy === "median")}
					>
						<input
							id="feed-type-strategy-median"
							type="radio"
							name="feed-type-rate-strategy"
							value="median"
							checked={rateStrategy === "median"}
							onChange={() => onRateStrategyChange("median")}
							disabled={disabled}
							className="mt-0.5 h-4 w-4 accent-[#0A3D62]"
						/>
						<span>
							<span className="block font-bold text-[#0A3D62] dark:text-gray-100">
								{t("strategyRecommended", {
									grams: formatStat(statistics.medianGrams),
									rate: formatRate(statistics.medianRateGPerSecond),
								})}
							</span>
							<span className="mt-0.5 block text-xs text-[#3D5568] dark:text-gray-400">
								{t("strategyMedianHint")}
							</span>
						</span>
					</label>
					<label htmlFor="feed-type-strategy-mean" className={optionClass(rateStrategy === "mean")}>
						<input
							id="feed-type-strategy-mean"
							type="radio"
							name="feed-type-rate-strategy"
							value="mean"
							checked={rateStrategy === "mean"}
							onChange={() => onRateStrategyChange("mean")}
							disabled={disabled}
							className="mt-0.5 h-4 w-4 accent-[#0A3D62]"
						/>
						<span>
							<span className="block font-bold text-[#0A3D62] dark:text-gray-100">
								{t("strategyMean", {
									grams: formatStat(statistics.meanGrams),
									rate: formatRate(statistics.meanRateGPerSecond),
								})}
							</span>
							<span className="mt-0.5 block text-xs text-[#3D5568] dark:text-gray-400">
								{t("strategyMeanHint")}
							</span>
						</span>
					</label>
				</div>
				<p className={adminHint}>{t("strategyHelp")}</p>
			</fieldset>
		</>
	);
}

export function FeedTypeCalibrationPanel({
	rows,
	devices,
	canManage,
	canRunTest,
}: FeedTypeCalibrationPanelProps) {
	const t = useTranslations("dashboard.adminCalibration");
	const tDates = useTranslations("dates");
	const router = useRouter();

	const [selected, setSelected] = useState<string>(rows[0]?.feedProfileId ?? "");
	const [method, setMethod] = useState<EntryMethod>("series");
	const [duration, setDuration] = useState("");
	const [grams, setGrams] = useState("");
	const [sampleCount, setSampleCount] = useState(String(CALIBRATION_SERIES_DEFAULT_SAMPLE_COUNT));
	const [samples, setSamples] = useState<string[]>(() =>
		Array.from({ length: CALIBRATION_SERIES_SAMPLE_COUNT_MAX }, () => ""),
	);
	const [rateStrategy, setRateStrategy] = useState<CalibrationRateStrategy>("median");
	const [deviceId, setDeviceId] = useState(devices[0]?.id ?? "");
	const [feedback, setFeedback] = useState<Feedback | null>(null);
	const [busy, setBusy] = useState<Busy>(null);

	// One sitting = one session id, same pattern as the hardware-page forms.
	const [sessionId] = useState(() => {
		try {
			return crypto.randomUUID();
		} catch {
			const token = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 14)}`;
			return token.padEnd(25, "0").slice(0, 25);
		}
	});

	const row = rows.find((candidate) => candidate.feedProfileId === selected) ?? rows[0];
	const durationParsed = parseCalibrationNumber(duration, DURATION_RULES);
	const gramsParsed = parseCalibrationNumber(grams, GRAMS_RULES);
	const seconds = durationParsed.status === "valid" ? durationParsed.value : null;
	const measured = gramsParsed.status === "valid" ? gramsParsed.value : null;
	const singleRatePreview = seconds !== null && measured !== null ? measured / seconds : null;
	const singleRateInRange =
		singleRatePreview !== null && isDispenseRateWithinEnvelope(singleRatePreview);

	const sampleCountParsed = parseCalibrationNumber(sampleCount, SAMPLE_COUNT_RULES);
	const activeSampleCount = sampleCountParsed.status === "valid" ? sampleCountParsed.value : null;
	const sampleParses =
		activeSampleCount !== null
			? Array.from({ length: activeSampleCount }, (_, index) =>
					parseCalibrationNumber(samples[index] ?? "", GRAMS_RULES),
				)
			: [];
	const sampleValues =
		activeSampleCount !== null &&
		sampleParses.length === activeSampleCount &&
		sampleParses.every((parsed) => parsed.status === "valid")
			? sampleParses.map((parsed) => (parsed.status === "valid" ? parsed.value : 0))
			: null;
	let seriesStatistics: CalibrationSeriesStatistics | null = null;
	if (seconds !== null && sampleValues !== null) {
		try {
			seriesStatistics = computeCalibrationSeriesStatistics(sampleValues, seconds);
		} catch {
			seriesStatistics = null;
		}
	}
	const seriesRate = seriesStatistics
		? selectCalibrationSeriesRate(seriesStatistics, rateStrategy)
		: null;
	const seriesRateInRange = seriesRate !== null && isDispenseRateWithinEnvelope(seriesRate);
	const hasFeeders = devices.length > 0;
	const pending = busy !== null;

	if (!row) {
		return (
			<div className={`${adminSurface} p-4 sm:p-6`}>
				<p className="text-sm text-[#3D5568] dark:text-gray-300">{t("noFeedTypes")}</p>
			</div>
		);
	}

	const selectType = (feedProfileId: string) => {
		setSelected(feedProfileId);
		setFeedback(null);
	};

	const setSampleAt = (index: number, next: string) => {
		setSamples((current) => {
			const copy = [...current];
			copy[index] = next;
			return copy;
		});
	};

	const fail = (message: string) => {
		setFeedback({ kind: "error", message });
		toast.error(message);
	};

	const succeed = (message: string) => {
		setFeedback({ kind: "success", message });
		toast.success(message);
	};

	async function handleSaveSingle() {
		if (seconds === null) {
			fail(
				t("invalidDuration", {
					min: String(CALIBRATION_TEST_SECONDS_MIN),
					max: String(CALIBRATION_TEST_SECONDS_MAX),
				}),
			);
			return;
		}
		if (measured === null) {
			fail(t("invalidGrams", { max: String(CALIBRATION_ACTUAL_GRAMS_MAX) }));
			return;
		}
		if (singleRatePreview === null || !isDispenseRateWithinEnvelope(singleRatePreview)) {
			fail(
				t("rateOutOfRange", {
					rate: singleRatePreview !== null ? formatRate(singleRatePreview) : "—",
				}),
			);
			return;
		}
		setFeedback(null);
		setBusy("save");
		try {
			const result = await saveFeedTypeCalibration({
				feedProfileId: row.feedProfileId,
				durationMs: Math.round(seconds * 1000),
				measuredGrams: measured,
				deviceId,
			});
			if (!result.success) {
				fail(result.error);
				return;
			}
			succeed(
				t("saved", {
					feedType: result.feedType,
					rate: formatRate(result.rateGPerSecond),
				}),
			);
			router.refresh();
		} catch {
			fail(t("actionFailed"));
		} finally {
			setBusy(null);
		}
	}

	async function handleSaveSeries() {
		if (activeSampleCount === null) {
			fail(
				t("invalidSampleCount", {
					min: String(CALIBRATION_SERIES_SAMPLE_COUNT_MIN),
					max: String(CALIBRATION_SERIES_SAMPLE_COUNT_MAX),
				}),
			);
			return;
		}
		if (seconds === null) {
			fail(
				t("invalidDuration", {
					min: String(CALIBRATION_TEST_SECONDS_MIN),
					max: String(CALIBRATION_TEST_SECONDS_MAX),
				}),
			);
			return;
		}
		if (sampleValues === null) {
			fail(t("invalidSamples", { max: String(CALIBRATION_ACTUAL_GRAMS_MAX) }));
			return;
		}
		if (seriesRate === null || !isDispenseRateWithinEnvelope(seriesRate)) {
			fail(
				t("seriesRateOutOfRange", {
					rate: seriesRate !== null ? formatRate(seriesRate) : "—",
				}),
			);
			return;
		}
		setFeedback(null);
		setBusy("saveSeries");
		try {
			const result = await saveFeedTypeCalibrationSeries({
				feedProfileId: row.feedProfileId,
				durationMs: Math.round(seconds * 1000),
				samples: sampleValues,
				rateStrategy,
				deviceId,
			});
			if (!result.success) {
				fail(result.error);
				return;
			}
			succeed(
				t("seriesSaved", {
					feedType: result.feedType,
					rate: formatRate(result.rateGPerSecond),
					samples: String(sampleValues.length),
				}),
			);
			router.refresh();
		} catch {
			fail(t("actionFailed"));
		} finally {
			setBusy(null);
		}
	}

	async function handleRunTest() {
		if (seconds === null) {
			fail(
				t("invalidDuration", {
					min: String(CALIBRATION_TEST_SECONDS_MIN),
					max: String(CALIBRATION_TEST_SECONDS_MAX),
				}),
			);
			return;
		}
		if (!deviceId) {
			fail(t("noFeeders"));
			return;
		}
		setFeedback(null);
		setBusy("run");
		try {
			const result = await runCalibrationTest(deviceId, seconds, sessionId);
			if (!result.success) {
				fail(result.error ?? t("actionFailed"));
				return;
			}
			succeed(
				t("runQueued", {
					grams: formatCount(result.testGrams ?? 0),
					seconds: formatCount(result.expectedSeconds ?? 0),
				}),
			);
		} catch {
			fail(t("actionFailed"));
		} finally {
			setBusy(null);
		}
	}

	const statusLabel = t(`status.${row.status}`);
	const coverage = t("coverage", {
		calibrated: String(row.calibratedDeviceCount),
		total: String(row.deviceCount),
	});
	const lastCalibrated = row.lastCalibratedAt
		? formatFarmDateTime(new Date(row.lastCalibratedAt), tDates).fullDate
		: t("never");
	const testBasis =
		row.testDurationMs !== null && row.testMeasuredGrams !== null
			? t("testBasis", {
					grams: formatCount(row.testMeasuredGrams),
					seconds: formatCount(row.testDurationMs / 1000),
				})
			: "—";
	const selectedStrategyLabel = t(`rateStrategy.${rateStrategy}`);

	return (
		<div className={`${adminSurface} p-4 sm:p-6`}>
			{/* Feed type selector */}
			<fieldset className="mb-4 flex flex-wrap gap-2">
				<legend className="sr-only">{t("feedTypeLabel")}</legend>
				{rows.map((candidate) => {
					const active = candidate.feedProfileId === selected;
					return (
						<button
							key={candidate.feedProfileId}
							type="button"
							aria-pressed={active}
							onClick={() => selectType(candidate.feedProfileId)}
							className={`min-h-11 rounded-xl px-4 py-2.5 text-sm font-black transition-colors focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] dark:focus-visible:outline-[#8fc0ea] ${
								active ? METHOD_BUTTON_ACTIVE : METHOD_BUTTON_INACTIVE
							}`}
						>
							{candidate.profile?.name ?? candidate.feedType}
							{candidate.status !== "calibrated" && (
								<span
									aria-hidden="true"
									className={`ml-2 inline-block h-2 w-2 rounded-full ${
										candidate.status === "missing_profile" ? "bg-[#C42B3A]" : "bg-amber-500"
									}`}
								/>
							)}
						</button>
					);
				})}
			</fieldset>

			{/* Current parameters and status */}
			<div className="rounded-xl border border-gray-200 bg-[#F4F7F6] p-4 dark:border-gray-700 dark:bg-gray-800/60">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h3 className="text-sm font-black text-[#0A3D62] dark:text-[#8fc0ea]">
						{row.profile?.name ?? row.feedType}
					</h3>
					<span
						className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold ${STATUS_BADGE[row.status]}`}
					>
						{statusLabel}
					</span>
				</div>

				<dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
					<div className="flex items-baseline justify-between gap-3 sm:justify-start">
						<dt className="text-xs font-bold uppercase tracking-wider text-[#3D5568] dark:text-gray-400">
							{t("rateLabel")}
						</dt>
						<dd className="font-mono font-bold text-[#0A3D62] dark:text-gray-100">
							{row.rateGPerSecond !== null ? `${formatRate(row.rateGPerSecond)} g/s` : "—"}
						</dd>
					</div>
					<div className="flex items-baseline justify-between gap-3 sm:justify-start">
						<dt className="text-xs font-bold uppercase tracking-wider text-[#3D5568] dark:text-gray-400">
							{t("lastCalibratedLabel")}
						</dt>
						<dd className="text-[#3D5568] dark:text-gray-300">{lastCalibrated}</dd>
					</div>
					<div className="flex items-baseline justify-between gap-3 sm:justify-start">
						<dt className="text-xs font-bold uppercase tracking-wider text-[#3D5568] dark:text-gray-400">
							{t("testBasisLabel")}
						</dt>
						<dd className="font-mono text-[#3D5568] dark:text-gray-300">{testBasis}</dd>
					</div>
					<div className="flex items-baseline justify-between gap-3 sm:justify-start">
						<dt className="text-xs font-bold uppercase tracking-wider text-[#3D5568] dark:text-gray-400">
							{t("coverageLabel")}
						</dt>
						<dd className="text-[#3D5568] dark:text-gray-300">{coverage}</dd>
					</div>
					<div className="flex items-baseline justify-between gap-3 sm:justify-start">
						<dt className="text-xs font-bold uppercase tracking-wider text-[#3D5568] dark:text-gray-400">
							{t("pendingLabel")}
						</dt>
						<dd className="text-[#3D5568] dark:text-gray-300">
							{t("pending", { count: String(row.pendingCount) })}
						</dd>
					</div>
				</dl>

				{row.status !== "calibrated" && (
					<p
						role="note"
						className={`mt-3 rounded-xl border px-4 py-3 text-xs font-bold ${
							row.status === "missing_profile"
								? "border-[#C42B3A]/30 bg-red-50 text-[#C42B3A] dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"
								: "border-[#B54708]/30 bg-amber-50 text-[#B54708] dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300"
						}`}
					>
						{row.status === "missing_profile"
							? t("statusNote.missing_profile")
							: t("statusNote.uncalibrated")}
					</p>
				)}

				{row.latestSeries && (
					<LatestSavedSeries series={row.latestSeries} testDurationMs={row.testDurationMs} />
				)}
			</div>

			{/* Calibration test form */}
			<form
				className="mt-4 space-y-4"
				onSubmit={(event) => {
					event.preventDefault();
					void (method === "series" ? handleSaveSeries() : handleSaveSingle());
				}}
			>
				{devices.length > 1 ? (
					<div>
						<label htmlFor="feed-type-feeder" className={adminLabel}>
							{t("feederLabel")}
						</label>
						<select
							id="feed-type-feeder"
							value={deviceId}
							onChange={(event) => setDeviceId(event.target.value)}
							className={adminField}
						>
							{devices.map((device) => (
								<option key={device.id} value={device.id}>
									{device.label || device.id}
								</option>
							))}
						</select>
					</div>
				) : devices.length === 1 ? (
					<p className={adminHint}>
						{t("feederLabel")}: {devices[0].label || devices[0].id}
					</p>
				) : (
					<p
						role="note"
						className="rounded-xl border border-[#B54708]/30 bg-amber-50 px-4 py-3 text-xs font-bold text-[#B54708] dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300"
					>
						{t("noFeeders")}
					</p>
				)}

				<fieldset>
					<legend className={adminLabel}>{t("methodLabel")}</legend>
					<div className="mt-1 flex flex-wrap gap-2">
						<button
							type="button"
							aria-pressed={method === "series"}
							onClick={() => setMethod("series")}
							className={`${METHOD_BUTTON_BASE} ${method === "series" ? METHOD_BUTTON_ACTIVE : METHOD_BUTTON_INACTIVE}`}
						>
							{t("methodSeries")}
						</button>
						<button
							type="button"
							aria-pressed={method === "single"}
							onClick={() => setMethod("single")}
							className={`${METHOD_BUTTON_BASE} ${method === "single" ? METHOD_BUTTON_ACTIVE : METHOD_BUTTON_INACTIVE}`}
						>
							{t("methodSingle")}
						</button>
					</div>
					<p className={adminHint}>
						{method === "series" ? t("methodSeriesHint") : t("methodSingleHint")}
					</p>
				</fieldset>

				{method === "single" ? (
					<>
						<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
							<CalibrationNumberField
								id="feed-type-duration"
								label={t("durationLabel")}
								unit="s"
								value={duration}
								onValueChange={setDuration}
								help={t("durationHelp", {
									min: String(CALIBRATION_TEST_SECONDS_MIN),
									max: String(CALIBRATION_TEST_SECONDS_MAX),
								})}
								placeholder="10"
								min={DURATION_RULES.min}
								max={DURATION_RULES.max}
								decimals={0}
								disabled={pending}
							/>
							<CalibrationNumberField
								id="feed-type-grams"
								label={t("gramsLabel")}
								unit="g"
								value={grams}
								onValueChange={setGrams}
								help={t("gramsHelp", { max: String(CALIBRATION_ACTUAL_GRAMS_MAX) })}
								placeholder="85"
								min={GRAMS_RULES.min}
								max={GRAMS_RULES.max}
								decimals={1}
								disabled={pending}
							/>
						</div>

						{singleRatePreview !== null && (
							<p
								className={
									singleRateInRange
										? "text-sm font-bold text-[#0A3D62] dark:text-[#8fc0ea]"
										: "text-sm font-bold text-[#C42B3A] dark:text-red-300"
								}
								{...(!singleRateInRange ? { role: "alert" as const } : {})}
							>
								{singleRateInRange
									? t("ratePreview", { rate: formatRate(singleRatePreview) })
									: t("rateOutOfRange", { rate: formatRate(singleRatePreview) })}
							</p>
						)}

						<p className={adminHint}>{t("runTestHint")}</p>
					</>
				) : (
					<>
						<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
							<CalibrationNumberField
								id="feed-type-duration"
								label={t("durationLabel")}
								unit="s"
								value={duration}
								onValueChange={setDuration}
								help={t("durationHelp", {
									min: String(CALIBRATION_TEST_SECONDS_MIN),
									max: String(CALIBRATION_TEST_SECONDS_MAX),
								})}
								placeholder="10"
								min={DURATION_RULES.min}
								max={DURATION_RULES.max}
								decimals={0}
								disabled={pending}
							/>
							<CalibrationNumberField
								id="feed-type-sample-count"
								label={t("sampleCountLabel")}
								unit="#"
								value={sampleCount}
								onValueChange={setSampleCount}
								help={t("sampleCountHelp", {
									min: String(CALIBRATION_SERIES_SAMPLE_COUNT_MIN),
									max: String(CALIBRATION_SERIES_SAMPLE_COUNT_MAX),
								})}
								min={SAMPLE_COUNT_RULES.min}
								max={SAMPLE_COUNT_RULES.max}
								decimals={0}
								disabled={pending}
							/>
						</div>

						<p className={adminHint}>{t("seriesRunTestHint")}</p>

						{activeSampleCount !== null && (
							<fieldset>
								<legend className={adminLabel}>
									{t("samplesLegend", { count: String(activeSampleCount) })}
								</legend>
								<div className="mt-1 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
									{SAMPLE_SLOT_KEYS.slice(0, activeSampleCount).map((slotKey, index) => (
										<CalibrationNumberField
											key={slotKey}
											id={slotKey}
											label={t("sampleLabel", { index: String(index + 1) })}
											unit="g"
											value={samples[index] ?? ""}
											onValueChange={(next) => setSampleAt(index, next)}
											placeholder="150"
											min={GRAMS_RULES.min}
											max={GRAMS_RULES.max}
											decimals={1}
											disabled={pending}
										/>
									))}
								</div>
							</fieldset>
						)}

						{seriesStatistics && sampleValues !== null ? (
							<>
								<SeriesSummary
									statistics={seriesStatistics}
									rateStrategy={rateStrategy}
									onRateStrategyChange={setRateStrategy}
									disabled={pending}
								/>
								{seriesRate !== null && (
									<p
										className={
											seriesRateInRange
												? "text-sm font-bold text-[#0A3D62] dark:text-[#8fc0ea]"
												: "text-sm font-bold text-[#C42B3A] dark:text-red-300"
										}
										{...(!seriesRateInRange ? { role: "alert" as const } : {})}
									>
										{seriesRateInRange
											? t("seriesRatePreview", {
													rate: formatRate(seriesRate),
													strategy: selectedStrategyLabel,
												})
											: t("seriesRateOutOfRange", {
													rate: formatRate(seriesRate),
												})}
									</p>
								)}
							</>
						) : activeSampleCount !== null ? (
							<p className={adminHint}>{t("seriesIncompleteHint")}</p>
						) : null}
					</>
				)}

				<div className="flex flex-wrap gap-3">
					<button
						type="button"
						onClick={() => void handleRunTest()}
						disabled={!canRunTest || pending || !hasFeeders || seconds === null}
						aria-busy={busy === "run"}
						className={adminButtonSecondary}
					>
						{busy === "run" ? (
							<Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
						) : (
							<FlaskConical className="h-4 w-4" aria-hidden="true" />
						)}
						{t("runTest")}
					</button>
					<button
						type="submit"
						disabled={
							!canManage ||
							pending ||
							!hasFeeders ||
							(method === "series" ? !seriesRateInRange : !singleRateInRange)
						}
						aria-busy={busy === "save" || busy === "saveSeries"}
						className={adminButtonPrimary}
					>
						{busy === "save" || busy === "saveSeries" ? (
							<Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
						) : (
							<Save className="h-4 w-4" aria-hidden="true" />
						)}
						{t("save")}
					</button>
				</div>

				{!canManage && <p className={adminHint}>{t("manageNote")}</p>}
			</form>

			{feedback && (
				<p
					role={feedback.kind === "error" ? "alert" : "status"}
					className={`mt-4 flex items-start gap-2 rounded-xl border px-4 py-3 text-sm font-bold ${
						feedback.kind === "error"
							? "border-[#C42B3A]/30 bg-red-50 text-[#C42B3A] dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"
							: "border-green-200 bg-green-50 text-green-700 dark:border-green-900/50 dark:bg-green-950/30 dark:text-green-300"
					}`}
				>
					{feedback.kind === "error" && (
						<CircleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
					)}
					{feedback.message}
				</p>
			)}
		</div>
	);
}
