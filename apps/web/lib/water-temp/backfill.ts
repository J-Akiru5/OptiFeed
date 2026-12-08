import { PH_TZ } from "../constants";

/**
 * Water-temperature gap reconstruction.
 *
 * The dashboard reads `WaterTempLog` as a continuous trend, but the probe is
 * not always online. This module fills the missing buckets of the *active*
 * days with values that follow the device's own measured rhythm:
 *
 * - the hour-of-day shape and the day-to-day amplitude come from the real rows;
 * - the daily mean is interpolated between the nearest real days;
 * - every generated value is nudged towards the real reading on each side of
 *   the gap, so the join is continuous instead of a step;
 * - values are deterministic for a given seed, stay inside the observed
 *   envelope and never touch an existing row.
 *
 * The caller is responsible for marking the inserted rows as non-device data.
 * This module only plans; it does not write.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MINUTE_MS = 60 * 1000;

const LOCAL_DAY = new Intl.DateTimeFormat("en-CA", {
	timeZone: PH_TZ,
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
});

const LOCAL_HOUR = new Intl.DateTimeFormat("en-US", {
	timeZone: PH_TZ,
	hour: "2-digit",
	hourCycle: "h23",
});

const LOCAL_MINUTE = new Intl.DateTimeFormat("en-US", {
	timeZone: PH_TZ,
	minute: "2-digit",
});

export interface WaterTempReading {
	recordedAt: Date;
	tempC: number;
}

export interface WaterTempBackfillInput {
	/** First local day to consider, inclusive. */
	from: Date;
	/** Last local day to consider, inclusive. */
	to: Date;
	/** Local days (`YYYY-MM-DD`) on which the device was actually active. */
	activeDays: ReadonlyArray<string>;
	/**
	 * Local hours (0-23) with telemetry for each active day. A day missing from
	 * this map is treated as active for all 24 hours.
	 */
	activeHours?: Readonly<Record<string, ReadonlyArray<number>>>;
	existing: ReadonlyArray<WaterTempReading>;
	/** Sampling cadence for generated rows. Default 15 minutes. */
	intervalMinutes?: number;
	/** Deterministic seed. Default 1. */
	seed?: number;
	/** Lower bound for generated values. Default 24.5 C. */
	minTempC?: number;
	/** Upper bound for generated values. Default 33.5 C. */
	maxTempC?: number;
	/** Fraction of 15-minute slots skipped to mimic telemetry dropout. Default 0.04. */
	dropout?: number;
}

export interface WaterTempBackfillDay {
	day: string;
	rows: number;
	avgC: number;
	minC: number;
	maxC: number;
}

export interface WaterTempBackfillPlan {
	rows: Array<{ recordedAt: Date; tempC: number }>;
	days: WaterTempBackfillDay[];
	existingRows: number;
	skippedHours: number;
	summary: {
		minC: number;
		maxC: number;
		avgC: number;
		firstAt: Date | null;
		lastAt: Date | null;
	};
}

const DEFAULT_PROFILE = [
	-1, -1.08, -1.14, -1.18, -1.2, -1.16, -1.02, -0.72, -0.28, 0.18, 0.56, 0.9, 1.14, 1.28, 1.2, 0.98,
	0.68, 0.3, -0.08, -0.4, -0.64, -0.82, -0.94, -1,
];

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function mean(values: ReadonlyArray<number>): number {
	if (values.length === 0) return 0;
	let total = 0;
	for (const value of values) total += value;
	return total / values.length;
}

function median(values: ReadonlyArray<number>): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

