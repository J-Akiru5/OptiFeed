"use client";

import { useRouter } from "@/i18n/routing";
import { getDeviceSyncStatus, requestDeviceSync } from "@/lib/actions/energy";
import { RefreshCw } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";

type SyncState = "idle" | "waiting" | "synced" | "timeout" | "failed";

const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

export function DeviceSyncControl({ deviceId, canSync }: { deviceId: string; canSync: boolean }) {
	const t = useTranslations("dashboard.appSettings");
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [state, setState] = useState<SyncState>("idle");

	const syncNow = async () => {
		if (busy || !canSync) return;
		setBusy(true);
		setState("waiting");
		try {
			const request = await requestDeviceSync(deviceId);
			if (!request.success || !request.requestId) {
				setState("failed");
				toast.error(request.error ?? t("syncFailed"));
				return;
			}

			// The ESP32 polls this endpoint on its existing heartbeat cadence. Wait
			// for its echoed marker; never treat a browser refresh as device contact.
			for (let attempt = 0; attempt < 20; attempt += 1) {
				await wait(1000);
				const status = await getDeviceSyncStatus(deviceId, request.requestId);
				if (!status.success) {
					setState("failed");
					toast.error(status.error ?? t("syncFailed"));
					return;
				}
				if (status.state === "synced") {
					setState("synced");
					// The inline line stays the detailed status; the toast makes the
					// result impossible to miss after the 20 s wait.
					toast.success(t("syncComplete"));
					router.refresh();
					return;
				}
				if (status.state === "expired") break;
			}

			setState("timeout");
			toast.error(t("syncNoResponse"));
			router.refresh();
		} catch {
			setState("failed");
			toast.error(t("syncFailed"));
		} finally {
			setBusy(false);
		}
	};

	const statusText =
		state === "waiting"
			? t("syncWaiting")
			: state === "synced"
				? t("syncComplete")
				: state === "timeout"
					? t("syncNoResponse")
					: state === "failed"
						? t("syncFailed")
						: null;

	return (
		<div className="space-y-2">
			<button
				type="button"
				disabled={!canSync || busy}
				aria-describedby={!canSync ? "device-sync-unavailable" : undefined}
				onClick={() => void syncNow()}
				className="flex min-h-[var(--ofd-touch-min)] w-full items-center justify-between rounded-xl border border-[#0A3D62]/10 bg-white px-4 font-bold text-[#0A3D62] transition-colors hover:bg-[#0A3D62]/5 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
			>
				<span className="flex items-center gap-3">
					<RefreshCw className={`h-5 w-5 text-[#E85A2A] ${busy ? "animate-spin" : ""}`} />
					{busy ? t("syncWaitingShort") : t("syncNow")}
				</span>
				<span className="text-xs font-semibold text-gray-500 dark:text-gray-400">
					{t("syncPollHint")}
				</span>
			</button>
			{!canSync ? (
				<p id="device-sync-unavailable" className="text-xs text-gray-500 dark:text-gray-400">
					{t("syncNoPermission")}
				</p>
			) : null}
			{statusText ? (
				<p
					role={state === "failed" || state === "timeout" ? "alert" : "status"}
					aria-live="polite"
					className={`text-xs font-medium ${
						state === "synced"
							? "text-[#1E7B34] dark:text-green-300"
							: state === "failed" || state === "timeout"
								? "text-[#C42B3A] dark:text-red-300"
								: "text-gray-500 dark:text-gray-400"
					}`}
				>
					{statusText}
				</p>
			) : null}
		</div>
	);
}
