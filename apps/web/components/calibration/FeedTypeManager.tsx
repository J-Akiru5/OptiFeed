"use client";

import {
	adminButtonPrimary,
	adminButtonSecondary,
	adminField,
	adminHint,
	adminLabel,
	adminSurface,
} from "@/components/admin/admin-classes";
import { useRouter } from "@/i18n/routing";
import {
	archiveFeedProfile,
	createFeedProfile,
	deleteFeedProfile,
	restoreFeedProfile,
	updateFeedProfile,
} from "@/lib/actions/feed-profiles";
import type { FeedProfileDto } from "@/lib/feeding/profiles";
import { Loader2, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";
import { toast } from "sonner";

interface FeedTypeManagerProps {
	initialProfiles: FeedProfileDto[];
	canManage: boolean;
}

function formatBand(profile: FeedProfileDto): string | null {
	if (profile.minAvgWeightG === null) return null;
	const max =
		profile.maxAvgWeightG === null
			? "∞"
			: new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(
					profile.maxAvgWeightG,
				);
	const min = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(
		profile.minAvgWeightG,
	);
	return `${min} - ${max} g`;
}

export function FeedTypeManager({ initialProfiles, canManage }: FeedTypeManagerProps) {
	const t = useTranslations("feedingConfig.feedProfiles");
	const router = useRouter();
	const [profiles, setProfiles] = useState(initialProfiles);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [name, setName] = useState("");
	const [classification, setClassification] = useState("");
	const [minAvgWeight, setMinAvgWeight] = useState("");
	const [maxAvgWeight, setMaxAvgWeight] = useState("");
	const [pelletSize, setPelletSize] = useState("");
	const [description, setDescription] = useState("");
	const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
	const [feedback, setFeedback] = useState<{ kind: "error" | "success"; message: string } | null>(
		null,
	);
	const [pending, startTransition] = useTransition();

	function resetForm() {
		setEditingId(null);
		setName("");
		setClassification("");
		setMinAvgWeight("");
		setMaxAvgWeight("");
		setPelletSize("");
		setDescription("");
	}

	function startEdit(profile: FeedProfileDto) {
		setEditingId(profile.id);
		setName(profile.name);
		setClassification(profile.classification);
		setMinAvgWeight(profile.minAvgWeightG === null ? "" : String(profile.minAvgWeightG));
		setMaxAvgWeight(profile.maxAvgWeightG === null ? "" : String(profile.maxAvgWeightG));
		setPelletSize(profile.pelletSizeMm === null ? "" : String(profile.pelletSizeMm));
		setDescription(profile.description ?? "");
		setFeedback(null);
	}

	function fail(message: string) {
		setFeedback({ kind: "error", message });
		toast.error(message);
	}

	function succeed(message: string) {
		setFeedback({ kind: "success", message });
		toast.success(message);
	}

	function submit(event: React.FormEvent) {
		event.preventDefault();
		setFeedback(null);
		const input = {
			name,
			classification,
			minAvgWeightG: minAvgWeight.trim() === "" ? null : Number(minAvgWeight),
			maxAvgWeightG: maxAvgWeight.trim() === "" ? null : Number(maxAvgWeight),
			pelletSizeMm: pelletSize.trim() === "" ? null : Number(pelletSize),
			description: description.trim() === "" ? null : description,
		};
		startTransition(async () => {
			try {
				const result = editingId
					? await updateFeedProfile(editingId, input)
					: await createFeedProfile(input);
				if (!result.success) {
					fail(result.error);
					return;
				}
				setProfiles((current) => {
					const exists = current.some((profile) => profile.id === result.profile.id);
					return exists
						? current.map((profile) =>
								profile.id === result.profile.id ? result.profile : profile,
							)
						: [...current, result.profile];
				});
				resetForm();
				succeed(editingId ? t("saveSuccess") : t("createSuccess"));
				router.refresh();
			} catch {
				fail(t("error"));
			}
		});
	}

	function handleArchive(profile: FeedProfileDto) {
		setFeedback(null);
		startTransition(async () => {
			try {
				const result = await archiveFeedProfile(profile.id);
				if (!result.success) {
					fail(result.error);
					return;
				}
				setProfiles((current) =>
					current.map((row) => (row.id === result.profile.id ? result.profile : row)),
				);
				succeed(t("archiveSuccess"));
				router.refresh();
			} catch {
				fail(t("error"));
			}
		});
	}

	function handleRestore(profile: FeedProfileDto) {
		setFeedback(null);
		startTransition(async () => {
			try {
				const result = await restoreFeedProfile(profile.id);
				if (!result.success) {
					fail(result.error);
					return;
				}
				setProfiles((current) =>
					current.map((row) => (row.id === result.profile.id ? result.profile : row)),
				);
				succeed(t("restoreSuccess"));
				router.refresh();
			} catch {
				fail(t("error"));
			}
		});
	}

	function handleDelete(profile: FeedProfileDto) {
		setFeedback(null);
		setConfirmDeleteId(null);
		startTransition(async () => {
			try {
				const result = await deleteFeedProfile(profile.id);
				if (!result.success) {
					fail(result.error);
					return;
				}
				if (result.deleted) {
					setProfiles((current) => current.filter((row) => row.id !== profile.id));
					succeed(t("deleteSuccess"));
				} else {
					setProfiles((current) =>
						current.map((row) =>
							row.id === profile.id
								? {
										...row,
										archivedAt: result.profile?.archivedAt ?? new Date().toISOString(),
									}
								: row,
						),
					);
					succeed(t("deleteArchived"));
				}
				router.refresh();
			} catch {
				fail(t("error"));
			}
		});
	}

	return (
		<div className={`${adminSurface} p-4 sm:p-6`}>
			<div className="mb-4">
				<h2 className="text-lg font-black text-[#0A3D62] dark:text-[#8fc0ea]">{t("title")}</h2>
				<p className={adminHint}>{t("managerHint")}</p>
			</div>

			{profiles.length === 0 ? (
				<p className="text-sm text-[#3D5568] dark:text-gray-300">{t("empty")}</p>
			) : (
				<ul className="space-y-2">
					{profiles.map((profile) => {
						const archived = Boolean(profile.archivedAt);
						const band = formatBand(profile);
						return (
							<li
								key={profile.id}
								className="rounded-xl border border-gray-200 p-3 dark:border-gray-700"
							>
								<div className="flex flex-wrap items-start justify-between gap-2">
									<div className="min-w-0">
										<p className="font-bold text-[#0A3D62] dark:text-gray-100">{profile.name}</p>
										<p className="text-xs text-[#3D5568] dark:text-gray-400">
											{profile.classification}
											{profile.pelletSizeMm !== null ? ` · ${profile.pelletSizeMm} mm` : ""}
											{band ? ` · ${band}` : ""}
										</p>
										{profile.description && (
											<p className="mt-1 text-xs text-[#3D5568] dark:text-gray-400">
												{profile.description}
											</p>
										)}
									</div>
									{archived && (
										<span className="rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-semibold text-gray-600 dark:bg-white/10 dark:text-gray-300">
											{t("archived")}
										</span>
									)}
								</div>
								{canManage && (
									<div className="mt-3 flex flex-wrap gap-2">
										{!archived && (
											<>
												<button
													type="button"
													onClick={() => startEdit(profile)}
													disabled={pending}
													className="inline-flex min-h-9 items-center gap-1 rounded-md border border-gray-200 px-2.5 py-1 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
												>
													<Pencil size={13} />
													{t("edit")}
												</button>
												<button
													type="button"
													onClick={() => handleArchive(profile)}
													disabled={pending}
													className="rounded-md border border-amber-200 px-2.5 py-1 text-xs font-semibold text-amber-700 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-500/30 dark:text-amber-300 dark:hover:bg-amber-500/10"
												>
													{t("archive")}
												</button>
											</>
										)}
										{archived && (
											<button
												type="button"
												onClick={() => handleRestore(profile)}
												disabled={pending}
												className="inline-flex min-h-9 items-center gap-1 rounded-md border border-gray-200 px-2.5 py-1 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
											>
												<RotateCcw size={13} />
												{t("restore")}
											</button>
										)}
										{confirmDeleteId === profile.id ? (
											<>
												<button
													type="button"
													onClick={() => handleDelete(profile)}
													disabled={pending}
													className="inline-flex min-h-9 items-center gap-1 rounded-md border border-red-300 bg-red-50 px-2.5 py-1 text-xs font-semibold text-red-700 disabled:opacity-50 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300"
												>
													<Trash2 size={13} />
													{t("deleteConfirm")}
												</button>
												<button
													type="button"
													onClick={() => setConfirmDeleteId(null)}
													disabled={pending}
													className="rounded-md border border-gray-200 px-2.5 py-1 text-xs font-semibold text-gray-700 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200"
												>
													{t("cancel")}
												</button>
											</>
										) : (
											<button
												type="button"
												onClick={() => setConfirmDeleteId(profile.id)}
												disabled={pending}
												className="inline-flex min-h-9 items-center gap-1 rounded-md border border-red-200 px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-500/30 dark:text-red-300 dark:hover:bg-red-500/10"
											>
												<Trash2 size={13} />
												{t("delete")}
											</button>
										)}
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}

			{canManage && (
				<form
					onSubmit={submit}
					className="mt-5 grid gap-3 rounded-xl border border-gray-200 p-4 md:grid-cols-2 dark:border-gray-700"
				>
					<h3 className="text-sm font-black text-[#0A3D62] md:col-span-2 dark:text-[#8fc0ea]">
						{editingId ? t("editTitle") : t("createTitle")}
					</h3>
					<label className="flex flex-col gap-1 text-sm">
						<span className={adminLabel}>{t("name")}</span>
						<input
							value={name}
							onChange={(event) => setName(event.target.value)}
							required
							maxLength={120}
							className={adminField}
						/>
					</label>
					<label className="flex flex-col gap-1 text-sm">
						<span className={adminLabel}>{t("classification")}</span>
						<input
							value={classification}
							onChange={(event) => setClassification(event.target.value)}
							required
							maxLength={80}
							className={adminField}
						/>
					</label>
					<label className="flex flex-col gap-1 text-sm">
						<span className={adminLabel}>{t("minAvgWeight")}</span>
						<input
							type="number"
							min="0"
							step="1"
							value={minAvgWeight}
							onChange={(event) => setMinAvgWeight(event.target.value)}
							className={adminField}
						/>
					</label>
					<label className="flex flex-col gap-1 text-sm">
						<span className={adminLabel}>{t("maxAvgWeight")}</span>
						<input
							type="number"
							min="0"
							step="1"
							value={maxAvgWeight}
							onChange={(event) => setMaxAvgWeight(event.target.value)}
							placeholder={t("noUpperLimit")}
							className={adminField}
						/>
					</label>
					<p className="text-xs text-[#3D5568] md:col-span-2 dark:text-gray-400">{t("bandHint")}</p>
					<label className="flex flex-col gap-1 text-sm">
						<span className={adminLabel}>{t("pelletSize")}</span>
						<input
							type="number"
							min="0"
							step="0.1"
							value={pelletSize}
							onChange={(event) => setPelletSize(event.target.value)}
							className={adminField}
						/>
					</label>
					<label className="flex flex-col gap-1 text-sm">
						<span className={adminLabel}>{t("description")}</span>
						<input
							value={description}
							onChange={(event) => setDescription(event.target.value)}
							maxLength={1000}
							className={adminField}
						/>
					</label>
					<div className="flex flex-wrap gap-2 md:col-span-2">
						<button type="submit" disabled={pending} className={adminButtonPrimary}>
							{pending ? (
								<Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
							) : (
								<Plus className="h-4 w-4" aria-hidden="true" />
							)}
							{editingId ? t("save") : t("create")}
						</button>
						{editingId && (
							<button
								type="button"
								onClick={resetForm}
								disabled={pending}
								className={adminButtonSecondary}
							>
								{t("cancel")}
							</button>
						)}
					</div>
				</form>
			)}

			{feedback && (
				<p
					role={feedback.kind === "error" ? "alert" : "status"}
					className={`mt-4 rounded-xl border px-4 py-3 text-sm font-bold ${
						feedback.kind === "error"
							? "border-[#C42B3A]/30 bg-red-50 text-[#C42B3A] dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"
							: "border-green-200 bg-green-50 text-green-700 dark:border-green-900/50 dark:bg-green-950/30 dark:text-green-300"
					}`}
				>
					{feedback.message}
				</p>
			)}
		</div>
	);
}