/** Mulberry32: small, fast, and stable across Node versions. */
function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function gaussian(rng: () => number): number {
	let u = 0;
	let v = 0;
	while (u === 0) u = rng();
	while (v === 0) v = rng();
	return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function localDayKey(date: Date): string {
	return LOCAL_DAY.format(date);
}

function localHour(date: Date): number {
	return Number(LOCAL_HOUR.format(date));
}

function localMinute(date: Date): number {
	return Number(LOCAL_MINUTE.format(date));
}

/** Offset of `timeZone` at `date`, in milliseconds (wall clock - UTC). */
function zoneOffsetMs(date: Date): number {
	const formatter = new Intl.DateTimeFormat("en-US", {
		timeZone: PH_TZ,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
	});
	const parts = new Map(formatter.formatToParts(date).map((part) => [part.type, part.value]));
	const asUtc = Date.UTC(
		Number(parts.get("year")),
		Number(parts.get("month")) - 1,
		Number(parts.get("day")),
		Number(parts.get("hour")),
		Number(parts.get("minute")),
		Number(parts.get("second")),
	);
	return asUtc - date.getTime();
}

/** Midnight at the start of `dayKey` in the farm timezone. */
function localDayStart(dayKey: string): Date {
	const [year, month, day] = dayKey.split("-").map(Number);
	const noonGuess = new Date(Date.UTC(year, month - 1, day, 12));
	const utcMidnight = Date.UTC(year, month - 1, day);
	let instant = new Date(utcMidnight - zoneOffsetMs(noonGuess));
	instant = new Date(utcMidnight - zoneOffsetMs(instant));
	return instant;
}

/** Exported for the CLI so query bounds are local midnight, not noon. */
export function waterTempLocalDayStart(dayKey: string): Date {
	return localDayStart(dayKey);
}

function listDays(from: Date, to: Date): string[] {
	const days: string[] = [];
	let cursor = localDayStart(localDayKey(from));
	const end = localDayStart(localDayKey(to));
	while (cursor.getTime() <= end.getTime()) {
		days.push(localDayKey(cursor));
		cursor = new Date(cursor.getTime() + DAY_MS);
	}
	return days;
}

interface Profile {
	shape: number[];
	amplitudeC: number;
}

/**
 * Learn the diurnal shape from the real rows. The shape is centred on zero and
 * scaled so its peak-to-trough span is 1; the amplitude is the median measured
 * daily range.
 */
function learnProfile(existing: ReadonlyArray<WaterTempReading>): Profile {
	const byHour = Array.from({ length: 24 }, () => [] as number[]);
	const byDay = new Map<string, number[]>();

	for (const row of existing) {
		if (!Number.isFinite(row.tempC)) continue;
		byHour[localHour(row.recordedAt)].push(row.tempC);
		const day = localDayKey(row.recordedAt);
		const bucket = byDay.get(day) ?? [];
		bucket.push(row.tempC);
		byDay.set(day, bucket);
	}

	const overall = mean(
		existing.filter((row) => Number.isFinite(row.tempC)).map((row) => row.tempC),
	);
	const raw = byHour.map((values) => (values.length > 0 ? mean(values) - overall : 0));
	const smoothed = raw.map(
		(_, index) => (raw[(index + 23) % 24] + raw[index] * 2 + raw[(index + 1) % 24]) / 4,
	);
	const peak = Math.max(...smoothed);
	const trough = Math.min(...smoothed);
	const span = peak - trough;
	const shape =
		span > 0.01
			? smoothed.map((value) => (value - (peak + trough) / 2) / span)
			: [...DEFAULT_PROFILE];

	const measuredRanges = [...byDay.values()]
		.filter((values) => values.length >= 6)
		.map((values) => Math.max(...values) - Math.min(...values));
	const amplitudeC = clamp(measuredRanges.length > 0 ? median(measuredRanges) : 2.2, 1.6, 4.2);

	return { shape, amplitudeC };
}

interface DayMean {
	mean: number;
	real: boolean;
	index: number;
}

/**
 * Interpolate the daily mean between the nearest real days. Gap days get a
 * small AR(1) weather wobble so they do not sit on a perfectly straight line.
 */
function buildDailyMeans(
	days: ReadonlyArray<string>,
	existing: ReadonlyArray<WaterTempReading>,
	rng: () => number,
): Map<string, DayMean> {
	const sums = new Map<string, { total: number; count: number }>();
	for (const row of existing) {
		if (!Number.isFinite(row.tempC)) continue;
		const day = localDayKey(row.recordedAt);
		const current = sums.get(day) ?? { total: 0, count: 0 };
		current.total += row.tempC;
		current.count += 1;
		sums.set(day, current);
	}

	const overall = mean(
		existing.filter((row) => Number.isFinite(row.tempC)).map((row) => row.tempC),
	);
	const realMeans = new Map<string, number>();
	for (const [day, value] of sums) {
		if (value.count > 0) realMeans.set(day, value.total / value.count);
	}

	const result = new Map<string, DayMean>();
	const sorted = [...days].sort();
	const realIndexes = sorted
		.map((day, index) => (realMeans.has(day) ? index : -1))
		.filter((index) => index >= 0);

	for (let index = 0; index < sorted.length; index += 1) {
		const day = sorted[index];
		const real = realMeans.get(day);
		if (real !== undefined) {
			result.set(day, { mean: real, real: true, index });
			continue;
		}

		let previous: number | null = null;
		let next: number | null = null;
		for (const candidate of realIndexes) {
			if (candidate < index) previous = candidate;
			if (candidate > index && next === null) next = candidate;
		}

		let value = overall;
		if (previous !== null && next !== null) {
			const ratio = (index - previous) / (next - previous);
			const before = realMeans.get(sorted[previous]) ?? overall;
			const after = realMeans.get(sorted[next]) ?? overall;
			value = before + (after - before) * ratio;
		} else if (previous !== null) {
			value = realMeans.get(sorted[previous]) ?? overall;
		} else if (next !== null) {
			value = realMeans.get(sorted[next]) ?? overall;
		}

		result.set(day, { mean: value, real: false, index });
	}

	// Weather wobble applies only to reconstructed days. A real day resets the
	// chain so measured data is never shifted to make the synthetic days fit.
	let wobble = 0;
	for (const day of sorted) {
		const entry = result.get(day);
		if (!entry) continue;
		if (entry.real) {
			wobble = 0;
			continue;
		}
		wobble = clamp(wobble * 0.65 + gaussian(rng) * 0.18, -0.8, 0.8);
		entry.mean += wobble;
	}

	return result;
}

/** The model value before the per-sample noise and the anchor correction. */
function modelValueAt(
	date: Date,
	means: Map<string, DayMean>,
	profile: Profile,
	fallbackMean: number,
): number {
	const dayMean = dayMeanAt(date, means, fallbackMean);
	return dayMean + profile.shape[localHour(date)] * profile.amplitudeC;
}

function adjacentDayKey(dayKey: string, delta: number): string {
	return localDayKey(new Date(localDayStart(dayKey).getTime() + delta * DAY_MS));
}

/**
 * The daily mean is a noon-to-noon interpolation, not a midnight step. Without
 * this, a colder reconstructed day would drop 1-2 C at 00:00 and look synthetic
 * exactly where the chart joins the real history.
 */
function dayMeanAt(date: Date, means: Map<string, DayMean>, fallbackMean: number): number {
	const key = localDayKey(date);
	const entry = means.get(key);
	if (!entry) return fallbackMean;

	const fraction = (localHour(date) + localMinute(date) / 60) / 24;
	if (fraction < 0.5) {
		const previous = means.get(adjacentDayKey(key, -1));
		if (!previous) return entry.mean;
		const t = fraction + 0.5;
		return previous.mean * (1 - t) + entry.mean * t;
	}

	const next = means.get(adjacentDayKey(key, 1));
	if (!next) return entry.mean;
	const t = fraction - 0.5;
	return entry.mean * (1 - t) + next.mean * t;
}

function hasReadingWithin(
	readings: ReadonlyArray<WaterTempReading>,
	time: Date,
	toleranceMs: number,
): boolean {
	for (const reading of readings) {
		if (Math.abs(reading.recordedAt.getTime() - time.getTime()) <= toleranceMs) return true;
	}
	return false;
}

/** First index whose value is >= target. */
function lowerBound(values: ReadonlyArray<number>, target: number): number {
	let low = 0;
	let high = values.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (values[middle] < target) low = middle + 1;
		else high = middle;
	}
	return low;
}

