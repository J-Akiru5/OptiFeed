"use server";

import { requirePermission } from "@/lib/auth/permissions";
import { getCurrentPondOwnerId, requireWriteAccess } from "@/lib/auth/session";
import { isDeviceApproved } from "@/lib/device-auth";
import { getDeviceRecoverySafe } from "@/lib/device-recovery";
import { createManualFeedRequest } from "@/lib/feed/commands";
import {
	SUPERVISED_FEED_GRAMS_MAX,
	SUPERVISED_FEED_GRAMS_MIN,
	SUPERVISED_FEED_REASON_MAX,
	SUPERVISED_FEED_REASON_MIN,
} from "@/lib/limits";
import prisma from "@/lib/prisma";
import { revalidatePath } from "next/cache";

/**
 * The supervised safe-mode dose (firmware 1.12.0).
 *
 * Safe mode locks the relay after repeated abnormal resets and refuses every
 * normal trigger. This action is the only dashboard path that may queue ONE
 * dose while the latch is on, so an operator can prove the auger and relay
 * still work without waiting out the quiet window or clearing the safety state.
 *
 * What it deliberately does NOT do:
 *  - it never clears safe mode, resets the reset history, or re-enables
 *    schedules;
 *  - it never queues a calibration dose or a full feeding;
 *  - it never trusts the form: the gram cap, the reason length and the
 *    safe-mode state are all re-checked here.
 *
 * The audit is two rows that share one request id: the normal `manual_trigger`
 * row written by `createManualFeedRequest`, and a `safe_mode_override_requested`
 * row whose JSON metadata carries the request id, grams, reason and requester.
 * They commit in one transaction, so a request can never exist without its
 * marker. `GET /api/feed-command` sends `safe_mode_override_id` only for the
 * claimed request that matches that marker, and ingest marks the marker
 * acknowledged when the device confirms the dose.
 */
export type SupervisedFeedResult = {
	success: boolean;
	requestId?: string;
	grams?: number;
	error?: string;
};

export async function requestSupervisedFeed(
	deviceId: string,
	grams: number,
	reason: string,
): Promise<SupervisedFeedResult> {
	// Guards outside the try: a Forbidden or a read-only session must surface as
	// the real reason, not as a generic "failed to queue" message.
	await requireWriteAccess();
	await requirePermission("control_feeder");

	try {
		if (typeof deviceId !== "string" || deviceId.trim().length === 0) {
			return { success: false, error: "Device not found" };
		}

		const cleanReason = typeof reason === "string" ? reason.trim() : "";
		if (cleanReason.length < SUPERVISED_FEED_REASON_MIN) {
			return {
				success: false,
				error: `Give a reason of at least ${SUPERVISED_FEED_REASON_MIN} characters so the override is auditable.`,
			};
		}
		if (cleanReason.length > SUPERVISED_FEED_REASON_MAX) {
			return {
				success: false,
				error: `The reason cannot exceed ${SUPERVISED_FEED_REASON_MAX} characters.`,
			};
		}

		if (typeof grams !== "number" || !Number.isFinite(grams) || grams <= 0) {
			return { success: false, error: "The supervised dose must be a number above 0 g." };
		}
		// The hard cap is a safety bound, not a suggestion: clamp instead of
		// trusting the form's max attribute.
		const requestedGrams = Math.min(
			Math.max(grams, SUPERVISED_FEED_GRAMS_MIN),
			SUPERVISED_FEED_GRAMS_MAX,
		);

		const ownerId = await getCurrentPondOwnerId();
		const device = await prisma.energyDevice.findFirst({
			where: { id: deviceId, pond: { ownerId } },
			select: { id: true, approvalStatus: true },
		});
		if (!device) {
			return { success: false, error: "Device not found or access denied" };
		}
		if (!isDeviceApproved(device)) {
			return { success: false, error: "Device is not approved" };
		}

		// The server's own recovery plan is the authority. A unit that is not in
		// safe mode gets the ordinary Feed Now control instead; a unit that
		// cannot be verified gets no override at all.
		const recovery = await getDeviceRecoverySafe({ deviceId: device.id });
		if (recovery.state !== "SAFE_MODE") {
			return {
				success: false,
				error:
					"Safe mode is not active for this unit. Use the normal feed control; the supervised dose exists only while the safety latch is on.",
			};
		}

		const now = new Date();
		const outcome = await prisma.$transaction(async (tx) => {
			const queued = await createManualFeedRequest(tx, {
				deviceId: device.id,
				grams: requestedGrams,
				farmId: ownerId,
				actorId: ownerId,
				// The marker below is what makes the device accept this one
				// request while the latch is on.
				triggerSource: "safe_mode_override",
				allowSafeMode: true,
			});
			if (!queued.ok || queued.alreadyPending) return queued;
			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "safe_mode_override_requested",
					source: "user",
					actorId: ownerId,
					metadata: {
						feedRequestId: queued.requestId,
						grams: requestedGrams,
						reason: cleanReason,
						requestedBy: ownerId,
						at: now.toISOString(),
					},
				},
			});
			return queued;
		});

		if (!outcome.ok) {
			return { success: false, error: outcome.error };
		}
		if (outcome.alreadyPending) {
			return {
				success: false,
				error:
					"A feed request is already pending for this unit. Wait for it to expire before requesting a supervised dose.",
			};
		}

		revalidatePath("/[locale]/(dashboard)/dashboard/settings/hardware", "page");
		revalidatePath("/[locale]/(dashboard)/dashboard", "page");
		return { success: true, requestId: outcome.requestId, grams: requestedGrams };
	} catch (error) {
		console.error("Failed to queue the supervised safe-mode dose:", error);
		return { success: false, error: "Failed to queue the supervised dose" };
	}
}
