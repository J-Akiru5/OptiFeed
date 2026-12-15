/**
 * The four standard feed types (issue #1046).
 *
 * Grower already exists in every farm's profile list; SMASS, Starter and
 * Finisher are added alongside it as first-class types. The catalogue is pure
 * data plus pure functions so the recommendation logic can be tested without a
 * database, and so both the automatic mode and the quick-add chips in the
 * feeding panel read the same thresholds.
 *
 * The weight bands are the average *individual* fish weight in grams, taken
 * from the latest growth sample (`BiomassLog.avgWeightKg` × 1000). They are
 * advisory: a farmer can always override them in manual mode.
 */

export type StandardFeedTypeKey = "smass" | "starter" | "grower" | "finisher";

export interface StandardFeedType {
	key: StandardFeedTypeKey;
	/** Display label; also the profile name the quick-add button creates. */
	label: string;
	/** Inclusive lower bound of the band, in grams of average fish weight. */
	minAvgWeightG: number;
	/** Exclusive upper bound of the band; null means unbounded above. */
	maxAvgWeightG: number | null;
}

/**
 * Bands: SMASS < 10 g, Starter 10–100 g, Grower 100–500 g, Finisher ≥ 500 g.
 * Ordered from smallest to largest so `recommendFeedType` is a single scan.
 */
export const STANDARD_FEED_TYPES: readonly StandardFeedType[] = [
	{ key: "smass", label: "SMASS", minAvgWeightG: 0, maxAvgWeightG: 10 },
	{ key: "starter", label: "Starter", minAvgWeightG: 10, maxAvgWeightG: 100 },
	{ key: "grower", label: "Grower", minAvgWeightG: 100, maxAvgWeightG: 500 },
	{ key: "finisher", label: "Finisher", minAvgWeightG: 500, maxAvgWeightG: null },
] as const;

const BY_KEY = new Map<StandardFeedTypeKey, StandardFeedType>(
	STANDARD_FEED_TYPES.map((type) => [type.key, type]),
);

export function getStandardFeedType(key: StandardFeedTypeKey): StandardFeedType {
	const type = BY_KEY.get(key);
	if (!type) throw new Error(`Unknown standard feed type: ${key}`);
	return type;
}

/**
 * Which feed type a fish of this average weight should be eating.
 * Returns null when the weight is missing or not usable, so callers can fall
 * back to the schedule instead of guessing.
 */
export function recommendFeedType(
	avgWeightG: number | null | undefined,
): StandardFeedTypeKey | null {
	if (typeof avgWeightG !== "number" || !Number.isFinite(avgWeightG) || avgWeightG < 0) {
		return null;
	}
	for (const type of STANDARD_FEED_TYPES) {
		if (avgWeightG < type.minAvgWeightG) continue;
		if (type.maxAvgWeightG === null || avgWeightG < type.maxAvgWeightG) return type.key;
	}
	return null;
}

function normalize(value: string | null | undefined): string {
	return (value ?? "").trim().toLowerCase();
}

/**
 * Match an existing profile to a standard feed type by its classification
 * first (the field the feeding panel asks the farmer to fill in) and then by
 * its name. Substring matching keeps hand-typed values such as
 * "Starter (1mm)" working; a profile that matches nothing stays untyped, and
 * the UI then shows its own name.
 */
export function matchFeedType(input: {
	name?: string | null;
	classification?: string | null;
}): StandardFeedTypeKey | null {
	const classification = normalize(input.classification);
	const name = normalize(input.name);

	for (const type of STANDARD_FEED_TYPES) {
		if (classification && classification.includes(type.key)) return type.key;
	}
	for (const type of STANDARD_FEED_TYPES) {
		if (name && name.includes(type.key)) return type.key;
	}
	return null;
}

/**
 * The profile a quick-add chip creates: name and classification both carry the
 * standard label, so the profile is both human-readable and matchable later by
 * `matchFeedType`.
 */
export function standardFeedTypeInput(key: StandardFeedTypeKey): {
	name: string;
	classification: string;
	description: string;
} {
	const type = getStandardFeedType(key);
	return {
		name: type.label,
		classification: type.label,
		description: `${type.label} feed — standard growth stage for hito (African catfish).`,
	};
}

/** Every standard type no active profile already covers, for the quick-add row. */
export function missingStandardFeedTypes(
	profiles: ReadonlyArray<{ name: string; classification: string }>,
): StandardFeedTypeKey[] {
	return STANDARD_FEED_TYPES.filter((type) =>
		profiles.every((profile) => matchFeedType(profile) !== type.key),
	).map((type) => type.key);
}
