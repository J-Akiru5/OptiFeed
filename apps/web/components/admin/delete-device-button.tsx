"use client";

import {
	adminButtonDanger,
	adminButtonDangerSolid,
	adminButtonSecondary,
} from "@/components/admin/admin-classes";
import { useRouter } from "@/i18n/routing";
import { useModalDialog } from "@/lib/a11y/use-modal-dialog";
import { removeTenantDevice } from "@/lib/actions/admin-devices";
import { Loader2, Trash2, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState, useTransition } from "react";
import { toast } from "sonner";

interface DeleteDeviceButtonProps {
	deviceId: string;
	deviceLabel: string;
	/** Null when the unit is unassigned; the dialog then says so instead of naming a pond. */
	pondName: string | null;
}

/**
 * Destructive "remove feeder" control for one row of the admin device list.
 *
 * A removal is a soft unregister (`removeTenantDevice`), so the dialog states
 * exactly what happens — the token is revoked and feeding history is kept — and
 * what does not: nothing is deleted, and the unit has to be registered again to
 * be used.
 *
 * The confirmation is a real modal: `useModalDialog` supplies the dialog role
 * contract the app already uses (focus moves into the panel, Tab is trapped,
 * Escape closes, focus returns to the trigger). The server decides whether the
 * unit is removable at all; when it answers `only_device_on_pond` the panel
 * escalates to a second, explicit confirmation instead of pretending the first
 * click was enough.
 */
export function DeleteDeviceButton({ deviceId, deviceLabel, pondName }: DeleteDeviceButtonProps) {
	const t = useTranslations("dashboard.adminDevices");
	const router = useRouter();
	const [open, setOpen] = useState(false);
	const [escalated, setEscalated] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [isPending, startTransition] = useTransition();
	const titleId = useId();
	const bodyId = useId();
	const panelRef = useModalDialog<HTMLDivElement>(open, () => close());

	const pond = pondName ?? t("unassigned");

	function close() {
		setOpen(false);
		setEscalated(false);
		setError(null);
	}

	function remove(confirmOnlyDevice: boolean) {
		setError(null);
		startTransition(async () => {
			try {
				const result = await removeTenantDevice(
					deviceId,
					confirmOnlyDevice ? { confirmOnlyDevice: true } : {},
				);
				if (result.success) {
					toast.success(t("removed", { label: deviceLabel }));
					close();
					router.refresh();
					return;
				}
				if (result.code === "only_device_on_pond") {
					setEscalated(true);
					return;
				}
				setError(result.error);
				toast.error(result.error);
			} catch {
				setError(t("removeError"));
				toast.error(t("removeError"));
			}
		});
	}

	return (
		<>
			<button
				type="button"
				onClick={() => {
					setError(null);
					setEscalated(false);
					setOpen(true);
				}}
				aria-label={t("removeDevice", { label: deviceLabel })}
				data-help="remove-device"
				className={adminButtonDanger}
			>
				<Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
				{t("remove")}
			</button>

			{open && (
				<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
					<div
						role="dialog"
						aria-modal="true"
						aria-labelledby={titleId}
						aria-describedby={bodyId}
						tabIndex={-1}
						ref={panelRef}
						className="w-full max-w-md rounded-3xl border border-gray-100 bg-white p-6 shadow-2xl outline-none dark:border-gray-700 dark:bg-gray-900"
					>
						<div className="flex items-start justify-between gap-3">
							<h2 id={titleId} className="text-lg font-black text-[#0A3D62] dark:text-gray-100">
								{escalated ? t("removeOnlyDeviceTitle") : t("removeTitle", { label: deviceLabel })}
							</h2>
							<button
								type="button"
								onClick={close}
								disabled={isPending}
								aria-label={t("removeClose")}
								className="flex h-8 w-8 items-center justify-center rounded-full text-gray-400 hover:bg-gray-100 disabled:opacity-50 dark:hover:bg-gray-800"
							>
								<X aria-hidden="true" className="h-4 w-4" />
							</button>
						</div>

						<p id={bodyId} className="mt-3 text-sm font-semibold text-[#3D5568] dark:text-gray-300">
							{escalated ? t("removeOnlyDeviceWarning", { pond }) : t("removeBody", { pond })}
						</p>
						<p className="mt-2 text-xs text-[#3D5568] dark:text-gray-400">{t("removeWarning")}</p>

						{error && (
							<p role="alert" className="mt-3 text-xs font-black text-[#C42B3A] dark:text-red-300">
								{error}
							</p>
						)}

						<div className="mt-5 flex flex-wrap justify-end gap-2">
							<button
								type="button"
								onClick={close}
								disabled={isPending}
								className={adminButtonSecondary}
							>
								{t("removeCancel")}
							</button>
							<button
								type="button"
								onClick={() => remove(escalated)}
								disabled={isPending}
								aria-busy={isPending}
								className={adminButtonDangerSolid}
							>
								{isPending && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
								{escalated ? t("removeOnlyDeviceConfirm") : t("removeConfirm")}
							</button>
						</div>
					</div>
				</div>
			)}
		</>
	);
}
