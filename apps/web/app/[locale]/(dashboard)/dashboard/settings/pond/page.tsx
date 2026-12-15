import { LogoutButton } from "@/components/LogoutButton";
import { PondSettingsForm } from "@/components/PondSettingsForm";
import {
	DashboardEmptyState,
	DashboardPageHeader,
	DashboardSection,
	ReadOnlyNotice,
} from "@/components/dashboard/dashboard-ui";
import { PondGrowthDefaultsForm } from "@/components/settings/pond-growth-defaults-form";
import { hasPermission } from "@/lib/auth/permissions";
import { feedPerMealG, totalBiomassG } from "@/lib/feed-calc";
import { loadPondGrowthDefaultsForPond } from "@/lib/growth/defaults-loader";
import { parsePondProfile } from "@/lib/pond-profile";
import { getActivePond } from "@/lib/pond-selection";
import prisma from "@/lib/prisma";
import { resolveCurrentSchedule } from "@/lib/schedule/resolve-current";
import { resolveDispensingLimits } from "@/lib/settings/dispensing-limits";
import { getFeedingLimits } from "@/lib/settings/feeding-caps";
import { getFirmwareGates } from "@/lib/settings/firmware-gates";

import { buildPondDeviceConstraints } from "@/lib/settings/pond-conflicts";
import { Settings, SlidersHorizontal, Sprout, User } from "lucide-react";
import { getTranslations } from "next-intl/server";

export default async function PondSettingsPage() {
	const [t, tCommon] = await Promise.all([
		getTranslations("dashboard.settings"),
		getTranslations("dashboard.common"),
	]);
	const pond = await getActivePond();

	if (!pond) {
		return (
			<div className="w-full py-10">
				<DashboardEmptyState
					icon={Settings}
					title={t("errorLoad")}
					description={t("errorLoadDesc")}
				/>
			</div>
		);
	}

	const energyDevice = await prisma.energyDevice.findFirst({
		where: { pondId: pond.id },
		select: {
			id: true,
			dailyCapG: true,
			hopperCapacityG: true,
			gramsPerSecond: true,
			maxDispensesPerHour: true,
			minDispenseGapS: true,
			maxDispenseMs: true,
			motorMinPulseMs: true,
		},
	});

	// `pond.*` goes stale when a device is paired (saves queue ScheduleCommands);
	// prefer the newest pending/sent command, then the last applied one.
	const [currentConfig, writeAccess, latestBiomass, feedingLimits, firmwareGates] =
		await Promise.all([
			resolveCurrentSchedule(pond.id, energyDevice?.id ?? null),
			hasPermission("manage_farms_ponds"),
			prisma.biomassLog.findFirst({
				where: { pondId: pond.id },
				orderBy: { recordedAt: "desc" },
				select: { avgWeightKg: true },
			}),
			getFeedingLimits(),
			getFirmwareGates(),
		]);
	const profile = parsePondProfile(pond.notificationPrefs);

	// #828: the pond override form needs both layers: what the pond stores and
	// what it would inherit from the farm (organization defaults) today.
	const growthDefaults = await loadPondGrowthDefaultsForPond({
		id: pond.id,
		ownerId: pond.ownerId,
		farmId: pond.farmId,
	});

	// The form shows the pond's derived grams beside the feeder's real limits,
	// and every conflict links to the exact device setting (#371). The relay
	// limit is the resolved per-device value, so a device override is reflected
	// here rather than the platform ceiling alone (#1049).
	const device = energyDevice
		? buildPondDeviceConstraints({
				deviceId: energyDevice.id,
				configuredDailyCapG: energyDevice.dailyCapG,
				hopperCapacityG: energyDevice.hopperCapacityG,
				gramsPerSecond: energyDevice.gramsPerSecond,
				maxDispenseMs: resolveDispensingLimits({
					device: energyDevice,
					feedingCaps: feedingLimits,
					gates: firmwareGates,
				}).maxDispenseMs,
				dailyCapFactor: feedingLimits.dailyCapFactor,
			})
		: null;

	// The per-meal dose the *saved* plan already asks for (#430). When that is
	// over the feeder's relay window, the conflict on the form is not the
	// reader's doing, and the card has to say so.
	const savedPerMealG = feedPerMealG(
		totalBiomassG(pond.population, latestBiomass?.avgWeightKg ?? Number.NaN),
		currentConfig?.feedingRatePct ?? pond.feedingRatePct,
		currentConfig?.feedsPerDay ?? pond.feedsPerDay,
	);

	return (
		<div className="w-full space-y-6 pb-20">
			<DashboardPageHeader title={t("pondTitle")} description={t("pondDesc")} icon={Settings} />

			{!writeAccess && (
				<ReadOnlyNotice title={tCommon("readOnlyTitle")} description={tCommon("readOnlyDesc")} />
			)}

			<DashboardSection title={t("configTitle")} icon={SlidersHorizontal}>
				<PondSettingsForm
					pond={{
						id: pond.id,
						feedingRatePct: currentConfig?.feedingRatePct ?? pond.feedingRatePct,
						feedsPerDay: currentConfig?.feedsPerDay ?? pond.feedsPerDay,
						sampleIntervalDays: pond.sampleIntervalDays,
						population: pond.population,
						areaM2: profile.areaM2,
						averageDepthM: profile.averageDepthM,
						feedPricePerKg: profile.feedPricePerKg,
					}}
					canWrite={writeAccess}
					avgWeightKg={latestBiomass?.avgWeightKg ?? null}
					device={device}
					savedPerMealG={savedPerMealG}
				/>
			</DashboardSection>

			<DashboardSection
				title={t("growthDefaultsSectionTitle")}
				description={t("growthDefaultsSectionDesc")}
				icon={Sprout}
			>
				<PondGrowthDefaultsForm
					pondId={pond.id}
					override={growthDefaults.override}
					farm={growthDefaults.farm}
					canWrite={writeAccess}
				/>
			</DashboardSection>

			<DashboardSection title={t("accountTitle")} description={t("accountDesc")} icon={User}>
				<div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
					<div>
						<h3 className="font-bold text-[#0A3D62] dark:text-gray-100">{t("signOutTitle")}</h3>
						<p className="text-sm text-[#3D5568] dark:text-gray-400">{t("signOutDesc")}</p>
					</div>
					<LogoutButton />
				</div>
			</DashboardSection>
		</div>
	);
}
