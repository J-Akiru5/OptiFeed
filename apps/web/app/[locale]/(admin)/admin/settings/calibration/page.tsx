import { AdminPageHeader } from "@/components/admin/admin-page-header";
import { AdminSection } from "@/components/admin/admin-section";
import { FeedTypeCalibrationPanel } from "@/components/calibration/FeedTypeCalibrationPanel";
import { FeedTypeManager } from "@/components/calibration/FeedTypeManager";
import { Link } from "@/i18n/routing";
import { hasPermission } from "@/lib/auth/permissions";
import { listFeedProfiles, listFeedTypeCalibrations } from "@/lib/actions/feed-profiles";
import { ChevronLeft, Gauge } from "lucide-react";
import { getTranslations } from "next-intl/server";

/**
 * Admin feed-type calibration page (issue #1047).
 *
 * The (admin) layout has already run `requireTenantAdmin()`, so only
 * OWNER/ADMIN members reach this route; the server actions behind the panel
 * re-check the same gate plus `manage_schedule` so a direct action call cannot
 * slip past the page. Feed types are the farm's editable `FeedProfile` rows;
 * the manager above the calibration panel owns create/rename/delete, and each
 * save only appends a calibration run for its own profile.
 */
export default async function AdminCalibrationPage() {
	const [t, rows, profiles, canManage, canRunTest] = await Promise.all([
		getTranslations("dashboard.adminCalibration"),
		listFeedTypeCalibrations(),
		listFeedProfiles({ includeArchived: true }),
		hasPermission("manage_schedule"),
		hasPermission("control_feeder"),
	]);

	return (
		<div className="space-y-6">
			<div>
				<Link
					href="/admin/settings"
					className="-ml-1 mb-3 inline-flex min-h-11 items-center gap-1 px-1 text-xs font-bold text-[#0A3D62] hover:underline dark:text-[#8fc0ea]"
				>
					<ChevronLeft aria-hidden="true" className="h-4 w-4" /> {t("backToSettings")}
				</Link>
				<AdminPageHeader icon={Gauge} title={t("title")} description={t("description")} />
			</div>

			<AdminSection
				id="feed-type-manager"
				title={t("feedTypesTitle")}
				description={t("feedTypesDesc")}
			>
				{profiles.success ? (
					<FeedTypeManager initialProfiles={profiles.profiles} canManage={canManage} />
				) : (
					<p
						role="alert"
						className="rounded-xl border border-[#C42B3A]/30 bg-red-50 px-4 py-3 text-sm font-bold text-[#C42B3A] dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"
					>
						{profiles.error}
					</p>
				)}
			</AdminSection>

			<AdminSection
				id="feed-type-calibration"
				title={t("sectionTitle")}
				description={t("sectionDesc")}
			>
				{rows.success ? (
					<FeedTypeCalibrationPanel
						rows={rows.rows}
						devices={rows.devices}
						canManage={canManage}
						canRunTest={canManage && canRunTest}
					/>
				) : (
					<p
						role="alert"
						className="rounded-xl border border-[#C42B3A]/30 bg-red-50 px-4 py-3 text-sm font-bold text-[#C42B3A] dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"
					>
						{rows.error}
					</p>
				)}
			</AdminSection>

			<AdminSection id="feed-type-calibration-note" title={t("noteTitle")}>
				<p className="text-sm text-[#3D5568] dark:text-gray-300">{t("noteBody")}</p>
			</AdminSection>
		</div>
	);
}
