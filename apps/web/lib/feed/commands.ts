import { STALE_DISPATCHED_MS } from "@/lib/constants";
import { DEVICE_HEALTH_EVENT, healthFromMetadata } from "@/lib/device-health-model";
import { isDeviceUnreachable } from "@/lib/device-status";
import { manilaDayRange } from "@/lib/feed/day";
import {
	HARD_DAILY_CAP_G,
	MAX_ACCEPTED_FEED_GRAMS,
	feedNowLimitMessage,
	resolveDailyCapG,
	resolveFeedNowLimitG,
} from "@/lib/limits";
import type { DeviceStatusPolicy } from "@/lib/device-status";
import { getDeviceStatusPolicy } from "@/lib/settings/device-status";
import { getFeedingLimits, type FeedingCaps } from "@/lib/settings/feeding-caps";
import type { FeedRequest, Prisma, PrismaClient } from "@prisma/client";

/**
 * The one manual-feed and pause code path (plan M5.2, ADR-PK-05 §6).
 *
 * Both the tenant dashboard (`lib/actions/energy.ts`,
 * `lib/actions/schedule.ts`) and superadmin remote control
 * (`lib/actions/platform/devices.ts`) call these functions. Keeping a single
 * implementation is what guarantees god mode cannot bypass the server caps:
 * there is no second path to forget.
 *
 * `db` is either the default client or a transaction client. The platform
 * actions pass their transaction so the device write and the audit row commit
 * together; the tenant actions pass the plain client, exactly as before.
 */

export type CommandDb = PrismaClient | Prisma.TransactionClient;

/**
 * Statuses of a feed request the unit has not finished yet: `pending` is queued
 * for its next poll, `dispatched` has been claimed and is dispensing. Anything
 * else (`completed`, `expired`, `refused`, `fulfilled_by_other_trigger`) is
 * history. #731 reads this to poll a device surface at the heartbeat cadence
 * only while a feed is actually in flight.
 */
export const IN_FLIGHT_FEED_STATUSES = ["pending", "dispatched"] as const;

export type ManualFeedFailureCode =
	| "device_not_found"
	| "pond_fallow"
	| "offline"
	| "safe_mode"
	| "invalid_grams"
	| "dispense_too_long"
	| "in_progress"
	| "daily_cap";

export type ManualFeedOutcome =
	| { ok: true; requestId: string; alreadyPending: boolean }
	| { ok: false; code: ManualFeedFailureCode; error: string };

export type SchedulePauseOutcome =
	| { ok: true; wasPaused: boolean }
	| { ok: false; code: "device_not_found" | "pond_fallow"; error: string };

export type ManualFeedInput = {
	deviceId: string;
	grams?: number;
	/** When set, the device must belong to a pond owned by this farm. */
	farmId?: string | null;
	/** Actor recorded on the DeviceStateEvent (farmId for tenant, user id for platform). */
	actorId: string;
	triggerSource: string;
};

const FEED_ALREADY_PENDING_CODE = "feed_already_pending";

/**
 * Raised when the caller already owns a transaction and the insert lost the
 * one-pending-per-device race. Postgres aborts that transaction on the unique
 * violation, so the command cannot read the winning row itself; the transaction
 * owner must roll back and re-read it.
 */
export class FeedRequestAlreadyPendingError extends Error {
	readonly code = FEED_ALREADY_PENDING_CODE;

	constructor(readonly deviceId: string) {
		super(`A feed request is already pending for device ${deviceId}.`);
		this.name = "FeedRequestAlreadyPendingError";
	}
}

function canOpenTransaction(db: CommandDb): db is PrismaClient {
	return typeof (db as PrismaClient).$transaction === "function";
}

/**
 * True for the partial unique index added in #581. Prisma may surface the
 * conflict as P2002, while a driver-level error carries SQLSTATE 23505 (or the
 * index name) in its message.
 */
