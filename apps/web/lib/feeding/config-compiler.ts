import { createHash } from "node:crypto";

export type AllocationMode = "equal" | "custom";

export interface AllocationInput {
	timeLocal: string;
	grams?: number | null;
}

export interface ScheduleInput {
	id?: string;
	name: string;
	enabled?: boolean;
	allocationMode?: AllocationMode;
	feedingRatePct: number;
	daysOfWeek?: number;
	feedProfileId: string;
	calibrationRunId?: string | null;
	allocations: AllocationInput[];
}

export interface CompiledAllocation extends AllocationInput {
	grams: number;
	durationMs: number;
}

export interface CompiledSchedule {
	id?: string;
	name: string;
	enabled: boolean;
	allocationMode: AllocationMode;
	feedingRatePct: number;
	daysOfWeek: number;
	feedProfileId: string;
	calibrationRunId?: string | null;
	gramsPerSecond: number;
	allocations: CompiledAllocation[];
	dailyFeedG: number;
	requiresV2: boolean;
	legacy: {
		scheduleStart: string;
		scheduleEnd: string;
		feedsPerDay: number;
		gramsPerFeeding: number | null;
	};
}

export interface CompileContext {
	dailyCapG: number | null;
	maxDispenseMs: number;
	rateGPerSecond: number;
	/** Device motor floor (defaults to the hard 50 ms envelope minimum). */
	minPulseMs?: number;
	/**
	 * Device scalar values the legacy v1 firmware actually uses. When supplied,
	 * v1 is only emitted if the compiled rate and per-meal grams match them.
	 */
	legacyCompatibility?: { gramsPerFeeding: number; gramsPerSecond: number };
}

export interface DevicePayload {
	version: number;
	rev: number;
	schema_version: number;
	paused: boolean;
	scheduleStart: string | null;
	scheduleEnd: string | null;
	feedsPerDay: number | null;
	feedingRatePct: number | null;
	gramsPerFeeding: number | null;
	gramsPerSecond: number;
	schedules: Array<Omit<CompiledSchedule, "legacy" | "name" | "requiresV2">>;
	feedProfile?: Record<string, unknown>;
}

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isValidTimeLocal(value: string): boolean {
	return TIME_PATTERN.test(value);
}

export function roundGrams(value: number): number {
	return Math.round(value * 100) / 100;
}

export function validateScheduleInput(input: ScheduleInput): string[] {
	const errors: string[] = [];
	if (!input || typeof input !== "object") return ["Invalid schedule input."];
	const name = typeof input.name === "string" ? input.name : "";
	if (name.trim().length === 0) errors.push("Schedule name is required.");
	if (name.trim().length > 120) errors.push("Schedule name must be 120 characters or fewer.");
	if (typeof input.feedProfileId !== "string" || input.feedProfileId.trim().length === 0) {
		errors.push("A feed profile is required.");
	}
	if (
		typeof input.feedingRatePct !== "number" ||
		!Number.isFinite(input.feedingRatePct) ||
		input.feedingRatePct <= 0 ||
		input.feedingRatePct > 100
	) {
		errors.push("Feeding rate must be greater than 0% and at most 100% of biomass per day.");
	}
	const mode = input.allocationMode ?? "equal";
	if (mode !== "equal" && mode !== "custom")
		errors.push("Allocation mode must be equal or custom.");
	const days = input.daysOfWeek ?? 127;
	if (!Number.isInteger(days) || days < 1 || days > 127) {
		errors.push("Days of week must be a bitmask from 1 (Sunday only) to 127 (every day).");
	}
	const allocations = Array.isArray(input.allocations) ? input.allocations : null;
	if (!allocations) {
		errors.push("Feeding times must be a list.");
		return errors;
	}
	if (allocations.length > MAX_ALLOCATIONS_PER_SCHEDULE) {
		errors.push(
			`A schedule may have at most ${MAX_ALLOCATIONS_PER_SCHEDULE} feeding times; the device cannot store more.`,
		);
	}
	if ((input.enabled ?? true) && allocations.length === 0) {
		errors.push("Add at least one feeding time.");
	}
	const seen = new Set<string>();
	for (const allocation of allocations) {
		if (!allocation || typeof allocation !== "object" || typeof allocation.timeLocal !== "string") {
			errors.push("Every feeding time needs a valid HH:mm time.");
			continue;
		}
		if (!isValidTimeLocal(allocation.timeLocal)) {
			errors.push(`Invalid feeding time "${allocation.timeLocal}". Use HH:mm in 24-hour time.`);
		}
		if (seen.has(allocation.timeLocal)) {
			errors.push(`Feeding time ${allocation.timeLocal} is duplicated.`);
		}
		seen.add(allocation.timeLocal);
		if (
			mode === "custom" &&
			(typeof allocation.grams !== "number" ||
				!Number.isFinite(allocation.grams) ||
				allocation.grams <= 0)
		) {
			errors.push(`Enter a positive gram amount for ${allocation.timeLocal}.`);
		}
	}
	return errors;
}

