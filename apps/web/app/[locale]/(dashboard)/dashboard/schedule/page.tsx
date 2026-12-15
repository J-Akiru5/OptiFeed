import { LogFeedDialog } from "@/components/LogFeedDialog";
import { ScheduleControls } from "@/components/ScheduleControls";
import { ScheduleEditor } from "@/components/ScheduleEditor";
import { ConfigurableFeedingPanel } from "@/components/feeding/configurable-feeding-panel";
import { FeedSelectionCard } from "@/components/feeding/feed-selection-card";
import { StuckRequestBanner } from "@/components/StuckRequestBanner";
import { TimeCalibrationForm } from "@/components/TimeCalibrationForm";
import {
	DashboardEmptyState,
	DashboardPageHeader,
	DashboardPageShell,
	ReadOnlyNotice,
} from "@/components/dashboard/dashboard-ui";
import { HealthNotice } from "@/components/feeder/health-notice";
import { SnapshotWriter } from "@/components/pwa/snapshot-writer";
import { getCurrentPermissions, writeCapabilities } from "@/lib/auth/permissions";
import { canWrite } from "@/lib/auth/session";
import { getDeviceHealthSafe } from "@/lib/device-health";
import { evaluateDeviceStatus, resolveRssiDbm } from "@/lib/device-status";
import { getFeedNowLimitForDevice } from "@/lib/feed/feed-now-limit";
import { loadActiveFeedType } from "@/lib/feeding/feed-selection";
import type { ScheduleSnapshotData } from "@/lib/offline/snapshots";
import { getActivePond } from "@/lib/pond-selection";
import prisma from "@/lib/prisma";
import { getDeviceStatusPolicy } from "@/lib/settings/device-status";
import { CalendarClock } from "lucide-react";
import { getTranslations } from "next-intl/server";

export const revalidate = 0;

const STALE_THRESHOLD_MS = 10 * 60 * 1000;

function fmtTime(date: Date): string {
	return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
}

