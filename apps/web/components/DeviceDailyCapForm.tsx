"use client";

import {
	CalibrationNumberField,
	calibrationFieldGrid,
	parseCalibrationNumber,
} from "@/components/calibration/CalibrationNumberField";
import { dashboardButtonPrimary } from "@/components/dashboard/dashboard-classes";
import { useReportUnsavedChanges } from "@/components/settings/unsaved-changes";
import {
	DAILY_CAP_MIN_G,
	DEFAULT_DAILY_CAP_G,
	MAX_FEED_GRAMS_PER_DAY_PER_DEVICE,
} from "@/lib/limits";
import { cn } from "@/lib/utils";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";
import { toast } from "sonner";

type SaveAction = (
	deviceId: string,
	dailyCapG: number,
) => Promise<{ success: boolean; error?: string; dailyCapG?: number }>;

interface DeviceDailyCapFormProps {
	deviceId: string;
	/** Stored ceiling; null means the 2,000 g default applies. */
	currentCapG: number | null;
	saveAction: SaveAction;
	canWrite?: boolean;
}

const UNLIMITED_DAILY_CAP_G = 0;
const MAX_DAILY_CAP_G = MAX_FEED_GRAMS_PER_DAY_PER_DEVICE;
const DAILY_CAP_STEP_G = 50;

// Whole grams only, matching the schema, and a 50 g stepper because a ceiling
// is tuned in coarse increments rather than 1 g at a time.
const DAILY_CAP_RULES = {
	min: DAILY_CAP_MIN_G,
	max: MAX_DAILY_CAP_G,
	decimals: 0,
	step: DAILY_CAP_STEP_G,
} as const;

// The checkbox field shows 0 while unlimited; that is the value the action saves.
const UNLIMITED_DAILY_CAP_RULES = {
	...DAILY_CAP_RULES,
	min: UNLIMITED_DAILY_CAP_G,
} as const;

/**
 * The farmer- and admin-editable daily feed ceiling.
 *
 * 0 means unlimited. Finite values are whole grams from 1 to 50,000. The
 * stored value is only ever a request: the server validates it against the
 * configurable dispensing-limit envelope, so an edited or stale row cannot
 * bypass the server's bounds.
 */
export function DeviceDailyCapForm({
	deviceId,
	currentCapG,
	saveAction,
	canWrite = true,
}: DeviceDailyCapFormProps) {
	const t = useTranslations("dashboard.appSettings");
	// A stored 0 is the unlimited sentinel; the checkbox owns that state. Keep
	// the last finite entry so unchecking Unlimited restores a useful number.
	const [unlimited, setUnlimited] = useState(currentCapG === UNLIMITED_DAILY_CAP_G);
	// String, not number: a numeric state cannot be cleared while typing
	// (`Number("")` is 0, which snaps the zero straight back). Issue #307.
	const [finiteInput, setFiniteInput] = useState(() =>
		typeof currentCapG === "number" && currentCapG > 0
			? String(currentCapG)
			: String(DEFAULT_DAILY_CAP_G),
	);
	const capInput = unlimited ? String(UNLIMITED_DAILY_CAP_G) : finiteInput;
	// The last saved value, so the settings page can tell an edit from a save (#403).
	const [savedInput, setSavedInput] = useState(() =>
		currentCapG === UNLIMITED_DAILY_CAP_G
			? String(UNLIMITED_DAILY_CAP_G)
			: String(currentCapG ?? DEFAULT_DAILY_CAP_G),
	);
	useReportUnsavedChanges(`daily-cap-${deviceId}`, capInput !== savedInput);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);
	const [isPending, startTransition] = useTransition();

	const cap = parseCalibrationNumber(
		capInput,
		unlimited ? UNLIMITED_DAILY_CAP_RULES : DAILY_CAP_RULES,
	);
	// The admin pond page renders one form per device, so the id (which also
	// names the help and error nodes) has to be unique per device.
	const fieldId = `dailyCapG-${deviceId}`;
	const unlimitedId = `dailyCapUnlimited-${deviceId}`;

	const handleSave = () => {
		if (!canWrite || cap.status !== "valid") return;
		const nextCapG = cap.value;
		const nextInput = capInput;
		setError(null);
		setSaved(false);
		startTransition(async () => {
			const result = await saveAction(deviceId, nextCapG);
			if (result.success) {
				setSavedInput(nextInput);
				setSaved(true);
				toast.success(t("dailyCeilingSaved"));
			} else {
				const message = result.error ?? t("dailyCeilingError");
				setError(message);
				toast.error(message);
			}
		});
	};

	return (
		<div className="space-y-4" data-help="device-daily-ceiling">
			<div className={calibrationFieldGrid}>
				<CalibrationNumberField
					id={fieldId}
					label={t("dailyCeilingLabel")}
					unit="g/day"
					value={capInput}
					onValueChange={setFiniteInput}
					disabled={!canWrite || isPending || unlimited}
					help={t("dailyCeilingHint")}
					{...(unlimited ? UNLIMITED_DAILY_CAP_RULES : DAILY_CAP_RULES)}
				/>
			</div>

			<label
				htmlFor={unlimitedId}
				className="flex min-h-11 items-center gap-2.5 text-sm font-bold text-[#0A3D62] dark:text-gray-100"
			>
				<input
					id={unlimitedId}
					type="checkbox"
					checked={unlimited}
					onChange={(event) => {
						setUnlimited(event.target.checked);
						setSaved(false);
					}}
					disabled={!canWrite || isPending}
					className="h-4 w-4 shrink-0 rounded border-gray-300 accent-[#0A3D62] focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-600 dark:focus-visible:outline-[#8fc0ea]"
				/>
				<span>{t("dailyCeilingUnlimited")}</span>
			</label>

			{error && (
				<p role="alert" className="text-sm font-bold text-[#C42B3A] dark:text-red-300">
					{error}
				</p>
			)}
			{saved && (
				<output className="block text-sm font-bold text-[#1E7B34] dark:text-green-300">
					{t("dailyCeilingSaved")}
				</output>
			)}

			<button
				type="button"
				onClick={handleSave}
				disabled={!canWrite || isPending || cap.status !== "valid"}
				className={cn(dashboardButtonPrimary, "w-full sm:w-auto")}
			>
				{isPending ? t("saving") : t("dailyCeilingSave")}
			</button>
		</div>
	);
}
