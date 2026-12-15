"use client";

import {
	CalibrationNumberField,
	type CalibrationNumberParse,
	type CalibrationNumberRules,
	calibrationFieldGrid,
	parseCalibrationNumber,
} from "@/components/calibration/CalibrationNumberField";
import {
	dashboardButtonPrimary,
	dashboardButtonSecondary,
} from "@/components/dashboard/dashboard-classes";
import { useReportUnsavedChanges } from "@/components/settings/unsaved-changes";
import { cn } from "@/lib/utils";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";
import { toast } from "sonner";

/**
 * Per-device dispensing limits (#1049).
 *
 * Every field is optional: blank means "use the platform/firmware default" and
 * is sent as `null`. `maxDispensesPerHour` also accepts `0` for unlimited.
 * The relay-time field is shown in seconds and converted back to milliseconds
 * for the action, because operators think in seconds while the device stores
 * milliseconds.
 */

export interface DispensingLimitsInitial {
	maxDispensesPerHour: number | null;
	minDispenseGapS: number | null;
	maxDispenseMs: number | null;
	motorMinPulseMs: number | null;
}

export type DispensingLimitsInitialValues = DispensingLimitsInitial;
export type DispensingLimitsInput = DispensingLimitsInitial;

export type DispensingLimitsSaveAction = (
	deviceId: string,
	input: DispensingLimitsInput,
) => Promise<{ success: boolean; error?: string }>;

export interface DispensingLimitsFormProps {
	deviceId: string;
	initial: DispensingLimitsInitial;
	saveAction: DispensingLimitsSaveAction;
	canWrite?: boolean;
}

/** Firmware defaults shown when a field is blank (null). */
export const DISPENSING_LIMIT_DEFAULTS = {
	maxDispensesPerHour: 6,
	minDispenseGapS: 10,
	maxDispenseMs: 300_000,
	motorMinPulseMs: 250,
} as const;

type InputField =
	| "maxDispensesPerHour"
	| "minDispenseGapS"
	| "maxDispenseSeconds"
	| "motorMinPulseMs";

type LimitInputs = Record<InputField, string>;

const LIMIT_RULES = {
	maxDispensesPerHour: { min: 0, max: 3600, decimals: 0, step: 1 },
	minDispenseGapS: { min: 1, max: 3600, decimals: 0, step: 1 },
	maxDispenseSeconds: { min: 5, max: 3600, decimals: 0, step: 1 },
	motorMinPulseMs: { min: 50, max: 2000, decimals: 0, step: 1 },
} as const satisfies Record<InputField, CalibrationNumberRules>;

const EMPTY_INPUTS: LimitInputs = {
	maxDispensesPerHour: "",
	minDispenseGapS: "",
	maxDispenseSeconds: "",
	motorMinPulseMs: "",
};

const NULL_LIMITS: DispensingLimitsInput = {
	maxDispensesPerHour: null,
	minDispenseGapS: null,
	maxDispenseMs: null,
	motorMinPulseMs: null,
};

function initialInputs(initial: DispensingLimitsInitial): LimitInputs {
	return {
		maxDispensesPerHour:
			initial.maxDispensesPerHour === null ? "" : String(initial.maxDispensesPerHour),
		minDispenseGapS: initial.minDispenseGapS === null ? "" : String(initial.minDispenseGapS),
		maxDispenseSeconds: initial.maxDispenseMs === null ? "" : String(initial.maxDispenseMs / 1000),
		motorMinPulseMs: initial.motorMinPulseMs === null ? "" : String(initial.motorMinPulseMs),
	};
}

function snapshot(inputs: LimitInputs): string {
	return [
		inputs.maxDispensesPerHour,
		inputs.minDispenseGapS,
		inputs.maxDispenseSeconds,
		inputs.motorMinPulseMs,
	].join("|");
}

function valueOrNull(parsed: CalibrationNumberParse): number | null {
	return parsed.status === "valid" ? parsed.value : null;
}

