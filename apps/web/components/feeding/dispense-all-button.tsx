"use client";

import {
	cancelPendingFeedRequest,
	dispenseAllFeed,
	getDispenseAllPreview,
	getFeedRequestState,
} from "@/lib/actions/feed-selection";
import { useModalDialog } from "@/lib/a11y/use-modal-dialog";
import { isHopperEmpty } from "@/lib/feeding/dispense-all";
import { useFeedCommandGuard } from "@/lib/pwa/use-feed-guard";
import { cn } from "@/lib/utils";
import { AlertTriangle, CheckCircle2, Loader2, Square, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

/**
 * Dispense All (issue #1046).
 *
 * One button on the feeder control views that empties the hopper, capped by
 * the server to the remaining daily allowance, the hopper estimate and the
 * relay window. The states are explicit — confirming → queued → dispensing →
 * finished / stopped / failed — because "the feeder is doing something" is
 * exactly what a farmer needs to see, and a second tap while a request is in
 * flight is refused both here (disabled button) and by the one-pending-per-
 * device index on the server.
 */

type Phase =
	| "idle"
	| "confirming"
	| "submitting"
	| "pending"
	| "dispatching"
	| "completed"
	| "stopped"
	| "error";

const POLL_INTERVAL_MS = 3_000;
const POLL_LIMIT = 200; // ~10 minutes; beyond that the banner takes over.

interface DispenseAllButtonProps {
	deviceId: string;
	canWrite?: boolean;
	/** Last known hopper level; null means the device never reported one. */
	hopperLevelPercent?: number | null;
	/** Name of the feed type that is about to be dispensed (shown in confirm). */
	activeFeedTypeName?: string | null;
	className?: string;
	"data-help"?: string;
}

export function DispenseAllButton({
	deviceId,
	canWrite = true,
	hopperLevelPercent = null,
	activeFeedTypeName = null,
	className,
	"data-help": dataHelp,
}: DispenseAllButtonProps) {
	const t = useTranslations("feedSelection.dispenseAll");
	const { online, reason, blockIfOffline } = useFeedCommandGuard();
	const [phase, setPhase] = useState<Phase>("idle");
	const [message, setMessage] = useState<string | null>(null);
	const [previewGrams, setPreviewGrams] = useState<number | null>(null);
	const [requestId, setRequestId] = useState<string | null>(null);
	const [isPolling, setIsPolling] = useState(false);
	const pollCount = useRef(0);
	const titleId = useId();
	const panelRef = useModalDialog<HTMLDivElement>(phase === "confirming", () => setPhase("idle"));

	const hopperEmpty = isHopperEmpty(hopperLevelPercent);
	const busy = phase === "submitting" || phase === "pending" || phase === "dispatching";
	// A queued/dispensing request owns the button; finished and failed states
	// hand it back so the farmer can reset or retry.
	const disabled = !canWrite || !online || busy || phase === "confirming";

	// Poll the queued request until the device reports a terminal state, so the
	// row shows queued → dispensing → done without a page refresh.
	useEffect(() => {
		if (!requestId || !isPolling) return;
		let cancelled = false;
		const tick = async () => {
			if (pollCount.current >= POLL_LIMIT) {
				setIsPolling(false);
				return;
			}
			pollCount.current += 1;
			try {
				const result = await getFeedRequestState(requestId);
				if (cancelled || !result.success || !result.state) return;
				if (result.state === "pending") setPhase("pending");
				else if (result.state === "dispatched") setPhase("dispatching");
				else if (result.state === "completed") {
					setPhase("completed");
					setIsPolling(false);
				} else if (result.state === "stopped") {
					setPhase("stopped");
					setIsPolling(false);
				} else {
					setPhase("error");
					setMessage(t("refused"));
					setIsPolling(false);
				}
			} catch {
				// A transient read failure must not kill the progress display;
				// the next tick retries and the banner covers a stuck request.
			}
		};
		const timer = setInterval(tick, POLL_INTERVAL_MS);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [requestId, isPolling, t]);

	async function openConfirm() {
		if (disabled || blockIfOffline()) return;
		setMessage(null);
		setPhase("confirming");
		setPreviewGrams(null);
		try {
			const preview = await getDispenseAllPreview(deviceId);
			if (preview.success) setPreviewGrams(preview.grams ?? null);
			else if (preview.hopperEmpty) setPreviewGrams(null);
		} catch {
			// Preview is a hint only; the server computes the real amount.
		}
	}

	async function handleConfirm() {
		if (busy) return; // Second tap before the first round trip lands.
		setPhase("submitting");
		setMessage(null);
		try {
			const result = await dispenseAllFeed(deviceId);
			if (!result.success) {
				setPhase("error");
				setMessage(result.error || t("error"));
				return;
			}
			setRequestId(result.requestId ?? null);
			pollCount.current = 0;
			setIsPolling(Boolean(result.requestId));
			setPhase("pending");
			if (result.alreadyPending) toast.info(t("alreadyQueued"));
			else toast.success(t("queued", { grams: String(result.grams ?? 0) }));
		} catch {
			setPhase("error");
			setMessage(t("error"));
		}
	}

	async function handleStop() {
		if (!requestId) return;
		try {
			const result = await cancelPendingFeedRequest(requestId);
			if (result.success) {
				setIsPolling(false);
				setPhase("stopped");
				toast.info(t("stopped"));
			} else {
				toast.error(result.error || t("error"));
			}
		} catch {
			toast.error(t("error"));
		}
	}

	function reset() {
		setPhase("idle");
		setMessage(null);
		setRequestId(null);
		setIsPolling(false);
		setPreviewGrams(null);
	}

	return (
		<div className={cn("flex flex-col gap-2", className)} data-help={dataHelp}>
			<button
				type="button"
				onClick={phase === "completed" || phase === "stopped" ? reset : openConfirm}
				disabled={disabled}
				title={reason}
				className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--ofd-base)]/40 px-4 py-2.5 text-sm font-bold text-[var(--ofd-base)] transition-all hover:bg-[var(--ofd-base)]/5 disabled:cursor-not-allowed disabled:opacity-50 dark:border-[#8fc0ea]/40 dark:text-[#8fc0ea] dark:hover:bg-[#8fc0ea]/10"
				data-help="dispense-all"
			>
				{phase === "submitting" || phase === "pending" || phase === "dispatching" ? (
					<Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
				) : phase === "completed" ? (
					<CheckCircle2 className="h-4 w-4 text-green-600" aria-hidden="true" />
				) : (
					<Trash2 className="h-4 w-4" aria-hidden="true" />
				)}
				<span>
					{phase === "submitting"
						? t("submitting")
						: phase === "pending"
							? t("statePending")
							: phase === "dispatching"
								? t("stateDispatching")
								: phase === "completed"
									? t("completed")
									: phase === "stopped"
										? t("stopped")
										: phase === "error"
											? t("retry")
											: t("label")}
				</span>
			</button>

			{phase === "dispatching" && (
				<p className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
					{t("dispatchingHint")}
				</p>
			)}
			{phase === "pending" && (
				<div className="flex items-center justify-between gap-2">
					<p className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
						{t("pendingHint")}
					</p>
					<button
						type="button"
						onClick={handleStop}
						className="flex items-center gap-1 rounded-md border border-red-200 px-2 py-1 text-[11px] font-bold text-red-600 transition-colors hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950/40"
					>
						<Square className="h-3 w-3" aria-hidden="true" />
						{t("stop")}
					</button>
				</div>
			)}
			{(phase === "completed" || phase === "stopped") && (
				<p
					role="status"
					className={cn(
						"text-[11px] font-medium",
						phase === "completed"
							? "text-green-700 dark:text-green-400"
							: "text-gray-500 dark:text-gray-400",
					)}
				>
					{phase === "completed" ? t("completedHint") : t("stoppedHint")}
				</p>
			)}
			{phase === "error" && message && (
				<p
					role="alert"
					className="flex items-start gap-1.5 text-[11px] font-medium text-red-600 dark:text-red-400"
				>
					<AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
					{message}
				</p>
			)}
			{hopperEmpty && phase === "idle" && (
				<p className="text-[11px] font-medium text-amber-700 dark:text-amber-400">
					{t("emptyHint")}
				</p>
			)}
			{activeFeedTypeName && (phase === "idle" || phase === "confirming") && (
				<p className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
					{t("activeFeed", { name: activeFeedTypeName })}
				</p>
			)}

			{phase === "confirming" && (
				<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
					{/* biome-ignore lint/a11y/useSemanticElements: controlled panel matching the Feed Now dialog; keeps the useModalDialog focus/Escape contract. */}
					<div
						role="dialog"
						aria-modal="true"
						aria-labelledby={titleId}
						tabIndex={-1}
						ref={panelRef}
						className="w-full max-w-sm rounded-3xl border border-gray-200 bg-white p-6 shadow-2xl outline-none dark:border-gray-700 dark:bg-gray-900"
					>
						<h3 id={titleId} className="text-lg font-black text-[#C42B3A] dark:text-red-400">
							{t("confirmTitle")}
						</h3>
						<p className="mt-2 text-sm text-gray-600 dark:text-gray-300">{t("confirmDesc")}</p>
						{activeFeedTypeName && (
							<p className="mt-2 text-sm font-bold text-[#0A3D62] dark:text-[#8fc0ea]">
								{t("activeFeed", { name: activeFeedTypeName })}
							</p>
						)}
						<p className="mt-2 text-sm font-semibold text-gray-900 dark:text-gray-100">
							{previewGrams !== null
								? t("previewGrams", { grams: String(previewGrams) })
								: hopperEmpty
									? t("emptyHint")
									: t("previewUnknown")}
						</p>
						<div className="mt-5 flex gap-3">
							<button
								type="button"
								onClick={reset}
								className="flex-1 rounded-xl bg-gray-100 px-4 py-2.5 text-sm font-bold text-gray-700 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
							>
								{t("cancel")}
							</button>
							<button
								type="button"
								onClick={handleConfirm}
								disabled={hopperEmpty}
								className="flex-1 rounded-xl bg-[var(--ofd-cta)] px-4 py-2.5 text-sm font-bold text-white transition-colors hover:bg-[var(--ofd-cta-hover)] disabled:cursor-not-allowed disabled:bg-gray-300 disabled:text-gray-600 dark:disabled:bg-gray-700 dark:disabled:text-gray-400"
							>
								{t("confirm")}
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
