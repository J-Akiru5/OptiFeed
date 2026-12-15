/**
 * Default feed-type seeds (issue #1055).
 *
 * Feed types are `FeedProfile` rows and are fully editable. These four entries
 * are only the one-tap starting points for a new farm; no matching, routing or
 * calibration path treats this list as the complete catalogue.
 */

export type DefaultFeedTypeKey = "smass" | "starter" | "grower" | "finisher";

export interface DefaultFeedTypeSeed {
	key: DefaultFeedTypeKey;
	label: string;
	minAvgWeightG: number;
	maxAvgWeightG: number | null;
	description: string;
}

export const DEFAULT_FEED_TYPE_SEEDS: readonly DefaultFeedTypeSeed[] = [
	{
		key: "smass",
		label: "SMASS",
		minAvgWeightG: 0,
		maxAvgWeightG: 10,
		description: "SMASS feed - standard growth stage for hito (African catfish).",
	},
	{
		key: "starter",
		label: "Starter",
		minAvgWeightG: 10,
		maxAvgWeightG: 100,
		description: "Starter feed - standard growth stage for hito (African catfish).",
	},
	{
		key: "grower",
		label: "Grower",
		minAvgWeightG: 100,
		maxAvgWeightG: 500,
		description: "Grower feed - standard growth stage for hito (African catfish).",
	},
	{
		key: "finisher",
		label: "Finisher",
		minAvgWeightG: 500,
		maxAvgWeightG: null,
		description: "Finisher feed - standard growth stage for hito (African catfish).",
	},
] as const;

const BY_KEY = new Map<DefaultFeedTypeKey, DefaultFeedTypeSeed>(
	DEFAULT_FEED_TYPE_SEEDS.map((seed) => [seed.key, seed]),
);

export function getDefaultFeedType(key: DefaultFeedTypeKey): DefaultFeedTypeSeed {
	const seed = BY_KEY.get(key);
	if (!seed) throw new Error(`Unknown default feed type: ${key}`);
	return seed;
}

/** The profile input a quick-add chip submits. Everything remains editable. */
export function defaultFeedTypeInput(key: DefaultFeedTypeKey): {
	name: string;
	classification: string;
	minAvgWeightG: number;
	maxAvgWeightG: number | null;
	description: string;
} {
	const seed = getDefaultFeedType(key);
	return {
		name: seed.label,
		classification: seed.label,
		minAvgWeightG: seed.minAvgWeightG,
		maxAvgWeightG: seed.maxAvgWeightG,
		description: seed.description,
	};
}

function normalize(value: string | null | undefined): string {
	return (value ?? "").trim().toLowerCase();
}

/** Default seeds the active profile list does not already cover by name/class. */
export function missingDefaultFeedTypes(
	profiles: ReadonlyArray<{ name: string; classification: string }>,
): DefaultFeedTypeKey[] {
	return DEFAULT_FEED_TYPE_SEEDS.filter((seed) => {
		const label = normalize(seed.label);
		return profiles.every(
			(profile) => normalize(profile.name) !== label && normalize(profile.classification) !== label,
		);
	}).map((seed) => seed.key);
}

export interface FeedBandProfile {
	id: string;
	name: string;
	minAvgWeightG: number | null;
	maxAvgWeightG: number | null;
}

/**
 * Pick the active feed type whose editable growth band contains this average
 * fish weight. Overlapping bands resolve to the narrowest/highest minimum, so
 * a custom 150-300 g type wins over a broad 100-500 g type.
 */
export function recommendFeedProfile<T extends FeedBandProfile>(
	profiles: readonly T[],
	avgWeightG: number | null | undefined,
): T | null {
	if (typeof avgWeightG !== "number" || !Number.isFinite(avgWeightG) || avgWeightG < 0) {
		return null;
	}
	const candidates = profiles.filter((profile) => {
		if (profile.minAvgWeightG === null) return false;
		if (avgWeightG < profile.minAvgWeightG) return false;
		return profile.maxAvgWeightG === null || avgWeightG < profile.maxAvgWeightG;
	});
	candidates.sort((a, b) => {
		const minDelta = (b.minAvgWeightG ?? 0) - (a.minAvgWeightG ?? 0);
		if (minDelta !== 0) return minDelta;
		const maxDelta =
			(a.maxAvgWeightG ?? Number.POSITIVE_INFINITY) - (b.maxAvgWeightG ?? Number.POSITIVE_INFINITY);
		if (maxDelta !== 0) return maxDelta;
		return a.name.localeCompare(b.name);
	});
	return candidates[0] ?? null;
}
