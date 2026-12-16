import { ButtonFeedForm } from "@/components/ButtonFeedForm";
import { DurationCalibrationForm } from "@/components/DurationCalibrationForm";
import { HopperCalibrationForm } from "@/components/HopperCalibrationForm";
import { type HopperFilterEchoReport, HopperFilterForm } from "@/components/HopperFilterForm";
import { TemperatureCalibrationForm } from "@/components/TemperatureCalibrationForm";
import {
	ActiveFeedTypeCalibrationSummary,
	loadActiveFeedTypeCalibrationSummary,
} from "@/components/calibration/ActiveFeedTypeCalibrationSummary";
import {
	CalibrationHistory,
	type CalibrationHistoryRow,
	type TemperatureCalibrationRow,
} from "@/components/calibration/CalibrationHistory";
import { RecalibrationIntervalForm } from "@/components/calibration/RecalibrationIntervalForm";
import {
	DashboardEmptyState,
	DashboardPageHeader,
	DashboardSection,
	ReadOnlyNotice,
} from "@/components/dashboard/dashboard-ui";
import { DeviceRecoveryPanel } from "@/components/device-recovery-panel";
import { DeviceSignalReading } from "@/components/device-signal";
import { DeviceSyncControl } from "@/components/device-sync-control";
import { FeedLevelDisplay } from "@/components/feed-level-display";
import { FeederViewerLazy } from "@/components/feeder/feeder-viewer-lazy";
import { HealthNotice } from "@/components/feeder/health-notice";
import { SensorPolicyForm } from "@/components/SensorPolicyForm";
import {
	DeviceSettingsTabs,
	type DeviceSwitcherOption,
} from "@/components/settings/device-settings-tabs";
import { DispensingLimitsForm } from "@/components/settings/DispensingLimitsForm";
import { saveHopperFilterSettings } from "@/lib/actions/energy";
import {
	updateDeviceButtonFeed,
	updateDeviceDispensingLimits,
	updateDeviceSensorPolicy,
} from "@/lib/actions/settings";
import { getCurrentPermissions, writeCapabilities } from "@/lib/auth/permissions";
import { canWrite } from "@/lib/auth/session";
import { isCurrentTenantAdmin } from "@/lib/auth/tenant-admin";
import { computeCalibrationDrift } from "@/lib/calibration/drift";
import { loadCalibrationDriftWindow } from "@/lib/calibration/drift-data";
import { getRecalibrationStatus } from "@/lib/calibration/recalibration";
import { readTemperatureCalibration } from "@/lib/calibration/temperature-history";
import { DEVICE_COMMAND_IN_FLIGHT_MS } from "@/lib/constants";
import { formatFarmDateTime } from "@/lib/date-local";
import { toHopperSnapshot } from "@/lib/device-hopper";
import { getDeviceRecoverySafe } from "@/lib/device-recovery";
import { evaluateDeviceStatus, resolveRssiDbm } from "@/lib/device-status";
import { type FeederHeroPond, loadFeederHero } from "@/lib/feeder-hero";
import {
	HOPPER_FILTER_CHANGED_EVENT,
	HOPPER_FILTER_FORM_FIELDS,
	hopperFilterDefaults,
	resolveHopperFilterValues,
} from "@/lib/firmware/hopper-filter";
import { getPageCount, parsePage } from "@/lib/pagination";
import { getActivePondId, listSelectablePonds } from "@/lib/pond-selection";
import prisma from "@/lib/prisma";
import { AP_PREFIX } from "@/lib/provisioning-ap";
import { elapsedParts } from "@/lib/relative-time";
import { buttonFeedConfirmation, loadButtonFeedReport } from "@/lib/settings/button-feed";
import {
	configEchoState,
	loadDeviceConfigEcho,
	loadDeviceEventAt,
} from "@/lib/settings/config-echo";
import {
	deviceSettingsQuery,
	parseDeviceSettingsTab,
	resolveSelectedDevice,
} from "@/lib/settings/device-settings-tabs";
import { getDeviceStatusPolicy } from "@/lib/settings/device-status";
import {
	Activity,
	CalendarClock,
	Cpu,
	Gauge,
	Hand,
	History,
	RefreshCw,
	Ruler,
	Settings,
	Thermometer,
	Timer,
	Wifi,
} from "lucide-react";
import { getTranslations } from "next-intl/server";

// The setup panel is stricter than the 15-minute offline threshold: "WiFi is
// configured" is only claimed while the device is actively reporting.
const WIFI_ONLINE_WINDOW_MS = 5 * 60 * 1000;

const CALIBRATION_HISTORY_PAGE_SIZE = 20;

