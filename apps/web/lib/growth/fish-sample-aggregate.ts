/**
 * Recompute a biomass batch from its individual fish rows.
 *
 * The Log Sample form already derives the batch aggregates this way when the
 * operator measures every fish (individual mode): total grams / 1000 for the
 * batch weight, the mean of the rows that recorded a length, and the row count.
 * Editing a single row must produce exactly the same numbers, or the list and
 * the batch header drift apart.
 *
 * Pure math — no Prisma — so the server actions and the tests share one rule.
 */

export interface FishSampleRow {
	weightGrams: number;
	lengthCm: number;
}

export interface BiomassAggregate {
	/** Number of individual rows. */
	sampleCount: number;
	/** Total batch weight in kilograms. */
	sampleWeightKg: number;
	/** Mean body weight per fish in kilograms. */
	avgWeightKg: number;
	/** Mean length of the rows that recorded one, or 0 when none did. */
	sampleLengthCm: number;
}

export function aggregateFishSamples(rows: readonly FishSampleRow[]): BiomassAggregate {
	const sampleCount = rows.length;
	if (sampleCount === 0) {
		return { sampleCount: 0, sampleWeightKg: 0, avgWeightKg: 0, sampleLengthCm: 0 };
	}

	const totalGrams = rows.reduce((sum, row) => sum + row.weightGrams, 0);
	const sampleWeightKg = totalGrams / 1000;
	const measured = rows.filter((row) => row.lengthCm > 0);
	const sampleLengthCm =
		measured.length > 0
			? measured.reduce((sum, row) => sum + row.lengthCm, 0) / measured.length
			: 0;

	return {
		sampleCount,
		sampleWeightKg,
		avgWeightKg: sampleWeightKg / sampleCount,
		sampleLengthCm,
	};
}
