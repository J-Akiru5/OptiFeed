"use client";

import { mobileStickyActions } from "@/components/mobile/form-actions";
import { useRouter } from "@/i18n/routing";
import { saveBiomassLog } from "@/lib/actions/biomass";
import { dailyFeedG, feedPerMealG, totalBiomassG } from "@/lib/feed-calc";
import { shouldQueueOffline } from "@/lib/offline/classify";
import { enqueueBiomassSample, newClientEventId } from "@/lib/offline/outbox";
import { useOnlineStatus } from "@/lib/pwa/use-online-status";
import { cn } from "@/lib/utils";
import {
	AlertTriangle,
	CheckCircle2,
	Fish,
	Info,
	Loader2,
	Plus,
	Ruler,
	Scale,
	X,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

interface LogSampleFormProps {
	pondId: string;
	feedingRatePct: number;
	feedsPerDay: number;
	population?: number | null;
	canWrite?: boolean;
	batchLabels?: string[];
	scope?: string;
}

type InputMode = "average" | "individual";

interface IndividualFishEntry {
	id: string;
	weightGrams: string;
	lengthCm: string;
}

/**
 * What the save action reports back once a staff-confirmed sample is accepted.
 *
 * The confirmation-aware action (#3 objective) returns
 * `{ success: true, applied, gramsPerFeeding?, dailyFeedG?, skippedReason? }`
 * or `{ success: false, error: "confirmationRequired" }`. The `feed` branch is
 * the previous shape; it is still normalised so this form renders honestly
 * whichever revision of the action the app is running.
 */
interface BiomassSaveResponse {
	success: true;
	applied?: boolean;
	gramsPerFeeding?: number | null;
	dailyFeedG?: number | null;
	skippedReason?: string | null;
	feed?: {
		status?: string;
		effectiveGrams?: number | null;
		dailyFeedG?: number | null;
		deviceOffline?: boolean;
	} | null;
}

interface SaveOutcome {
	/** `applied` = the device schedule changed; `skipped` = a guard blocked it. */
	kind: "applied" | "unchanged" | "skipped";
	gramsPerFeeding: number | null;
	dailyFeedG: number | null;
	reason?: string;
	deviceOffline: boolean;
}

/** Old statuses that map onto one of the action's current skip reasons. */
const LEGACY_SKIP_REASONS: Record<string, string> = {
	rejected_deviation: "deviation",
	rejected_out_of_range: "out_of_range",
	skipped_no_population: "population",
	skipped_no_device: "no_device",
	skipped_config: "config",
	skipped_target_plan: "target_plan_window",
};

const finiteOrNull = (value: number | null | undefined): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;

function normaliseSaveOutcome(result: BiomassSaveResponse): SaveOutcome {
	const gramsPerFeeding =
		finiteOrNull(result.gramsPerFeeding) ?? finiteOrNull(result.feed?.effectiveGrams);
	const dailyFeedG = finiteOrNull(result.dailyFeedG) ?? finiteOrNull(result.feed?.dailyFeedG);
	const deviceOffline = result.feed?.deviceOffline === true;
	const base = { gramsPerFeeding, dailyFeedG, deviceOffline };

	if (result.applied === true) return { ...base, kind: "applied" };
	if (result.applied === false) {
		// `applied: false` without a reason means the schedule already matched,
		// which is not a blocked dose and must not be phrased as one.
		const reason = result.skippedReason ?? undefined;
		return { ...base, kind: reason ? "skipped" : "unchanged", reason };
	}

	const status = result.feed?.status;
	if (status === "updated") return { ...base, kind: "applied" };
	if (status === "unchanged") return { ...base, kind: "unchanged" };
	return { ...base, kind: "skipped", reason: LEGACY_SKIP_REASONS[status ?? ""] ?? "other" };
}

export function LogSampleForm({
	pondId,
	feedingRatePct,
	feedsPerDay,
	population = null,
	canWrite = true,
	batchLabels = [],
	scope = pondId,
}: LogSampleFormProps) {
	const tBtn = useTranslations("button");
	const tLog = useTranslations("dashboard.logSample");
	const router = useRouter();
	const online = useOnlineStatus();
	const [isPending, startTransition] = useTransition();
	const [queuedOffline, setQueuedOffline] = useState(false);

	const effectivePopulation = population && population > 0 ? population : null;
	const populationUnset = effectivePopulation === null;
	const fmtG2 = (g: number) =>
		g.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

	const [inputMode, setInputMode] = useState<InputMode>("average");
	const [batchLabel, setBatchLabel] = useState<string>("");
	const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
	// A dose only changes from a measurement a staff member vouches for, so the
	// save button stays disabled until this is ticked.
	const [confirmed, setConfirmed] = useState(false);

	const [weightGrams, setWeightGrams] = useState<string>("");
	const [lengthCm, setLengthCm] = useState<string>("");
	const [count, setCount] = useState<string>("20");

	const [individualFish, setIndividualFish] = useState<IndividualFishEntry[]>([
		{ weightGrams: "", lengthCm: "", id: crypto.randomUUID() },
		{ weightGrams: "", lengthCm: "", id: crypto.randomUUID() },
	]);

	const [error, setError] = useState<string | null>(null);
	const [rowErrors, setRowErrors] = useState<Record<number, string>>({});
	const [submitting, setSubmitting] = useState(false);
	// Synchronous guard: `submitting` only updates the UI on the next render, so
	// two clicks in the same tick would both pass it and mint two event ids.
	const submitLock = useRef(false);

	const w = Number.parseFloat(weightGrams);
	const l = Number.parseFloat(lengthCm);
	const c = Number.parseInt(count, 10);

	let biomassG: number | null = null;
	let dailyFeed: number | null = null;
	let nextFeedingG: number | null = null;
	let avgWeightG = 0;
	let avgLengthCm = 0;
	let individualCount = 0;

	if (inputMode === "average") {
		if (!Number.isNaN(w) && !Number.isNaN(c) && c > 0) {
			avgWeightG = w;
			biomassG = totalBiomassG(effectivePopulation, w / 1000);
			dailyFeed = dailyFeedG(biomassG, feedingRatePct);
			nextFeedingG = feedPerMealG(biomassG, feedingRatePct, feedsPerDay);
		}
	} else {
		const validFish = individualFish.filter(
			(f) =>
				!Number.isNaN(Number.parseFloat(f.weightGrams)) && Number.parseFloat(f.weightGrams) > 0,
		);
		individualCount = validFish.length;
		if (individualCount > 0) {
			const totalWeight = validFish.reduce((sum, f) => sum + Number.parseFloat(f.weightGrams), 0);
			avgWeightG = totalWeight / individualCount;

			const validLengthFish = individualFish.filter(
				(f) => !Number.isNaN(Number.parseFloat(f.lengthCm)) && Number.parseFloat(f.lengthCm) > 0,
			);
			if (validLengthFish.length > 0) {
				const totalLength = validLengthFish.reduce(
					(sum, f) => sum + Number.parseFloat(f.lengthCm),
					0,
				);
				avgLengthCm = totalLength / validLengthFish.length;
			}

			biomassG = totalBiomassG(effectivePopulation, avgWeightG / 1000);
			dailyFeed = dailyFeedG(biomassG, feedingRatePct);
			nextFeedingG = feedPerMealG(biomassG, feedingRatePct, feedsPerDay);
		}
	}

	const addFishEntry = () => {
		setIndividualFish([
			...individualFish,
			{ weightGrams: "", lengthCm: "", id: crypto.randomUUID() },
		]);
	};

	const removeFishEntry = (index: number) => {
		if (individualFish.length <= 1) return;
		setIndividualFish(individualFish.filter((_, i) => i !== index));
	};

	const updateFishEntry = (index: number, field: keyof IndividualFishEntry, value: string) => {
		const updated = [...individualFish];
		updated[index] = { ...updated[index], [field]: value };
		setIndividualFish(updated);
		if (rowErrors[index]) {
			const { [index]: _removed, ...rest } = rowErrors;
			setRowErrors(rest);
		}
	};

	const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
		e.preventDefault();
		setError(null);
		setRowErrors({});

		// The button is disabled without this, but a programmatic or
		// Enter-key submit must be answered the same way rather than silently
		// applying a dose from an unconfirmed entry.
		if (!confirmed) {
			setError(tLog("errorConfirmation"));
			return;
		}

		let sampleWeightKg: number;
		let sampleLengthCm: number;
		let sampleCount: number;
		let fishSamplesData: Array<{ weightGrams: number; lengthCm: number }> = [];

		if (inputMode === "average") {
			if (Number.isNaN(w) || Number.isNaN(l) || Number.isNaN(c) || w <= 0 || l <= 0 || c <= 0) {
				setError(tLog("errorMeasurements"));
				return;
			}
			sampleWeightKg = (w / 1000) * c;
			sampleLengthCm = l;
			sampleCount = c;
		} else {
			const errors: Record<number, string> = {};
			const validRows: Array<{ weightGrams: number; lengthCm: number }> = [];

			individualFish.forEach((fish, index) => {
				const weightRaw = fish.weightGrams.trim();
				const lengthRaw = fish.lengthCm.trim();
				if (weightRaw === "" && lengthRaw === "") return;

				const weightValue = Number.parseFloat(weightRaw);
				if (weightRaw === "" || Number.isNaN(weightValue) || weightValue <= 0) {
					errors[index] = tLog("errorRowWeight");
					return;
				}
				const lengthValue = lengthRaw === "" ? 0 : Number.parseFloat(lengthRaw);
				if (Number.isNaN(lengthValue) || lengthValue < 0) {
					errors[index] = tLog("errorRowLength");
					return;
				}
				validRows.push({ weightGrams: weightValue, lengthCm: lengthValue });
			});

			if (Object.keys(errors).length > 0) {
				setRowErrors(errors);
				setError(tLog("errorFixRows"));
				return;
			}
			if (validRows.length === 0) {
				setError(tLog("errorNoValidFish"));
				return;
			}

			fishSamplesData = validRows;

			const totalWeightG = fishSamplesData.reduce((sum, f) => sum + f.weightGrams, 0);
			sampleWeightKg = totalWeightG / 1000;

			const validLengthFish = fishSamplesData.filter((f) => f.lengthCm > 0);
			sampleLengthCm =
				validLengthFish.length > 0
					? validLengthFish.reduce((sum, f) => sum + f.lengthCm, 0) / validLengthFish.length
					: 0;

			sampleCount = validRows.length;
		}

		// Validation is synchronous, so a guard placed here already runs before a
		// second click can start its own save. Without it, a rapid double-click
		// while offline enqueued two samples with different client event ids.
		if (submitLock.current || isPending) return;
		submitLock.current = true;
		setSubmitting(true);
		const releaseSubmit = () => {
			submitLock.current = false;
			setSubmitting(false);
		};

		const formData = new FormData();
		formData.append("pondId", pondId);
		formData.append("sampleWeightKg", sampleWeightKg.toString());
		formData.append("sampleLengthCm", sampleLengthCm.toString());
		formData.append("sampleCount", sampleCount.toString());
		formData.append("batchLabel", batchLabel.trim());
		// The action refuses a dose change without it, so it travels with the
		// same request as the measurements it vouches for.
		formData.append("confirmed", "true");

		if (inputMode === "individual" && fishSamplesData.length > 0) {
			formData.append("fishSamples", JSON.stringify(fishSamplesData));
		}

		const offlinePayload = {
			clientEventId: newClientEventId(),
			pondId,
			scope,
			sampleCount,
			sampleWeightKg,
			sampleLengthCm,
			batchLabel: batchLabel.trim() || null,
			recordedAt: new Date().toISOString(),
			fishSamples: fishSamplesData.length > 0 ? fishSamplesData : undefined,
		};
		formData.append("clientEventId", offlinePayload.clientEventId);
		formData.append("recordedAt", offlinePayload.recordedAt);

		if (typeof navigator !== "undefined" && !navigator.onLine) {
			try {
				const queued = await enqueueBiomassSample(offlinePayload);
				if (!queued) {
					setError(tLog("queuedOfflineError"));
					return;
				}
				setQueuedOffline(true);
			} catch {
				setError(tLog("queuedOfflineError"));
			} finally {
				releaseSubmit();
			}
			return;
		}

		startTransition(async () => {
			try {
				const result = await saveBiomassLog(formData);
				if (!result.success) {
					setError(
						result.error === "confirmationRequired" ? tLog("errorConfirmation") : result.error,
					);
					return;
				}
				setOutcome(normaliseSaveOutcome(result));
			} catch (saveError) {
				// Only a request that never reached the server is worth replaying;
				// an application error would fail again and must stay visible.
				if (!shouldQueueOffline(saveError, navigator.onLine)) {
					setError(tLog("errorSaveFailed"));
					return;
				}
				try {
					const queued = await enqueueBiomassSample(offlinePayload);
					if (queued) {
						setQueuedOffline(true);
					} else {
						setError(tLog("errorSaveFailed"));
					}
				} catch {
					setError(tLog("errorSaveFailed"));
				}
			} finally {
				releaseSubmit();
			}
		});
	};

	const resetForAnother = () => {
		setOutcome(null);
		setQueuedOffline(false);
		setConfirmed(false);
		setError(null);
		setRowErrors({});
		setBatchLabel("");
		setWeightGrams("");
		setLengthCm("");
		setCount("20");
		setInputMode("average");
		setIndividualFish([
			{ weightGrams: "", lengthCm: "", id: crypto.randomUUID() },
			{ weightGrams: "", lengthCm: "", id: crypto.randomUUID() },
		]);
	};

	const fieldCls =
		"w-full pl-10 pr-4 py-3 bg-[#F4F7F6] text-[#0A3D62] border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#E85A2A] font-bold text-lg transition-colors dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:placeholder:text-gray-500";

	const fishFieldCls =
		"w-full pl-8 pr-3 py-2.5 bg-[#F4F7F6] text-[#0A3D62] border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#E85A2A] font-bold text-sm transition-colors dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100 dark:placeholder:text-gray-500";

	if (queuedOffline) {
		return (
			<div className="space-y-6 py-4 text-center">
				<div className="flex justify-center">
					<div className="flex h-14 w-14 items-center justify-center rounded-full bg-blue-100 dark:bg-blue-500/15">
						<CheckCircle2 className="h-8 w-8 text-blue-600 dark:text-blue-300" />
					</div>
				</div>
				<div>
					<h3 className="text-xl font-black text-[#0A3D62] dark:text-[#5b9bd5]">
						{tLog("queuedOfflineTitle")}
					</h3>
					<p className="mx-auto mt-1 max-w-md text-sm text-gray-600 dark:text-gray-400">
						{tLog("queuedOfflineBody")}
					</p>
				</div>
				<button
					type="button"
					onClick={resetForAnother}
					className="rounded-xl bg-[var(--ofd-base)] px-5 py-2.5 text-sm font-bold text-white transition hover:brightness-110"
				>
					{tLog("logAnother")}
				</button>
			</div>
		);
	}

	if (outcome) {
		const applied = outcome.kind === "applied";
		const skipped = outcome.kind === "skipped";
		const gramsText = outcome.gramsPerFeeding === null ? "—" : fmtG2(outcome.gramsPerFeeding);
		const dailyText = outcome.dailyFeedG === null ? "—" : fmtG2(outcome.dailyFeedG);
		const toneCls = applied
			? "border-green-200 bg-green-50 text-green-700 dark:border-green-500/30 dark:bg-green-500/10 dark:text-green-300"
			: skipped
				? "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
				: "border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300";
		// Green and "Feed to dispense" only mean the device schedule changed.
		// Every other outcome names what actually happened instead.
		const headlineLabel = applied
			? tLog("feedPerFeeding")
			: skipped
				? tLog("resultSkippedTitle")
				: tLog("resultUnchangedTitle");
		const headlineTone = applied ? "text-[#E85A2A]" : "text-[#0A3D62] dark:text-[#8fc0ea]";
		// Literal keys rather than a computed one: each skip reason is its own
		// sentence, and an unrecognised reason falls back to the generic line
		// instead of silently borrowing another cause.
		const skippedText: Record<string, string> = {
			population: tLog("skippedPopulation"),
			daily_cap: tLog("skippedDailyCap"),
			relay_window: tLog("skippedRelayWindow"),
			deviation: tLog("skippedDeviation"),
			out_of_range: tLog("skippedOutOfRange"),
			no_device: tLog("skippedNoDevice"),
			config: tLog("skippedConfig"),
			target_plan_window: tLog("skippedTargetPlanWindow"),
			other: tLog("skippedOther"),
		};
		const resultText = applied
			? tLog("resultApplied", { grams: gramsText, daily: dailyText })
			: outcome.kind === "unchanged"
				? tLog("statusUnchanged", { current: gramsText })
				: (skippedText[outcome.reason ?? "other"] ?? tLog("skippedOther"));
		const savedLabel = batchLabel.trim();

		return (
			<div className="space-y-6 py-4 text-center">
				<div className="flex justify-center">
					<div
						className={cn(
							"flex h-14 w-14 items-center justify-center rounded-full",
							applied
								? "bg-green-100 dark:bg-green-500/15"
								: skipped
									? "bg-amber-100 dark:bg-amber-500/15"
									: "bg-blue-100 dark:bg-blue-500/15",
						)}
					>
						{applied ? (
							<CheckCircle2
								aria-hidden="true"
								className="h-8 w-8 text-green-600 dark:text-green-300"
							/>
						) : skipped ? (
							<AlertTriangle
								aria-hidden="true"
								className="h-8 w-8 text-amber-600 dark:text-amber-300"
							/>
						) : (
							<Info aria-hidden="true" className="h-8 w-8 text-blue-600 dark:text-blue-300" />
						)}
					</div>
				</div>

				{/* Announced without moving focus, so a screen-reader user hears
				    what the save did before the buttons that follow it. The
				    sentence naming the cause lives inside the region too. */}
				<div role="status" aria-live="polite" className="space-y-4">
					<div>
						<p className="text-xs uppercase font-extrabold tracking-wider text-[#3D5568] dark:text-gray-400">
							{headlineLabel}
						</p>
						{skipped ? null : (
							<p className={cn("mt-1 text-5xl font-black", headlineTone)}>
								{gramsText}
								<span className="text-2xl"> g</span>
							</p>
						)}
						{outcome.dailyFeedG !== null && (
							<p className="mt-1 text-sm font-medium text-[#3D5568] dark:text-gray-400">
								{tLog("dailyTotal", { grams: dailyText, feeds: feedsPerDay })}
							</p>
						)}
						<p className="mt-2 text-sm text-[#3D5568] dark:text-gray-400">
							{savedLabel
								? tLog.rich("savedTo", {
										label: savedLabel,
										bold: (chunks) => (
											<strong className="text-[#0A3D62] dark:text-gray-100">{chunks}</strong>
										),
									})
								: tLog("savedToUnlabeled")}
						</p>
					</div>

					<div className={`rounded-xl border p-4 text-sm font-medium text-left ${toneCls}`}>
						{resultText}
						{outcome.deviceOffline && (
							<span className="mt-1.5 block font-normal">
								<AlertTriangle aria-hidden="true" className="mr-1 inline h-3.5 w-3.5 -mt-0.5" />
								{tLog("deviceOfflineNote")}
							</span>
						)}
					</div>
				</div>

				<div className="flex flex-col gap-3 sm:flex-row sm:justify-center">
					<button
						type="button"
						onClick={resetForAnother}
						className="bg-[var(--ofd-cta)] text-white px-8 py-3.5 rounded-2xl font-black shadow-lg hover:bg-[var(--ofd-cta-hover)] transition-all"
					>
						{tLog("logAnother")}
					</button>
					<button
						type="button"
						onClick={() => router.push("/dashboard")}
						className="border border-[#0A3D62] text-[#0A3D62] px-8 py-3.5 rounded-2xl font-black hover:bg-[#0A3D62]/5 transition-all dark:border-[#5b9bd5] dark:text-[#5b9bd5] dark:hover:bg-white/5"
					>
						{tLog("backToDashboard")}
					</button>
				</div>
			</div>
		);
	}

	return (
		<form
			onSubmit={handleSubmit}
			className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_22rem] xl:items-start"
		>
			{/* Sample form: the fields the farmer fills in. */}
			<div className="min-w-0 space-y-6 xl:col-start-1 xl:row-start-1">
				{error && (
					<div
						role="alert"
						className="p-4 rounded-xl bg-red-50 text-red-600 border border-red-200 text-sm font-medium dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
					>
						{error}
					</div>
				)}

				<div className="flex gap-2 p-1 bg-[#F4F7F6] rounded-xl border border-gray-200 dark:border-gray-700 dark:bg-gray-800">
					<button
						type="button"
						onClick={() => setInputMode("average")}
						aria-pressed={inputMode === "average"}
						className={`flex-1 py-2.5 px-4 rounded-lg text-sm font-bold transition-all ${
							inputMode === "average"
								? "bg-[#0A3D62] text-white shadow-md dark:bg-[#1f66a0]"
								: "text-[#3D5568] hover:text-[#0A3D62] dark:text-gray-400 dark:hover:text-gray-100"
						}`}
					>
						<Scale aria-hidden="true" className="inline-block w-4 h-4 mr-1.5 -mt-0.5" />
						{tLog("averageMode")}
					</button>
					<button
						type="button"
						onClick={() => setInputMode("individual")}
						aria-pressed={inputMode === "individual"}
						className={`flex-1 py-2.5 px-4 rounded-lg text-sm font-bold transition-all ${
							inputMode === "individual"
								? "bg-[#0A3D62] text-white shadow-md dark:bg-[#1f66a0]"
								: "text-[#3D5568] hover:text-[#0A3D62] dark:text-gray-400 dark:hover:text-gray-100"
						}`}
					>
						<Fish aria-hidden="true" className="inline-block w-4 h-4 mr-1.5 -mt-0.5" />
						{tLog("individualMode")}
					</button>
				</div>

				<div className="space-y-1.5">
					<label
						htmlFor="batchLabel"
						className="block text-xs uppercase font-extrabold tracking-wider text-[#3D5568] dark:text-gray-400"
					>
						{tLog("batchOptionalLabel")}
					</label>
					<div className="relative">
						<div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-gray-400">
							<Fish aria-hidden="true" className="h-5 w-5" />
						</div>
						<input
							type="text"
							id="batchLabel"
							maxLength={64}
							list="batchLabelOptions"
							className={fieldCls}
							placeholder={tLog("batchPlaceholder")}
							value={batchLabel}
							onChange={(e) => setBatchLabel(e.target.value)}
						/>
						<datalist id="batchLabelOptions">
							{batchLabels.map((label) => (
								<option key={label} value={label} />
							))}
						</datalist>
					</div>
				</div>

				{inputMode === "average" ? (
					<div className="grid grid-cols-1 md:grid-cols-3 gap-5">
						<div className="space-y-1.5">
							<label
								htmlFor="weightGrams"
								className="block text-xs uppercase font-extrabold tracking-wider text-[#3D5568] dark:text-gray-400"
							>
								{tLog("weightInputLabel")}
							</label>
							<div className="relative">
								<div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-gray-400">
									<Scale aria-hidden="true" className="h-5 w-5" />
								</div>
								<input
									type="number"
									step="0.1"
									id="weightGrams"
									required
									min="0.1"
									className={fieldCls}
									placeholder={tLog("weightPlaceholder")}
									value={weightGrams}
									onChange={(e) => setWeightGrams(e.target.value)}
								/>
							</div>
						</div>

						<div className="space-y-1.5">
							<label
								htmlFor="lengthCm"
								className="block text-xs uppercase font-extrabold tracking-wider text-[#3D5568] dark:text-gray-400"
							>
								{tLog("lengthLabel")}
							</label>
							<div className="relative">
								<div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-gray-400">
									<Ruler aria-hidden="true" className="h-5 w-5" />
								</div>
								<input
									type="number"
									step="0.1"
									id="lengthCm"
									required
									min="0.1"
									className={fieldCls}
									placeholder={tLog("lengthInputPlaceholder")}
									value={lengthCm}
									onChange={(e) => setLengthCm(e.target.value)}
								/>
							</div>
						</div>

						<div className="space-y-1.5">
							<label
								htmlFor="sampleCount"
								className="block text-xs uppercase font-extrabold tracking-wider text-[#3D5568] dark:text-gray-400"
							>
								{tLog("sampleCountInputLabel")}
							</label>
							<div className="relative">
								<div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-gray-400">
									<Fish aria-hidden="true" className="h-5 w-5" />
								</div>
								<input
									type="number"
									id="sampleCount"
									required
									min="1"
									className={fieldCls}
									value={count}
									onChange={(e) => setCount(e.target.value)}
								/>
							</div>
						</div>
					</div>
				) : (
					<div className="space-y-4">
						<div className="flex items-center justify-between">
							<p className="text-xs uppercase font-extrabold tracking-wider text-[#3D5568] dark:text-gray-400">
								{tLog("individualHeading")}
							</p>
							<button
								type="button"
								onClick={addFishEntry}
								className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--ofd-cta)] text-white text-xs font-bold rounded-lg hover:bg-[var(--ofd-cta-hover)] transition-colors"
							>
								<Plus aria-hidden="true" className="w-3.5 h-3.5" />
								{tLog("addFish")}
							</button>
						</div>

						<div className="space-y-2 max-h-[400px] overflow-y-auto pr-1">
							{individualFish.map((fish, index) => (
								<div
									key={fish.id}
									className="p-3 bg-[#F4F7F6] rounded-xl border border-gray-200 dark:border-gray-700 dark:bg-gray-800/60"
								>
									<div className="flex flex-wrap items-center gap-2">
										<span className="text-xs font-bold text-[#3D5568] dark:text-gray-400 w-6 text-center shrink-0">
											#{index + 1}
										</span>
										<div className="flex-1 min-w-[7.5rem] relative">
											<div className="absolute inset-y-0 left-0 pl-2.5 flex items-center pointer-events-none text-gray-400">
												<Scale aria-hidden="true" className="h-3.5 w-3.5" />
											</div>
											<input
												type="number"
												step="0.1"
												min="0.1"
												aria-label={tLog("fishWeightLabel", { index: index + 1 })}
												placeholder={tLog("fishWeightPlaceholder")}
												className={fishFieldCls}
												value={fish.weightGrams}
												onChange={(e) => updateFishEntry(index, "weightGrams", e.target.value)}
											/>
										</div>
										<div className="flex-1 min-w-[7.5rem] relative">
											<div className="absolute inset-y-0 left-0 pl-2.5 flex items-center pointer-events-none text-gray-400">
												<Ruler aria-hidden="true" className="h-3.5 w-3.5" />
											</div>
											<input
												type="number"
												step="0.1"
												min="0"
												aria-label={tLog("fishLengthLabel", { index: index + 1 })}
												placeholder={tLog("fishLengthPlaceholder")}
												className={fishFieldCls}
												value={fish.lengthCm}
												onChange={(e) => updateFishEntry(index, "lengthCm", e.target.value)}
											/>
										</div>
										<button
											type="button"
											onClick={() => removeFishEntry(index)}
											disabled={individualFish.length <= 1}
											aria-label={tLog("removeFish", { index: index + 1 })}
											className="p-1.5 text-gray-400 hover:text-red-500 transition-colors disabled:opacity-30 disabled:pointer-events-none shrink-0 ml-auto sm:ml-0"
										>
											<X aria-hidden="true" className="w-4 h-4" />
										</button>
									</div>
									{rowErrors[index] && (
										<p className="mt-1.5 pl-8 text-xs font-bold text-red-500 dark:text-red-400">
											{rowErrors[index]}
										</p>
									)}
								</div>
							))}
						</div>
					</div>
				)}
			</div>

			{/* Live Preview and the formulas behind it. Sticky from `xl` up, where
			    the card sits in the page's right column (#247). */}
			<aside
				aria-labelledby="biomass-live-preview"
				className="min-w-0 space-y-4 xl:sticky xl:top-24 xl:col-start-2 xl:row-span-2 xl:row-start-1"
			>
				<div className="bg-[#0A3D62]/5 border border-[#0A3D62]/10 rounded-2xl p-6 dark:border-white/10 dark:bg-white/5">
					<h2
						id="biomass-live-preview"
						className="text-sm font-black text-[#0A3D62] dark:text-[#5b9bd5] mb-1"
					>
						{tLog("livePreview")}
					</h2>
					<p className="text-[#3D5568] dark:text-gray-400 text-xs leading-relaxed">
						{inputMode === "individual" && (
							<>
								{tLog.rich("sampledCount", {
									count: individualCount,
									bold: (chunks) => (
										<strong className="text-[#0A3D62] dark:text-gray-100">{chunks}</strong>
									),
								})}
								<br />
							</>
						)}
						{tLog.rich("calcAbw", {
							weight: avgWeightG > 0 ? avgWeightG.toFixed(1) : "—",
							bold: (chunks) => (
								<strong className="text-[#0A3D62] dark:text-gray-100">{chunks}</strong>
							),
						})}
						{avgLengthCm > 0 && (
							<>
								<br />
								{tLog.rich("avgLengthLine", {
									length: avgLengthCm.toFixed(1),
									bold: (chunks) => (
										<strong className="text-[#0A3D62] dark:text-gray-100">{chunks}</strong>
									),
								})}
							</>
						)}
					</p>

					<div className="mt-3 space-y-1.5 border-t border-[#0A3D62]/10 pt-3 text-xs dark:border-gray-700/50">
						<div className="flex items-baseline justify-between gap-4">
							<span className="font-medium text-[#3D5568] dark:text-gray-400">
								{tLog("totalBiomass")}
								{biomassG === null && (
									<span className="block text-[11px] font-normal text-[#3D5568]/60 dark:text-gray-500">
										{populationUnset ? tLog("hintSetFishCount") : tLog("formulaBiomass")}
									</span>
								)}
							</span>
							<span className="text-right text-[#3D5568] dark:text-gray-400">
								<strong className="text-[#0A3D62] dark:text-gray-100">
									{biomassG === null ? "—" : Math.round(biomassG).toLocaleString("en-US")}
								</strong>
								{biomassG !== null && effectivePopulation !== null && (
									<>
										g{" "}
										<span>
											{tLog("biomassBreakdown", {
												fish: effectivePopulation.toLocaleString("en-US"),
												weight: avgWeightG.toFixed(1),
											})}
										</span>
									</>
								)}
							</span>
						</div>
						<div className="flex items-baseline justify-between gap-4">
							<span className="font-medium text-[#3D5568] dark:text-gray-400">
								{tLog("dailyFeed")}
								{dailyFeed === null && (
									<span className="block text-[11px] font-normal text-[#3D5568]/60 dark:text-gray-500">
										{tLog("formulaDailyFeed", { rate: feedingRatePct })}
									</span>
								)}
							</span>
							<span className="text-right text-[#3D5568] dark:text-gray-400">
								<strong className="text-[#0A3D62] dark:text-gray-100">
									{dailyFeed === null ? "—" : fmtG2(dailyFeed)}
								</strong>
								{dailyFeed !== null && (
									<>
										g{" "}
										<span>
											{tLog("dailyBreakdown", {
												biomass: Math.round(biomassG ?? 0).toLocaleString("en-US"),
												rate: feedingRatePct,
											})}
										</span>
									</>
								)}
							</span>
						</div>
						<div className="flex items-baseline justify-between gap-4">
							<span className="font-medium text-[#3D5568] dark:text-gray-400">
								{tLog("feedPerMeal")}
								{nextFeedingG === null && (
									<span className="block text-[11px] font-normal text-[#3D5568]/60 dark:text-gray-500">
										{tLog("formulaPerMeal", { feeds: feedsPerDay })}
									</span>
								)}
							</span>
							<span className="text-right text-[#3D5568] dark:text-gray-400">
								<strong className="text-sm text-[#E85A2A]">
									{nextFeedingG === null ? "—" : fmtG2(nextFeedingG)}
								</strong>
								{nextFeedingG !== null && (
									<>
										g <span>{tLog("perMealBreakdown", { feeds: feedsPerDay })}</span>
									</>
								)}
							</span>
						</div>
					</div>
				</div>

				<section
					aria-labelledby="biomass-how-calculated"
					className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-700/60 dark:bg-gray-900"
				>
					<h3
						id="biomass-how-calculated"
						className="text-sm font-black text-[#0A3D62] dark:text-[#5b9bd5]"
					>
						{tLog("howCalculatedTitle")}
					</h3>
					<ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-[#3D5568] dark:text-gray-400">
						<li>{tLog("howBiomass")}</li>
						<li>{tLog("howDailyFeed")}</li>
						<li>{tLog("howPerMeal")}</li>
					</ul>
				</section>
			</aside>

			<div className="min-w-0 space-y-4 xl:col-start-1 xl:row-start-2">
				{!online && (
					<p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
						{tLog("offlineNote")}
					</p>
				)}

				<fieldset className="rounded-2xl border border-[#0A3D62]/15 bg-[#0A3D62]/5 p-4 dark:border-white/10 dark:bg-white/5">
					<legend className="px-1 text-sm font-black text-[#0A3D62] dark:text-[#5b9bd5]">
						{tLog("confirmTitle")}
					</legend>
					{/* Say what the save will do before it does it, not only after. */}
					<p
						id="biomass-confirm-effect"
						className="mt-1 text-xs leading-relaxed text-[#3D5568] dark:text-gray-400"
					>
						{nextFeedingG !== null && dailyFeed !== null
							? tLog("confirmExplainApplied", {
									grams: fmtG2(nextFeedingG),
									daily: fmtG2(dailyFeed),
								})
							: tLog("confirmExplainPending")}
					</p>
					<div className="mt-3 flex items-start gap-3">
						<input
							id="biomass-confirm"
							type="checkbox"
							required
							checked={confirmed}
							onChange={(e) => setConfirmed(e.target.checked)}
							aria-describedby="biomass-confirm-effect"
							className="mt-0.5 h-5 w-5 shrink-0 rounded border-gray-300 accent-[var(--ofd-cta)] focus:ring-2 focus:ring-[#E85A2A] focus:ring-offset-0 dark:border-gray-600 dark:bg-gray-800"
						/>
						<label
							htmlFor="biomass-confirm"
							className="text-sm font-semibold leading-snug text-[#0A3D62] dark:text-gray-100"
						>
							{tLog("confirmCheckbox")}
						</label>
					</div>
				</fieldset>

				<div
					className={cn(
						"flex justify-end border-t border-gray-100 pt-4 dark:border-gray-700/50",
						mobileStickyActions,
					)}
				>
					<button
						type="submit"
						disabled={isPending || submitting || avgWeightG === 0 || !canWrite || !confirmed}
						className="w-full md:w-auto bg-[var(--ofd-cta)] text-white px-8 py-3.5 rounded-2xl font-black shadow-lg hover:bg-[var(--ofd-cta-hover)] hover:shadow-xl transition-all transform active:scale-95 disabled:opacity-50 disabled:pointer-events-none flex justify-center items-center gap-2"
					>
						{isPending || submitting ? (
							<Loader2 className="w-5 h-5 animate-spin" />
						) : (
							tBtn("saveSample")
						)}
					</button>
				</div>
			</div>
		</form>
	);
}