function isUniqueViolation(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const record = error as {
		code?: unknown;
		meta?: { code?: unknown };
		message?: unknown;
	};
	if (record.code === "P2002" || record.meta?.code === "23505") return true;
	return (
		typeof record.message === "string" &&
		(record.message.includes("23505") ||
			record.message.includes("FeedRequest_deviceId_pending_key"))
	);
}

/**
 * Serialise every manual-feed decision for one device. The row lock is the
 * serialisation point for the pending check, the daily-cap aggregate, the
 * request insert and the audit insert.
 *
 * The tenant path scopes the lock through the pond owner, so naming another
 * farm's device neither locks nor reveals it. The platform path has already
 * authorised the device, so it locks by id alone.
 */
async function lockDeviceRow(db: CommandDb, input: ManualFeedInput): Promise<void> {
	if (input.farmId) {
		await db.$queryRaw`
			SELECT d."id"
			FROM "EnergyDevice" AS d
			JOIN "Pond" AS p ON p."id" = d."pondId"
			WHERE d."id" = ${input.deviceId} AND p."ownerId" = ${input.farmId}
			FOR UPDATE OF d
		`;
		return;
	}

	await db.$queryRaw`
		SELECT "id"
		FROM "EnergyDevice"
		WHERE "id" = ${input.deviceId}
		FOR UPDATE
	`;
}

/**
 * Queue a manual feed for a device.
 *
 * The whole decision runs in one transaction: lock the device row, read the
 * settings and today's usage, then insert the request and its audit row. Two
 * concurrent callers therefore cannot both evaluate the cap against the same
 * pre-insert total, and a device never gets two pending requests.
 *
 * `db` may be a PrismaClient (this function opens the transaction) or a
 * caller-owned TransactionClient (the platform action passes its transaction so
 * the platform audit commits with the command). When the insert loses the
 * partial unique index race, the PrismaClient path re-reads the winning row and
 * reports it as already pending; a caller-owned transaction has already been
 * aborted by Postgres and must handle `FeedRequestAlreadyPendingError` after
 * its rollback.
 *
 * Order matters: scope, fallow, stale cleanup, offline, basic amount validation,
 * duplicate checks, the remaining daily ceiling, relay-time cap, then the
 * write. The daily ceiling is the only gram cap; a refusal returns a code and
 * message and writes no FeedRequest, so a remote command that safety rejects
 * can never look like it was accepted.
 */
/**
 * The platform settings the manual-feed decision needs.
 *
 * Read once, *before* the transaction opens. Fetching them through the global
 * client from inside the interactive transaction needs a second pooled
 * connection while that transaction already holds one: every device polls
 * `/api/ingest` and `/api/feed-command` every few seconds, so the wait can
 * outlast the transaction budget and abort the command with P2028 ("query
 * cannot be executed on an expired transaction"). The member then sees the
 * generic "Failed to create feed request" even though nothing is wrong with
 * the pond, the device, or the daily ceiling.
 */
type ManualFeedSettings = {
	feedingLimits: FeedingCaps;
	deviceStatusPolicy: DeviceStatusPolicy;
};

async function readManualFeedSettings(): Promise<ManualFeedSettings> {
	const [feedingLimits, deviceStatusPolicy] = await Promise.all([
		getFeedingLimits(),
		getDeviceStatusPolicy(),
	]);
	return { feedingLimits, deviceStatusPolicy };
}

/**
 * A user-facing button, so the budget is sized for a slow round trip rather
 * than for a batch job. The device heartbeat can hold the `EnergyDevice` row
 * for the length of one ingest; that must not cost the operator their dose.
 */
const MANUAL_FEED_TX_TIMEOUT_MS = 15_000;
const MANUAL_FEED_TX_MAX_WAIT_MS = 5_000;

