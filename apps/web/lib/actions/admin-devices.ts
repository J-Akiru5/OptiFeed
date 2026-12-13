"use server";

import {
	type ActionDenialReason,
	actionDenialResult,
	rethrowIfNavigationError,
} from "@/lib/auth/action-denial";
import { resolveOrgScope } from "@/lib/auth/org-scope";
import { requirePermission } from "@/lib/auth/permissions";
import { getCurrentUser } from "@/lib/auth/session";
import { requireTenantAdmin } from "@/lib/auth/tenant-admin";
import { writePlatformAudit } from "@/lib/actions/platform/audit";
import { DEVICE_REMOVED_EVENT } from "@/lib/devices/device-scope";
import prisma from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { randomUUID } from "node:crypto";

/**
 * Tenant device removal.
 *
 * Lives in its own server-action module rather than in `lib/actions/admin.ts`:
 * that file is at the measured file-complexity budget
 * (`scripts/complexity-budget.json`), and folding a second multi-branch device
 * mutation into it would have exceeded the ceiling without removing a guard.
 * The split is structural only — the guards, the org-scope resolution, the
 * token revocation and the audit rows are the same code that shipped.
 */

/**
 * Machine-readable reasons `removeTenantDevice` refused, so the confirmation
 * dialog can react to the specific case instead of only showing a sentence.
 */
export type RemoveDeviceErrorCode =
	| ActionDenialReason
	| "device_not_found"
	| "device_busy"
	| "only_device_on_pond";

export type RemoveDeviceResult =
	| { success: true }
	| { success: false; error: string; code?: RemoveDeviceErrorCode };

/** Longest label echoed back inside an audit row's metadata. */
const REMOVE_LABEL_MAX = 80;

const REMOVE_AUDIT_REASON = "Tenant admin removed a feeder from a pond";

/**
 * A credential value that can never authenticate.
 *
 * `tokenHash` is the only column an ingest route looks a device up by, so
 * clearing it is what revokes the unit. `token` is non-nullable and is the
 * plaintext provisioning credential, which would otherwise still be revealable
 * through the platform registry: overwriting it with an unguessable revoked
 * marker means no human can re-provision the unit by hand and no lookup can
 * collide with a live device.
 */
function revokedDeviceToken(): string {
	return `revoked-${randomUUID()}`;
}

/**
 * Remove ("delete") a feeder from Device Management — soft removal, not a row
 * delete.
 *
 * Why not `DELETE FROM "EnergyDevice"`: `FeedEvent`, `FeedRequest`,
 * `DeviceStateEvent`, `ScheduleCommand` and `FeedLevelLog` all reference the
 * device with a required relation and no `onDelete`, so Postgres refuses the
 * delete the moment a unit has ever sent a heartbeat — which every provisioned
 * unit has. Only `CalibrationRun`, `WaterTempLog` and `DeviceConnectivityDaily`
 * cascade. Destroying the feeding history of a research-heavy product to make
 * the delete succeed is the wrong trade, so this is the unregister path.
 *
 * What one removal does, in one transaction:
 * - detaches the device from its pond (`pondId = null`), which is what takes it
 *   out of `/admin/devices`, the pond detail device list, every pond-scoped
 *   device selector and every pond→feeder resolution (schedule, feed, settings,
 *   calibration). Those paths ask "the device on pond P"; a detached device is
 *   simply not that device any more, so a missed filter cannot leave a removed
 *   feeder operable;
 * - revokes the credential (`tokenHash = null`, `token` overwritten), so
 *   `verifyDeviceToken()` returns null and every ingest route answers 401;
 * - appends one `device_removed` `DeviceStateEvent` and one `PlatformAuditLog`
 *   row recording the actor, the org and the pond it came from.
 *
 * Nothing is deleted: feed events, state events, calibration runs, connectivity
 * rollups and the farm stamp on every historical row stay exactly as they were.
 *
 * Guarded twice: a tenant OWNER/ADMIN (the console role) *and* the
 * `manage_farms_ponds` permission, matching `unassignDevice` — removing a
 * feeder is the same class of change as detaching it. The device is resolved
 * through the caller's org scope, so another tenant's id is indistinguishable
 * from one that does not exist.
 *
 * Refusals: a unit that is dispensing or has a pending/dispatched feed request
 * is refused (a removal would strand the command); the only feeder on a pond is
 * refused until the caller repeats with `confirmOnlyDevice`, because the pond
 * is left with nothing to feed it. `unassignDevice` writes a
 * `device_unassigned` event that `scopedDeviceWhere` uses to offer an unassigned
 * unit as movable again; removal writes `device_removed` instead, so a removed
 * unit is never offered back.
 */
