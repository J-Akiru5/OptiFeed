"use client";

import { requestSupervisedFeed } from "@/lib/actions/device-safety";
import { useModalDialog } from "@/lib/a11y/use-modal-dialog";
import {
	SUPERVISED_FEED_GRAMS_MAX,
	SUPERVISED_FEED_GRAMS_MIN,
	SUPERVISED_FEED_REASON_MIN,
} from "@/lib/limits";
import { cn } from "@/lib/utils";
import { AlertTriangle, ShieldAlert, Utensils } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState, useTransition } from "react";
import { toast } from "sonner";

interface DeviceSupervisedFeedProps {
	deviceId: string;
	/** The reset reason(s) that tripped the latch, e.g. "panic" or "brownout". */
	tripReason: string;
	/** `diag.safe_mode_remaining_s` when the unit reports it; null on old firmware. */
	remainingS: number | null;
	/** Firmware default for `safe_mode_button_feed_g` (the safe-mode button dose). */
	defaultGrams: number;
	canWrite?: boolean;
}

/**
 * "Feed now (supervised)" (firmware 1.12.0).
 *
 * Rendered only while the server recovery plan says SAFE_MODE and the caller
 * holds `control_feeder`. It queues exactly one capped dose and explicitly does
 * not clear the latch: the unit stays in safe mode, schedules stay blocked, and
 * the operator is told so before confirming. The reason is required and is
 * stored in the audit row next to the feed request id.
 */
