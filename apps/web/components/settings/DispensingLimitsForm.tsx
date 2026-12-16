"use client";

import {
	calibrationFieldGrid,
	parseCalibrationNumber,
} from "@/components/calibration/CalibrationNumberField";
import {
	dashboardButtonPrimary,
	dashboardButtonSecondary,
	dashboardField,
	dashboardHint,
	dashboardLabel,
} from "@/components/dashboard/dashboard-classes";
import { useReportUnsavedChanges } from "@/components/settings/unsaved-changes";
import { cn } from "@/lib/utils";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";
import { toast } from "sonner";

/**
 * Per-device dispensing limits (#1049 / #1065).
 *
 * Every field is optional: blank means unlimited and is submitted as `0`.
 * Positive values still stay inside the safe finite envelope. The form is
 * deliberately plain (no steppers or range copy) for the faculty demo; the
 * server validates the submitted values.
 */

export interface DispensingLimitsInitial {
	maxDispensesPerHour: number | null;
	minDispenseGapS: number | null;
	maxDispenseMs: number | null;
	motorMinPulseMs: number | null;
}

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

type InputField =
	| "maxDispensesPerHour"
	| "minDispenseGapS"
	| "maxDispenseSeconds"
	| "motorMinPulseMs";

type LimitInputs = Record<InputField, string>;

interface LimitRule {
	/** Smallest positive value accepted; 0 is always the unlimited sentinel. */
	min: number;
	max: number;
}

const LIMIT_RULES: Record<InputField, LimitRule> = {
	maxDispensesPerHour: { min: 1, max: 60 },
	minDispenseGapS: { min: 1, max: 3600 },
	maxDispenseSeconds: { min: 5, max: 3600 },
	motorMinPulseMs: { min: 50, max: 2000 },
};

type LimitParse = { status: "empty" } | { status: "valid"; value: number } | { status: "invalid" };

const EMPTY_INPUTS: LimitInputs = {
	maxDispensesPerHour: "",
	minDispenseGapS: "",
	maxDispenseSeconds: "",
	motorMinPulseMs: "",
};

const UNLIMITED_LIMITS: DispensingLimitsInput = {
	maxDispensesPerHour: 0,
	minDispenseGapS: 0,
	maxDispenseMs: 0,
	motorMinPulseMs: 0,
};

function parseLimit(raw: string, rule: LimitRule): LimitParse {
	const text = raw.trim();
	if (text === "") return { status: "empty" };
	const parsed = parseCalibrationNumber(text, { min: 0, max: rule.max, decimals: 0 });
	if (parsed.status !== "valid") return { status: "invalid" };
	if (parsed.value !== 0 && parsed.value < rule.min) return { status: "invalid" };
	return { status: "valid", value: parsed.value };
}

