"use server";

import { requirePermission } from "@/lib/auth/permissions";
import { getCurrentPondOwnerId, requireWriteAccess } from "@/lib/auth/session";
import { createManualFeedRequest } from "@/lib/feed/commands";
import { computeDispenseAllGrams, isHopperEmpty } from "@/lib/feeding/dispense-all";
import {
	FEED_MODE_EVENT,
	type FeedSelectionMode,
	loadFeedSelection,
} from "@/lib/feeding/feed-selection";
import { getFeedingLimits } from "@/lib/settings/feeding-caps";
import { resolveDispensingLimits } from "@/lib/settings/dispensing-limits";
import { getFirmwareGates } from "@/lib/settings/firmware-gates";
import prisma from "@/lib/prisma";
import { revalidatePath } from "next/cache";

/**
 * Feed selection mode and the Dispense All command (issue #1046).
 *
 * Every action authorises itself: `requireWriteAccess()` + `requirePermission()`
 * first (render-time gating is not a security boundary — the route is a POST
 * anyone can send), then a device/profile read scoped to this farm so naming
 * another farm's id neither writes nor reveals anything.
 *
 * Dispense All reuses the single manual-feed path (`createManualFeedRequest`)
 * that Feed Now uses, so the relay-time, offline/safe-mode gates, the
 * 10-second gap, the hourly limit and the one-pending-per-device index are the
 * same enforced rules — there is no second code path to get wrong. Firmware
 * needs no change: the request travels as an ordinary grams-based trigger.
 */

const DASHBOARD_PATH = "/[locale]/(dashboard)/dashboard";
const SCHEDULE_PATH = "/[locale]/(dashboard)/dashboard/schedule";
const HARDWARE_PATH = "/[locale]/(dashboard)/dashboard/settings/hardware";

type ActionResult = { success: boolean; error?: string };

function revalidateFeedingPages(): void {
	revalidatePath(DASHBOARD_PATH, "page");
	revalidatePath(SCHEDULE_PATH, "page");
	// Selecting a feed type changes the active feed-type calibration shown on
	// the hardware settings page.
	revalidatePath(HARDWARE_PATH, "page");
}

/** The device, scoped to the caller's farm. Null means "not found or denied". */
async function findOwnedDevice(deviceId: string, ownerId: string) {
	return prisma.energyDevice.findFirst({
		where: { id: deviceId, pond: { ownerId } },
		select: {
			id: true,
			hopperCapacityG: true,
			gramsPerSecond: true,
			feedLevelPercent: true,
			maxDispensesPerHour: true,
			minDispenseGapS: true,
			maxDispenseMs: true,
			motorMinPulseMs: true,
		},
	});
}

function invalid(message: string): ActionResult {
	return { success: false, error: message };
}

/**
 * Switch between automatic and manual feed selection. The manual pick is
 * preserved across the switch so flipping back to manual restores it.
 */
export async function setFeedSelectionMode(
	deviceId: string,
	mode: FeedSelectionMode,
): Promise<ActionResult & { mode?: FeedSelectionMode }> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	if (mode !== "automatic" && mode !== "manual") {
		return invalid("Feed selection mode must be automatic or manual.");
	}

	const ownerId = await getCurrentPondOwnerId();
	const device = await findOwnedDevice(deviceId, ownerId);
	if (!device) return invalid("Device not found or access denied");

	const current = await loadFeedSelection(deviceId);
	await prisma.deviceStateEvent.create({
		data: {
			deviceId: device.id,
			eventType: FEED_MODE_EVENT,
			source: "user",
			actorId: ownerId,
			metadata: { mode, feedProfileId: current.feedProfileId },
		},
	});

	revalidateFeedingPages();
	return { success: true, mode };
}

/**
 * Pick the feed type for manual mode. Choosing a type *is* choosing manual
 * mode — the farmer's explicit pick must not be silently overridden by the
 * growth recommendation afterwards.
 */
export async function setManualFeedProfile(
	deviceId: string,
	feedProfileId: string,
): Promise<ActionResult> {
	await requireWriteAccess();
	await requirePermission("manage_schedule");
	if (!feedProfileId.trim()) return invalid("Choose a feed type first.");

	const ownerId = await getCurrentPondOwnerId();
	const [device, profile] = await Promise.all([
		findOwnedDevice(deviceId, ownerId),
		prisma.feedProfile.findFirst({
			// FeedProfile.farmId is Farm.id, not the owner login slug returned by
			// getCurrentPondOwnerId(); scope through the farm's owner relation.
			where: { id: feedProfileId, archivedAt: null, farm: { ownerId } },
			select: { id: true },
		}),
	]);
	if (!device) return invalid("Device not found or access denied");
	if (!profile) return invalid("Feed profile not found or access denied");

	await prisma.deviceStateEvent.create({
		data: {
			deviceId: device.id,
			eventType: FEED_MODE_EVENT,
			source: "user",
			actorId: ownerId,
			metadata: { mode: "manual", feedProfileId: profile.id },
		},
	});

	revalidateFeedingPages();
	return { success: true };
}

export interface DispenseAllResult extends ActionResult {
	requestId?: string;
	grams?: number;
	/** True when a request was already pending (one-pending-per-device index). */
	alreadyPending?: boolean;
}

