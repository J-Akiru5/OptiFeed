"use client";

import {
	dashboardButtonPrimary,
	dashboardButtonSecondary,
	dashboardField,
} from "@/components/dashboard/dashboard-classes";
import { type LogManualFeedSource, logManualFeed } from "@/lib/actions/feed-log";
import { cn } from "@/lib/utils";
import { NotebookPen, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";

const SOURCES: LogManualFeedSource[] = ["hand_fed", "dashboard", "button"];

function toLocalInput(date: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
		date.getHours(),
	)}:${pad(date.getMinutes())}`;
}

export function LogFeedDialog({
	deviceId,
	canWrite,
	defaultGrams,
}: {
	deviceId: string | null;
	canWrite: boolean;
	defaultGrams: number | null;
}) {
	const t = useTranslations("dashboard.manualFeed");
	const [open, setOpen] = useState(false);
	const [source, setSource] = useState<LogManualFeedSource>("hand_fed");
	const [grams, setGrams] = useState(() =>
		defaultGrams && defaultGrams > 0 ? String(Math.round(defaultGrams * 10) / 10) : "1500",
	);
	const [fedAt, setFedAt] = useState("");
	const [note, setNote] = useState("");
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const disabled = !canWrite || !deviceId;
	const sourceLabel: Record<LogManualFeedSource, string> = {
		hand_fed: t("sourceHandFedShort"),
		dashboard: t("sourceDashboardShort"),
		button: t("sourceButtonShort"),
	};
	const sourceTitle: Record<LogManualFeedSource, string> = {
		hand_fed: t("sourceHandFed"),
		dashboard: t("sourceDashboard"),
		button: t("sourceButton"),
	};

	const openDialog = () => {
		setFedAt(toLocalInput(new Date()));
		setOpen(true);
	};

	const reset = () => {
		setSource("hand_fed");
		setGrams(
			defaultGrams && defaultGrams > 0 ? String(Math.round(defaultGrams * 10) / 10) : "1500",
		);
		setFedAt("");
		setNote("");
		setError(null);
	};

	const close = () => {
		if (saving) return;
		setOpen(false);
		reset();
	};

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (disabled || saving) return;
		const amount = Number.parseFloat(grams);
		if (!Number.isFinite(amount) || amount < 1 || amount > 5000) {
			setError(t("invalidGrams"));
			return;
		}
		const when = new Date(fedAt);
		if (Number.isNaN(when.getTime())) {
			setError(t("invalidTime"));
			return;
		}
		if (when.getTime() > Date.now() + 5 * 60_000) {
			setError(t("futureTime"));
			return;
		}

		setSaving(true);
		setError(null);
		try {
			const result = await logManualFeed({
				deviceId: deviceId ?? "",
				grams: amount,
				source,
				fedAt: when.toISOString(),
				note: note.trim() || undefined,
			});
			if (!result.success) {
				setError(result.error);
				return;
			}
			toast.success(
				t("success", {
					grams: result.grams.toLocaleString("en-US", {
						minimumFractionDigits: 1,
						maximumFractionDigits: 1,
					}),
					source: sourceLabel[result.source],
				}),
			);
			setOpen(false);
			reset();
			window.location.reload();
		} catch {
			setError(t("error"));
		} finally {
			setSaving(false);
		}
	};

	return (
		<>
			<button
				type="button"
				onClick={openDialog}
				disabled={disabled}
				title={!deviceId ? t("noDevice") : !canWrite ? t("readOnly") : undefined}
				data-help="log-feed"
				className={cn(dashboardButtonSecondary, "w-full sm:w-auto")}
			>
				<NotebookPen aria-hidden="true" className="h-4 w-4" /> {t("trigger")}
			</button>

			{open && (
				<dialog
					open
					aria-modal="true"
					aria-labelledby="manual-feed-dialog-title"
					className="fixed inset-0 z-50 m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-black/50 p-4"
				>
					<form
						onSubmit={submit}
						className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-4 shadow-2xl dark:bg-gray-900 sm:p-6"
					>
						<div className="mb-4 flex items-start justify-between gap-4">
							<div>
								<h2
									id="manual-feed-dialog-title"
									className="text-lg font-black text-[#0A3D62] dark:text-[#5b9bd5]"
								>
									{t("title")}
								</h2>
								<p className="mt-1 text-xs font-medium text-[#3D5568] dark:text-gray-400">
									{t("description")}
								</p>
							</div>
							<button
								type="button"
								onClick={close}
								disabled={saving}
								aria-label={t("close")}
								className="rounded-lg p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-900 focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-[#0A3D62] dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
							>
								<X aria-hidden="true" className="h-5 w-5" />
							</button>
						</div>

						<fieldset className="space-y-2">
							<legend className="text-xs font-black uppercase tracking-wider text-gray-500 dark:text-gray-400">
								{t("sourceLabel")}
							</legend>
							{SOURCES.map((option) => (
								<label
									key={option}
									className={cn(
										"flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors",
										source === option
											? "border-[#0A3D62] bg-[#0A3D62]/5 dark:border-[#5b9bd5] dark:bg-[#5b9bd5]/10"
											: "border-gray-200 hover:bg-gray-50 dark:border-gray-700 dark:hover:bg-gray-800",
									)}
								>
									<input
										type="radio"
										name="source"
										value={option}
										checked={source === option}
										onChange={() => setSource(option)}
										className="mt-0.5 h-4 w-4 accent-[#0A3D62]"
									/>
									<span>
										<span className="block text-sm font-bold text-[#0A3D62] dark:text-gray-100">
											{sourceTitle[option]}
										</span>
										<span className="mt-0.5 block text-xs text-[#3D5568] dark:text-gray-400">
											{option === "hand_fed" ? t("sourceHandFedHint") : t("sourceMachineHint")}
										</span>
									</span>
								</label>
							))}
						</fieldset>

						<div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
							<label className="flex flex-col gap-1 text-xs font-bold text-[#3D5568] dark:text-gray-300">
								{t("gramsLabel")}
								<input
									type="number"
									inputMode="decimal"
									min="1"
									max="5000"
									step="0.1"
									required
									value={grams}
									onChange={(event) => setGrams(event.target.value)}
									className={dashboardField}
								/>
							</label>
							<label className="flex flex-col gap-1 text-xs font-bold text-[#3D5568] dark:text-gray-300">
								{t("timeLabel")}
								<input
									type="datetime-local"
									required
									value={fedAt}
									onChange={(event) => setFedAt(event.target.value)}
									className={dashboardField}
								/>
							</label>
						</div>

						<label className="mt-3 flex flex-col gap-1 text-xs font-bold text-[#3D5568] dark:text-gray-300">
							{t("noteLabel")}
							<input
								type="text"
								maxLength={200}
								value={note}
								onChange={(event) => setNote(event.target.value)}
								placeholder={t("notePlaceholder")}
								className={dashboardField}
							/>
						</label>

						{error && (
							<p role="alert" className="mt-3 text-xs font-semibold text-red-600 dark:text-red-400">
								{error}
							</p>
						)}

						<div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-end">
							<button
								type="button"
								onClick={close}
								disabled={saving}
								className={cn(dashboardButtonSecondary, "w-full sm:w-auto")}
							>
								{t("cancel")}
							</button>
							<button
								type="submit"
								disabled={saving || disabled}
								className={cn(dashboardButtonPrimary, "w-full sm:w-auto")}
							>
								{saving ? t("saving") : t("submit")}
							</button>
						</div>
					</form>
				</dialog>
			)}
		</>
	);
}