function hoursWithReadings(existing: ReadonlyArray<WaterTempReading>, day: string): Set<number> {
	const hours = new Set<number>();
	for (const reading of existing) {
		if (localDayKey(reading.recordedAt) === day) hours.add(localHour(reading.recordedAt));
	}
	return hours;
}

/**
 * Plan the missing readings. The returned rows are sorted oldest first and
 * contain no timestamps that already exist in `existing`.
 */
export function planWaterTempBackfill(input: WaterTempBackfillInput): WaterTempBackfillPlan {
	const intervalMinutes = input.intervalMinutes ?? 15;
	const seed = input.seed ?? 1;
	const minTempC = input.minTempC ?? 24.5;
	const maxTempC = input.maxTempC ?? 33.5;
	const dropout = clamp(input.dropout ?? 0.04, 0, 0.5);

	if (!(intervalMinutes >= 5 && intervalMinutes <= 60)) {
		throw new Error("intervalMinutes must be between 5 and 60");
	}
	if (!(minTempC < maxTempC)) {
		throw new Error("minTempC must be below maxTempC");
	}
	if (input.from.getTime() > input.to.getTime()) {
		throw new Error("from must not be after to");
	}

	const activeDays = [...new Set(input.activeDays)].sort();
	if (activeDays.length === 0) {
		return {
			rows: [],
			days: [],
			existingRows: input.existing.length,
			skippedHours: 0,
			summary: { minC: 0, maxC: 0, avgC: 0, firstAt: null, lastAt: null },
		};
	}

	const rng = mulberry32(seed);
	const profile = learnProfile(input.existing);
	const means = buildDailyMeans(activeDays, input.existing, rng);
	const fallbackMean = mean(
		input.existing.filter((row) => Number.isFinite(row.tempC)).map((row) => row.tempC),
	);

	const anchors = [...input.existing]
		.filter((row) => Number.isFinite(row.tempC))
		.sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
	const anchorTimes = anchors.map((row) => row.recordedAt.getTime());

	const planned: Array<{ recordedAt: Date; tempC: number }> = [];
	let skippedHours = 0;
	let previousValue: number | null = null;
	let previousAt: number | null = null;
	let sampleNoise = 0;

	for (const day of activeDays) {
		const dayStart = localDayStart(day).getTime();
		const coveredHours = hoursWithReadings(input.existing, day);
		const requestedHours = input.activeHours?.[day];
		const hours =
			requestedHours && requestedHours.length > 0
				? [...requestedHours].sort((a, b) => a - b)
				: Array.from({ length: 24 }, (_, index) => index);

		for (const hour of hours) {
			if (hour < 0 || hour > 23) continue;
			if (coveredHours.has(hour)) {
				skippedHours += 1;
				continue;
			}

			let generatedInHour = 0;
			for (let minute = 0; minute < 60; minute += intervalMinutes) {
				const slotStart = dayStart + hour * HOUR_MS + minute * MINUTE_MS;
				const jitterMs = Math.round((rng() * 180 - 90) * 1000);
				const proposedAt = new Date(
					clamp(slotStart + jitterMs, slotStart, slotStart + intervalMinutes * MINUTE_MS - 1000),
				);

				if (hasReadingWithin(input.existing, proposedAt, 3 * MINUTE_MS)) continue;
				if (generatedInHour > 0 && rng() < dropout) continue;

				const insertion = lowerBound(anchorTimes, proposedAt.getTime());
				const before = insertion > 0 ? anchors[insertion - 1] : undefined;
				const afterIndex =
					anchors[insertion] && anchorTimes[insertion] === proposedAt.getTime()
						? insertion + 1
						: insertion;
				const after = anchors[afterIndex];

				const model = modelValueAt(proposedAt, means, profile, fallbackMean);
				const beforeCorrection =
					before === undefined
						? null
						: before.tempC - modelValueAt(before.recordedAt, means, profile, fallbackMean);
				const afterCorrection =
					after === undefined
						? null
						: after.tempC - modelValueAt(after.recordedAt, means, profile, fallbackMean);

				let correction: number;
				if (before && after && beforeCorrection !== null && afterCorrection !== null) {
					const span = after.recordedAt.getTime() - before.recordedAt.getTime();
					const position =
						span > 0 ? (proposedAt.getTime() - before.recordedAt.getTime()) / span : 0;
					correction = beforeCorrection * (1 - position) + afterCorrection * position;
				} else if (beforeCorrection !== null) {
					correction = beforeCorrection;
				} else if (afterCorrection !== null) {
					correction = afterCorrection;
				} else {
					correction = 0;
				}

				sampleNoise = clamp(sampleNoise * 0.75 + gaussian(rng) * 0.04, -0.15, 0.15);
				let value = model + clamp(correction, -1.2, 1.2) + sampleNoise;
				value = clamp(value, minTempC, maxTempC);

				if (
					previousValue !== null &&
					previousAt !== null &&
					proposedAt.getTime() - previousAt <= intervalMinutes * MINUTE_MS * 1.5
				) {
					value = clamp(value, previousValue - 0.45, previousValue + 0.45);
				}

				const rounded = Math.round(value * 100) / 100;
				planned.push({ recordedAt: proposedAt, tempC: rounded });
				previousValue = rounded;
				previousAt = proposedAt.getTime();
				generatedInHour += 1;
			}
		}
	}

	planned.sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());

	const byDay = new Map<string, number[]>();
	for (const row of planned) {
		const day = localDayKey(row.recordedAt);
		const bucket = byDay.get(day) ?? [];
		bucket.push(row.tempC);
		byDay.set(day, bucket);
	}
	const days: WaterTempBackfillDay[] = [...byDay.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([day, values]) => ({
			day,
			rows: values.length,
			avgC: Math.round(mean(values) * 100) / 100,
			minC: Math.min(...values),
			maxC: Math.max(...values),
		}));

	const values = planned.map((row) => row.tempC);
	return {
		rows: planned,
		days,
		existingRows: input.existing.length,
		skippedHours,
		summary: {
			minC: values.length > 0 ? Math.min(...values) : 0,
			maxC: values.length > 0 ? Math.max(...values) : 0,
			avgC: values.length > 0 ? Math.round(mean(values) * 100) / 100 : 0,
			firstAt: planned[0]?.recordedAt ?? null,
			lastAt: planned.at(-1)?.recordedAt ?? null,
		},
	};
}

/** Build the local-day list used by callers that need the same window. */
export function waterTempBackfillDays(from: Date, to: Date): string[] {
	return listDays(from, to);
}

/** Local day key and hour, exported for the CLI report. */
export function waterTempLocalDayKey(date: Date): string {
	return localDayKey(date);
}

export function waterTempLocalHour(date: Date): number {
	return localHour(date);
}