export async function createManualFeedRequest(
	db: CommandDb,
	input: ManualFeedInput,
): Promise<ManualFeedOutcome> {
	const settings = await readManualFeedSettings();

	if (canOpenTransaction(db)) {
		try {
			return await db.$transaction((tx) => queueManualFeedRequest(tx, input, settings), {
				timeout: MANUAL_FEED_TX_TIMEOUT_MS,
				maxWait: MANUAL_FEED_TX_MAX_WAIT_MS,
			});
		} catch (error) {
			if (!isUniqueViolation(error)) throw error;
			// The transaction rolled back. A writer that did not take the device
			// lock (for example a calibration request) won the race; return the
			// row it committed instead of surfacing a database error.
			const existing = await db.feedRequest.findFirst({
				where: { deviceId: input.deviceId, status: "pending" },
				select: { id: true },
			});
			if (!existing) throw error;
			return { ok: true, requestId: existing.id, alreadyPending: true };
		}
	}

	try {
		return await queueManualFeedRequest(db, input, settings);
	} catch (error) {
		if (isUniqueViolation(error)) {
			throw new FeedRequestAlreadyPendingError(input.deviceId);
		}
		throw error;
	}
}

async function queueManualFeedRequest(
	db: CommandDb,
	input: ManualFeedInput,
	settings: ManualFeedSettings,
): Promise<ManualFeedOutcome> {
	await lockDeviceRow(db, input);

	const device = await db.energyDevice.findFirst({
		where: {
			id: input.deviceId,
			...(input.farmId ? { pond: { ownerId: input.farmId } } : {}),
		},
		select: {
			gramsPerFeeding: true,
			gramsPerSecond: true,
			lastSeenAt: true,
			hopperCapacityG: true,
			dailyCapG: true,
			humanOverrideBypassesScheduledCap: true,
			pond: { select: { isFallow: true } },
		},
	});

	if (!device) {
		return { ok: false, code: "device_not_found", error: "Device not found" };
	}

	if (device.pond?.isFallow) {
		return {
			ok: false,
			code: "pond_fallow",
			error: "This pond is fallow after harvest. Start the next grow-out cycle before feeding.",
		};
	}

	// Expire stale dispatched requests that were picked up by the device but
	// never confirmed, so they cannot block future attempts.
	await db.feedRequest.updateMany({
		where: {
			deviceId: input.deviceId,
			status: "dispatched",
			updatedAt: { lt: new Date(Date.now() - STALE_DISPATCHED_MS) },
		},
		data: { status: "expired" },
	});

	// N10: reject while the device is offline — it cannot pick the request up,
	// so queueing it would silently strand the dose.
	if (isDeviceUnreachable(device.lastSeenAt, new Date(), settings.deviceStatusPolicy)) {
		return {
			ok: false,
			code: "offline",
			error: "Device is offline — feed request rejected. Retry once the device reconnects.",
		};
	}

	// A unit in safe mode has its relay locked off and refuses every dose, so
	// queueing one only strands it as "in progress". The state comes from the
	// newest `device_health` row (see lib/device-health.ts); a unit that never
	// reported one is treated as healthy.
	const latestHealth = await db.deviceStateEvent.findFirst({
		where: { deviceId: input.deviceId, eventType: DEVICE_HEALTH_EVENT },
		orderBy: { createdAt: "desc" },
		select: { metadata: true },
	});
	if (latestHealth && healthFromMetadata(latestHealth.metadata).safeMode) {
		return {
			ok: false,
			code: "safe_mode",
			error:
				"The feeder is in safe mode after repeated resets and refuses every dose. Check its power supply; it clears after 30 quiet minutes, or hold the Wi-Fi reset button for 5 seconds.",
		};
	}

	const requestedGrams = input.grams ?? device.gramsPerFeeding;
	if (!Number.isFinite(requestedGrams) || requestedGrams < 1) {
		return { ok: false, code: "invalid_grams", error: "Feed amount must be at least 1 g" };
	}
	// Sanity bound only, not a feed cap: the daily ceiling below is the limit.
	if (requestedGrams > MAX_ACCEPTED_FEED_GRAMS) {
		return {
			ok: false,
			code: "invalid_grams",
			error: `Feed amount cannot exceed ${MAX_ACCEPTED_FEED_GRAMS} g.`,
		};
	}

	const existing = await db.feedRequest.findFirst({
		where: { deviceId: input.deviceId, status: "pending" },
	});
	if (existing) {
		return { ok: true, requestId: existing.id, alreadyPending: true };
	}

	const dispatched = await db.feedRequest.findFirst({
		where: { deviceId: input.deviceId, status: "dispatched" },
	});
	if (dispatched) {
		return {
			ok: false,
			code: "in_progress",
			error: "A feed is already in progress — wait for it to finish before requesting another.",
		};
	}

	// The platform factor and a calibrated hopper may only lower the daily ceiling.
	const limits = settings.feedingLimits;
	const dailyCapG = resolveDailyCapG({
		configuredCapG: device.dailyCapG,
		hopperCapacityG: device.hopperCapacityG,
		dailyCapFactor: limits.dailyCapFactor,
	});
	const day = manilaDayRange();

	// Account from what the equipment actually dispensed, not from what a
	// request asked for. A dose that stopped early must not consume a full
	// request's allowance for the rest of the day. `hand_fed` is imported pond
	// history, not a dispense from this device, so it never consumes the
	// device's budget.
	const actual = await db.feedEvent.groupBy({
		by: ["source"],
		where: {
			deviceId: input.deviceId,
			eventType: "feed_dispensed",
			receivedAt: { gte: day.start, lt: day.end },
		},
		_sum: { grams: true },
	});
	const actualFor = (sources: readonly string[]) =>
		actual
			.filter((row) => row.source !== null && sources.includes(row.source))
			.reduce((sum, row) => sum + (row._sum.grams ?? 0), 0);
	const scheduledUsedG = actualFor(["scheduled"]);
	const machineUsedG = actualFor(["scheduled", "dashboard", "button"]);

	// A queued but not-yet-dispensed manual request is committed allowance. It
	// is counted until the device's actual feed event replaces it; a completed
	// request is already represented by that event and is not counted twice.
	const inFlight = await db.feedRequest.aggregate({
		where: {
			deviceId: input.deviceId,
			kind: "feed",
			status: { in: ["pending", "dispatched"] },
			createdAt: { gte: day.start, lt: day.end },
		},
		_sum: { grams: true },
	});
	const totalUsedG = machineUsedG + (inFlight._sum.grams ?? 0);
	const feedNowLimit = resolveFeedNowLimitG({
		dailyCapG,
		usedTodayG: totalUsedG,
		scheduledUsedG,
		hardCapG: HARD_DAILY_CAP_G,
		humanOverrideBypassesScheduledCap: device.humanOverrideBypassesScheduledCap,
	});

	// Issue #387 / #398: the source-aware allowance is the only gram cap. An
	// explicit amount over it is refused with the numbers and where to change
	// it; the default dose is clamped so the button still works for whatever
	// allowance is left.
	const explicitRequest = typeof input.grams === "number";
	if (explicitRequest && requestedGrams > feedNowLimit.effectiveG + 1e-9) {
		return { ok: false, code: "daily_cap", error: feedNowLimitMessage(feedNowLimit) };
	}

	const feedGrams = explicitRequest
		? requestedGrams
		: Math.min(requestedGrams, feedNowLimit.effectiveG);
	if (feedGrams < 1) {
		return {
			ok: false,
			code: "daily_cap",
			error: `${feedNowLimitMessage(feedNowLimit)} Try again after midnight (Asia/Manila).`,
		};
	}

	if (
		device.gramsPerSecond > 0 &&
		feedGrams / device.gramsPerSecond > limits.maxDispenseMs / 1000
	) {
		return {
			ok: false,
			code: "dispense_too_long",
			error: `Dose would need more than ${limits.maxDispenseMs / 1000} s of relay time at ${device.gramsPerSecond} g/s — add more meals per day or reduce the feed amount.`,
		};
	}

	const request = await db.feedRequest.create({
		data: {
			deviceId: input.deviceId,
			grams: feedGrams,
			status: "pending",
		},
	});

	await db.deviceStateEvent.create({
		data: {
			deviceId: input.deviceId,
			eventType: "manual_trigger",
			source: "user",
			actorId: input.actorId,
			metadata: {
				grams: feedGrams,
				triggerSource: input.triggerSource,
				scheduledCapG: feedNowLimit.dailyCapG,
				hardCapG: feedNowLimit.hardCapG,
				scheduledUsedG,
				totalUsedG,
				humanOverrideBypassesScheduledCap: device.humanOverrideBypassesScheduledCap,
				scheduledCapBypassed:
					feedNowLimit.manualOverrideAllowed === true &&
					feedGrams > (feedNowLimit.softCapRemainingG ?? 0) + 1e-9,
			},
		},
	});

	return { ok: true, requestId: request.id, alreadyPending: false };
}