export async function removeTenantDevice(
	deviceId: string,
	options: { confirmOnlyDevice?: boolean } = {},
): Promise<RemoveDeviceResult> {
	try {
		await requireTenantAdmin({ onDenied: "throw" });
		await requirePermission("manage_farms_ponds");

		if (typeof deviceId !== "string" || deviceId.trim().length === 0) {
			return { success: false, error: "A device is required.", code: "device_not_found" };
		}

		const [scope, actor] = await Promise.all([resolveOrgScope(), getCurrentUser()]);
		if (!actor) {
			return { success: false, error: "Not authenticated.", code: "not_authenticated" };
		}

		const device = await prisma.energyDevice.findFirst({
			where: { id: deviceId, pondId: { in: scope.pondIds } },
			select: {
				id: true,
				label: true,
				mac: true,
				pondId: true,
				feederActive: true,
				pond: { select: { id: true, name: true, farmId: true } },
			},
		});
		// Another org's device, an already-detached unit and a removed one all
		// answer the same way: absent, never "that belongs to someone else".
		if (!device?.pondId) {
			return {
				success: false,
				error: "Device not found in your organization.",
				code: "device_not_found",
			};
		}
		const pondId = device.pondId;
		const orgId = scope.orgIds[0] ?? null;

		const [pendingRequest, otherDevices] = await Promise.all([
			prisma.feedRequest.findFirst({
				where: { deviceId: device.id, status: { in: ["pending", "dispatched"] } },
				select: { id: true },
			}),
			prisma.energyDevice.count({ where: { pondId, id: { not: device.id } } }),
		]);

		if (device.feederActive || pendingRequest) {
			return {
				success: false,
				error:
					"This feeder is dispensing or has a pending feed request. Let it finish, then remove it.",
				code: "device_busy",
			};
		}

		const onlyDeviceOnPond = otherDevices === 0;
		if (onlyDeviceOnPond && options.confirmOnlyDevice !== true) {
			return {
				success: false,
				error: "This is the only feeder on its pond. Removing it leaves the pond with no feeder.",
				code: "only_device_on_pond",
			};
		}

		await prisma.$transaction(async (tx) => {
			await tx.energyDevice.update({
				where: { id: device.id },
				data: {
					pondId: null,
					token: revokedDeviceToken(),
					tokenHash: null,
					feederActive: false,
					isPaused: true,
				},
			});

			// `device_removed` — not `device_unassigned`, which `scopedDeviceWhere`
			// reads as "offer this unit as movable again".
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: DEVICE_REMOVED_EVENT,
					source: "user",
					actorId: actor.id,
					farmId: device.pond?.farmId ?? null,
					metadata: {
						orgId,
						removedBy: actor.id,
						removedAt: new Date().toISOString(),
						fromPondId: pondId,
						fromPondName: device.pond?.name ?? null,
						label: device.label.slice(0, REMOVE_LABEL_MAX),
						mac: device.mac,
						onlyDeviceOnPond,
						tokenRevoked: true,
					},
				},
			});

			await writePlatformAudit(tx, {
				actorUserId: actor.id,
				action: "pond.device.remove",
				targetType: "energy_device",
				targetId: device.id,
				orgId,
				reason: REMOVE_AUDIT_REASON,
				before: {
					pondId,
					pondName: device.pond?.name ?? null,
					label: device.label.slice(0, REMOVE_LABEL_MAX),
					mac: device.mac,
				},
				after: { pondId: null, tokenRevoked: true },
			});
		});

		revalidatePath("/[locale]/(admin)/admin/devices", "page");
		revalidatePath("/[locale]/(admin)/admin/ponds/[pondId]", "page");
		revalidatePath("/[locale]/(dashboard)", "layout");
		return { success: true };
	} catch (error) {
		rethrowIfNavigationError(error);
		const denied = actionDenialResult(error);
		if (denied) return denied;
		console.error("[admin-devices] removeTenantDevice error:", error);
		return { success: false, error: "Failed to remove the feeder." };
	}
}
