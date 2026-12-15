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
import { createFeedProfile, saveFeedTypeCalibration } from "@/lib/actions/feed-profiles";
import { formatFarmDateTime } from "@/lib/date-local";
import { isDispenseRateWithinEnvelope } from "@/lib/feeding/calibration-envelope";
import type { FeedType, FeedTypeCalibrationDto } from "@/lib/feeding/profiles";
import {
	CALIBRATION_ACTUAL_GRAMS_MAX,
	CALIBRATION_TEST_SECONDS_MAX,
	CALIBRATION_TEST_SECONDS_MIN,
} from "@/lib/limits";
import { CircleAlert, FlaskConical, Loader2, Plus, Save } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";

/**
 * Admin feed-type calibration surface (issue #1047).
 *
 * One row per catalogue feed type (SMASS, Starter, Finisher, Grower). The
 * selected type shows its current calibration parameters and status —
 * calibrated, uncalibrated, or profile missing — and the form queues a test
 * dose or saves a measured test. Validation runs here for immediate feedback
 * and again inside `saveFeedTypeCalibration`; the server is the authority.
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

type Busy = null | "save" | "run" | "create";
type Feedback = { kind: "success" | "error"; message: string };

function formatRate(rate: number): string {
	return String(Number(rate.toFixed(2)));
}

function formatCount(value: number): string {
	return String(Number(value.toFixed(1)));
}

const STATUS_BADGE: Record<FeedTypeCalibrationDto["status"], string> = {
	calibrated: "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300",
	uncalibrated: "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
	missing_profile: "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300",
};

export function FeedTypeCalibrationPanel({
	rows,
	devices,
	canManage,
	canRunTest,
}: FeedTypeCalibrationPanelProps) {
	const t = useTranslations("dashboard.adminCalibration");
	const tNames = useTranslations("dashboard.adminCalibration.feedTypes");
	const tDates = useTranslations("dates");
	const router = useRouter();

	const [selected, setSelected] = useState<FeedType>(rows[0]?.feedType ?? "SMASS");
	const [duration, setDuration] = useState("");
	const [grams, setGrams] = useState("");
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

	const row = rows.find((candidate) => candidate.feedType === selected) ?? rows[0];
	const durationParsed = parseCalibrationNumber(duration, DURATION_RULES);
	const gramsParsed = parseCalibrationNumber(grams, GRAMS_RULES);
	const seconds = durationParsed.status === "valid" ? durationParsed.value : null;
	const measured = gramsParsed.status === "valid" ? gramsParsed.value : null;
	const ratePreview = seconds !== null && measured !== null ? measured / seconds : null;
	const rateInRange = ratePreview !== null && isDispenseRateWithinEnvelope(ratePreview);
	const hasFeeders = devices.length > 0;
	const pending = busy !== null;

	if (!row) return null;

	const selectType = (feedType: FeedType) => {
		setSelected(feedType);
		setFeedback(null);
	};

	const fail = (message: string) => {
		setFeedback({ kind: "error", message });
		toast.error(message);
	};

	const succeed = (message: string) => {
		setFeedback({ kind: "success", message });
		toast.success(message);
	};

	async function handleSave() {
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
		if (ratePreview === null || !isDispenseRateWithinEnvelope(ratePreview)) {
			fail(
				t("rateOutOfRange", {
					rate: ratePreview !== null ? formatRate(ratePreview) : "—",
				}),
			);
			return;
		}
		setFeedback(null);
		setBusy("save");
		try {
			const result = await saveFeedTypeCalibration({
				feedType: selected,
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
					feedType: tNames(result.feedType),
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

	async function handleCreateProfile() {
		setFeedback(null);
		setBusy("create");
		try {
			const result = await createFeedProfile({ name: selected, classification: selected });
			if (!result.success) {
				fail(result.error);
				return;
			}
			succeed(t("profileCreated", { name: tNames(selected) }));
			router.refresh();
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

	return (
		<div className={`${adminSurface} p-4 sm:p-6`}>
			{/* Feed type selector */}
			<fieldset className="mb-4 flex flex-wrap gap-2">
				<legend className="sr-only">{t("feedTypeLabel")}</legend>
				{rows.map((candidate) => {
					const active = candidate.feedType === selected;
					return (
						<button
							key={candidate.feedType}
							type="button"
							aria-pressed={active}
							onClick={() => selectType(candidate.feedType)}
							className={`min-h-11 rounded-xl px-4 py-2.5 text-sm font-black transition-colors focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] dark:focus-visible:outline-[#8fc0ea] ${
								active
									? "bg-[#0A3D62] text-white dark:bg-[#8fc0ea] dark:text-gray-950"
									: "border border-[#0A3D62]/20 bg-white text-[#0A3D62] hover:bg-[#F4F7F6] dark:border-gray-600 dark:bg-gray-900 dark:text-[#8fc0ea] dark:hover:bg-gray-800"
							}`}
						>
							{tNames(candidate.feedType)}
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
						{tNames(row.feedType)}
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
			</div>

			{/* Calibration test form */}
			{row.status === "missing_profile" ? (
				<div className="mt-4">
					<button
						type="button"
						onClick={handleCreateProfile}
						disabled={!canManage || pending}
						aria-busy={busy === "create"}
						className={adminButtonPrimary}
					>
						{busy === "create" ? (
							<Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
						) : (
							<Plus className="h-4 w-4" aria-hidden="true" />
						)}
						{t("createProfile")}
					</button>
				</div>
			) : (
				<form
					className="mt-4 space-y-4"
					onSubmit={(event) => {
						event.preventDefault();
						void handleSave();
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

					{ratePreview !== null && (
						<p
							className={
								rateInRange
									? "text-sm font-bold text-[#0A3D62] dark:text-[#8fc0ea]"
									: "text-sm font-bold text-[#C42B3A] dark:text-red-300"
							}
							{...(!rateInRange ? { role: "alert" as const } : {})}
						>
							{rateInRange
								? t("ratePreview", { rate: formatRate(ratePreview) })
								: t("rateOutOfRange", { rate: formatRate(ratePreview) })}
						</p>
					)}

					<p className={adminHint}>{t("runTestHint")}</p>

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
							disabled={!canManage || pending || !hasFeeders || !rateInRange}
							aria-busy={busy === "save"}
							className={adminButtonPrimary}
						>
							{busy === "save" ? (
								<Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
							) : (
								<Save className="h-4 w-4" aria-hidden="true" />
							)}
							{t("save")}
						</button>
					</div>

					{!canManage && <p className={adminHint}>{t("manageNote")}</p>}
				</form>
			)}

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