/**
 * Pause or resume a device's feeding schedule.
 *
 * The device rows and event are the same ones the dashboard writes. Resuming a
 * fallow pond is refused by the same rule as the tenant path.
 */
export async function setSchedulePause(
	db: CommandDb,
	input: {
		deviceId: string;
		isPaused: boolean;
		actorId: string;
		/** When set, the device must belong to a pond owned by this farm. */
		farmId?: string | null;
	},
): Promise<SchedulePauseOutcome> {
	const device = await db.energyDevice.findFirst({
		where: {
			id: input.deviceId,
			...(input.farmId ? { pond: { ownerId: input.farmId } } : {}),
		},
		select: { id: true, isPaused: true, pond: { select: { isFallow: true } } },
	});

	if (!device) {
		return { ok: false, code: "device_not_found", error: "Device not found or access denied" };
	}
	if (!input.isPaused && device.pond?.isFallow) {
		return {
			ok: false,
			code: "pond_fallow",
			error:
				"This pond is fallow after harvest. Start the next grow-out cycle before resuming feeding.",
		};
	}

	await db.energyDevice.update({
		where: { id: device.id },
		data: { isPaused: input.isPaused },
	});

	await db.deviceStateEvent.create({
		data: {
			deviceId: device.id,
			eventType: "pause_toggled",
			source: "user",
			actorId: input.actorId,
			metadata: { isPaused: input.isPaused },
		},
	});

	return { ok: true, wasPaused: device.isPaused };
}

/**
 * Claim the next pending feed request for a device (#670).
 *
 * The device poll used to `findFirst` a pending row and then `update` it by id.
 * Two overlapping polls with the same valid token could both read the row and
 * both be told to dispense it. The claim is a compare-and-set: `updateMany`
 * guarded by `status: "pending"`, and only the caller whose update changed a
 * row gets the request.
 *
 * `lost` is deliberately distinct from `empty`: a lost race may leave another
 * pending row behind, so the caller can look again instead of stopping.
 */
export type PendingFeedClaim =
	| { status: "claimed"; request: FeedRequest }
	| { status: "lost" }
	| { status: "empty" };

export async function claimPendingFeedRequest(
	db: CommandDb,
	deviceId: string,
): Promise<PendingFeedClaim> {
	const pending = await db.feedRequest.findFirst({
		where: { deviceId, status: "pending" },
		orderBy: { createdAt: "asc" },
	});
	if (!pending) return { status: "empty" };

	const claimed = await db.feedRequest.updateMany({
		where: { id: pending.id, status: "pending" },
		data: { status: "dispatched" },
	});
	return claimed.count > 0 ? { status: "claimed", request: pending } : { status: "lost" };
}