export default async function SchedulePage() {
	const [t, tCommon] = await Promise.all([
		getTranslations("dashboard.schedule"),
		getTranslations("dashboard.common"),
	]);
	const pond = await getActivePond();

	if (!pond) {
		return (
			<div className="mx-auto max-w-2xl py-10">
				<DashboardEmptyState
					icon={CalendarClock}
					title={t("noPondData")}
					description={t("noDeviceDesc")}
				/>
			</div>
		);
	}

	const energyDevice = await prisma.energyDevice.findFirst({
		where: { pondId: pond.id },
		orderBy: { createdAt: "asc" },
		select: {
			id: true,
			label: true,
			lastSeenAt: true,
			isPaused: true,
			gramsPerFeeding: true,
			gramsPerSecond: true,
			dailyCapG: true,
			hopperCapacityG: true,
			feedLevelPercent: true,
			wifiRssiDbm: true,
			wifiRssiUpdatedAt: true,
		},
	});

	if (!energyDevice) {
		return (
			<div className="mx-auto max-w-2xl py-10">
				<DashboardEmptyState
					icon={CalendarClock}
					title={t("noDeviceTitle")}
					description={t("noDeviceDesc")}
				/>
			</div>
		);
	}

	// The Feed Now ceiling (issue #387 / #398): whatever is left of today's
	// daily allowance. The daily ceiling is the only gram cap.
	const feedNowLimit = await getFeedNowLimitForDevice(energyDevice);

	const [latestAppliedCommand, pendingCommands, stuckFeedRequests, stuckScheduleCommands] =
		await Promise.all([
			prisma.scheduleCommand.findFirst({
				where: { deviceId: energyDevice.id, status: "applied" },
				orderBy: { appliedAt: "desc" },
			}),
			prisma.scheduleCommand.findMany({
				where: { deviceId: energyDevice.id, status: { in: ["pending", "sent"] } },
				orderBy: { createdAt: "desc" },
				take: 1,
			}),
			// Stuck dispatched feed requests — picked up by device but never confirmed
			prisma.feedRequest.findMany({
				where: {
					deviceId: energyDevice.id,
					status: "dispatched",
					updatedAt: { lt: new Date(Date.now() - STALE_THRESHOLD_MS) },
				},
				orderBy: { createdAt: "asc" },
				take: 10,
				select: { id: true, grams: true, createdAt: true },
			}),
			// Stuck sent schedule commands — picked up by device but never acked
			prisma.scheduleCommand.findMany({
				where: {
					deviceId: energyDevice.id,
					status: "sent",
					updatedAt: { lt: new Date(Date.now() - STALE_THRESHOLD_MS) },
				},
				orderBy: { createdAt: "asc" },
				take: 5,
				select: { id: true, createdAt: true },
			}),
		]);

	const pendingCommand = pendingCommands.length > 0 ? pendingCommands[0] : null;

	const [feedProfiles, feedCalibrations, feedingSchedules, configVersions] = await Promise.all([
		prisma.feedProfile.findMany({
			where: { farmId: pond.farmId },
			orderBy: [{ name: "asc" }, { id: "asc" }],
		}),
		prisma.calibrationRun.findMany({
			where: {
				deviceId: energyDevice.id,
				feedProfile: { farmId: pond.farmId },
			},
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		}),
		prisma.feedingSchedule.findMany({
			where: { deviceId: energyDevice.id },
			include: {
				feedProfile: { select: { id: true, name: true, archivedAt: true } },
				allocations: { orderBy: [{ timeLocal: "asc" }, { sortOrder: "asc" }] },
			},
			orderBy: { createdAt: "asc" },
		}),
		prisma.deviceConfigVersion.findMany({
			where: { deviceId: energyDevice.id },
			orderBy: { version: "desc" },
			take: 8,
		}),
	]);

	// A schedule command still being delivered must not flip the page to offline
	// (#388). Only a recent command counts; a stale pending row is handled by the
	// stuck-request banner instead of masking a genuinely silent device.
	const statusPolicy = await getDeviceStatusPolicy();
	const deviceHealth = await getDeviceHealthSafe(energyDevice.id);
	const commandInFlight =
		!!pendingCommand && Date.now() - pendingCommand.updatedAt.getTime() <= STALE_THRESHOLD_MS;
	const connection = evaluateDeviceStatus({
		lastSeenAt: energyDevice.lastSeenAt,
		now: new Date(),
		policy: statusPolicy,
		rssiDbm: resolveRssiDbm({
			rssiDbm: energyDevice.wifiRssiDbm,
			updatedAt: energyDevice.wifiRssiUpdatedAt,
			policy: statusPolicy,
		}),
		inFlight: commandInFlight,
	});
	const deviceOffline = connection.isOffline;

	const serializeCommand = (cmd: typeof latestAppliedCommand) => {
		if (!cmd) return null;
		return {
			id: cmd.id,
			status: cmd.status,
			scheduleStart: fmtTime(cmd.scheduleStart),
			scheduleEnd: fmtTime(cmd.scheduleEnd),
			feedsPerDay: cmd.feedsPerDay,
			feedingRatePct: cmd.feedingRatePct,
			appliedAt: cmd.appliedAt?.toISOString() ?? null,
			deviceTime: cmd.deviceTime,
		};
	};

	// `pond.*` only reflects the current config when no EnergyDevice is paired;
	// otherwise the newest pending/sent command wins, then the last applied one.
	const currentCommand = serializeCommand(pendingCommand ?? latestAppliedCommand);
	// Mirror the server gates: requireWriteAccess() and then requirePermission()
	// on every control action. A revoked permission disables its controls here
	// instead of letting the farmer tap a button the action will refuse (#750).
	const [writeAccess, permissions] = await Promise.all([canWrite(), getCurrentPermissions()]);
	const can = writeCapabilities(writeAccess, permissions);

	// #1046: which feed type is active (automatic recommendation or the
	// farmer's manual pick), loaded once so the card and every confirmation
	// dialog below show the same answer.
	const feedSelection = await loadActiveFeedType({
		deviceId: energyDevice.id,
		pondId: pond.id,
		farmId: pond.farmId,
		profiles: feedProfiles.map((profile) => ({
			id: profile.id,
			name: profile.name,
			classification: profile.classification,
			minAvgWeightG: profile.minAvgWeightG,
			maxAvgWeightG: profile.maxAvgWeightG,
		})),
	});
	const activeFeedTypeName = feedSelection.active.label;
	const recommendedLabel = feedSelection.recommendedLabel;

	const scheduleSnapshot: ScheduleSnapshotData = {
		pondName: pond.name,
		deviceName: energyDevice.label ?? "Feeder",
		deviceStatus: connection.state,
		lastSeenAt: energyDevice.lastSeenAt?.toISOString() ?? null,
		scheduleStart: currentCommand?.scheduleStart ?? fmtTime(pond.scheduleStart),
		scheduleEnd: currentCommand?.scheduleEnd ?? fmtTime(pond.scheduleEnd),
		feedsPerDay: currentCommand?.feedsPerDay ?? pond.feedsPerDay,
		feedingRatePct: currentCommand?.feedingRatePct ?? pond.feedingRatePct,
		gramsPerFeeding: energyDevice.gramsPerFeeding,
		isPaused: energyDevice.isPaused,
		pendingCommandStatus: pendingCommand?.status ?? null,
		pendingCommandAt: pendingCommand?.createdAt?.toISOString() ?? null,
	};

	return (
		<DashboardPageShell className="space-y-8">
			<SnapshotWriter
				page="schedule"
				scope={pond.ownerId}
				pondId={pond.id}
				pondName={pond.name}
				data={scheduleSnapshot}
			/>
			<DashboardPageHeader
				icon={CalendarClock}
				title={t("title")}
				description={t("desc")}
				actions={
					<LogFeedDialog
						deviceId={energyDevice.id}
						canWrite={writeAccess}
						defaultGrams={energyDevice.gramsPerFeeding}
					/>
				}
			/>

			<HealthNotice health={deviceHealth} tone="themed" />

			{!writeAccess && (
				<ReadOnlyNotice title={tCommon("readOnlyTitle")} description={tCommon("readOnlyDesc")} />
			)}

			{/* Below `xl` this is one column in the order farmers already had:
			    time calibration, device notices, feed controls, then the editor.
			    From `xl` the notices and controls move into a sticky rail and the
			    editor keeps the wide column (#247). The `contents` wrappers let
			    the same DOM serve both layouts, with `order-*` restoring the
			    mobile order (same pattern as the dashboard control room). */}
			<div className="flex flex-col gap-6 xl:grid xl:grid-cols-[minmax(0,1fr)_22rem] xl:items-start">
				<div className="contents xl:flex xl:min-w-0 xl:flex-col xl:gap-6">
					<div className="order-1 scroll-mt-24 xl:order-none" id="schedule-calibration">
						<TimeCalibrationForm deviceId={energyDevice.id} canWrite={writeAccess} />
					</div>
					<div className="order-3 xl:order-none">
						<ConfigurableFeedingPanel
							deviceId={energyDevice.id}
							canWrite={can.canManageSchedule}
							initialProfiles={feedProfiles.map((profile) => ({
								id: profile.id,
								name: profile.name,
								classification: profile.classification,
								minAvgWeightG: profile.minAvgWeightG,
								maxAvgWeightG: profile.maxAvgWeightG,
								pelletSizeMm: profile.pelletSizeMm,
								description: profile.description,
								archivedAt: profile.archivedAt?.toISOString() ?? null,
							}))}
							initialCalibrations={feedCalibrations
								.filter((run) => run.feedProfileId !== null)
								.map((run) => ({
									id: run.id,
									feedProfileId: run.feedProfileId as string,
									durationMs: run.durationMs,
									measuredGrams: run.measuredGrams,
									gramsPerSecond: run.gramsPerSecondAfter,
									accepted: run.accepted,
									createdAt: run.createdAt.toISOString(),
								}))}
							initialSchedules={feedingSchedules.map((schedule) => ({
								id: schedule.id,
								name: schedule.name,
								enabled: schedule.enabled,
								allocationMode: schedule.allocationMode,
								feedingRatePct: schedule.feedingRatePct,
								daysOfWeek: schedule.daysOfWeek,
								feedProfileId: schedule.feedProfileId,
								calibrationRunId: schedule.calibrationRunId,
								feedProfile: {
									id: schedule.feedProfile.id,
									name: schedule.feedProfile.name,
									archivedAt: schedule.feedProfile.archivedAt?.toISOString() ?? null,
								},
								allocations: schedule.allocations.map((allocation) => ({
									timeLocal: allocation.timeLocal,
									grams: allocation.grams,
								})),
							}))}
							initialVersions={configVersions.map((version) => {
								const payload = version.payload as { version?: number; paused?: boolean };
								return {
									id: version.id,
									version: version.version,
									status: version.status,
									createdAt: version.createdAt.toISOString(),
									acknowledgedAt: version.acknowledgedAt?.toISOString() ?? null,
									error: version.error,
									payloadVersion: payload.version ?? 1,
									paused: payload.paused === true,
								};
							})}
						/>
					</div>
					{feedingSchedules.length === 0 && (
						<div className="order-4 xl:order-none">
							<ScheduleEditor
								pondId={pond.id}
								deviceId={energyDevice.id}
								initialStart={currentCommand?.scheduleStart ?? fmtTime(pond.scheduleStart)}
								initialEnd={currentCommand?.scheduleEnd ?? fmtTime(pond.scheduleEnd)}
								initialFeedsPerDay={currentCommand?.feedsPerDay ?? pond.feedsPerDay}
								initialFeedingRatePct={currentCommand?.feedingRatePct ?? pond.feedingRatePct}
								pendingCommand={serializeCommand(pendingCommand)}
								latestAppliedCommand={serializeCommand(latestAppliedCommand)}
								canWrite={can.canManageSchedule}
							/>
						</div>
					)}
				</div>

				<aside
					aria-label={t("controlsLabel")}
					className="contents xl:sticky xl:top-24 xl:flex xl:min-w-0 xl:flex-col xl:gap-4"
				>
					<div className="order-2 empty:hidden xl:order-none">
						<StuckRequestBanner
							stuckFeedRequests={stuckFeedRequests.map((r) => ({
								id: r.id,
								grams: r.grams,
								createdAt: r.createdAt.toISOString(),
							}))}
							stuckScheduleCommands={stuckScheduleCommands.map((c) => ({
								id: c.id,
								createdAt: c.createdAt.toISOString(),
							}))}
							deviceOffline={deviceOffline}
							deviceLastSeenAt={energyDevice.lastSeenAt?.toISOString() ?? null}
							deviceId={energyDevice.id}
							pondId={pond.id}
							scheduleStart={currentCommand?.scheduleStart ?? fmtTime(pond.scheduleStart)}
							scheduleEnd={currentCommand?.scheduleEnd ?? fmtTime(pond.scheduleEnd)}
							feedsPerDay={currentCommand?.feedsPerDay ?? pond.feedsPerDay}
							feedingRatePct={currentCommand?.feedingRatePct ?? pond.feedingRatePct}
							canRetryFeed={can.canControlFeeder}
							canResyncSchedule={can.canManageSchedule}
						/>
					</div>
					<div className="order-3 xl:order-none space-y-4">
						{/* #1046: mode + the feed type that will be dispensed. */}
						<FeedSelectionCard
							deviceId={energyDevice.id}
							canWrite={can.canManageSchedule}
							mode={feedSelection.selection.mode}
							feedProfileId={feedSelection.selection.feedProfileId}
							profiles={feedProfiles
								.filter((profile) => profile.archivedAt === null)
								.map((profile) => ({
									id: profile.id,
									name: profile.name,
									classification: profile.classification,
								}))}
							active={feedSelection.active}
							recommendedLabel={recommendedLabel}
						/>
						<ScheduleControls
							deviceId={energyDevice.id}
							initialIsPaused={energyDevice.isPaused}
							gramsPerFeeding={energyDevice.gramsPerFeeding}
							gramsPerSecond={energyDevice.gramsPerSecond}
							canWrite={can.canControlFeeder}
							feedNowLimit={feedNowLimit}
							activeFeedTypeName={activeFeedTypeName}
							hopperLevelPercent={energyDevice.feedLevelPercent}
						/>
					</div>
				</aside>
			</div>
		</DashboardPageShell>
	);
}