export function DispensingLimitsForm({
	deviceId,
	initial,
	saveAction,
	canWrite = true,
}: DispensingLimitsFormProps) {
	const t = useTranslations("dashboard.appSettings");
	const [inputs, setInputs] = useState<LimitInputs>(() => initialInputs(initial));
	const [savedSnapshot, setSavedSnapshot] = useState(() => snapshot(initialInputs(initial)));
	useReportUnsavedChanges(`dispensing-limits-${deviceId}`, snapshot(inputs) !== savedSnapshot);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);
	const [isPending, startTransition] = useTransition();

	const parsedLimits = {
		maxDispensesPerHour: parseCalibrationNumber(
			inputs.maxDispensesPerHour,
			LIMIT_RULES.maxDispensesPerHour,
		),
		minDispenseGapS: parseCalibrationNumber(inputs.minDispenseGapS, LIMIT_RULES.minDispenseGapS),
		maxDispenseSeconds: parseCalibrationNumber(
			inputs.maxDispenseSeconds,
			LIMIT_RULES.maxDispenseSeconds,
		),
		motorMinPulseMs: parseCalibrationNumber(inputs.motorMinPulseMs, LIMIT_RULES.motorMinPulseMs),
	};
	const allValid =
		parsedLimits.maxDispensesPerHour.status !== "invalid" &&
		parsedLimits.minDispenseGapS.status !== "invalid" &&
		parsedLimits.maxDispenseSeconds.status !== "invalid" &&
		parsedLimits.motorMinPulseMs.status !== "invalid";

	const formatPerHour = (value: number) =>
		value === 0 ? t("dispensingLimitsUnlimited") : t("dispensingLimitsPerHourValue", { value });

	const fieldHelp = (
		hint: string,
		parsed: CalibrationNumberParse,
		format: (value: number) => string,
		defaultText: string,
	) => {
		if (parsed.status === "empty") {
			return `${hint} ${t("dispensingLimitsUsingDefault", { value: defaultText })}`;
		}
		if (parsed.status === "valid") {
			return `${hint} ${t("dispensingLimitsUsingValue", { value: format(parsed.value) })}`;
		}
		return hint;
	};

	const submit = (nextInput: DispensingLimitsInput, nextInputs: LimitInputs) => {
		setError(null);
		setSaved(false);
		startTransition(async () => {
			const result = await saveAction(deviceId, nextInput);
			if (!result.success) {
				const message = result.error ?? t("dispensingLimitsError");
				setError(message);
				toast.error(message);
				return;
			}
			setInputs(nextInputs);
			setSavedSnapshot(snapshot(nextInputs));
			setSaved(true);
			toast.success(t("dispensingLimitsSaved"));
		});
	};

	const handleSave = () => {
		if (!canWrite || isPending || !allValid) return;
		const maxDispenseSeconds = valueOrNull(parsedLimits.maxDispenseSeconds);
		const nextInput: DispensingLimitsInput = {
			maxDispensesPerHour: valueOrNull(parsedLimits.maxDispensesPerHour),
			minDispenseGapS: valueOrNull(parsedLimits.minDispenseGapS),
			maxDispenseMs: maxDispenseSeconds === null ? null : maxDispenseSeconds * 1000,
			motorMinPulseMs: valueOrNull(parsedLimits.motorMinPulseMs),
		};
		submit(nextInput, inputs);
	};

	const handleReset = () => {
		if (!canWrite || isPending) return;
		submit(NULL_LIMITS, EMPTY_INPUTS);
	};

	const fieldIds = {
		maxDispensesPerHour: `dispensingLimits-maxDispensesPerHour-${deviceId}`,
		minDispenseGapS: `dispensingLimits-minDispenseGapS-${deviceId}`,
		maxDispenseSeconds: `dispensingLimits-maxDispenseSeconds-${deviceId}`,
		motorMinPulseMs: `dispensingLimits-motorMinPulseMs-${deviceId}`,
	};

	return (
		<div className="space-y-4" data-help="dispensing-limits">
			<div className={calibrationFieldGrid}>
				<CalibrationNumberField
					id={fieldIds.maxDispensesPerHour}
					label={t("dispensingLimitsMaxPerHourLabel")}
					unit="/h"
					value={inputs.maxDispensesPerHour}
					onValueChange={(next) =>
						setInputs((current) => ({ ...current, maxDispensesPerHour: next }))
					}
					disabled={!canWrite || isPending}
					help={fieldHelp(
						t("dispensingLimitsMaxPerHourHint"),
						parsedLimits.maxDispensesPerHour,
						formatPerHour,
						t("dispensingLimitsPerHourValue", {
							value: DISPENSING_LIMIT_DEFAULTS.maxDispensesPerHour,
						}),
					)}
					{...LIMIT_RULES.maxDispensesPerHour}
				/>

				<CalibrationNumberField
					id={fieldIds.minDispenseGapS}
					label={t("dispensingLimitsMinGapLabel")}
					unit="s"
					value={inputs.minDispenseGapS}
					onValueChange={(next) => setInputs((current) => ({ ...current, minDispenseGapS: next }))}
					disabled={!canWrite || isPending}
					help={fieldHelp(
						t("dispensingLimitsMinGapHint"),
						parsedLimits.minDispenseGapS,
						(value) => t("dispensingLimitsSecondsValue", { value }),
						t("dispensingLimitsSecondsValue", {
							value: DISPENSING_LIMIT_DEFAULTS.minDispenseGapS,
						}),
					)}
					{...LIMIT_RULES.minDispenseGapS}
				/>

				<CalibrationNumberField
					id={fieldIds.maxDispenseSeconds}
					label={t("dispensingLimitsMaxRelayLabel")}
					unit="s"
					value={inputs.maxDispenseSeconds}
					onValueChange={(next) =>
						setInputs((current) => ({ ...current, maxDispenseSeconds: next }))
					}
					disabled={!canWrite || isPending}
					help={fieldHelp(
						t("dispensingLimitsMaxRelayHint"),
						parsedLimits.maxDispenseSeconds,
						(value) => t("dispensingLimitsSecondsValue", { value }),
						t("dispensingLimitsSecondsValue", {
							value: DISPENSING_LIMIT_DEFAULTS.maxDispenseMs / 1000,
						}),
					)}
					{...LIMIT_RULES.maxDispenseSeconds}
				/>

				<CalibrationNumberField
					id={fieldIds.motorMinPulseMs}
					label={t("dispensingLimitsMotorPulseLabel")}
					unit="ms"
					value={inputs.motorMinPulseMs}
					onValueChange={(next) => setInputs((current) => ({ ...current, motorMinPulseMs: next }))}
					disabled={!canWrite || isPending}
					help={fieldHelp(
						t("dispensingLimitsMotorPulseHint"),
						parsedLimits.motorMinPulseMs,
						(value) => t("dispensingLimitsMillisecondsValue", { value }),
						t("dispensingLimitsMillisecondsValue", {
							value: DISPENSING_LIMIT_DEFAULTS.motorMinPulseMs,
						}),
					)}
					{...LIMIT_RULES.motorMinPulseMs}
				/>
			</div>

			{error && (
				<p role="alert" className="text-sm font-bold text-[#C42B3A] dark:text-red-300">
					{error}
				</p>
			)}
			{saved && (
				<output className="block text-sm font-bold text-[#1E7B34] dark:text-green-300">
					{t("dispensingLimitsSaved")}
				</output>
			)}

			<div className="flex flex-col gap-2 sm:flex-row sm:items-center">
				<button
					type="button"
					onClick={handleSave}
					disabled={!canWrite || isPending || !allValid}
					aria-busy={isPending}
					className={cn(dashboardButtonPrimary, "w-full sm:w-auto")}
				>
					{isPending ? t("saving") : t("dispensingLimitsSave")}
				</button>
				<button
					type="button"
					onClick={handleReset}
					disabled={!canWrite || isPending}
					className={cn(dashboardButtonSecondary, "w-full sm:w-auto")}
				>
					{t("dispensingLimitsReset")}
				</button>
			</div>
		</div>
	);
}
