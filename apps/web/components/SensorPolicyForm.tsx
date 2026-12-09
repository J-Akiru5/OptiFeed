"use client";

import { dashboardButtonPrimary } from "@/components/dashboard/dashboard-classes";
import { useReportUnsavedChanges } from "@/components/settings/unsaved-changes";
import type { DeviceSensorPolicy } from "@/lib/settings/sensor-policy";
import { cn } from "@/lib/utils";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

type SaveAction = (
	deviceId: string,
	policy: DeviceSensorPolicy,
) => Promise<{
	success: boolean;
	error?: string;
	waterTempExpected?: boolean;
	hopperExpected?: boolean;
}>;

interface SensorPolicyFormProps {
	deviceId: string;
	/** What the device row currently holds; the poll sends this pair. */
	initial: DeviceSensorPolicy;
	saveAction: SaveAction;
	canWrite?: boolean;
}

interface SensorToggleProps {
	id: string;
	label: string;
	hint: string;
	unpluggedHint: string;
	checked: boolean;
	disabled: boolean;
	onChange: (checked: boolean) => void;
}

function SensorToggle({
	id,
	label,
	hint,
	unpluggedHint,
	checked,
	disabled,
	onChange,
}: SensorToggleProps) {
	const hintId = `${id}-hint`;
	return (
		<div className="rounded-xl border border-[#0A3D62]/10 bg-[#F4F7F6] p-4 dark:border-gray-700 dark:bg-gray-800/60">
			<div className="flex items-start justify-between gap-4">
				<label htmlFor={id} className="text-sm font-bold text-[#0A3D62] dark:text-gray-100">
					{label}
				</label>
				<input
					id={id}
					type="checkbox"
					role="switch"
					aria-checked={checked}
					checked={checked}
					disabled={disabled}
					aria-describedby={hintId}
					onChange={(event) => onChange(event.target.checked)}
					className="mt-0.5 h-5 w-5 shrink-0 accent-[#1E7B34] disabled:opacity-50"
				/>
			</div>
			<p
				id={hintId}
				className={cn(
					"mt-1 text-xs font-medium",
					checked ? "text-[#3D5568] dark:text-gray-400" : "text-amber-800 dark:text-amber-300",
				)}
			>
				{checked ? hint : unpluggedHint}
			</p>
		</div>
	);
}

/**
 * Expected-sensor policy: a missing probe/sensor is a FAULT unless this unit's
 * installation deliberately runs without it.
 *
 * Both flags are one save, because they answer the same question about one
 * device. The device reports the applied pair in its next heartbeat's `diag`
 * (`water_temp_expected` / `hopper_expected`); this form only writes the device
 * row and its audit row.
 */
export function SensorPolicyForm({
	deviceId,
	initial,
	saveAction,
	canWrite = true,
}: SensorPolicyFormProps) {
	const t = useTranslations("dashboard.appSettings");
	const router = useRouter();
	const [policy, setPolicy] = useState<DeviceSensorPolicy>(initial);
	// The last accepted pair, so the page can tell an edit from a save (#403).
	const [savedPolicy, setSavedPolicy] = useState<DeviceSensorPolicy>(initial);
	const isDirty =
		policy.waterTempExpected !== savedPolicy.waterTempExpected ||
		policy.hopperExpected !== savedPolicy.hopperExpected;
	useReportUnsavedChanges(`sensor-policy-${deviceId}`, isDirty);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);
	const [isPending, startTransition] = useTransition();

	const handleSave = () => {
		if (!canWrite || !isDirty) return;
		setError(null);
		setSaved(false);
		startTransition(async () => {
			const result = await saveAction(deviceId, policy);
			if (!result.success) {
				const message = result.error ?? t("sensorPolicyError");
				setError(message);
				toast.error(message);
				return;
			}

			// The server's stored pair is authoritative, so the switches show what
			// was written rather than only what was clicked.
			const stored: DeviceSensorPolicy = {
				waterTempExpected: result.waterTempExpected ?? policy.waterTempExpected,
				hopperExpected: result.hopperExpected ?? policy.hopperExpected,
			};
			setPolicy(stored);
			setSavedPolicy(stored);
			setSaved(true);
			toast.success(t("sensorPolicySaved"));
			router.refresh();
		});
	};

	return (
		<div className="space-y-4">
			<div className="space-y-3">
				<SensorToggle
					id={`waterTempExpected-${deviceId}`}
					label={t("sensorPolicyWaterTemp")}
					hint={t("sensorPolicyWaterTempHint")}
					unpluggedHint={t("sensorPolicyUnplugged")}
					checked={policy.waterTempExpected}
					disabled={!canWrite || isPending}
					onChange={(checked) =>
						setPolicy((current) => ({ ...current, waterTempExpected: checked }))
					}
				/>
				<SensorToggle
					id={`hopperExpected-${deviceId}`}
					label={t("sensorPolicyHopper")}
					hint={t("sensorPolicyHopperHint")}
					unpluggedHint={t("sensorPolicyUnplugged")}
					checked={policy.hopperExpected}
					disabled={!canWrite || isPending}
					onChange={(checked) => setPolicy((current) => ({ ...current, hopperExpected: checked }))}
				/>
			</div>

			{isDirty && (
				<p className="text-xs font-medium text-amber-700 dark:text-amber-400">
					{t("sensorPolicyUnsaved")}
				</p>
			)}

			{error && (
				<p role="alert" className="text-sm font-bold text-[#C42B3A] dark:text-red-300">
					{error}
				</p>
			)}
			{saved && (
				<output className="block text-sm font-bold text-[#1E7B34] dark:text-green-300">
					{t("sensorPolicySaved")}
				</output>
			)}

			<button
				type="button"
				onClick={handleSave}
				disabled={!canWrite || isPending || !isDirty}
				className={cn(dashboardButtonPrimary, "w-full sm:w-auto")}
			>
				{isPending ? t("saving") : t("sensorPolicySave")}
			</button>
		</div>
	);
}