/**
 * Queue the whole remaining hopper, capped to what the safety rails allow
 * (see `computeDispenseAllGrams`). The server — not the client — decides the
 * grams and re-checks everything at write time.
 */
export async function dispenseAllFeed(deviceId: string): Promise<DispenseAllResult> {
	await requireWriteAccess();
	await requirePermission("control_feeder");

	const ownerId = await getCurrentPondOwnerId();
	const device = await findOwnedDevice(deviceId, ownerId);
	if (!device) return invalid("Device not found or access denied");

	const [limits, firmwareGates] = await Promise.all([getFeedingLimits(), getFirmwareGates()]);
	const resolved = resolveDispensingLimits({
		device,
		feedingCaps: limits,
		gates: firmwareGates,
	});

	const computed = computeDispenseAllGrams({
		hopperLevelPercent: device.feedLevelPercent,
		hopperCapacityG: device.hopperCapacityG,
		gramsPerSecond: device.gramsPerSecond,
		maxDispenseMs: resolved.maxDispenseMs,
	});
	if (!computed.ok) return invalid(computed.error);

	const outcome = await createManualFeedRequest(prisma, {
		deviceId: device.id,
		grams: computed.grams,
		farmId: ownerId,
		actorId: ownerId,
		triggerSource: "dispense_all",
	});

	if (!outcome.ok) return invalid(outcome.error);

	revalidateFeedingPages();
	return {
		success: true,
		requestId: outcome.requestId,
		grams: computed.grams,
		alreadyPending: outcome.alreadyPending,
	};
}

/** Stop a queued request before the feeder claims it. */
export async function cancelPendingFeedRequest(requestId: string): Promise<ActionResult> {
	await requireWriteAccess();
	await requirePermission("control_feeder");

	const ownerId = await getCurrentPondOwnerId();
	const request = await prisma.feedRequest.findFirst({
		where: { id: requestId, device: { pond: { ownerId } } },
		select: { id: true, status: true },
	});
	if (!request) return invalid("Feed request not found or access denied");
	if (request.status !== "pending") {
		return invalid("The feeder already picked this request up — it cannot be stopped.");
	}

	// Compare-and-set: a claim racing this cancel wins the row, and the count
	// tells us which side did (same guard as claimPendingFeedRequest).
	const updated = await prisma.feedRequest.updateMany({
		where: { id: request.id, status: "pending" },
		data: { status: "expired" },
	});
	if (updated.count === 0) {
		return invalid("The feeder already picked this request up — it cannot be stopped.");
	}

	revalidateFeedingPages();
	return { success: true };
}

export interface FeedRequestStateResult extends ActionResult {
	state?: "pending" | "dispatched" | "completed" | "stopped" | "refused";
	status?: string;
	grams?: number;
}

const TERMINAL_STATES = new Set(["completed", "expired", "refused", "fulfilled_by_other_trigger"]);

/**
 * Poll one request's progress: queued → dispensing → finished/stopped/failed.
 * Scoped to the caller's farm, so a guessed id reads nothing.
 */
export async function getFeedRequestState(requestId: string): Promise<FeedRequestStateResult> {
	await requireWriteAccess();
	await requirePermission("control_feeder");

	const ownerId = await getCurrentPondOwnerId();
	const request = await prisma.feedRequest.findFirst({
		where: { id: requestId, device: { pond: { ownerId } } },
		select: { id: true, status: true, grams: true },
	});
	if (!request) return invalid("Feed request not found or access denied");

	const state =
		request.status === "pending"
			? "pending"
			: request.status === "dispatched"
				? "dispatched"
				: request.status === "completed"
					? "completed"
					: request.status === "expired"
						? "stopped"
						: TERMINAL_STATES.has(request.status)
							? "refused"
							: "pending";

	return { success: true, state, status: request.status, grams: request.grams };
}

/**
 * Preview for the confirmation dialog: the same number the action will queue.
 * Read-only, so a farmer without `control_feeder` still sees why the button
 * is disabled rather than a blank.
 */
export async function getDispenseAllPreview(
	deviceId: string,
): Promise<ActionResult & { grams?: number; empty?: boolean; hopperEmpty?: boolean }> {
	await requireWriteAccess();

	const ownerId = await getCurrentPondOwnerId();
	const device = await findOwnedDevice(deviceId, ownerId);
	if (!device) return invalid("Device not found or access denied");

	const [limits, firmwareGates] = await Promise.all([getFeedingLimits(), getFirmwareGates()]);
	const resolved = resolveDispensingLimits({
		device,
		feedingCaps: limits,
		gates: firmwareGates,
	});
	const computed = computeDispenseAllGrams({
		hopperLevelPercent: device.feedLevelPercent,
		hopperCapacityG: device.hopperCapacityG,
		gramsPerSecond: device.gramsPerSecond,
		maxDispenseMs: resolved.maxDispenseMs,
	});

	return {
		success: true,
		grams: computed.ok ? computed.grams : undefined,
		hopperEmpty: isHopperEmpty(device.feedLevelPercent),
		empty: !computed.ok,
	};
}
