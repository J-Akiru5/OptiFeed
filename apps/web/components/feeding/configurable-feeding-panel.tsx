"use client";

import {
	approveCalibrationRun,
	archiveFeedProfile,
	createCalibrationRun,
	createFeedProfile,
	deleteFeedProfile,
	restoreFeedProfile,
	updateFeedProfile,
} from "@/lib/actions/feed-profiles";
import {
	createFeedingSchedule,
	deleteFeedingSchedule,
	forceResyncDeviceConfig,
	setFeedingScheduleEnabled,
	updateFeedingSchedule,
} from "@/lib/actions/feeding-schedules";
import { formatFarmDateTime } from "@/lib/date-local";
import {
	type DefaultFeedTypeKey,
	defaultFeedTypeInput,
	getDefaultFeedType,
	missingDefaultFeedTypes,
} from "@/lib/feeding/feed-types";
import {
	CheckCircle2,
	Clock,
	Loader2,
	Pencil,
	Plus,
	RefreshCw,
	Trash2,
	XCircle,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";

export interface ConfigurableProfile {
	id: string;
	name: string;
	classification: string;
	minAvgWeightG: number | null;
	maxAvgWeightG: number | null;
	pelletSizeMm: number | null;
	description: string | null;
	archivedAt: string | null;
}

export interface ConfigurableCalibration {
	id: string;
	feedProfileId: string;
	durationMs: number | null;
	measuredGrams: number;
	gramsPerSecond: number | null;
	accepted: boolean;
	createdAt: string;
}

export interface ConfigurableSchedule {
	id: string;
	name: string;
	enabled: boolean;
	allocationMode: string;
	feedingRatePct: number;
	daysOfWeek: number;
	feedProfileId: string;
	calibrationRunId: string | null;
	feedProfile: { id: string; name: string; archivedAt: string | null };
	allocations: Array<{ timeLocal: string; grams: number }>;
}

export interface ConfigurableVersion {
	id: string;
	version: number;
	status: string;
	createdAt: string;
	acknowledgedAt: string | null;
	error: string | null;
	payloadVersion: number;
	paused: boolean;
}

interface ConfigurableFeedingPanelProps {
	deviceId: string;
	canWrite: boolean;
	initialProfiles: ConfigurableProfile[];
	initialCalibrations: ConfigurableCalibration[];
	initialSchedules: ConfigurableSchedule[];
	initialVersions: ConfigurableVersion[];
}

interface AllocationDraft {
	id: string;
	timeLocal: string;
	grams: string;
}

function initialAllocations(): AllocationDraft[] {
	return [
		{ id: "alloc-1", timeLocal: "06:00", grams: "" },
		{ id: "alloc-2", timeLocal: "18:00", grams: "" },
	];
}

const WEEKDAYS = [
	{ key: "mon", bit: 1 },
	{ key: "tue", bit: 2 },
	{ key: "wed", bit: 4 },
	{ key: "thu", bit: 8 },
	{ key: "fri", bit: 16 },
	{ key: "sat", bit: 32 },
	{ key: "sun", bit: 64 },
] as const;

function formatNumber(value: number, maximumFractionDigits = 2): string {
	return new Intl.NumberFormat(undefined, { maximumFractionDigits }).format(value);
}

function daySummary(daysOfWeek: number, t: (key: string) => string): string {
	if (daysOfWeek === 127) return t("schedules.allDays");
	return WEEKDAYS.filter((day) => (daysOfWeek & day.bit) !== 0)
		.map((day) => t(`schedules.weekday.${day.key}`))
		.join(", ");
}

export function ConfigurableFeedingPanel({
	deviceId,
	canWrite,
	initialProfiles,
	initialCalibrations,
	initialSchedules,
	initialVersions,
}: ConfigurableFeedingPanelProps) {
	const t = useTranslations("feedingConfig");
	const tSel = useTranslations("feedSelection");
	const tSchedule = useTranslations("dashboard.schedule");
	const tDates = useTranslations("dates");
	const router = useRouter();
	const [isPending, startTransition] = useTransition();

	const [profiles, setProfiles] = useState(initialProfiles);
	const [confirmProfileDeleteId, setConfirmProfileDeleteId] = useState<string | null>(null);
	const [calibrations, setCalibrations] = useState(initialCalibrations);
	const [schedules, setSchedules] = useState(initialSchedules);
	const [versions, setVersions] = useState(initialVersions);
	useEffect(() => setProfiles(initialProfiles), [initialProfiles]);
	useEffect(() => setCalibrations(initialCalibrations), [initialCalibrations]);
	useEffect(() => setSchedules(initialSchedules), [initialSchedules]);
	useEffect(() => setVersions(initialVersions), [initialVersions]);

	const [statusMessage, setStatusMessage] = useState<string | null>(null);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);

	async function runServerAction<T extends { success: boolean; error?: string }>(
		action: () => Promise<T>,
		fallback: string,
	): Promise<T | null> {
		try {
			return await action();
		} catch (error) {
			setErrorMessage(error instanceof Error && error.message ? error.message : fallback);
			return null;
		}
	}

	const activeProfiles = profiles.filter((profile) => !profile.archivedAt);
	const [selectedProfileId, setSelectedProfileId] = useState(
		initialProfiles.find((profile) => !profile.archivedAt)?.id ?? initialProfiles[0]?.id ?? "",
	);
	const selectedProfile = profiles.find((profile) => profile.id === selectedProfileId) ?? null;
	const selectedCalibrations = calibrations.filter(
		(calibration) => calibration.feedProfileId === selectedProfileId,
	);
	const approvedSelectedCalibrations = selectedCalibrations.filter(
		(calibration) => calibration.accepted && calibration.gramsPerSecond !== null,
	);
	const latestAccepted = approvedSelectedCalibrations[0] ?? null;

	// Profile form.
	const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
	const [profileName, setProfileName] = useState("");
	const [profileClassification, setProfileClassification] = useState("");
	const [profileMin, setProfileMin] = useState("");
	const [profileMax, setProfileMax] = useState("");
	const [profilePellet, setProfilePellet] = useState("");
	const [profileDescription, setProfileDescription] = useState("");

	function resetProfileForm() {
		setEditingProfileId(null);
		setProfileName("");
		setProfileClassification("");
		setProfileMin("");
		setProfileMax("");
		setProfilePellet("");
		setProfileDescription("");
	}

	function startEditProfile(profile: ConfigurableProfile) {
		setEditingProfileId(profile.id);
		setProfileName(profile.name);
		setProfileClassification(profile.classification);
		setProfileMin(profile.minAvgWeightG === null ? "" : String(profile.minAvgWeightG));
		setProfileMax(profile.maxAvgWeightG === null ? "" : String(profile.maxAvgWeightG));
		setProfilePellet(profile.pelletSizeMm === null ? "" : String(profile.pelletSizeMm));
		setProfileDescription(profile.description ?? "");
	}

	function submitProfile(event: React.FormEvent) {
		event.preventDefault();
		setErrorMessage(null);
		setStatusMessage(null);
		const pelletSizeMm = profilePellet.trim() === "" ? null : Number(profilePellet);
		const minAvgWeightG = profileMin.trim() === "" ? null : Number(profileMin);
		const maxAvgWeightG = profileMax.trim() === "" ? null : Number(profileMax);
		const input = {
			deviceId,
			name: profileName,
			classification: profileClassification,
			minAvgWeightG,
			maxAvgWeightG,
			pelletSizeMm,
			description: profileDescription.trim() === "" ? null : profileDescription,
		};
		startTransition(async () => {
			const result = await runServerAction(
				() =>
					editingProfileId ? updateFeedProfile(editingProfileId, input) : createFeedProfile(input),
				t("feedProfiles.error"),
			);
			if (!result) return;
			if (!result.success) {
				setErrorMessage(result.error || t("feedProfiles.error"));
				return;
			}
			const saved: ConfigurableProfile = {
				id: result.profile.id,
				name: result.profile.name,
				classification: result.profile.classification,
				minAvgWeightG: result.profile.minAvgWeightG,
				maxAvgWeightG: result.profile.maxAvgWeightG,
				pelletSizeMm: result.profile.pelletSizeMm,
				description: result.profile.description,
				archivedAt: result.profile.archivedAt,
			};
			setProfiles((current) => {
				const exists = current.some((profile) => profile.id === saved.id);
				return exists
					? current.map((profile) => (profile.id === saved.id ? saved : profile))
					: [...current, saved];
			});
			if (!selectedProfileId) setSelectedProfileId(saved.id);
			if (!scheduleProfileId) setScheduleProfileId(saved.id);
			resetProfileForm();
			setStatusMessage(t("feedProfiles.saveSuccess"));
		});
	}

	/**
	 * #1046: one tap creates a standard feed type (SMASS, Starter, Grower,
	 * Finisher) so each type gets its own calibration slot without the farmer
	 * having to invent names. Types already covered are not offered twice.
	 */
	function quickAddDefaultType(key: DefaultFeedTypeKey) {
		setErrorMessage(null);
		setStatusMessage(null);
		const input = defaultFeedTypeInput(key);
		startTransition(async () => {
			const result = await runServerAction(
				() =>
					createFeedProfile({
						deviceId,
						name: input.name,
						classification: input.classification,
						minAvgWeightG: input.minAvgWeightG,
						maxAvgWeightG: input.maxAvgWeightG,
						pelletSizeMm: null,
						description: input.description,
					}),
				t("feedProfiles.error"),
			);
			if (!result) return;
			if (!result.success) {
				setErrorMessage(result.error || t("feedProfiles.error"));
				return;
			}
			const saved: ConfigurableProfile = {
				id: result.profile.id,
				name: result.profile.name,
				classification: result.profile.classification,
				minAvgWeightG: result.profile.minAvgWeightG,
				maxAvgWeightG: result.profile.maxAvgWeightG,
				pelletSizeMm: result.profile.pelletSizeMm,
				description: result.profile.description,
				archivedAt: result.profile.archivedAt,
			};
			setProfiles((current) => {
				const exists = current.some((profile) => profile.id === saved.id);
				return exists
					? current.map((profile) => (profile.id === saved.id ? saved : profile))
					: [...current, saved];
			});
			if (!selectedProfileId) setSelectedProfileId(saved.id);
			setStatusMessage(t("feedProfiles.saveSuccess"));
		});
	}

	function submitArchiveProfile(profileId: string) {
		setErrorMessage(null);
		setStatusMessage(null);
		startTransition(async () => {
			const result = await runServerAction(
				() => archiveFeedProfile(profileId, deviceId),
				t("feedProfiles.error"),
			);
			if (!result) return;
			if (!result.success) {
				setErrorMessage(result.error || t("feedProfiles.error"));
				return;
			}
			setProfiles((current) =>
				current.map((profile) =>
					profile.id === profileId
						? { ...profile, archivedAt: result.profile.archivedAt }
						: profile,
				),
			);
			setStatusMessage(t("feedProfiles.archiveSuccess"));
		});
	}

	function submitRestoreProfile(profileId: string) {
		setErrorMessage(null);
		setStatusMessage(null);
		startTransition(async () => {
			const result = await runServerAction(
				() => restoreFeedProfile(profileId, deviceId),
				t("feedProfiles.error"),
			);
			if (!result) return;
			if (!result.success) {
				setErrorMessage(result.error || t("feedProfiles.error"));
				return;
			}
			setProfiles((current) =>
				current.map((profile) =>
					profile.id === profileId ? { ...profile, archivedAt: null } : profile,
				),
			);
			setStatusMessage(t("feedProfiles.restoreSuccess"));
		});
	}

	function submitDeleteProfile(profileId: string) {
		setErrorMessage(null);
		setStatusMessage(null);
		setConfirmProfileDeleteId(null);
		startTransition(async () => {
			const result = await runServerAction(
				() => deleteFeedProfile(profileId, deviceId),
				t("feedProfiles.error"),
			);
			if (!result) return;
			if (!result.success) {
				setErrorMessage(result.error || t("feedProfiles.error"));
				return;
			}
			if (result.deleted) {
				setProfiles((current) => current.filter((profile) => profile.id !== profileId));
				if (selectedProfileId === profileId) setSelectedProfileId("");
				setStatusMessage(t("feedProfiles.deleteSuccess"));
				return;
			}
			setProfiles((current) =>
				current.map((profile) =>
					profile.id === profileId
						? { ...profile, archivedAt: result.profile?.archivedAt ?? new Date().toISOString() }
						: profile,
				),
			);
			setStatusMessage(t("feedProfiles.deleteArchived"));
		});
	}

	// Calibration form.
	const [calibrationDurationMs, setCalibrationDurationMs] = useState("10000");
	const [calibrationMeasuredGrams, setCalibrationMeasuredGrams] = useState("100");

	function submitCalibration(event: React.FormEvent) {
		event.preventDefault();
		if (!selectedProfileId) return;
		setErrorMessage(null);
		setStatusMessage(null);
		const input = {
			deviceId,
			feedProfileId: selectedProfileId,
			durationMs: Number(calibrationDurationMs),
			measuredGrams: Number(calibrationMeasuredGrams),
		};
		startTransition(async () => {
			const result = await runServerAction(
				() => createCalibrationRun(input),
				t("calibrations.error"),
			);
			if (!result) return;
			if (!result.success) {
				setErrorMessage(result.error || t("calibrations.error"));
				return;
			}
			const saved: ConfigurableCalibration = {
				id: result.calibration.id,
				feedProfileId: result.calibration.feedProfileId,
				durationMs: result.calibration.durationMs,
				measuredGrams: result.calibration.measuredGrams,
				gramsPerSecond: result.calibration.gramsPerSecond,
				accepted: result.calibration.accepted,
				createdAt: result.calibration.createdAt,
			};
			setCalibrations((current) => [saved, ...current]);
			setStatusMessage(t("calibrations.saveSuccess"));
		});
	}

	function submitApproveCalibration(calibrationId: string) {
		setErrorMessage(null);
		setStatusMessage(null);
		startTransition(async () => {
			const result = await runServerAction(
				() => approveCalibrationRun(calibrationId),
				t("calibrations.error"),
			);
			if (!result) return;
			if (!result.success) {
				setErrorMessage(result.error || t("calibrations.error"));
				return;
			}
			setCalibrations((current) =>
				current.map((calibration) =>
					calibration.id === calibrationId ? { ...calibration, accepted: true } : calibration,
				),
			);
			setStatusMessage(t("calibrations.approveSuccess"));
		});
	}

	// Schedule form.
	const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
	const [scheduleName, setScheduleName] = useState("");
	const [scheduleProfileId, setScheduleProfileId] = useState(
		initialProfiles.find((profile) => !profile.archivedAt)?.id ?? "",
	);
	const [scheduleRatePct, setScheduleRatePct] = useState("2");
	const [scheduleMode, setScheduleMode] = useState<"equal" | "custom">("equal");
	const [scheduleDays, setScheduleDays] = useState(127);
	const [scheduleEnabled, setScheduleEnabled] = useState(true);
	const [scheduleCalibrationId, setScheduleCalibrationId] = useState("");
	const [scheduleAllocations, setScheduleAllocations] =
		useState<AllocationDraft[]>(initialAllocations);
	const nextAllocationId = useRef(3);
	const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	function resetScheduleForm() {
		setEditingScheduleId(null);
		setScheduleName("");
		setScheduleProfileId(profiles.find((profile) => !profile.archivedAt)?.id ?? "");
		setScheduleRatePct("2");
		setScheduleMode("equal");
		setScheduleDays(127);
		setScheduleEnabled(true);
		setScheduleCalibrationId("");
		nextAllocationId.current = 3;
		setScheduleAllocations(initialAllocations());
	}

	function startEditSchedule(schedule: ConfigurableSchedule) {
		setEditingScheduleId(schedule.id);
		setScheduleName(schedule.name);
		setScheduleProfileId(schedule.feedProfileId);
		setScheduleRatePct(String(schedule.feedingRatePct));
		setScheduleMode(schedule.allocationMode === "custom" ? "custom" : "equal");
		setScheduleDays(schedule.daysOfWeek);
		setScheduleEnabled(schedule.enabled);
		setScheduleCalibrationId(schedule.calibrationRunId ?? "");
		setScheduleAllocations(
			schedule.allocations.length > 0
				? schedule.allocations.map((allocation, index) => ({
						id: `edit-${schedule.id}-${index}`,
						timeLocal: allocation.timeLocal,
						grams: schedule.allocationMode === "custom" ? String(allocation.grams) : "",
					}))
				: [{ id: `edit-${schedule.id}-0`, timeLocal: "06:00", grams: "" }],
		);
		setErrorMessage(null);
		setStatusMessage(null);
		setNotice(null);
	}

	function updateAllocation(index: number, patch: Partial<AllocationDraft>) {
		setScheduleAllocations((current) =>
			current.map((allocation, i) => (i === index ? { ...allocation, ...patch } : allocation)),
		);
	}

	function submitSchedule(event: React.FormEvent) {
		event.preventDefault();
		setErrorMessage(null);
		setStatusMessage(null);
		setNotice(null);
		const allocations = scheduleAllocations.map((allocation) => ({
			timeLocal: allocation.timeLocal,
			grams: scheduleMode === "custom" ? Number(allocation.grams) : null,
		}));
		const input = {
			deviceId,
			name: scheduleName,
			enabled: scheduleEnabled,
			allocationMode: scheduleMode,
			feedingRatePct: Number(scheduleRatePct),
			daysOfWeek: scheduleDays,
			feedProfileId: scheduleProfileId,
			calibrationRunId: scheduleCalibrationId || null,
			allocations,
		};
		startTransition(async () => {
			const result = await runServerAction(
				() =>
					editingScheduleId
						? updateFeedingSchedule(editingScheduleId, input)
						: createFeedingSchedule(input),
				t("schedules.error"),
			);
			if (!result) return;
			if (!result.success) {
				setErrorMessage(result.error || t("schedules.error"));
				return;
			}
			setStatusMessage(t("schedules.saveSuccess"));
			if (result.requiresV2) setNotice(t("requiresV2"));
			resetScheduleForm();
			router.refresh();
		});
	}

	function toggleSchedule(schedule: ConfigurableSchedule) {
		setErrorMessage(null);
		setStatusMessage(null);
		setNotice(null);
		startTransition(async () => {
			const result = await runServerAction(
				() => setFeedingScheduleEnabled(schedule.id, !schedule.enabled),
				t("schedules.error"),
			);
			if (!result) return;
			if (!result.success) {
				setErrorMessage(result.error || t("schedules.error"));
				return;
			}
			setSchedules((current) =>
				current.map((item) =>
					item.id === schedule.id ? { ...item, enabled: !item.enabled } : item,
				),
			);
			setStatusMessage(t("schedules.toggleSuccess"));
			if (result.requiresV2) setNotice(t("requiresV2"));
			router.refresh();
		});
	}

	function removeSchedule(scheduleId: string) {
		setConfirmDeleteId(null);
		setErrorMessage(null);
		setStatusMessage(null);
		setNotice(null);
		startTransition(async () => {
			const result = await runServerAction(
				() => deleteFeedingSchedule(scheduleId),
				t("schedules.error"),
			);
			if (!result) return;
			if (!result.success) {
				setErrorMessage(result.error || t("schedules.error"));
				return;
			}
			setSchedules((current) => current.filter((item) => item.id !== scheduleId));
			setStatusMessage(t("schedules.deleteSuccess"));
			if (result.requiresV2) setNotice(t("requiresV2"));
			router.refresh();
		});
	}

	function forceResync() {
		setErrorMessage(null);
		setStatusMessage(null);
		setNotice(null);
		startTransition(async () => {
			const result = await runServerAction(
				() => forceResyncDeviceConfig(deviceId),
				tSchedule("error"),
			);
			if (!result) return;
			if (!result.success) {
				setErrorMessage(result.error || tSchedule("error"));
				return;
			}
			setStatusMessage(tSchedule("saved"));
			if (result.requiresV2) setNotice(t("requiresV2"));
			router.refresh();
		});
	}

	const editingSchedule = schedules.find((schedule) => schedule.id === editingScheduleId) ?? null;
	const selectedScheduleProfileCalibrations = calibrations.filter(
		(calibration) =>
			calibration.feedProfileId === scheduleProfileId &&
			calibration.accepted &&
			calibration.gramsPerSecond !== null,
	);

	return (
		<section className="space-y-6 rounded-xl border border-gray-100 bg-white p-6 shadow-sm dark:border-gray-700/50 dark:bg-gray-900">
			<header className="space-y-1">
				<h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{t("title")}</h2>
				<p className="text-sm text-gray-500 dark:text-gray-400">{t("desc")}</p>
			</header>

			{statusMessage && (
				<div
					role="status"
					className="flex items-start gap-2 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800 dark:border-green-500/30 dark:bg-green-500/10 dark:text-green-200"
				>
					<CheckCircle2 size={16} className="mt-0.5 shrink-0" />
					<span>{statusMessage}</span>
				</div>
			)}
			{errorMessage && (
				<div
					role="alert"
					className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-200"
				>
					<XCircle size={16} className="mt-0.5 shrink-0" />
					<span>{errorMessage}</span>
				</div>
			)}
			{notice && (
				<div
					role="note"
					className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200"
				>
					{notice}
				</div>
			)}

			{/* Feed profiles */}
			<div className="space-y-3">
				<h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">
					{t("feedProfiles.title")}
				</h3>
				{profiles.length === 0 ? (
					<p className="text-sm text-gray-500 dark:text-gray-400">{t("feedProfiles.empty")}</p>
				) : (
					<ul className="grid gap-3 md:grid-cols-2">
						{profiles.map((profile) => {
							const archived = Boolean(profile.archivedAt);
							const selected = profile.id === selectedProfileId;
							return (
								<li
									key={profile.id}
									className="rounded-lg border border-gray-100 p-3 text-sm dark:border-gray-700/60"
								>
									<div className="flex items-start justify-between gap-2">
										<div className="min-w-0">
											<p className="font-semibold text-gray-900 dark:text-gray-100">
												{profile.name}
											</p>
											<p className="text-xs text-gray-500 dark:text-gray-400">
												{profile.classification}
												{profile.pelletSizeMm !== null
													? ` · ${formatNumber(profile.pelletSizeMm)} mm`
													: ""}
											</p>
											{profile.minAvgWeightG !== null && (
												<p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
													{t("feedProfiles.growthBand", {
														min: formatNumber(profile.minAvgWeightG),
														max:
															profile.maxAvgWeightG === null
																? "∞"
																: formatNumber(profile.maxAvgWeightG),
													})}
												</p>
											)}
											{profile.description && (
												<p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
													{profile.description}
												</p>
											)}
										</div>
										{archived && (
											<span className="shrink-0 rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-semibold text-gray-600 dark:bg-white/10 dark:text-gray-300">
												{t("feedProfiles.archived")}
											</span>
										)}
									</div>
									<div className="mt-3 flex flex-wrap gap-2">
										<button
											type="button"
											onClick={() => setSelectedProfileId(profile.id)}
											aria-pressed={selected}
											className="rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
											disabled={!canWrite || isPending}
										>
											{selected ? t("feedProfiles.selected") : t("feedProfiles.calibrate")}
										</button>
										{!archived && canWrite && (
											<>
												<button
													type="button"
													onClick={() => startEditProfile(profile)}
													disabled={isPending}
													className="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
												>
													<Pencil size={12} />
													{t("feedProfiles.edit")}
												</button>
												<button
													type="button"
													onClick={() => submitArchiveProfile(profile.id)}
													disabled={isPending}
													className="rounded-md border border-amber-200 px-2.5 py-1 text-xs font-medium text-amber-700 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-500/30 dark:text-amber-300 dark:hover:bg-amber-500/10"
												>
													{t("feedProfiles.archive")}
												</button>
												{confirmProfileDeleteId === profile.id ? (
													<>
														<button
															type="button"
															onClick={() => submitDeleteProfile(profile.id)}
															disabled={isPending}
															className="rounded-md border border-red-300 bg-red-50 px-2.5 py-1 text-xs font-medium text-red-700 disabled:opacity-50 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300"
														>
															{t("feedProfiles.deleteConfirm")}
														</button>
														<button
															type="button"
															onClick={() => setConfirmProfileDeleteId(null)}
															disabled={isPending}
															className="rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200"
														>
															{t("feedProfiles.cancel")}
														</button>
													</>
												) : (
													<button
														type="button"
														onClick={() => setConfirmProfileDeleteId(profile.id)}
														disabled={isPending}
														className="inline-flex items-center gap-1 rounded-md border border-red-200 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-500/30 dark:text-red-300 dark:hover:bg-red-500/10"
													>
														<Trash2 size={12} />
														{t("feedProfiles.deleteType")}
													</button>
												)}
											</>
										)}
										{archived && canWrite && (
											<>
												<button
													type="button"
													onClick={() => submitRestoreProfile(profile.id)}
													disabled={isPending}
													className="rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
												>
													{t("feedProfiles.restore")}
												</button>
												{confirmProfileDeleteId === profile.id ? (
													<>
														<button
															type="button"
															onClick={() => submitDeleteProfile(profile.id)}
															disabled={isPending}
															className="rounded-md border border-red-300 bg-red-50 px-2.5 py-1 text-xs font-medium text-red-700 disabled:opacity-50 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300"
														>
															{t("feedProfiles.deleteConfirm")}
														</button>
														<button
															type="button"
															onClick={() => setConfirmProfileDeleteId(null)}
															disabled={isPending}
															className="rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200"
														>
															{t("feedProfiles.cancel")}
														</button>
													</>
												) : (
													<button
														type="button"
														onClick={() => setConfirmProfileDeleteId(profile.id)}
														disabled={isPending}
														className="inline-flex items-center gap-1 rounded-md border border-red-200 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-500/30 dark:text-red-300 dark:hover:bg-red-500/10"
													>
														<Trash2 size={12} />
														{t("feedProfiles.deleteType")}
													</button>
												)}
											</>
										)}
									</div>
								</li>
							);
						})}
					</ul>
				)}

				{/* #1046: standard feed types, added with one tap. Each profile
				    keeps its own calibration run, so Grower's numbers are
				    untouched when SMASS/Starter/Finisher are created. */}
				{canWrite && missingDefaultFeedTypes(activeProfiles).length > 0 && (
					<div className="flex flex-wrap items-center gap-2">
						<span className="text-xs font-medium text-gray-500 dark:text-gray-400">
							{tSel("quickAdd")}
						</span>
						{missingDefaultFeedTypes(activeProfiles).map((key) => (
							<button
								key={key}
								type="button"
								onClick={() => quickAddDefaultType(key)}
								disabled={isPending}
								className="rounded-full border border-[#0A3D62]/30 px-3 py-1 text-xs font-bold text-[#0A3D62] transition-colors hover:bg-[#0A3D62]/5 disabled:cursor-not-allowed disabled:opacity-50 dark:border-[#8fc0ea]/40 dark:text-[#8fc0ea] dark:hover:bg-[#8fc0ea]/10"
							>
								{getDefaultFeedType(key).label}
							</button>
						))}
					</div>
				)}

				{canWrite && (
					<form
						onSubmit={submitProfile}
						className="grid gap-3 rounded-lg border border-gray-100 bg-gray-50/60 p-4 md:grid-cols-2 dark:border-gray-700/60 dark:bg-white/5"
					>
						<h4 className="md:col-span-2 text-sm font-semibold text-gray-800 dark:text-gray-200">
							{editingProfileId ? t("feedProfiles.editTitle") : t("feedProfiles.createTitle")}
						</h4>
						<label className="flex flex-col gap-1 text-sm">
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("feedProfiles.name")}
							</span>
							<input
								value={profileName}
								onChange={(event) => setProfileName(event.target.value)}
								required
								maxLength={120}
								className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
							/>
						</label>
						<label className="flex flex-col gap-1 text-sm">
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("feedProfiles.classification")}
							</span>
							<input
								value={profileClassification}
								onChange={(event) => setProfileClassification(event.target.value)}
								required
								maxLength={80}
								className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
							/>
						</label>
						<label className="flex flex-col gap-1 text-sm">
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("feedProfiles.minAvgWeight")}
							</span>
							<input
								type="number"
								min="0"
								step="1"
								value={profileMin}
								onChange={(event) => setProfileMin(event.target.value)}
								className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
							/>
						</label>
						<label className="flex flex-col gap-1 text-sm">
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("feedProfiles.maxAvgWeight")}
							</span>
							<input
								type="number"
								min="0"
								step="1"
								value={profileMax}
								onChange={(event) => setProfileMax(event.target.value)}
								placeholder={t("feedProfiles.noUpperLimit")}
								className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
							/>
						</label>
						<p className="md:col-span-2 text-xs text-gray-500 dark:text-gray-400">
							{t("feedProfiles.bandHint")}
						</p>
						<label className="flex flex-col gap-1 text-sm">
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("feedProfiles.pelletSize")}
							</span>
							<input
								type="number"
								min="0"
								step="0.1"
								value={profilePellet}
								onChange={(event) => setProfilePellet(event.target.value)}
								className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
							/>
						</label>
						<label className="flex flex-col gap-1 text-sm">
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("feedProfiles.description")}
							</span>
							<input
								value={profileDescription}
								onChange={(event) => setProfileDescription(event.target.value)}
								maxLength={1000}
								className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
							/>
						</label>
						<div className="flex gap-2 md:col-span-2">
							<button
								type="submit"
								disabled={isPending}
								className="inline-flex items-center gap-2 rounded-lg bg-[var(--ofd-base)] px-4 py-2 text-sm font-medium text-white hover:bg-[#1a4a6e] disabled:opacity-50"
							>
								{isPending ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
								{editingProfileId ? t("feedProfiles.save") : t("feedProfiles.create")}
							</button>
							{editingProfileId && (
								<button
									type="button"
									onClick={resetProfileForm}
									className="rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
								>
									{t("feedProfiles.cancel")}
								</button>
							)}
						</div>
					</form>
				)}
			</div>

			{/* Calibration */}
			<div className="space-y-3">
				<h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">
					{t("calibrations.title")}
				</h3>
				{selectedProfile ? (
					<>
						<p className="text-sm text-gray-600 dark:text-gray-300">
							{t("calibrations.for", { name: selectedProfile.name })}
						</p>
						{latestAccepted && latestAccepted.gramsPerSecond !== null ? (
							<p className="text-sm font-medium text-green-700 dark:text-green-300">
								{t("calibrations.latestAccepted", {
									rate: formatNumber(latestAccepted.gramsPerSecond, 3),
								})}
							</p>
						) : (
							<p className="text-sm text-amber-700 dark:text-amber-300">
								{t("calibrations.noAccepted")}
							</p>
						)}
						{canWrite && !selectedProfile.archivedAt && (
							<form
								onSubmit={submitCalibration}
								className="grid gap-3 rounded-lg border border-gray-100 bg-gray-50/60 p-4 md:grid-cols-3 dark:border-gray-700/60 dark:bg-white/5"
							>
								<label className="flex flex-col gap-1 text-sm">
									<span className="font-medium text-gray-700 dark:text-gray-300">
										{t("calibrations.duration")}
									</span>
									<input
										type="number"
										min="1"
										step="1"
										value={calibrationDurationMs}
										onChange={(event) => setCalibrationDurationMs(event.target.value)}
										required
										className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
									/>
								</label>
								<label className="flex flex-col gap-1 text-sm">
									<span className="font-medium text-gray-700 dark:text-gray-300">
										{t("calibrations.measured")}
									</span>
									<input
										type="number"
										min="0"
										step="0.01"
										value={calibrationMeasuredGrams}
										onChange={(event) => setCalibrationMeasuredGrams(event.target.value)}
										required
										className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
									/>
								</label>
								<div className="flex items-end">
									<button
										type="submit"
										disabled={isPending}
										className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[var(--ofd-base)] px-4 py-2 text-sm font-medium text-white hover:bg-[#1a4a6e] disabled:opacity-50"
									>
										{isPending ? (
											<Loader2 size={15} className="animate-spin" />
										) : (
											<Plus size={15} />
										)}
										{t("calibrations.create")}
									</button>
								</div>
							</form>
						)}
						{selectedCalibrations.length === 0 ? (
							<p className="text-sm text-gray-500 dark:text-gray-400">{t("calibrations.empty")}</p>
						) : (
							<ul className="space-y-2">
								{selectedCalibrations.map((calibration) => (
									<li
										key={calibration.id}
										className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-100 px-3 py-2 text-sm dark:border-gray-700/60"
									>
										<div>
											<p className="font-medium text-gray-800 dark:text-gray-200">
												{calibration.gramsPerSecond !== null
													? t("calibrations.rate", {
															rate: formatNumber(calibration.gramsPerSecond, 3),
														})
													: t("calibrations.pending")}
											</p>
											<p className="text-xs text-gray-500 dark:text-gray-400">
												{calibration.durationMs !== null
													? t("calibrations.durationValue", {
															ms: calibration.durationMs,
														})
													: ""}{" "}
												·{" "}
												{t("calibrations.measuredValue", {
													grams: formatNumber(calibration.measuredGrams),
												})}{" "}
												·{" "}
												{t("calibrations.date", {
													date: formatFarmDateTime(new Date(calibration.createdAt), tDates).full,
												})}
											</p>
										</div>
										{calibration.accepted ? (
											<span className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-semibold text-green-700 dark:bg-green-500/15 dark:text-green-300">
												{t("calibrations.approved")}
											</span>
										) : (
											<div className="flex items-center gap-2">
												<span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
													{t("calibrations.pending")}
												</span>
												{canWrite && (
													<button
														type="button"
														onClick={() => submitApproveCalibration(calibration.id)}
														disabled={isPending}
														className="rounded-md border border-green-200 px-2.5 py-1 text-xs font-medium text-green-700 hover:bg-green-50 disabled:opacity-50 dark:border-green-500/30 dark:text-green-300 dark:hover:bg-green-500/10"
													>
														{t("calibrations.approve")}
													</button>
												)}
											</div>
										)}
									</li>
								))}
							</ul>
						)}
					</>
				) : (
					<p className="text-sm text-gray-500 dark:text-gray-400">{t("feedProfiles.empty")}</p>
				)}
			</div>

			{/* Schedules */}
			<div className="space-y-3" data-help="schedule-editor">
				<h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">
					{t("schedules.title")}
				</h3>
				{schedules.length === 0 ? (
					<p className="text-sm text-gray-500 dark:text-gray-400">{t("schedules.empty")}</p>
				) : (
					<ul className="space-y-2">
						{schedules.map((schedule) => {
							const customGrams = schedule.allocations.reduce(
								(sum, allocation) => sum + allocation.grams,
								0,
							);
							return (
								<li
									key={schedule.id}
									className="rounded-lg border border-gray-100 p-3 text-sm dark:border-gray-700/60"
								>
									<div className="flex flex-wrap items-start justify-between gap-2">
										<div>
											<p className="font-semibold text-gray-900 dark:text-gray-100">
												{schedule.name}{" "}
												<span
													className={`ml-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
														schedule.enabled
															? "bg-green-100 text-green-700 dark:bg-green-500/15 dark:text-green-300"
															: "bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-gray-300"
													}`}
												>
													{schedule.enabled ? t("schedules.enabled") : t("schedules.disabled")}
												</span>
											</p>
											<p className="text-xs text-gray-500 dark:text-gray-400">
												{schedule.feedProfile.name} · {daySummary(schedule.daysOfWeek, t)} ·{" "}
												{schedule.allocationMode === "custom"
													? t("schedules.dailyTotal", {
															grams: formatNumber(customGrams),
															count: schedule.allocations.length,
														})
													: t("schedules.equalSummary", {
															count: schedule.allocations.length,
															rate: formatNumber(schedule.feedingRatePct),
														})}
											</p>
											<div className="mt-2 flex flex-wrap gap-1.5">
												{schedule.allocations.map((allocation) => (
													<span
														key={`${schedule.id}-${allocation.timeLocal}`}
														className="inline-flex items-center gap-1 rounded-md bg-gray-50 px-2 py-1 text-xs font-medium tabular-nums text-gray-700 ring-1 ring-gray-100 dark:bg-white/5 dark:text-gray-200 dark:ring-gray-700/60"
													>
														<Clock size={12} />
														{allocation.timeLocal}
														{schedule.allocationMode === "custom"
															? ` · ${formatNumber(allocation.grams)} g`
															: ""}
													</span>
												))}
											</div>
										</div>
										{canWrite && (
											<div className="flex flex-wrap items-center gap-2">
												<button
													type="button"
													onClick={() => toggleSchedule(schedule)}
													disabled={isPending}
													className="rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
												>
													{schedule.enabled ? t("schedules.disable") : t("schedules.enable")}
												</button>
												<button
													type="button"
													onClick={() => startEditSchedule(schedule)}
													disabled={isPending}
													className="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
												>
													<Pencil size={12} />
													{t("schedules.edit")}
												</button>
												{confirmDeleteId === schedule.id ? (
													<>
														<button
															type="button"
															onClick={() => removeSchedule(schedule.id)}
															disabled={isPending}
															className="rounded-md border border-red-200 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-500/30 dark:text-red-300 dark:hover:bg-red-500/10"
														>
															{t("schedules.confirmDelete")}
														</button>
														<button
															type="button"
															onClick={() => setConfirmDeleteId(null)}
															className="rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
														>
															{t("schedules.cancel")}
														</button>
													</>
												) : (
													<button
														type="button"
														onClick={() => setConfirmDeleteId(schedule.id)}
														disabled={isPending}
														className="inline-flex items-center gap-1 rounded-md border border-red-200 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-500/30 dark:text-red-300 dark:hover:bg-red-500/10"
													>
														<Trash2 size={12} />
														{t("schedules.delete")}
													</button>
												)}
											</div>
										)}
									</div>
								</li>
							);
						})}
					</ul>
				)}

				{canWrite && activeProfiles.length > 0 && (
					<form
						onSubmit={submitSchedule}
						className="grid gap-3 rounded-lg border border-gray-100 bg-gray-50/60 p-4 md:grid-cols-2 dark:border-gray-700/60 dark:bg-white/5"
					>
						<h4 className="md:col-span-2 text-sm font-semibold text-gray-800 dark:text-gray-200">
							{editingScheduleId ? t("schedules.editTitle") : t("schedules.createTitle")}
						</h4>
						<label className="flex flex-col gap-1 text-sm">
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("schedules.name")}
							</span>
							<input
								value={scheduleName}
								onChange={(event) => setScheduleName(event.target.value)}
								required
								maxLength={120}
								className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
							/>
						</label>
						<label className="flex flex-col gap-1 text-sm">
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("schedules.feedProfile")}
							</span>
							<select
								value={scheduleProfileId}
								onChange={(event) => {
									setScheduleProfileId(event.target.value);
									setScheduleCalibrationId("");
								}}
								required
								className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
							>
								<option value="">{t("schedules.feedProfile")}</option>
								{profiles
									.filter(
										(profile) =>
											!profile.archivedAt ||
											profile.id === scheduleProfileId ||
											profile.id === editingSchedule?.feedProfileId,
									)
									.map((profile) => (
										<option key={profile.id} value={profile.id}>
											{profile.name}
											{profile.archivedAt ? ` (${t("feedProfiles.archived")})` : ""}
										</option>
									))}
							</select>
						</label>
						<label className="flex flex-col gap-1 text-sm">
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("schedules.feedingRate")}
							</span>
							<input
								id="feedingRate"
								type="number"
								min="0.1"
								max="100"
								step="0.1"
								value={scheduleRatePct}
								onChange={(event) => setScheduleRatePct(event.target.value)}
								required
								className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
							/>
						</label>
						<label className="flex flex-col gap-1 text-sm">
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("schedules.allocationMode")}
							</span>
							<select
								value={scheduleMode}
								onChange={(event) =>
									setScheduleMode(event.target.value === "custom" ? "custom" : "equal")
								}
								className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
							>
								<option value="equal">{t("schedules.modeEqual")}</option>
								<option value="custom">{t("schedules.modeCustom")}</option>
							</select>
						</label>
						<label className="flex flex-col gap-1 text-sm">
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("schedules.calibration")}
							</span>
							<select
								value={scheduleCalibrationId}
								onChange={(event) => setScheduleCalibrationId(event.target.value)}
								className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
							>
								<option value="">{t("schedules.autoCalibration")}</option>
								{selectedScheduleProfileCalibrations.map((calibration) => (
									<option key={calibration.id} value={calibration.id}>
										{calibration.gramsPerSecond !== null
											? `${formatNumber(calibration.gramsPerSecond, 3)} g/s`
											: calibration.id}{" "}
										· {calibration.id.slice(0, 8)}
									</option>
								))}
							</select>
						</label>
						<fieldset className="md:col-span-2">
							<legend className="mb-2 text-sm font-medium text-gray-700 dark:text-gray-300">
								{t("schedules.days")}
							</legend>
							<div className="flex flex-wrap gap-2">
								{WEEKDAYS.map((day) => {
									const checked = (scheduleDays & day.bit) !== 0;
									return (
										<label
											key={day.key}
											className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-gray-200 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
										>
											<input
												type="checkbox"
												checked={checked}
												onChange={() => setScheduleDays((current) => current ^ day.bit)}
											/>
											{t(`schedules.weekday.${day.key}`)}
										</label>
									);
								})}
							</div>
						</fieldset>
						<label className="inline-flex items-center gap-2 text-sm md:col-span-2">
							<input
								type="checkbox"
								checked={scheduleEnabled}
								onChange={(event) => setScheduleEnabled(event.target.checked)}
							/>
							<span className="font-medium text-gray-700 dark:text-gray-300">
								{t("schedules.enabled")}
							</span>
						</label>
						<div className="space-y-2 md:col-span-2">
							<p className="text-sm font-medium text-gray-700 dark:text-gray-300">
								{t("schedules.time")}
							</p>
							{scheduleAllocations.map((allocation, index) => (
								<div key={allocation.id} className="flex flex-wrap items-end gap-2">
									<label className="flex flex-col gap-1 text-xs">
										<span className="text-gray-500 dark:text-gray-400">{t("schedules.time")}</span>
										<input
											type="time"
											value={allocation.timeLocal}
											onChange={(event) =>
												updateAllocation(index, { timeLocal: event.target.value })
											}
											required
											className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
										/>
									</label>
									{scheduleMode === "custom" && (
										<label className="flex flex-col gap-1 text-xs">
											<span className="text-gray-500 dark:text-gray-400">
												{t("schedules.grams")}
											</span>
											<input
												type="number"
												min="0.01"
												step="0.01"
												value={allocation.grams}
												onChange={(event) => updateAllocation(index, { grams: event.target.value })}
												required
												className="w-28 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
											/>
										</label>
									)}
									<button
										type="button"
										onClick={() =>
											setScheduleAllocations((current) => current.filter((_, i) => i !== index))
										}
										disabled={scheduleAllocations.length <= 1}
										aria-label={t("schedules.removeTime", { index: index + 1 })}
										className="rounded-md border border-gray-200 p-2 text-gray-600 hover:bg-gray-50 disabled:opacity-40 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-white/5"
									>
										<Trash2 size={14} />
									</button>
								</div>
							))}
							<button
								type="button"
								onClick={() =>
									setScheduleAllocations((current) => [
										...current,
										{
											id: `alloc-${nextAllocationId.current++}`,
											timeLocal: "12:00",
											grams: "",
										},
									])
								}
								disabled={scheduleAllocations.length >= 24}
								className="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
							>
								<Plus size={12} />
								{t("schedules.addTime")}
							</button>
						</div>
						<div className="flex gap-2 md:col-span-2">
							<button
								type="submit"
								disabled={isPending}
								data-help="schedule-save"
								className="inline-flex items-center gap-2 rounded-lg bg-[var(--ofd-base)] px-4 py-2 text-sm font-medium text-white hover:bg-[#1a4a6e] disabled:opacity-50"
							>
								{isPending ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
								{editingScheduleId ? t("schedules.save") : t("schedules.create")}
							</button>
							{editingScheduleId && (
								<button
									type="button"
									onClick={resetScheduleForm}
									className="rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
								>
									{t("schedules.cancel")}
								</button>
							)}
						</div>
					</form>
				)}
			</div>

			{/* Sync state */}
			<div className="space-y-3">
				<div className="flex items-center justify-between gap-2">
					<h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">
						{t("sync.title")}
					</h3>
					<div className="flex flex-wrap items-center gap-2">
						<button
							type="button"
							onClick={() => router.refresh()}
							disabled={isPending}
							className="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
						>
							<RefreshCw size={12} />
							{t("sync.refresh")}
						</button>
						<button
							type="button"
							onClick={forceResync}
							disabled={!canWrite || isPending}
							data-testid="force-resync-button"
							className="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-white/5"
						>
							{isPending ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
							{tSchedule("forceResync")}
						</button>
					</div>
				</div>
				<p className="text-xs text-gray-500 dark:text-gray-400">{t("sync.note")}</p>
				{versions.length === 0 ? (
					<p className="text-sm text-gray-500 dark:text-gray-400">{t("sync.empty")}</p>
				) : (
					<ul className="space-y-2">
						{versions.map((version) => (
							<li
								key={version.id}
								className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-100 px-3 py-2 text-sm dark:border-gray-700/60"
							>
								<div>
									<p className="font-medium text-gray-800 dark:text-gray-200">
										{t("sync.version", { version: version.version })}{" "}
										<span className="text-xs font-normal text-gray-500 dark:text-gray-400">
											· {t("sync.schema", { version: version.payloadVersion })}
										</span>
										{version.paused && (
											<span className="ml-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
												{t("sync.paused")}
											</span>
										)}
									</p>
									<p className="text-xs text-gray-500 dark:text-gray-400">
										{t("sync.created", {
											date: formatFarmDateTime(new Date(version.createdAt), tDates).full,
										})}
										{version.acknowledgedAt
											? ` · ${t("sync.acked", {
													date: formatFarmDateTime(new Date(version.acknowledgedAt), tDates).full,
												})}`
											: ""}
									</p>
									{version.error && (
										<p className="text-xs text-red-600 dark:text-red-400">
											{t("sync.errorDetail", { error: version.error })}
										</p>
									)}
								</div>
								<span
									className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
										version.status === "acked"
											? "bg-green-100 text-green-700 dark:bg-green-500/15 dark:text-green-300"
											: version.status === "failed"
												? "bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300"
												: version.status === "sent"
													? "bg-blue-100 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300"
													: "bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300"
									}`}
								>
									{version.status === "acked"
										? t("sync.statusAcked")
										: version.status === "failed"
											? t("sync.statusFailed")
											: version.status === "sent"
												? t("sync.statusSent")
												: t("sync.statusPending")}
								</span>
							</li>
						))}
					</ul>
				)}
			</div>
		</section>
	);
}