function legacyEvenTimes(start: string, end: string, count: number): string[] {
	const [startH, startM] = start.split(":").map(Number);
	const [endH, endM] = end.split(":").map(Number);
	let totalMinutes = endH * 60 + endM - (startH * 60 + startM);
	if (totalMinutes < 0) totalMinutes += 1440;
	const intervalMinutes = count > 1 ? Math.trunc(totalMinutes / (count - 1)) : 0;
	const times: string[] = [];
	for (let i = 0; i < count; i++) {
		const minute = (startH * 60 + startM + i * intervalMinutes) % 1440;
		times.push(
			`${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`,
		);
	}
	return times;
}

function sortAllocations<T extends AllocationInput>(allocations: T[]): T[] {
	return [...allocations].sort((a, b) => a.timeLocal.localeCompare(b.timeLocal));
}

export function compileSchedule(
	input: ScheduleInput,
	dailyFeedG: number,
	context: CompileContext,
): CompiledSchedule {
	const inputErrors = validateScheduleInput(input);
	if (inputErrors.length > 0) throw new Error(inputErrors.join(" "));
	const mode = input.allocationMode ?? "equal";
	const allocations = sortAllocations(input.allocations);
	// #1049: dailyCapG 0 is the unlimited sentinel (same as null here). There is
	// no hidden 5000 g/day portal cap; only a positive resolved cap is enforced.
	const hasDailyCap = context.dailyCapG !== null && context.dailyCapG > 0;
	const dailyCapNote = hasDailyCap ? `the ${context.dailyCapG} g daily ceiling` : null;
	if (mode === "equal" && (!Number.isFinite(dailyFeedG) || dailyFeedG <= 0)) {
		throw new Error("Daily feed requirement must be a positive, finite number.");
	}
	if (!Number.isFinite(context.rateGPerSecond) || context.rateGPerSecond <= 0) {
		throw new Error("An approved calibration with a positive dispensing rate is required.");
	}
	if (context.rateGPerSecond < 0.5 || context.rateGPerSecond > 50) {
		throw new Error(
			`The approved calibration rate ${context.rateGPerSecond} g/s is outside the device's 0.5–50 g/s dispensing envelope.`,
		);
	}
	if (!Number.isFinite(context.maxDispenseMs) || context.maxDispenseMs <= 0) {
		throw new Error("The device relay-time envelope must be positive.");
	}

	const perMealG = allocations.length > 0 ? dailyFeedG / allocations.length : 0;
	const minPulseMs = context.minPulseMs ?? 50;
	const compiledAllocations: CompiledAllocation[] = allocations.map((allocation) => {
		const grams = roundGrams(mode === "equal" ? perMealG : Number(allocation.grams));
		const durationMs = Math.round((grams / context.rateGPerSecond) * 1000);
		if (!(grams > 0) || !(durationMs > 0)) {
			throw new Error(
				`${allocation.timeLocal} rounds to a zero gram amount or relay time. Increase the feeding amount or rate.`,
			);
		}
		if (durationMs < minPulseMs) {
			throw new Error(
				`${grams} g at ${context.rateGPerSecond} g/s needs ${durationMs} ms of relay, below the ${minPulseMs} ms minimum pulse. Increase the feeding amount or calibrated rate.`,
			);
		}
		if (durationMs > context.maxDispenseMs) {
			throw new Error(
				`${grams} g at ${context.rateGPerSecond} g/s needs ${Math.ceil(durationMs / 1000)} s, over the ${Math.ceil(context.maxDispenseMs / 1000)} s relay-time limit.`,
			);
		}
		return { timeLocal: allocation.timeLocal, grams, durationMs };
	});
	const totalGrams = roundGrams(
		compiledAllocations.reduce((sum, allocation) => sum + allocation.grams, 0),
	);
	if (hasDailyCap && context.dailyCapG !== null && totalGrams > context.dailyCapG) {
		throw new Error(`This schedule dispenses ${totalGrams} g/day, over ${dailyCapNote}.`);
	}

	const grams = compiledAllocations.map((allocation) => allocation.grams);
	const allSameGrams = grams.every((value) => value === grams[0]);
	const start = compiledAllocations[0]?.timeLocal ?? "06:00";
	const end = compiledAllocations[compiledAllocations.length - 1]?.timeLocal ?? "18:00";
	const legacyTimes = legacyEvenTimes(start, end, compiledAllocations.length);
	const matchesLegacyTimes =
		legacyTimes.length === compiledAllocations.length &&
		legacyTimes.every((time, index) => time === compiledAllocations[index].timeLocal);
	let requiresV2 = mode === "custom" || (input.daysOfWeek ?? 127) !== 127 || !matchesLegacyTimes;
	const legacyCompatibility = context.legacyCompatibility;
	if (legacyCompatibility) {
		const compatibleRate =
			Math.abs(context.rateGPerSecond - legacyCompatibility.gramsPerSecond) <= 0.0001;
		const compatibleGrams = compiledAllocations.every(
			(allocation) => Math.abs(allocation.grams - legacyCompatibility.gramsPerFeeding) <= 0.01,
		);
		if (!compatibleRate || !compatibleGrams) requiresV2 = true;
	}
	return {
		id: input.id,
		name: input.name,
		enabled: input.enabled ?? true,
		allocationMode: mode,
		feedingRatePct: input.feedingRatePct,
		daysOfWeek: input.daysOfWeek ?? 127,
		feedProfileId: input.feedProfileId,
		calibrationRunId: input.calibrationRunId ?? null,
		gramsPerSecond: context.rateGPerSecond,
		allocations: compiledAllocations,
		dailyFeedG: totalGrams,
		requiresV2,
		legacy: {
			scheduleStart: start,
			scheduleEnd: end,
			feedsPerDay: compiledAllocations.length,
			gramsPerFeeding: allSameGrams ? grams[0] : null,
		},
	};
}