function first(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

/**
 * The most recent queued/dispatched dose, used only to keep #388 from showing
 * "offline" while a calibration or manual command is being delivered. The read
 * is best-effort: a failure here must not break the hardware page.
 */
async function loadActiveFeedRequest(deviceId: string): Promise<{ updatedAt: Date } | null> {
	try {
		return await prisma.feedRequest.findFirst({
			where: { deviceId, status: { in: ["pending", "dispatched"] } },
			orderBy: { updatedAt: "desc" },
			select: { updatedAt: true },
		});
	} catch {
		return null;
	}
}

function formatGrams(grams: number): string {
	return `${String(Number(grams.toFixed(1)))} g`;
}

/**
 * The admin calibration console is tenant-admin only. The link is hidden unless
 * the existing fail-closed helper confirms access; any read failure hides it
 * rather than taking the hardware page down.
 */
async function canOpenAdminCalibration(): Promise<boolean> {
	try {
		return await isCurrentTenantAdmin();
	} catch {
		return false;
	}
}

// The firmware names its setup SoftAP `<AP_PREFIX>XXXX` using the last four hex
// digits of the device MAC (see docs/wifi-provisioning-plan.md). The prefix is
// shared with the firmware and the admin sticker via lib/provisioning-ap.ts.
function getSetupApName(mac: string | null | undefined): string | null {
	if (!mac) return null;
	const hex = mac.toUpperCase().replace(/[^0-9A-F]/g, "");
	return hex.length >= 4 ? `${AP_PREFIX}${hex.slice(-4)}` : null;
}

/**
 * Recent calibration sessions (max 10) with the number of attempts and the
 * error from the last attempt. `_count` keeps the count exact even when the
 * table is paginated, and `_max` orders the newest sitting first.
 */
async function loadCalibrationSessions(deviceId: string) {
	const groups = await prisma.calibrationRun.groupBy({
		by: ["sessionId"],
		where: { deviceId },
		_count: { _all: true },
		_max: { createdAt: true },
		orderBy: { _max: { createdAt: "desc" } },
		take: 10,
	});
	if (groups.length === 0) return [];

	const sessionIds = groups.map((group) => group.sessionId);
	// Bounded: ten sessions' efforts always fit well inside this, and the rows
	// are newest-first, so the last attempt of every session stays in range. The
	// list is only used to name the error of the final attempt per session.
	const runs = await prisma.calibrationRun.findMany({
		where: { deviceId, sessionId: { in: sessionIds } },
		orderBy: { createdAt: "desc" },
		take: 500,
		select: { sessionId: true, errorPct: true },
	});

	const finalErrorBySession = new Map<string, number | null>();
	for (const run of runs) {
		if (!finalErrorBySession.has(run.sessionId)) {
			finalErrorBySession.set(run.sessionId, run.errorPct);
		}
	}

	return groups.map((group) => ({
		sessionId: group.sessionId,
		attempts: group._count._all,
		finalErrorPct: finalErrorBySession.get(group.sessionId) ?? null,
		lastAt: group._max.createdAt ?? new Date(0),
	}));
}

interface HardwareSettingsPageProps {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function HardwareSettingsPage({ searchParams }: HardwareSettingsPageProps) {
	const [t, tCommon, tDates, tRecovery] = await Promise.all([
		getTranslations("dashboard.appSettings"),
		getTranslations("dashboard.common"),
		getTranslations("dates"),
		getTranslations("dashboard.appSettings.recovery"),
	]);
	const writeAccess = await canWrite();
	// Each form's save action applies `requirePermission`; mirror it so a
	// revoked permission disables the form instead of failing on save (#750).
	const can = writeCapabilities(writeAccess, await getCurrentPermissions());
	const rawParams = await searchParams;
	let historyPage = parsePage(first(rawParams.page));
	const activeTab = parseDeviceSettingsTab(first(rawParams.tab));
	const now = new Date();
	const statusPolicy = await getDeviceStatusPolicy();
	let energyDevice = null;
	let pondIsFallow = false;
	let pondName: string | null = null;
	let heroPond: FeederHeroPond | null = null;
	let switcherOptions: DeviceSwitcherOption[] = [];
	// The selected device's pond, kept for the active feed-type calibration
	// readout (farm scoping and owner scoping both come from this guarded row).
	let pondContext: { id: string; farmId: string; ownerId: string } | null = null;
	try {
		// #403: every feeder on the caller's ACTIVE ponds can be configured here,
		// chosen with `?device=`. The list is owner-scoped, so a foreign or stale
		// id simply does not match and the active pond's first feeder wins.
		const [ponds, activePondCookie] = await Promise.all([listSelectablePonds(), getActivePondId()]);
		const activePondId = ponds.some((p) => p.id === activePondCookie)
			? activePondCookie
			: (ponds[0]?.id ?? null);
		const devices =
			ponds.length > 0
				? await prisma.energyDevice.findMany({
						where: { pondId: { in: ponds.map((p) => p.id) } },
						orderBy: { createdAt: "asc" },
						select: {
							id: true,
							label: true,
							pondId: true,
							lastSeenAt: true,
							wifiRssiDbm: true,
							wifiRssiUpdatedAt: true,
						},
					})
				: [];
		const pondNameById = new Map(ponds.map((p) => [p.id, p.name]));
		switcherOptions = devices.map((device) => {
			const status = evaluateDeviceStatus({
				lastSeenAt: device.lastSeenAt,
				now,
				policy: statusPolicy,
				rssiDbm: resolveRssiDbm({
					rssiDbm: device.wifiRssiDbm,
					updatedAt: device.wifiRssiUpdatedAt,
					now,
					policy: statusPolicy,
				}),
			});
			return {
				id: device.id,
				label: device.label,
				pondName: (device.pondId && pondNameById.get(device.pondId)) || "",
				state: status.isOffline ? "offline" : status.isWeak ? "weak" : "online",
			};
		});

		const selected = resolveSelectedDevice(devices, first(rawParams.device), activePondId);
		const pond = ponds.find((p) => p.id === (selected?.pondId ?? activePondId));
		if (pond) {
			pondIsFallow = Boolean(pond.isFallow);
			pondName = pond.name;
			if (pond.farmId && pond.ownerId) {
				pondContext = { id: pond.id, farmId: pond.farmId, ownerId: pond.ownerId };
			}
			heroPond = {
				id: pond.id,
				isFallow: Boolean(pond.isFallow),
				population: typeof pond.population === "number" ? pond.population : null,
				feedingRatePct: Number(pond.feedingRatePct),
				feedsPerDay: Number(pond.feedsPerDay),
				scheduleStart: pond.scheduleStart,
				scheduleEnd: pond.scheduleEnd,
			};
		}
		if (selected) {
			energyDevice = await prisma.energyDevice.findUnique({
				where: { id: selected.id },
				select: {
					id: true,
					mac: true,
					label: true,
					lastSeenAt: true,
					feedLevelPercent: true,
					feedLevelCm: true,
					feedLevelUpdatedAt: true,
					hopperFullCm: true,
					hopperEmptyCm: true,
					hopperCapacityG: true,
					hopperDiameterCm: true,
					hopperBulkDensityGCm3: true,
					hopperRefillMarginPct: true,
					hopperRejectBelowCm: true,
					hopperRejectAboveMarginCm: true,
					hopperEmaAlpha: true,
					hopperJumpPct: true,
					hopperPersistCycles: true,
					hopperStateHoldS: true,
					gramsPerSecond: true,
					gramsPerFeeding: true,
					buttonFeedGrams: true,
					maxDispensesPerHour: true,
					minDispenseGapS: true,
					maxDispenseMs: true,
					motorMinPulseMs: true,
					lastCalibratedAt: true,
					recalibrationIntervalDays: true,
					tempOffsetC: true,
					minFeedTempC: true,
					waterTempC: true,
					waterTempOk: true,
					waterTempUpdatedAt: true,
					waterTempExpected: true,
					hopperExpected: true,
					rtcOk: true,
					wifiRssiDbm: true,
					wifiRssiUpdatedAt: true,
					diag: true,
				},
			});
		}
	} catch (err) {
		console.error("[HardwareSettingsPage] Prisma error:", err);
	}

	const activeFeedRequest = energyDevice ? await loadActiveFeedRequest(energyDevice.id) : null;
	// #388: a dose being delivered keeps the status out of offline. Only a recent
	// request counts; an abandoned pending row must not mask a silent device.
	const commandInFlight =
		!!activeFeedRequest &&
		now.getTime() - activeFeedRequest.updatedAt.getTime() <= DEVICE_COMMAND_IN_FLIGHT_MS;
	const rssiDbm = resolveRssiDbm({
		rssiDbm: energyDevice?.wifiRssiDbm ?? null,
		updatedAt: energyDevice?.wifiRssiUpdatedAt ?? null,
		now,
		policy: statusPolicy,
	});
	const connection = evaluateDeviceStatus({
		lastSeenAt: energyDevice?.lastSeenAt ?? null,
		now,
		policy: statusPolicy,
		rssiDbm,
		inFlight: commandInFlight,
	});
	const deviceDiag =
		energyDevice?.diag && typeof energyDevice.diag === "object" && !Array.isArray(energyDevice.diag)
			? (energyDevice.diag as Record<string, unknown>)
			: null;
	const diagFirmwareVersion =
		typeof deviceDiag?.fw === "string"
			? deviceDiag.fw
			: typeof deviceDiag?.version === "string"
				? deviceDiag.version
				: null;
	const lastHeartbeatLabel = energyDevice?.lastSeenAt
		? formatFarmDateTime(energyDevice.lastSeenAt, tDates).full
		: t("neverReported");

	// The hero reads its own bounded slice (daily grams, effective schedule,
	// reported firmware, the deterministic advisor) for the device the page has
	// already resolved through the guarded active-pond lookup.
	const feederHero =
		energyDevice && heroPond && pondName
			? await loadFeederHero({ pond: heroPond, deviceId: energyDevice.id, now })
			: null;
	// Prefer the direct heartbeat diagnostics, then fall back to the version
	// event. Older firmware may report a version before the diag object exists.
	const firmwareVersion = diagFirmwareVersion ?? feederHero?.firmwareVersion ?? null;

	// #658: the firmware reports one config revision for the whole config, never
	// the per-key values, so the last button press is the only device-side
	// evidence of the dose the unit is actually using. Loaded after the hero so
	// the existing config/firmware reads keep their order.
	const buttonFeedReport = energyDevice
		? await loadButtonFeedReport(energyDevice.id, energyDevice.buttonFeedGrams)
		: null;
	const buttonFeedState = buttonFeedReport
		? buttonFeedConfirmation(buttonFeedReport)
		: "unavailable";
	const buttonFeedLastPressLabel = buttonFeedReport?.lastPress
		? formatFarmDateTime(buttonFeedReport.lastPress.receivedAt, tDates).full
		: null;

	// #659: the hopper filter card shows the values the dashboard wrote *and*
	// what the unit echoed back. One config revision covers the whole config, so
	// the echo is the only device-side evidence and the change timestamp is what
	// makes "applied" mean something.
	const [filterEcho, filterChangedAt] = energyDevice
		? await Promise.all([
				loadDeviceConfigEcho(energyDevice.id),
				loadDeviceEventAt(energyDevice.id, HOPPER_FILTER_CHANGED_EVENT),
			])
		: [null, null];
	const hopperFilterReport: HopperFilterEchoReport | null =
		energyDevice && filterEcho
			? {
					available: filterEcho.available,
					state: configEchoState(filterEcho.reportedAt, filterChangedAt),
					reportedAtLabel: filterEcho.reportedAt
						? formatFarmDateTime(filterEcho.reportedAt, tDates).full
						: null,
					reportedRev: filterEcho.reportedRev,
					configSource: filterEcho.configSource,
					changedAtLabel: filterChangedAt ? formatFarmDateTime(filterChangedAt, tDates).full : null,
				}
			: null;
	const hopperFilterValues = energyDevice ? resolveHopperFilterValues(energyDevice) : null;
	const hopperFilterDefaultsInUse = energyDevice
		? hopperFilterDefaults(energyDevice).usingDefaults
		: [];

	// #574: the health view already arrives with the hero, so the hopper card can
	// mark the sensor offline without another query.
	const hopper = energyDevice
		? toHopperSnapshot(
				energyDevice,
				now,
				statusPolicy,
				feederHero?.health.faults.includes("hopper_sensor") ?? false,
			)
		: null;

	// Calibration history, session summaries and the rule-based drift check.
	// Every query is scoped to the active pond's device.
	let historyRows: CalibrationHistoryRow[] = [];
	let temperatureHistory: TemperatureCalibrationRow[] = [];
	let historyTotal = 0;
	let historySessions: Awaited<ReturnType<typeof loadCalibrationSessions>> = [];
	let drift = computeCalibrationDrift({
		feeds: [],
		levels: [],
		hopperCapacityG: null,
	});

	if (energyDevice) {
		historyTotal = await prisma.calibrationRun.count({
			where: { deviceId: energyDevice.id },
		});
		const pagesForDevice = getPageCount(historyTotal, CALIBRATION_HISTORY_PAGE_SIZE);
		if (historyPage > pagesForDevice) historyPage = pagesForDevice;

		const [runs, sessions, driftWindow, temperatureEvents] = await Promise.all([
			prisma.calibrationRun.findMany({
				where: { deviceId: energyDevice.id },
				orderBy: { createdAt: "desc" },
				skip: (historyPage - 1) * CALIBRATION_HISTORY_PAGE_SIZE,
				take: CALIBRATION_HISTORY_PAGE_SIZE,
				select: {
					id: true,
					createdAt: true,
					kind: true,
					attempt: true,
					targetGrams: true,
					measuredGrams: true,
					errorPct: true,
					gramsPerSecondBefore: true,
					gramsPerSecondAfter: true,
					accepted: true,
					createdById: true,
				},
			}),
			loadCalibrationSessions(energyDevice.id),
			// One loader for every drift surface (#6): the hardware page used to
			// compare imported hand_fed daily totals with the hopper drop.
			loadCalibrationDriftWindow(energyDevice.id, now),
			// #613: the temperature save appends a device event; the calibration
			// history used to read CalibrationRun only, so it never appeared.
			prisma.deviceStateEvent.findMany({
				where: { deviceId: energyDevice.id, eventType: "temperature_calibrated" },
				orderBy: { createdAt: "desc" },
				take: 10,
				select: { id: true, createdAt: true, metadata: true },
			}),
		]);

		historySessions = sessions;
		const creatorIds = [
			...new Set(runs.map((run) => run.createdById).filter((id): id is string => Boolean(id))),
		];
		const creators =
			creatorIds.length > 0
				? await prisma.user.findMany({
						where: { id: { in: creatorIds } },
						select: { id: true, displayName: true, email: true },
					})
				: [];
		const creatorNameById = new Map(
			creators.map((creator) => [creator.id, creator.displayName || creator.email]),
		);

		historyRows = runs.map((run) => ({
			id: run.id,
			createdAt: run.createdAt,
			kind: run.kind,
			attempt: run.attempt,
			targetGrams: run.targetGrams,
			measuredGrams: run.measuredGrams,
			errorPct: run.errorPct,
			gramsPerSecondBefore: run.gramsPerSecondBefore,
			gramsPerSecondAfter: run.gramsPerSecondAfter,
			accepted: run.accepted,
			createdByName: run.createdById ? (creatorNameById.get(run.createdById) ?? null) : null,
		}));

		drift = computeCalibrationDrift({
			feeds: driftWindow.feeds,
			levels: driftWindow.levels,
			hopperCapacityG: energyDevice.hopperCapacityG,
		});

		temperatureHistory = temperatureEvents.map((event) => ({
			id: event.id,
			createdAt: event.createdAt,
			...readTemperatureCalibration(event.metadata),
		}));
	}

	// M2: the recovery plan reads the unit's own reset record and gates dose
	// testing. It runs after the page's other device reads so their query order
	// is unchanged, and a failed read returns "cannot verify" instead of taking
	// the page down.
	const recovery = energyDevice
		? await getDeviceRecoverySafe({ deviceId: energyDevice.id, now, inFlight: commandInFlight })
		: null;

	const recalibration = getRecalibrationStatus(
		energyDevice?.lastCalibratedAt ?? null,
		energyDevice?.recalibrationIntervalDays ?? 30,
		now,
	);
	const historyPageCount = getPageCount(historyTotal, CALIBRATION_HISTORY_PAGE_SIZE);
	const dueLabel = recalibration.dueAt
		? formatFarmDateTime(recalibration.dueAt, tDates).fullDate
		: null;

	// Active feed-type calibration for the selected feeder: the approved rate of
	// the newest accepted CalibrationRun for the active feed type, not the legacy
	// EnergyDevice.gramsPerSecond scalar that the device-rate form edits. It runs
	// after the page's other reads so their query order stays unchanged.
	const feedTypeCalibration =
		energyDevice && pondContext
			? await loadActiveFeedTypeCalibrationSummary({
					deviceId: energyDevice.id,
					pondId: pondContext.id,
					farmId: pondContext.farmId,
					ownerId: pondContext.ownerId,
				})
			: null;
	const showAdminCalibrationLink = feedTypeCalibration ? await canOpenAdminCalibration() : false;

	const isDeviceOffline = connection.isOffline;
	const hopperOffline = hopper?.isOffline ?? isDeviceOffline;
	const hopperSensorOffline = hopper?.sensorOffline ?? false;
	const isWifiConfigured =
		!!energyDevice?.lastSeenAt &&
		now.getTime() - energyDevice.lastSeenAt.getTime() <= WIFI_ONLINE_WINDOW_MS;
	const setupApName = getSetupApName(energyDevice?.mac);

	function formatOfflineDuration(lastSeenAt: Date): string {
		// #891: past a day the value switches to days instead of counting hours
		// up forever ("3d 21h", not "93h 0m"). The parts come from the same
		// helper the live "Last seen" tile uses.
		const elapsed = elapsedParts(lastSeenAt, now);
		if (!elapsed) return t("offline");
		if (elapsed.days > 0) {
			return elapsed.hours > 0
				? t("durationDaysHours", { days: elapsed.days, hours: elapsed.hours })
				: t("durationDays", { days: elapsed.days });
		}
		if (elapsed.hours > 0) {
			return t("durationHoursMinutes", { hours: elapsed.hours, minutes: elapsed.minutes });
		}
		return t("durationMinutes", { minutes: elapsed.minutes });
	}

	const connectionLabel = isDeviceOffline
		? energyDevice?.lastSeenAt
			? t("offlineFor", { duration: formatOfflineDuration(energyDevice.lastSeenAt) })
			: t("offline")
		: connection.isWeak
			? energyDevice?.lastSeenAt
				? t("weakFor", { duration: formatOfflineDuration(energyDevice.lastSeenAt) })
				: t("weakSignal")
			: t("online");

	const statLabel = "text-xs font-bold uppercase tracking-wide text-[#3D5568] dark:text-gray-400";
	const statTile = "rounded-xl bg-[#F4F7F6] p-4 dark:bg-gray-800/60";
	const statValue = "mt-1 text-sm font-bold text-[#0A3D62] dark:text-gray-100";

	const noDeviceState = (
		<DashboardEmptyState icon={Cpu} title={t("noDevice")} description={t("noDeviceDesc")} />
	);

	return (
		<div className="w-full space-y-6 pb-20">
			<DashboardPageHeader title={t("title")} description={t("desc")} icon={Settings} />

			{!writeAccess && (
				<ReadOnlyNotice title={tCommon("readOnlyTitle")} description={tCommon("readOnlyDesc")} />
			)}

			<DeviceSettingsTabs
				initialTab={activeTab}
				deviceId={energyDevice?.id ?? null}
				devices={switcherOptions}
				panels={{
					overview: (
						<>
							{feederHero && <HealthNotice health={feederHero.health} tone="themed" />}
							{recovery && recovery.readState !== "unsupported" && (
								<DeviceRecoveryPanel plan={recovery} t={tRecovery} />
							)}
							{feederHero && pondName && energyDevice && (
								<FeederViewerLazy
									deviceId={energyDevice.id}
									label={feederHero.deviceLabel}
									initialFirmwareVersion={firmwareVersion}
									initialStatus={
										feederHero.connectionState === "offline"
											? "offline"
											: feederHero.connectionState === "weak"
												? "weak"
												: feederHero.isPaused
													? "paused"
													: "idle"
									}
									initialLevel={feederHero.hopperLevelPercent}
									initialLastFedAt={null}
									initialWaterTempOk={
										energyDevice.waterTempUpdatedAt ? energyDevice.waterTempOk : null
									}
									initialWaterTempC={energyDevice.waterTempC}
									initialWaterTempUpdatedAt={energyDevice.waterTempUpdatedAt?.toISOString() ?? null}
									initialRtcOk={energyDevice.rtcOk}
									initialLastSeenAt={energyDevice.lastSeenAt?.toISOString() ?? null}
									initialSensorOffline={hopperSensorOffline}
								/>
							)}

							{/* Device Status */}
							<DashboardSection
								id="device-status"
								title={t("deviceStatus")}
								description={t("deviceStatusDesc")}
								icon={Cpu}
							>
								{energyDevice ? (
									<dl className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
										<div className={statTile}>
											<dt className={statLabel}>{t("wifiSetup.deviceId")}</dt>
											<dd className={`${statValue} break-all font-mono`}>
												{energyDevice.mac}
												<span className="mt-1 block font-mono text-[10px] font-medium text-[#3D5568] dark:text-gray-500">
													{t("supportId", { id: energyDevice.id })}
												</span>
											</dd>
										</div>
										<div className={statTile}>
											<dt className={statLabel}>{t("connectionStatus")}</dt>
											<dd
												className={`mt-1 text-sm font-bold ${
													isDeviceOffline
														? "text-[#C42B3A] dark:text-red-300"
														: connection.isWeak
															? "text-[#9A3412] dark:text-amber-300"
															: "text-[#1E7B34] dark:text-green-300"
												}`}
											>
												{connectionLabel}
												<DeviceSignalReading
													rssiDbm={rssiDbm}
													className="mt-1 block text-xs font-bold text-[#3D5568] dark:text-gray-400"
												/>
											</dd>
										</div>
										<div className={statTile}>
											<dt className={statLabel}>{t("hopperLevel")}</dt>
											<dd className={statValue}>
												<FeedLevelDisplay
													levelPercent={hopper?.levelPercent ?? null}
													updatedAt={hopper?.levelUpdatedAt ?? null}
													isOffline={hopperOffline}
													sensorOffline={hopperSensorOffline && energyDevice.hopperExpected}
													showBar={false}
												/>
												{!energyDevice.hopperExpected && (
													<span className="mt-1 block text-[11px] font-medium text-[#3D5568] dark:text-gray-400">
														{t("sensorIntentionallyUnplugged")}
													</span>
												)}
											</dd>
										</div>
										<div className={statTile}>
											<dt className={statLabel}>{t("lastHeartbeat")}</dt>
											<dd className={statValue}>{lastHeartbeatLabel}</dd>
										</div>
										<div className={statTile}>
											<dt className={statLabel}>{t("rtcClock")}</dt>
											<dd className={statValue}>
												{!energyDevice.lastSeenAt
													? t("readingUnavailable")
													: energyDevice.rtcOk
														? t("rtcReady")
														: t("rtcNotSet")}
											</dd>
										</div>
										<div className={statTile}>
											<dt className={statLabel}>{t("waterTemperature")}</dt>
											<dd className={statValue}>
												{energyDevice.waterTempOk && energyDevice.waterTempC !== null ? (
													`${energyDevice.waterTempC.toFixed(1)}°C`
												) : !energyDevice.lastSeenAt ? (
													// The default `waterTempOk: false` on a never-seen row is
													// "no report yet", not a missing-probe fault.
													t("readingUnavailable")
												) : energyDevice.waterTempExpected ? (
													<span className="text-[#C42B3A] dark:text-red-300">
														{t("sensorFaultMissing")}
													</span>
												) : (
													t("sensorIntentionallyUnplugged")
												)}
												{energyDevice.waterTempUpdatedAt ? (
													<span className="mt-1 block text-[11px] font-medium text-gray-500 dark:text-gray-400">
														{formatFarmDateTime(energyDevice.waterTempUpdatedAt, tDates).full}
													</span>
												) : null}
											</dd>
										</div>
										<div className={statTile}>
											<dt className={statLabel}>{t("firmware")}</dt>
											<dd className={`${statValue} font-mono`}>
												{firmwareVersion ? `v${firmwareVersion}` : t("readingUnavailable")}
											</dd>
										</div>
									</dl>
								) : (
									<DashboardEmptyState
										icon={Cpu}
										title={t("noDevice")}
										description={t("noDeviceDesc")}
									/>
								)}
							</DashboardSection>

							{/* Expected-sensor policy */}
							{energyDevice && (
								<DashboardSection
									id="sensor-policy"
									title={t("sensorsTitle")}
									description={t("sensorsDesc")}
									icon={Thermometer}
								>
									<SensorPolicyForm
										key={energyDevice.id}
										deviceId={energyDevice.id}
										initial={{
											waterTempExpected: energyDevice.waterTempExpected,
											hopperExpected: energyDevice.hopperExpected,
										}}
										saveAction={updateDeviceSensorPolicy}
										canWrite={can.canControlFeeder}
									/>
								</DashboardSection>
							)}

							{/* Device Actions */}
							<DashboardSection
								title={t("deviceActions")}
								description={t("deviceActionsDesc")}
								icon={RefreshCw}
							>
								<div className="space-y-3">
									{energyDevice ? (
										<DeviceSyncControl deviceId={energyDevice.id} canSync={can.canControlFeeder} />
									) : (
										<p className="text-sm text-gray-500 dark:text-gray-400">{t("noDevice")}</p>
									)}
									<button
										type="button"
										disabled
										aria-describedby="device-restart-unavailable"
										className="flex min-h-11 w-full cursor-not-allowed items-center justify-between rounded-xl border border-red-100 bg-red-50 px-4 font-bold text-[#C42B3A] opacity-50 dark:border-red-900/50 dark:bg-red-900/20 dark:text-red-300"
									>
										<span className="flex items-center gap-3">
											<Cpu aria-hidden="true" className="h-5 w-5" />
											{t("restartDevice")}
										</span>
									</button>
									<p
										id="device-restart-unavailable"
										className="text-xs text-gray-500 dark:text-gray-400"
									>
										{t("restartUnavailable")}
									</p>
								</div>
							</DashboardSection>
						</>
					),
					feeding: (
						<>
							{!energyDevice && noDeviceState}
							{/* Per-device dispensing limits (#1049) */}
							{energyDevice && (
								<DashboardSection
									id="dispensing-limits"
									title={t("dispensingLimits")}
									description={t("dispensingLimitsDesc")}
									icon={Timer}
								>
									<DispensingLimitsForm
										deviceId={energyDevice.id}
										initial={{
											maxDispensesPerHour: energyDevice.maxDispensesPerHour,
											minDispenseGapS: energyDevice.minDispenseGapS,
											maxDispenseMs: energyDevice.maxDispenseMs,
											motorMinPulseMs: energyDevice.motorMinPulseMs,
										}}
										saveAction={updateDeviceDispensingLimits}
										canWrite={can.canControlFeeder}
									/>
								</DashboardSection>
							)}

							{/* Physical button dose (#658) */}
							{energyDevice && buttonFeedReport && (
								<DashboardSection
									id="button-feed"
									title={t("buttonFeed")}
									description={t("buttonFeedDesc")}
									icon={Hand}
								>
									<ButtonFeedForm
										key={energyDevice.id}
										deviceId={energyDevice.id}
										report={{
											storedGrams: energyDevice.buttonFeedGrams,
											lastPressGrams: buttonFeedReport.lastPress?.grams ?? null,
											lastPressAtLabel: buttonFeedLastPressLabel,
											confirmation: buttonFeedState,
										}}
										saveAction={updateDeviceButtonFeed}
										canWrite={can.canControlFeeder}
									/>
								</DashboardSection>
							)}
						</>
					),
					calibration: (
						<>
							{!energyDevice && noDeviceState}
							{/* Active feed-type calibration */}
							{energyDevice && feedTypeCalibration && (
								<DashboardSection
									id="feed-type-calibration"
									title={t("feedTypeCalibration.title")}
									description={t("feedTypeCalibration.desc")}
									icon={Gauge}
								>
									{
										await ActiveFeedTypeCalibrationSummary({
											data: feedTypeCalibration,
											showAdminLink: showAdminCalibrationLink,
										})
									}
								</DashboardSection>
							)}
							{/* Hopper Calibration */}
							{energyDevice && (
								<DashboardSection
									id="hopper-calibration"
									title={t("hopperCalibration")}
									description={t("hopperCalibrationDesc")}
									icon={Ruler}
								>
									<div className="mb-4 rounded-xl border border-blue-200 bg-blue-50 p-3 dark:border-blue-900/50 dark:bg-blue-900/20">
										<p className="text-xs font-medium text-blue-800 dark:text-blue-200">
											{t("currentLevelLabel")}
										</p>
										<FeedLevelDisplay
											levelPercent={hopper?.levelPercent ?? null}
											updatedAt={hopper?.levelUpdatedAt ?? null}
											isOffline={hopperOffline}
											sensorOffline={hopperSensorOffline}
											showBar={false}
										/>
									</div>

									<HopperCalibrationForm
										deviceId={energyDevice.id}
										hopperFullCm={energyDevice.hopperFullCm}
										hopperEmptyCm={energyDevice.hopperEmptyCm}
										hopperCapacityG={energyDevice.hopperCapacityG}
										hopperDiameterCm={energyDevice.hopperDiameterCm}
										hopperBulkDensityGCm3={energyDevice.hopperBulkDensityGCm3}
										feedLevelCm={energyDevice.feedLevelCm}
										feedLevelPercent={energyDevice.feedLevelPercent}
										feedLevelUpdatedAt={energyDevice.feedLevelUpdatedAt}
										readingIsStale={hopperOffline || hopperSensorOffline}
										canWrite={can.canManageSchedule}
									/>
								</DashboardSection>
							)}

							{/* Hopper filter tuning (#659) */}
							{energyDevice && hopperFilterValues && hopperFilterReport && (
								<DashboardSection
									id="hopper-filter"
									title={t("hopperFilter")}
									description={t("hopperFilterDesc")}
									icon={Activity}
								>
									<HopperFilterForm
										key={energyDevice.id}
										deviceId={energyDevice.id}
										values={hopperFilterValues}
										fields={HOPPER_FILTER_FORM_FIELDS}
										usingDefaults={hopperFilterDefaultsInUse}
										report={hopperFilterReport}
										saveAction={saveHopperFilterSettings}
										canWrite={can.canManageSchedule}
									/>
								</DashboardSection>
							)}

							{/* Device motor rate (manual & legacy feeding) */}
							{energyDevice && (
								<DashboardSection
									id="calibration"
									title={t("deviceRate.title")}
									description={t("deviceRate.desc")}
									icon={Timer}
								>
									<p
										role="note"
										className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900 dark:border-amber-900/50 dark:bg-amber-900/20 dark:text-amber-200"
									>
										{t("deviceRate.note")}
									</p>
									<DurationCalibrationForm
										deviceId={energyDevice.id}
										currentGramsPerSecond={energyDevice.gramsPerSecond}
										currentGramsPerFeeding={energyDevice.gramsPerFeeding}
										canWrite={can.canManageSchedule && can.canControlFeeder}
										isOffline={isDeviceOffline}
										isFallow={pondIsFallow}
										isSafeMode={feederHero?.health.safeMode ?? false}
										recoveryBlockReason={
											recovery?.calibration.code === "recovering"
												? "recovering"
												: recovery?.calibration.code === "fault"
													? "fault"
													: null
										}
									/>
								</DashboardSection>
							)}

							{/* Recalibration schedule + drift detector */}
							{energyDevice && (
								<DashboardSection
									id="recalibration"
									title={t("calibration.recalibration.title")}
									description={t("calibration.recalibration.desc")}
									icon={CalendarClock}
								>
									{recalibration.isOverdue && dueLabel && (
										<output className="mb-4 block rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-900/50 dark:bg-amber-900/20">
											<p className="text-sm font-bold text-amber-800 dark:text-amber-300">
												{t("calibration.recalibration.overdueTitle")}
											</p>
											<p className="mt-1 text-xs text-amber-800 dark:text-amber-300">
												{t("calibration.recalibration.overdueDesc", {
													days: recalibration.daysOverdue,
													due: dueLabel,
												})}
											</p>
										</output>
									)}
									{!recalibration.isOverdue && dueLabel && (
										<p className="mb-4 text-xs font-medium text-gray-600 dark:text-gray-400">
											{t("calibration.recalibration.nextDue", { due: dueLabel })}
										</p>
									)}
									{!dueLabel && (
										<p className="mb-4 text-xs font-medium text-gray-600 dark:text-gray-400">
											{t("calibration.recalibration.never")}
										</p>
									)}

									<RecalibrationIntervalForm
										deviceId={energyDevice.id}
										currentIntervalDays={energyDevice.recalibrationIntervalDays}
										canWrite={can.canManageSchedule}
									/>

									{drift.status === "drift" && drift.diffPct !== null && (
										<div
											role="alert"
											className="mt-4 rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-900/50 dark:bg-amber-900/20"
										>
											<p className="flex items-center gap-2 text-sm font-bold text-amber-800 dark:text-amber-300">
												<Activity className="h-4 w-4 shrink-0" aria-hidden="true" />
												{t("calibration.drift.title")}
											</p>
											<p className="mt-1 text-xs text-amber-800 dark:text-amber-300">
												{t("calibration.drift.desc", {
													dispensed: formatGrams(drift.dispensedG),
													observed: formatGrams(drift.observedG),
													diff: `${drift.diffPct >= 0 ? "+" : ""}${drift.diffPct.toFixed(1)}%`,
												})}
											</p>
										</div>
									)}
								</DashboardSection>
							)}

							{/* Temperature sensor calibration */}
							{energyDevice && (
								<DashboardSection
									id="temperature-calibration"
									title={t("temperatureCalibration")}
									description={t("temperatureCalibrationDesc")}
									icon={Thermometer}
								>
									<div className="mb-4 rounded-xl border border-sky-200 bg-sky-50 p-3 dark:border-sky-900/50 dark:bg-sky-900/20">
										<p className="text-xs font-medium text-sky-800 dark:text-sky-200">
											{t("currentOffset")}:{" "}
											<strong>
												{energyDevice.tempOffsetC >= 0 ? "+" : ""}
												{energyDevice.tempOffsetC}°C
											</strong>
											{energyDevice.waterTempC !== null && (
												<>
													{" · "}
													{t("lastReading")}:{" "}
													<strong>{energyDevice.waterTempC.toFixed(1)}°C</strong>
												</>
											)}
										</p>
									</div>

									<div data-help="setting-temperature-calibration">
										<TemperatureCalibrationForm
											deviceId={energyDevice.id}
											currentTempOffsetC={energyDevice.tempOffsetC}
											currentMinFeedTempC={energyDevice.minFeedTempC}
											// The firmware already applied the stored offset (#622);
											// the form derives the raw value from this one.
											currentTempC={energyDevice.waterTempC}
											canWrite={can.canManageSchedule}
										/>
									</div>
								</DashboardSection>
							)}

							{/* Calibration history */}
							{energyDevice && (
								<DashboardSection
									id="calibration-history"
									title={t("calibration.history.title")}
									description={t("calibration.history.desc")}
									icon={History}
								>
									<CalibrationHistory
										rows={historyRows}
										sessions={historySessions}
										total={historyTotal}
										page={historyPage}
										pageCount={historyPageCount}
										pageSize={CALIBRATION_HISTORY_PAGE_SIZE}
										temperatureRows={temperatureHistory}
										paginationParams={deviceSettingsQuery({
											deviceId: energyDevice.id,
											tab: "calibration",
										})}
									/>
								</DashboardSection>
							)}
						</>
					),
					network: (
						<>
							{/* WiFi Setup */}
							<DashboardSection
								id="wifi-setup"
								title={t("wifiSetup.title")}
								description={t("wifiSetup.desc")}
								icon={Wifi}
							>
								<div className="rounded-xl bg-[#F4F7F6] p-4 dark:bg-gray-800/60">
									<div className="flex flex-wrap items-start justify-between gap-4">
										<div className="min-w-0">
											<p className={statLabel}>{t("wifiSetup.apName")}</p>
											{setupApName ? (
												<p className="mt-1 break-all font-mono text-lg font-bold text-[#0A3D62] dark:text-gray-100">
													{setupApName}
												</p>
											) : (
												<p className="mt-1 text-sm font-medium text-[#3D5568] dark:text-gray-300">
													{energyDevice ? t("wifiSetup.apUnknown") : t("wifiSetup.noDevice")}
												</p>
											)}
											{energyDevice && (
												<p className="mt-1 text-xs text-[#3D5568] dark:text-gray-400">
													{energyDevice.label}
												</p>
											)}
										</div>
										{energyDevice && (
											<div className="min-w-0">
												<p className={statLabel}>{t("wifiSetup.deviceId")}</p>
												<p className="mt-1 break-all font-mono text-lg font-bold text-[#0A3D62] dark:text-gray-100">
													{energyDevice.mac}
												</p>
												<p className="mt-1 text-xs text-[#3D5568] dark:text-gray-400">
													{t("wifiSetup.deviceIdHint")}
												</p>
											</div>
										)}
									</div>
								</div>

								{energyDevice &&
									(isWifiConfigured ? (
										<div className="mt-4 space-y-1 rounded-xl border border-[#1E7B34]/20 bg-[#1E7B34]/5 p-4 dark:border-green-900/50 dark:bg-green-900/20">
											<p className="text-sm font-bold text-[#1E7B34] dark:text-green-300">
												{t("wifiSetup.connected")}
											</p>
											<p className="text-xs text-[#3D5568] dark:text-gray-300">
												{t("wifiSetup.apOff")}
											</p>
										</div>
									) : (
										<div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-900/50 dark:bg-amber-900/20">
											<p className="text-xs font-medium text-amber-800 dark:text-amber-300">
												{t("wifiSetup.needsSetup")}
											</p>
										</div>
									))}

								{energyDevice && (
									<div className="mt-6">
										<p className="text-sm font-bold text-[#0A3D62] dark:text-gray-200">
											{t("wifiSetup.steps")}
										</p>
										<ol className="mt-3 list-decimal space-y-2 pl-5 text-sm text-[#3D5568] dark:text-gray-300">
											<li>{t("wifiSetup.step1")}</li>
											<li>{t("wifiSetup.step2")}</li>
											<li>{t("wifiSetup.step3")}</li>
											<li>{t("wifiSetup.step4")}</li>
											<li>{t("wifiSetup.step5")}</li>
										</ol>
										<p className="mt-3 text-xs text-[#3D5568] dark:text-gray-400">
											{t("wifiSetup.credentialsNote")}
										</p>
										<p className="mt-1 text-xs text-[#3D5568] dark:text-gray-400">
											{t("wifiSetup.tokenWarning")}
										</p>
									</div>
								)}

								{energyDevice && !isWifiConfigured && (
									<div className="mt-6 rounded-xl border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800/60">
										<p className="text-sm font-bold text-[#0A3D62] dark:text-gray-200">
											{t("wifiSetup.recoveryTitle")}
										</p>
										<p className="mt-1 text-xs text-[#3D5568] dark:text-gray-400">
											{t("wifiSetup.recovery")}
										</p>
									</div>
								)}
							</DashboardSection>
						</>
					),
				}}
			/>
		</div>
	);
}
