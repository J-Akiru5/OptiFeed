import prisma from "@/lib/prisma";
import {
	type StandardFeedTypeKey,
	matchFeedType,
	recommendFeedType,
} from "@/lib/feeding/feed-types";

/**
 * Automatic vs manual feed selection (issue #1046).
 *
 * The mode and the farmer's manual pick are stored as the newest
 * `feed_mode_changed` row in `DeviceStateEvent` — the same latest-event-state
 * pattern `lib/feed/commands.ts` uses for `device_health` and `sync_requested`.
 * No schema change is needed, but note the retention caveat: `lib/retention.ts`
 * prunes `DeviceStateEvent` after 180 days, so a mode older than that falls
 * back to the default (`automatic`).
 */

export const FEED_MODE_EVENT = "feed_mode_changed";

export type FeedSelectionMode = "automatic" | "manual";

export interface FeedSelectionState {
	mode: FeedSelectionMode;
	/** The profile picked in manual mode; null until the farmer picks one. */
	feedProfileId: string | null;
}

export const DEFAULT_FEED_SELECTION: FeedSelectionState = {
	mode: "automatic",
	feedProfileId: null,
};

/** Read the latest event row's metadata; anything malformed is a default. */
export function parseFeedSelection(metadata: unknown): FeedSelectionState {
	if (typeof metadata !== "object" || metadata === null) return DEFAULT_FEED_SELECTION;
	const record = metadata as { mode?: unknown; feedProfileId?: unknown };
	const mode: FeedSelectionMode = record.mode === "manual" ? "manual" : "automatic";
	const feedProfileId = typeof record.feedProfileId === "string" ? record.feedProfileId : null;
	return { mode, feedProfileId };
}

export async function loadFeedSelection(deviceId: string): Promise<FeedSelectionState> {
	const latest = await prisma.deviceStateEvent.findFirst({
		where: { deviceId, eventType: FEED_MODE_EVENT },
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		select: { metadata: true },
	});
	if (!latest) return DEFAULT_FEED_SELECTION;
	return parseFeedSelection(latest.metadata);
}

export interface FeedTypeProfile {
	id: string;
	name: string;
	classification: string;
}

/** Where the active feed type came from — shown to the farmer as the reason. */
export type FeedTypeSource = "growth" | "manual" | "schedule" | "default";

export interface ActiveFeedType {
	/** Standard type when one matched; null means "this profile only". */
	key: StandardFeedTypeKey | null;
	/** Display name: the matched profile's name, else the standard label. */
	label: string;
	source: FeedTypeSource;
	/** True when the type is only a recommendation and can be overridden. */
	advisory: boolean;
}

export interface ResolveFeedTypeInput {
	selection: FeedSelectionState;
	profiles: readonly FeedTypeProfile[];
	/** Average individual fish weight in grams from the latest growth sample. */
	avgWeightG: number | null;
	/** Feed profile of the farmer's enabled schedule, when there is one. */
	scheduleProfileId: string | null;
}

function profileById(
	profiles: readonly FeedTypeProfile[],
	id: string | null,
): FeedTypeProfile | null {
	if (!id) return null;
	return profiles.find((profile) => profile.id === id) ?? null;
}

function toActive(profile: FeedTypeProfile, source: FeedTypeSource): ActiveFeedType {
	const key = matchFeedType(profile);
	return { key, label: profile.name, source, advisory: source !== "manual" };
}

/**
 * Which feed type is active right now, for either mode.
 *
 * Manual mode: the farmer's pick, confirmed verbatim. Automatic mode: the
 * growth-stage recommendation, falling back to the enabled schedule's profile
 * and then to the Grower default so the screen always names something.
 */
export function resolveActiveFeedType(input: ResolveFeedTypeInput): ActiveFeedType {
	const { selection, profiles, avgWeightG, scheduleProfileId } = input;

	if (selection.mode === "manual") {
		const picked = profileById(profiles, selection.feedProfileId);
		if (picked) return toActive(picked, "manual");
		// The pick was archived (or pruned): fall through to the automatic
		// answer instead of showing a blank.
	}

	const recommendedKey = recommendFeedType(avgWeightG);
	if (recommendedKey) {
		const matching = profiles.find((profile) => matchFeedType(profile) === recommendedKey);
		if (matching) return toActive(matching, "growth");
		return {
			key: recommendedKey,
			label: recommendedKey.charAt(0).toUpperCase() + recommendedKey.slice(1),
			source: "growth",
			advisory: true,
		};
	}

	const scheduled = profileById(profiles, scheduleProfileId);
	if (scheduled) return toActive(scheduled, "schedule");

	return { key: "grower", label: "Grower", source: "default", advisory: true };
}

export interface FeedSelectionSummary {
	selection: FeedSelectionState;
	active: ActiveFeedType;
	/** The type automatic mode would pick right now, for the "recommended" hint. */
	recommendedKey: StandardFeedTypeKey | null;
}

/**
 * Everything the UI needs to render the selection card and the confirmations.
 * One loader keeps the schedule page and the dashboard control room on the
 * same answer: both read the same four sources in the same order.
 */
export async function loadActiveFeedType(input: {
	deviceId: string;
	pondId: string;
	farmId: string;
	/** Skip the profile query when the caller already has the farm's profiles. */
	profiles?: readonly FeedTypeProfile[];
}): Promise<FeedSelectionSummary> {
	const [selection, profiles, biomass, schedule] = await Promise.all([
		loadFeedSelection(input.deviceId),
		input.profiles
			? Promise.resolve(input.profiles)
			: prisma.feedProfile.findMany({
					where: { farmId: input.farmId, archivedAt: null },
					orderBy: [{ name: "asc" }, { id: "asc" }],
					select: { id: true, name: true, classification: true },
				}),
		// Only a validated sample drives feeding decisions elsewhere (#1044),
		// so the recommendation reads the same kind of row.
		prisma.biomassLog.findMany({
			where: { pondId: input.pondId, validatedAt: { not: null } },
			orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
			take: 1,
			select: { avgWeightKg: true },
		}),
		prisma.feedingSchedule.findFirst({
			where: { deviceId: input.deviceId, enabled: true },
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			select: { feedProfileId: true },
		}),
	]);

	const avgWeightG = biomass[0] ? biomass[0].avgWeightKg * 1000 : null;

	return {
		selection,
		active: resolveActiveFeedType({
			selection,
			profiles,
			avgWeightG,
			scheduleProfileId: schedule?.feedProfileId ?? null,
		}),
		recommendedKey: recommendFeedType(avgWeightG),
	};
}