function initialInputs(initial: DispensingLimitsInitial): LimitInputs {
	const show = (value: number | null, divisor = 1) =>
		value === null || value === 0 ? "" : String(value / divisor);
	return {
		maxDispensesPerHour: show(initial.maxDispensesPerHour),
		minDispenseGapS: show(initial.minDispenseGapS),
		maxDispenseSeconds: show(initial.maxDispenseMs, 1000),
		motorMinPulseMs: show(initial.motorMinPulseMs),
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

function valueOrZero(parsed: LimitParse): number {
	return parsed.status === "valid" ? parsed.value : 0;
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
		maxDispensesPerHour: parseLimit(inputs.maxDispensesPerHour, LIMIT_RULES.maxDispensesPerHour),
		minDispenseGapS: parseLimit(inputs.minDispenseGapS, LIMIT_RULES.minDispenseGapS),
		maxDispenseSeconds: parseLimit(inputs.maxDispenseSeconds, LIMIT_RULES.maxDispenseSeconds),
		motorMinPulseMs: parseLimit(inputs.motorMinPulseMs, LIMIT_RULES.motorMinPulseMs),
	};
	const allValid = Object.values(parsedLimits).every((parsed) => parsed.status !== "invalid");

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
		const nextInput: DispensingLimitsInput = {
			maxDispensesPerHour: valueOrZero(parsedLimits.maxDispensesPerHour),
			minDispenseGapS: valueOrZero(parsedLimits.minDispenseGapS),
			maxDispenseMs: valueOrZero(parsedLimits.maxDispenseSeconds) * 1000,
			motorMinPulseMs: valueOrZero(parsedLimits.motorMinPulseMs),
		};
		submit(nextInput, inputs);
	};

	const handleReset = () => {
		if (!canWrite || isPending) return;
		submit(UNLIMITED_LIMITS, EMPTY_INPUTS);
	};

	const fieldIds = {
		maxDispensesPerHour: `dispensingLimits-maxDispensesPerHour-${deviceId}`,
		minDispenseGapS: `dispensingLimits-minDispenseGapS-${deviceId}`,
		maxDispenseSeconds: `dispensingLimits-maxDispenseSeconds-${deviceId}`,
		motorMinPulseMs: `dispensingLimits-motorMinPulseMs-${deviceId}`,
	};

	const field = (options: {
		id: keyof typeof fieldIds;
		label: string;
		unit: string;
		help: string;
		formKey: InputField;
		parsed: LimitParse;
	}) => {
		const id = fieldIds[options.id];
		const invalid = options.parsed.status === "invalid";
		const helpId = `${id}-help`;
		const errorId = `${id}-error`;
		const describedBy = invalid ? `${helpId} ${errorId}` : helpId;
		return (
			<div className="min-w-0">
				<label htmlFor={id} className={dashboardLabel}>
					{options.label}
				</label>
				<div className="relative min-w-0">
					<input
						id={id}
						type="number"
						min={0}
						step={1}
						inputMode="numeric"
						value={inputs[options.formKey]}
						onChange={(event) =>
							setInputs((current) => ({
								...current,
								[options.formKey]: event.target.value,
							}))
						}
						disabled={!canWrite || isPending}
						aria-invalid={invalid ? true : undefined}
						aria-describedby={describedBy}
						className={cn(
							dashboardField,
							"pr-14 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none",
							invalid && "border-[#C42B3A] focus-visible:ring-[#C42B3A] dark:border-red-400",
						)}
					/>
					<span
						aria-hidden="true"
						className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-[11px] font-bold uppercase tracking-wide text-[#3D5568] dark:text-gray-400"
					>
						{options.unit}
					</span>
				</div>
				<p id={helpId} className={dashboardHint}>
					{options.help}
				</p>
				{invalid && (
					<p
						id={errorId}
						role="alert"
						className="mt-1 text-xs font-medium text-[#C42B3A] dark:text-red-300"
					>
						{t("dispensingLimitsInvalid")}
					</p>
				)}
			</div>
		);
	};

	return (
		<div className="space-y-4" data-help="dispensing-limits">
			<div className={calibrationFieldGrid}>
				{field({
					id: "maxDispensesPerHour",
					label: t("dispensingLimitsMaxPerHourLabel"),
					unit: "/h",
					help: t("dispensingLimitsMaxPerHourHint"),
					formKey: "maxDispensesPerHour",
					parsed: parsedLimits.maxDispensesPerHour,
				})}
				{field({
					id: "minDispenseGapS",
					label: t("dispensingLimitsMinGapLabel"),
					unit: "s",
					help: t("dispensingLimitsMinGapHint"),
					formKey: "minDispenseGapS",
					parsed: parsedLimits.minDispenseGapS,
				})}
				{field({
					id: "maxDispenseSeconds",
					label: t("dispensingLimitsMaxRelayLabel"),
					unit: "s",
					help: t("dispensingLimitsMaxRelayHint"),
					formKey: "maxDispenseSeconds",
					parsed: parsedLimits.maxDispenseSeconds,
				})}
				{field({
					id: "motorMinPulseMs",
					label: t("dispensingLimitsMotorPulseLabel"),
					unit: "ms",
					help: t("dispensingLimitsMotorPulseHint"),
					formKey: "motorMinPulseMs",
					parsed: parsedLimits.motorMinPulseMs,
				})}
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
