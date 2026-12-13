"use client";

import { createFishSample, deleteFishSample, updateFishSample } from "@/lib/actions/biomass";
import { Check, Pencil, Plus, Trash2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";

/**
 * Inline CRUD for the individual fish measured in one biomass batch.
 *
 * The server actions own validation, permissions, aggregate recalculation and
 * the dose recalculation; this component only collects the two numbers and
 * surfaces the result. It is rendered inside the expanded batch row and in the
 * expanded card.
 */

export interface FishSampleEditorLabels {
	add: string;
	edit: string;
	delete: string;
	save: string;
	cancel: string;
	weight: string;
	length: string;
	deleteConfirm: string;
	deleteYes: string;
	deleteNo: string;
	error: string;
}

export interface FishSampleEditorProps {
	logId: string;
	samples: Array<{ id: string; weightGrams: number; lengthCm: number }>;
	canWrite: boolean;
	labels: FishSampleEditorLabels;
}

interface Draft {
	weight: string;
	length: string;
}

const EMPTY_DRAFT: Draft = { weight: "", length: "" };

export function FishSampleEditor({ logId, samples, canWrite, labels }: FishSampleEditorProps) {
	const router = useRouter();
	const [pending, startTransition] = useTransition();
	const [error, setError] = useState<string | null>(null);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [confirmId, setConfirmId] = useState<string | null>(null);
	const [adding, setAdding] = useState(false);
	const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
	const weightRef = useRef<HTMLInputElement>(null);

	// Focus the weight field the operator just opened. Programmatic focus keeps
	// the form immediately usable without the a11y/noAutofocus violation.
	useEffect(() => {
		if (!editingId && !adding) return;
		weightRef.current?.focus();
	}, [editingId, adding]);

	const reset = () => {
		setEditingId(null);
		setConfirmId(null);
		setAdding(false);
		setDraft(EMPTY_DRAFT);
	};

	const beginEdit = (id: string, sample: { weightGrams: number; lengthCm: number }) => {
		setError(null);
		setConfirmId(null);
		setAdding(false);
		setEditingId(id);
		setDraft({ weight: String(sample.weightGrams), length: String(sample.lengthCm) });
	};

	const beginAdd = () => {
		setError(null);
		setEditingId(null);
		setConfirmId(null);
		setAdding(true);
		setDraft(EMPTY_DRAFT);
	};

	const parseDraft = (): { weightGrams: number; lengthCm: number } | null => {
		const weightGrams = Number.parseFloat(draft.weight);
		const lengthCm = draft.length.trim() === "" ? 0 : Number.parseFloat(draft.length);
		if (!Number.isFinite(weightGrams) || weightGrams <= 0) {
			setError(labels.error);
			return null;
		}
		if (!Number.isFinite(lengthCm) || lengthCm < 0) {
			setError(labels.error);
			return null;
		}
		return { weightGrams, lengthCm };
	};

	const submitEdit = () => {
		if (!editingId) return;
		const values = parseDraft();
		if (!values) return;
		setError(null);
		startTransition(async () => {
			const result = await updateFishSample({ id: editingId, ...values });
			if (result.success) {
				reset();
				router.refresh();
			} else {
				setError(result.error || labels.error);
			}
		});
	};

	const submitAdd = () => {
		const values = parseDraft();
		if (!values) return;
		setError(null);
		startTransition(async () => {
			const result = await createFishSample({ biomassLogId: logId, ...values });
			if (result.success) {
				reset();
				router.refresh();
			} else {
				setError(result.error || labels.error);
			}
		});
	};

	const remove = (id: string) => {
		setError(null);
		startTransition(async () => {
			const result = await deleteFishSample(id);
			if (result.success) {
				reset();
				router.refresh();
			} else {
				setError(result.error || labels.error);
			}
		});
	};

	return (
		<div className="mt-1">
			{error && (
				<p
					role="alert"
					className="mb-2 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs font-semibold text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
				>
					{error}
				</p>
			)}

			<ul className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
				{samples.map((fish, index) => {
					const label = `#${index + 1}`;
					return (
						<li
							key={fish.id}
							className="rounded-lg border border-gray-100 bg-white px-2.5 py-1.5 text-xs text-gray-600 dark:border-gray-700/50 dark:bg-gray-900 dark:text-gray-300"
						>
							{editingId === fish.id ? (
								<form
									className="flex flex-wrap items-center gap-1.5"
									onSubmit={(event) => {
										event.preventDefault();
										submitEdit();
									}}
								>
									<span className="font-bold text-gray-500">{label}</span>
									<label className="sr-only" htmlFor={`fs-${logId}-weight-${fish.id}`}>
										{labels.weight}
									</label>
									<input
										id={`fs-${logId}-weight-${fish.id}`}
										ref={weightRef}
										type="number"
										inputMode="decimal"
										min="0.1"
										step="0.1"
										value={draft.weight}
										onChange={(event) =>
											setDraft((current) => ({ ...current, weight: event.target.value }))
										}
										className="w-16 rounded border border-gray-300 px-1.5 py-0.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ofd-base)] dark:border-gray-600 dark:bg-gray-800"
									/>
									<span className="text-gray-500">g</span>
									<label className="sr-only" htmlFor={`fs-${logId}-length-${fish.id}`}>
										{labels.length}
									</label>
									<input
										id={`fs-${logId}-length-${fish.id}`}
										type="number"
										inputMode="decimal"
										min="0"
										step="0.1"
										value={draft.length}
										onChange={(event) =>
											setDraft((current) => ({ ...current, length: event.target.value }))
										}
										className="w-16 rounded border border-gray-300 px-1.5 py-0.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ofd-base)] dark:border-gray-600 dark:bg-gray-800"
									/>
									<span className="text-gray-500">cm</span>
									<button
										type="submit"
										disabled={pending}
										aria-label={labels.save}
										title={labels.save}
										className="inline-flex h-7 w-7 items-center justify-center rounded text-green-700 hover:bg-green-50 disabled:opacity-50 dark:text-green-300 dark:hover:bg-green-500/10"
									>
										<Check aria-hidden="true" className="h-4 w-4" />
									</button>
									<button
										type="button"
										disabled={pending}
										aria-label={labels.cancel}
										title={labels.cancel}
										onClick={reset}
										className="inline-flex h-7 w-7 items-center justify-center rounded text-gray-500 hover:bg-gray-100 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-gray-800"
									>
										<X aria-hidden="true" className="h-4 w-4" />
									</button>
								</form>
							) : confirmId === fish.id ? (
								<div className="flex flex-wrap items-center gap-2">
									<span className="font-semibold text-red-700 dark:text-red-300">
										{labels.deleteConfirm}
									</span>
									<button
										type="button"
										disabled={pending}
										onClick={() => remove(fish.id)}
										className="rounded bg-red-600 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-red-700 disabled:opacity-50"
									>
										{labels.deleteYes}
									</button>
									<button
										type="button"
										disabled={pending}
										onClick={() => setConfirmId(null)}
										className="rounded border border-gray-300 px-2 py-0.5 text-[11px] font-bold text-gray-600 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
									>
										{labels.deleteNo}
									</button>
								</div>
							) : (
								<div className="flex items-center justify-between gap-2">
									<span className="min-w-0 truncate">
										<span className="font-bold text-gray-500">{label}</span>{" "}
										<span className="font-semibold">{fish.weightGrams.toFixed(1)} g</span>
										{fish.lengthCm > 0 && (
											<span className="text-gray-600 dark:text-gray-400">
												{" "}
												· {fish.lengthCm.toFixed(1)} cm
											</span>
										)}
									</span>
									{canWrite && (
										<span className="flex shrink-0 items-center gap-0.5">
											<button
												type="button"
												disabled={pending}
												onClick={() => beginEdit(fish.id, fish)}
												aria-label={`${labels.edit} ${label}`}
												title={labels.edit}
												className="inline-flex h-7 w-7 items-center justify-center rounded text-gray-500 hover:bg-gray-100 hover:text-[#0A3D62] disabled:opacity-50 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-[#8fc0ea]"
											>
												<Pencil aria-hidden="true" className="h-3.5 w-3.5" />
											</button>
											{samples.length > 1 && (
												<button
													type="button"
													disabled={pending}
													onClick={() => {
														setError(null);
														setEditingId(null);
														setConfirmId(fish.id);
													}}
													aria-label={`${labels.delete} ${label}`}
													title={labels.delete}
													className="inline-flex h-7 w-7 items-center justify-center rounded text-gray-500 hover:bg-red-50 hover:text-red-600 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-red-500/10 dark:hover:text-red-300"
												>
													<Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
												</button>
											)}
										</span>
									)}
								</div>
							)}
						</li>
					);
				})}

				{adding && (
					<li className="rounded-lg border border-dashed border-[#0A3D62]/30 bg-white px-2.5 py-1.5 text-xs dark:border-[#8fc0ea]/30 dark:bg-gray-900">
						<form
							className="flex flex-wrap items-center gap-1.5"
							onSubmit={(event) => {
								event.preventDefault();
								submitAdd();
							}}
						>
							<span className="font-bold text-gray-500">+</span>
							<label className="sr-only" htmlFor="fs-${logId}-weight-new">
								{labels.weight}
							</label>
							<input
								id="fs-${logId}-weight-new"
								ref={weightRef}
								type="number"
								inputMode="decimal"
								min="0.1"
								step="0.1"
								placeholder="g"
								value={draft.weight}
								onChange={(event) =>
									setDraft((current) => ({ ...current, weight: event.target.value }))
								}
								className="w-16 rounded border border-gray-300 px-1.5 py-0.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ofd-base)] dark:border-gray-600 dark:bg-gray-800"
							/>
							<span className="text-gray-500">g</span>
							<label className="sr-only" htmlFor="fs-${logId}-length-new">
								{labels.length}
							</label>
							<input
								id="fs-${logId}-length-new"
								type="number"
								inputMode="decimal"
								min="0"
								step="0.1"
								placeholder="cm"
								value={draft.length}
								onChange={(event) =>
									setDraft((current) => ({ ...current, length: event.target.value }))
								}
								className="w-16 rounded border border-gray-300 px-1.5 py-0.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ofd-base)] dark:border-gray-600 dark:bg-gray-800"
							/>
							<span className="text-gray-500">cm</span>
							<button
								type="submit"
								disabled={pending}
								aria-label={labels.save}
								title={labels.save}
								className="inline-flex h-7 w-7 items-center justify-center rounded text-green-700 hover:bg-green-50 disabled:opacity-50 dark:text-green-300 dark:hover:bg-green-500/10"
							>
								<Check aria-hidden="true" className="h-4 w-4" />
							</button>
							<button
								type="button"
								disabled={pending}
								aria-label={labels.cancel}
								title={labels.cancel}
								onClick={reset}
								className="inline-flex h-7 w-7 items-center justify-center rounded text-gray-500 hover:bg-gray-100 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-gray-800"
							>
								<X aria-hidden="true" className="h-4 w-4" />
							</button>
						</form>
					</li>
				)}
			</ul>

			{canWrite && !adding && (
				<button
					type="button"
					disabled={pending}
					onClick={beginAdd}
					className="mt-2 inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-[#0A3D62]/20 px-2.5 py-1 text-xs font-bold text-[#0A3D62] transition hover:bg-[#0A3D62]/5 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ofd-base)] dark:border-[#8fc0ea]/30 dark:text-[#8fc0ea] dark:hover:bg-white/5"
				>
					<Plus aria-hidden="true" className="h-3.5 w-3.5" />
					{labels.add}
				</button>
			)}
		</div>
	);
}