export interface DeviceConfigInput {
	schedules: Array<{ input: ScheduleInput; dailyFeedG: number; rateGPerSecond: number }>;
	dailyCapG: number | null;
	maxDispenseMs: number;
	minPulseMs?: number;
	legacyCompatibility?: { gramsPerFeeding: number; gramsPerSecond: number };
	feedProfile?: Record<string, unknown>;
}

// Explicit device envelope. These are physical/implementation limits of the
// ESP32 scheduler, not feeding-policy caps: a configuration that exceeds them
// is rejected with a readable reason instead of being truncated or clamped.
export const MAX_DEVICE_SCHEDULES = 8;
export const MAX_ALLOCATIONS_PER_SCHEDULE = 24;
export const MAX_TOTAL_DAILY_ALLOCATIONS = 48;

export function compileDevicePayload(input: DeviceConfigInput, rev: number): DevicePayload {
	const enabled = input.schedules.filter((schedule) => schedule.input.enabled ?? true);
	const paused = enabled.length === 0;
	for (const schedule of input.schedules) {
		const errors = validateScheduleInput(schedule.input);
		if (errors.length > 0) throw new Error(`${schedule.input.name}: ${errors.join(" ")}`);
	}
	if (enabled.length > MAX_DEVICE_SCHEDULES) {
		throw new Error(`The device supports at most ${MAX_DEVICE_SCHEDULES} enabled schedules.`);
	}
	let totalAllocations = 0;
	for (const schedule of enabled) {
		const count = schedule.input.allocations.length;
		if (count > MAX_ALLOCATIONS_PER_SCHEDULE) {
			throw new Error(
				`Schedule "${schedule.input.name}" has ${count} feeding times; the device supports at most ${MAX_ALLOCATIONS_PER_SCHEDULE} per schedule.`,
			);
		}
		totalAllocations += count;
	}
	if (totalAllocations > MAX_TOTAL_DAILY_ALLOCATIONS) {
		throw new Error(
			`The enabled schedules total ${totalAllocations} feeding times; the device supports at most ${MAX_TOTAL_DAILY_ALLOCATIONS} per day.`,
		);
	}
	const compiled = enabled.map((schedule) =>
		compileSchedule(schedule.input, schedule.dailyFeedG, {
			dailyCapG: input.dailyCapG,
			maxDispenseMs: input.maxDispenseMs,
			minPulseMs: input.minPulseMs,
			rateGPerSecond: schedule.rateGPerSecond,
			legacyCompatibility: input.legacyCompatibility,
		}),
	);
	// A single relay cannot run two due allocations at once. The firmware fires
	// one scheduled dose per pass, so duplicate times across enabled schedules
	// would silently skip one; reject them with a readable reason instead.
	const seenTimes = new Map<string, string>();
	for (const schedule of compiled) {
		for (const allocation of schedule.allocations) {
			const owner = seenTimes.get(allocation.timeLocal);
			if (owner) {
				throw new Error(
					`Feeding time ${allocation.timeLocal} is duplicated across schedules "${owner}" and "${schedule.name}".`,
				);
			}
			seenTimes.set(allocation.timeLocal, schedule.name);
		}
	}
	const dailyTotalG = roundGrams(compiled.reduce((sum, schedule) => sum + schedule.dailyFeedG, 0));
	// #1049: only a positive resolved daily cap limits the day; 0 (unlimited)
	// and null (no cap supplied) do not impose a hidden 5000 g portal ceiling.
	if (input.dailyCapG !== null && input.dailyCapG > 0 && dailyTotalG > input.dailyCapG) {
		throw new Error(
			`The enabled schedules total ${dailyTotalG} g/day, over the ${input.dailyCapG} g daily ceiling. Reduce allocations or feeding rates.`,
		);
	}
	const requiresV2 =
		paused || compiled.length > 1 || compiled.some((schedule) => schedule.requiresV2);
	const first = compiled[0];
	return {
		version: requiresV2 ? 2 : 1,
		rev,
		schema_version: 2,
		paused,
		scheduleStart: paused ? null : (first?.legacy.scheduleStart ?? null),
		scheduleEnd: paused ? null : (first?.legacy.scheduleEnd ?? null),
		feedsPerDay: paused ? 0 : (first?.legacy.feedsPerDay ?? null),
		feedingRatePct: paused ? null : (first?.feedingRatePct ?? null),
		gramsPerFeeding: paused ? null : (first?.legacy.gramsPerFeeding ?? null),
		gramsPerSecond:
			input.schedules.find((schedule) => schedule.input.enabled ?? true)?.rateGPerSecond ?? 0,
		schedules: compiled.map(
			({ legacy: _legacy, name: _name, requiresV2: _requiresV2, ...schedule }) => schedule,
		),
		...(input.feedProfile ? { feedProfile: input.feedProfile } : {}),
	};
}

export function checksumPayload(payload: DevicePayload): string {
	return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function executionKey(
	deviceId: string,
	scheduleId: string,
	day: string,
	timeLocal: string,
): string {
	return `${deviceId}:${scheduleId}:${day}:${timeLocal}`;
}
