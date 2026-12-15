"use client";

import { setFeedSelectionMode, setManualFeedProfile } from "@/lib/actions/feed-selection";
import type { ActiveFeedType, FeedSelectionMode } from "@/lib/feeding/feed-selection";
import { cn } from "@/lib/utils";
import { AlertTriangle, Bot, Loader2, Sparkles, User } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useEffect, useState, useTransition } from "react";
import { toast } from "sonner";

/**
 * Automatic vs manual feed selection (issue #1046).
 *
 * The card answers two questions the farmer must never have to guess:
 * *which mode am I in*, and *which feed type will come out next*. In manual
 * mode the chosen type is written back to the server and re-rendered by the
 * page, so the confirmation on screen is the stored state — not a local
 * variable that could disagree with what the feeder will dispense.
 */

interface FeedSelectionProfile {
	id: string;
	name: string;
	classification: string;
}

interface FeedSelectionCardProps {
	deviceId: string;
	canWrite?: boolean;
	mode: FeedSelectionMode;
	/** Manual pick as stored on the server; null until the farmer chooses. */
	feedProfileId: string | null;
	profiles: FeedSelectionProfile[];
	active: ActiveFeedType;
	/** What automatic mode would pick right now (the "recommended" hint). */
	recommendedLabel?: string | null;
	className?: string;
}

const MODES: FeedSelectionMode[] = ["automatic", "manual"];

export function FeedSelectionCard({
	deviceId,
	canWrite = true,
	mode,
	feedProfileId,
	profiles,
	active,
	recommendedLabel = null,
	className,
}: FeedSelectionCardProps) {
	const t = useTranslations("feedSelection");
	const [isPending, startTransition] = useTransition();
	const [localMode, setLocalMode] = useState<FeedSelectionMode>(mode);
	const [localProfileId, setLocalProfileId] = useState<string | null>(feedProfileId);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const statusId = useId();

	// The server is the source of truth: when a revalidation brings a newer
	// mode or pick (another tab, another device), follow it instead of keeping
	// a stale local copy on screen.
	useEffect(() => setLocalMode(mode), [mode]);
	useEffect(() => setLocalProfileId(feedProfileId), [feedProfileId]);

	function switchMode(next: FeedSelectionMode) {
		if (!canWrite || isPending || next === localMode) return;
		setErrorMessage(null);
		setLocalMode(next);
		startTransition(async () => {
			try {
				const result = await setFeedSelectionMode(deviceId, next);
				if (!result.success) {
					setLocalMode(mode);
					setErrorMessage(result.error || t("error"));
					toast.error(result.error || t("error"));
				}
			} catch {
				setLocalMode(mode);
				setErrorMessage(t("error"));
				toast.error(t("error"));
			}
		});
	}

	function chooseProfile(profileId: string) {
		if (!canWrite || isPending) return;
		setErrorMessage(null);
		setLocalProfileId(profileId);
		startTransition(async () => {
			try {
				const result = await setManualFeedProfile(deviceId, profileId);
				if (!result.success) {
					setLocalProfileId(feedProfileId);
					setErrorMessage(result.error || t("error"));
					toast.error(result.error || t("error"));
				}
			} catch {
				setLocalProfileId(feedProfileId);
				setErrorMessage(t("error"));
				toast.error(t("error"));
			}
		});
	}

	const sourceLabel =
		active.source === "growth"
			? t("sourceGrowth")
			: active.source === "manual"
				? t("sourceManual")
				: active.source === "schedule"
					? t("sourceSchedule")
					: t("sourceDefault");

	return (
		<section
			aria-labelledby={`${statusId}-title`}
			className={cn(
				"rounded-xl border border-gray-100 bg-white p-4 shadow-sm dark:border-gray-700/50 dark:bg-gray-900",
				className,
			)}
			data-help="feed-selection"
		>
			<h3
				id={`${statusId}-title`}
				className="text-sm font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400"
			>
				{t("title")}
			</h3>

			{/* The active feed type is the headline: it is what will be dispensed. */}
			<div className="mt-3 flex items-start gap-2 rounded-lg bg-[#0A3D62]/5 px-3 py-2 dark:bg-[#8fc0ea]/10">
				<Sparkles
					className="mt-0.5 h-4 w-4 shrink-0 text-[#0A3D62] dark:text-[#8fc0ea]"
					aria-hidden="true"
				/>
				<div className="min-w-0">
					<p className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
						{t("activeLabel")}
					</p>
					<p className="truncate text-sm font-black text-[#0A3D62] dark:text-[#8fc0ea]">
						{active.label}
					</p>
					<p className="text-[11px] text-gray-500 dark:text-gray-400">{sourceLabel}</p>
				</div>
			</div>

			{localMode === "automatic" && recommendedLabel && recommendedLabel !== active.label && (
				<p className="mt-2 text-[11px] font-medium text-gray-500 dark:text-gray-400">
					{t("recommendedLabel", { name: recommendedLabel })}
				</p>
			)}

			<fieldset className="mt-3" disabled={!canWrite || isPending}>
				<legend className="mb-1 text-[11px] font-medium text-gray-500 dark:text-gray-400">
					{t("modeLabel")}
				</legend>
				<div className="grid grid-cols-2 gap-2">
					{MODES.map((candidate) => {
						const checked = localMode === candidate;
						return (
							<label
								key={candidate}
								className={cn(
									"flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold transition-colors focus-within:ring-2 focus-within:ring-[#0A3D62]",
									checked
										? "bg-[var(--ofd-base)] text-white shadow-sm"
										: "border border-gray-200 text-gray-600 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800",
								)}
							>
								<input
									type="radio"
									name={`feed-mode-${statusId}`}
									value={candidate}
									checked={checked}
									onChange={() => switchMode(candidate)}
									className="sr-only"
								/>
								{candidate === "automatic" ? (
									<Bot className="h-3.5 w-3.5" aria-hidden="true" />
								) : (
									<User className="h-3.5 w-3.5" aria-hidden="true" />
								)}
								{candidate === "automatic" ? t("automatic") : t("manual")}
							</label>
						);
					})}
				</div>
				<p className="mt-1.5 text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">
					{localMode === "automatic" ? t("automaticDesc") : t("manualDesc")}
				</p>
			</fieldset>

			{localMode === "manual" && (
				<div className="mt-3">
					<label
						htmlFor={`${statusId}-profile`}
						className="mb-1 block text-[11px] font-medium text-gray-500 dark:text-gray-400"
					>
						{t("selectLabel")}
					</label>
					<select
						id={`${statusId}-profile`}
						value={localProfileId ?? ""}
						onChange={(event) => chooseProfile(event.target.value)}
						disabled={!canWrite || isPending || profiles.length === 0}
						className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-[#0A3D62] disabled:opacity-60 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
					>
						<option value="">{profiles.length === 0 ? t("noProfiles") : t("selectPrompt")}</option>
						{profiles.map((profile) => (
							<option key={profile.id} value={profile.id}>
								{profile.name}
							</option>
						))}
					</select>
				</div>
			)}

			{isPending && (
				<p className="mt-2 flex items-center gap-1.5 text-[11px] font-medium text-gray-500 dark:text-gray-400">
					<Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
					{t("saving")}
				</p>
			)}
			{errorMessage && (
				<p
					role="alert"
					className="mt-2 flex items-start gap-1.5 text-[11px] font-medium text-red-600 dark:text-red-400"
				>
					<AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
					{errorMessage}
				</p>
			)}
			<p id={`${statusId}-status`} aria-live="polite" className="sr-only">
				{errorMessage ?? sourceLabel}
			</p>
		</section>
	);
}