export function DeviceSupervisedFeed({
	deviceId,
	tripReason,
	remainingS,
	defaultGrams,
	canWrite = true,
}: DeviceSupervisedFeedProps) {
	const t = useTranslations("dashboard.appSettings.recovery");
	const [open, setOpen] = useState(false);
	const [gramsInput, setGramsInput] = useState(() =>
		String(Math.min(Math.max(defaultGrams, SUPERVISED_FEED_GRAMS_MIN), SUPERVISED_FEED_GRAMS_MAX)),
	);
	const [reason, setReason] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [queued, setQueued] = useState<string | null>(null);
	const [isPending, startTransition] = useTransition();
	const titleId = useId();
	const gramsId = useId();
	const reasonId = useId();
	const panelRef = useModalDialog<HTMLDivElement>(open, () => setOpen(false));

	if (!canWrite) return null;

	const grams = Number(gramsInput);
	const gramsValid = Number.isFinite(grams) && grams > 0;
	const effectiveGrams = Math.min(
		Math.max(Number.isFinite(grams) ? grams : SUPERVISED_FEED_GRAMS_MIN, SUPERVISED_FEED_GRAMS_MIN),
		SUPERVISED_FEED_GRAMS_MAX,
	);
	const reasonValid = reason.trim().length >= SUPERVISED_FEED_REASON_MIN;
	const remainingLabel =
		remainingS === null
			? t("supervisedRemainingUnknown")
			: remainingS >= 60
				? t("supervisedRemainingMinutes", { minutes: Math.ceil(remainingS / 60) })
				: t("supervisedRemainingSeconds", { seconds: Math.max(0, remainingS) });

	function openDialog() {
		setError(null);
		setQueued(null);
		setGramsInput(
			String(
				Math.min(Math.max(defaultGrams, SUPERVISED_FEED_GRAMS_MIN), SUPERVISED_FEED_GRAMS_MAX),
			),
		);
		setReason("");
		setOpen(true);
	}

	function submit() {
		if (!gramsValid || !reasonValid || isPending) return;
		setError(null);
		startTransition(async () => {
			const result = await requestSupervisedFeed(deviceId, effectiveGrams, reason.trim());
			if (result.success) {
				setOpen(false);
				setQueued(
					t("supervisedQueued", {
						grams: result.grams ?? effectiveGrams,
					}),
				);
				toast.success(t("supervisedQueued", { grams: result.grams ?? effectiveGrams }));
				return;
			}
			const message = result.error ?? t("supervisedError");
			setError(message);
			toast.error(message);
		});
	}

	return (
		<section
			className="rounded-2xl border border-red-200 bg-red-50 p-5 shadow-sm dark:border-red-900/50 dark:bg-red-950/30"
			aria-labelledby="device-supervised-feed-title"
			data-testid="device-supervised-feed"
		>
			<header className="flex flex-wrap items-start justify-between gap-3">
				<div>
					<h2
						id="device-supervised-feed-title"
						className="flex items-center gap-2 text-sm font-black text-red-800 dark:text-red-300"
					>
						<ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
						{t("supervisedTitle")}
					</h2>
					<p className="mt-1 text-xs font-medium text-red-800 dark:text-red-300">
						{t("supervisedDesc")}
					</p>
				</div>
			</header>

			<dl className="mt-4 grid gap-3 sm:grid-cols-2">
				<div className="rounded-xl bg-white/70 p-3 dark:bg-black/20">
					<dt className="text-[10px] font-bold uppercase tracking-wide text-red-800 dark:text-red-300">
						{t("supervisedTripLabel")}
					</dt>
					<dd className="mt-1 text-xs font-bold text-red-900 dark:text-red-200">{tripReason}</dd>
				</div>
				<div className="rounded-xl bg-white/70 p-3 dark:bg-black/20">
					<dt className="text-[10px] font-bold uppercase tracking-wide text-red-800 dark:text-red-300">
						{t("supervisedRemainingLabel")}
					</dt>
					<dd className="mt-1 text-xs font-bold text-red-900 dark:text-red-200">
						{remainingLabel}
					</dd>
				</div>
			</dl>

			<p className="mt-4 flex items-start gap-2 rounded-xl border border-red-300 bg-white/70 px-4 py-3 text-xs font-bold text-red-900 dark:border-red-900/60 dark:bg-black/20 dark:text-red-200">
				<AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
				<span>{t("supervisedWarning")}</span>
			</p>

			{queued ? (
				<output className="mt-3 block text-xs font-bold text-[#1E7B34] dark:text-green-300">
					{queued}
				</output>
			) : null}

			<button
				type="button"
				onClick={openDialog}
				className="mt-4 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-[#C42B3A] px-4 text-sm font-black text-white transition hover:bg-[#A8222F] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C42B3A] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-gray-300 disabled:text-gray-600 dark:focus-visible:ring-offset-[#111A2C] dark:disabled:bg-gray-700 dark:disabled:text-gray-300 sm:w-auto"
				data-help="device-supervised-feed"
			>
				<Utensils className="size-4" aria-hidden="true" />
				{t("supervisedOpen")}
			</button>

			{open ? (
				<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
					<div
						role="dialog"
						aria-modal="true"
						aria-labelledby={titleId}
						tabIndex={-1}
						ref={panelRef}
						className="max-h-[90vh] w-full max-w-lg space-y-5 overflow-y-auto rounded-[32px] border border-gray-200 bg-white p-6 shadow-2xl outline-none dark:border-[#24304A] dark:bg-[#111A2C]"
					>
						<div>
							<h3
								id={titleId}
								className="text-xl font-black uppercase tracking-tight text-[#C42B3A] dark:text-red-300"
							>
								{t("supervisedDialogTitle")}
							</h3>
							<p className="mt-1 text-sm leading-relaxed text-[#3D5568] dark:text-gray-300">
								{t("supervisedDialogDesc")}
							</p>
						</div>

						<div className="space-y-2 rounded-xl border border-red-200 bg-red-50 p-4 dark:border-red-900/50 dark:bg-red-950/30">
							<p className="flex items-start gap-2 text-xs font-bold text-red-800 dark:text-red-200">
								<AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
								<span>{t("supervisedStaysLatched")}</span>
							</p>
							<p className="text-xs font-medium text-red-800 dark:text-red-200">
								{t("supervisedSchedulesBlocked")}
							</p>
							<p className="text-xs font-medium text-red-800 dark:text-red-200">
								{t("supervisedSingleDose")}
							</p>
						</div>

						<div className="space-y-2">
							<label
								htmlFor={gramsId}
								className="block text-xs font-bold text-[#0A3D62] dark:text-gray-200"
							>
								{t("supervisedGramsLabel")}
							</label>
							<input
								id={gramsId}
								type="number"
								inputMode="decimal"
								min={SUPERVISED_FEED_GRAMS_MIN}
								max={SUPERVISED_FEED_GRAMS_MAX}
								step="1"
								value={gramsInput}
								onChange={(event) => setGramsInput(event.target.value)}
								disabled={isPending}
								aria-describedby={`${gramsId}-hint`}
								className="min-h-11 w-full rounded-xl border border-gray-300 bg-white px-3 text-sm font-bold text-[#0A3D62] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E85A2A] dark:border-gray-700 dark:bg-[#0B1220] dark:text-gray-100"
							/>
							<p
								id={`${gramsId}-hint`}
								className="text-[11px] font-medium text-[#3D5568] dark:text-gray-400"
							>
								{t("supervisedGramsHint", { max: SUPERVISED_FEED_GRAMS_MAX })}
							</p>
						</div>

						<div className="space-y-2">
							<label
								htmlFor={reasonId}
								className="block text-xs font-bold text-[#0A3D62] dark:text-gray-200"
							>
								{t("supervisedReasonLabel")}
							</label>
							<textarea
								id={reasonId}
								rows={3}
								value={reason}
								onChange={(event) => setReason(event.target.value)}
								disabled={isPending}
								required
								minLength={SUPERVISED_FEED_REASON_MIN}
								aria-describedby={`${reasonId}-hint`}
								className="w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-[#0A3D62] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E85A2A] dark:border-gray-700 dark:bg-[#0B1220] dark:text-gray-100"
							/>
							<p
								id={`${reasonId}-hint`}
								className="text-[11px] font-medium text-[#3D5568] dark:text-gray-400"
							>
								{t("supervisedReasonHint", { min: SUPERVISED_FEED_REASON_MIN })}
							</p>
							{!reasonValid && reason.length > 0 ? (
								<p role="alert" className="text-[11px] font-bold text-[#C42B3A] dark:text-red-300">
									{t("supervisedReasonTooShort", { min: SUPERVISED_FEED_REASON_MIN })}
								</p>
							) : null}
						</div>

						{error ? (
							<p role="alert" className="text-sm font-bold text-[#C42B3A] dark:text-red-300">
								{error}
							</p>
						) : null}

						<div className="flex flex-col-reverse gap-3 sm:flex-row">
							<button
								type="button"
								onClick={() => setOpen(false)}
								disabled={isPending}
								className="min-h-11 flex-1 rounded-xl bg-[#F4F7F6] px-4 text-sm font-bold text-[#3D5568] transition hover:bg-gray-100 disabled:cursor-not-allowed dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
							>
								{t("supervisedCancel")}
							</button>
							<button
								type="button"
								onClick={submit}
								disabled={!gramsValid || !reasonValid || isPending}
								className={cn(
									"min-h-11 flex-1 rounded-xl bg-[#C42B3A] px-4 text-sm font-black text-white transition hover:bg-[#A8222F]",
									"disabled:cursor-not-allowed disabled:bg-gray-300 disabled:text-gray-600 dark:disabled:bg-gray-700 dark:disabled:text-gray-300",
								)}
							>
								{isPending ? t("supervisedSubmitting") : t("supervisedConfirm")}
							</button>
						</div>
					</div>
				</div>
			) : null}
		</section>
	);
}
