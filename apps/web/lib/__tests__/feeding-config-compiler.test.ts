import { describe, expect, it } from "vitest";
import {
	checksumPayload,
	compileDevicePayload,
	compileSchedule,
	executionKey,
	validateScheduleInput,
	type ScheduleInput,
} from "@/lib/feeding/config-compiler";

const equalInput: ScheduleInput = {
	id: "sched-1",
	name: "Twice daily",
	feedingRatePct: 2,
	feedProfileId: "profile-1",
	allocations: [{ timeLocal: "18:00" }, { timeLocal: "06:00" }],
};

describe("feeding schedule validation", () => {
	it("rejects duplicate times and invalid custom amounts", () => {
		const errors = validateScheduleInput({
			...equalInput,
			allocationMode: "custom",
			allocations: [
				{ timeLocal: "06:00", grams: 100 },
				{ timeLocal: "06:00", grams: 0 },
				{ timeLocal: "25:00", grams: 50 },
			],
		});
		expect(errors.join(" ")).toContain("duplicated");
		expect(errors.join(" ")).toContain("positive gram amount");
		expect(errors.join(" ")).toContain("Invalid feeding time");
	});

	it("accepts valid equal allocation input", () => {
		expect(validateScheduleInput(equalInput)).toEqual([]);
	});
});

describe("schedule compilation", () => {
	it("keeps a single equal schedule on the legacy v1 contract", () => {
		const compiled = compileSchedule(equalInput, 600, {
			dailyCapG: null,
			maxDispenseMs: 300_000,
			rateGPerSecond: 4,
		});
		expect(compiled.requiresV2).toBe(false);
		expect(compiled.legacy).toEqual({
			scheduleStart: "06:00",
			scheduleEnd: "18:00",
			feedsPerDay: 2,
			gramsPerFeeding: 300,
		});
		expect(compiled.allocations.map((allocation) => allocation.grams)).toEqual([300, 300]);
		expect(compiled.allocations.map((allocation) => allocation.durationMs)).toEqual([
			75_000, 75_000,
		]);
	});

	it("requires v2 for unequal allocations and computes each runtime independently", () => {
		const compiled = compileSchedule(
			{
				...equalInput,
				allocationMode: "custom",
				allocations: [
					{ timeLocal: "06:00", grams: 100 },
					{ timeLocal: "12:00", grams: 200 },
					{ timeLocal: "20:00", grams: 50 },
				],
			},
			350,
			{ dailyCapG: null, maxDispenseMs: 300_000, rateGPerSecond: 4 },
		);
		expect(compiled.requiresV2).toBe(true);
		expect(compiled.legacy.gramsPerFeeding).toBeNull();
		expect(compiled.allocations.map((allocation) => allocation.durationMs)).toEqual([
			25_000, 50_000, 12_500,
		]);
	});

	it("requires v2 when days are restricted", () => {
		const compiled = compileSchedule({ ...equalInput, daysOfWeek: 1 }, 600, {
			dailyCapG: null,
			maxDispenseMs: 300_000,
			rateGPerSecond: 4,
		});
		expect(compiled.requiresV2).toBe(true);
	});

	it("rejects a dose that exceeds the relay-time envelope", () => {
		expect(() =>
			compileSchedule(equalInput, 600, {
				dailyCapG: null,
				maxDispenseMs: 30_000,
				rateGPerSecond: 4,
			}),
		).toThrow("relay-time");
	});
});

describe("device payload compilation", () => {
	it("marks multiple enabled schedules as v2", () => {
		const payload = compileDevicePayload(
			{
				schedules: [
					{ input: equalInput, dailyFeedG: 300, rateGPerSecond: 4 },
					{
						input: {
							...equalInput,
							id: "sched-2",
							name: "Midday",
							allocations: [{ timeLocal: "12:00" }, { timeLocal: "20:00" }],
						},
						dailyFeedG: 200,
						rateGPerSecond: 2,
					},
				],
				dailyCapG: null,
				maxDispenseMs: 300_000,
			},
			7,
		);
		expect(payload.version).toBe(2);
		expect(payload.rev).toBe(7);
		expect(payload.schema_version).toBe(2);
		expect(payload.schedules).toHaveLength(2);
	});

	it("rejects aggregate daily grams above the device ceiling", () => {
		expect(() =>
			compileDevicePayload(
				{
					schedules: [
						{ input: equalInput, dailyFeedG: 250, rateGPerSecond: 4 },
						{
							input: {
								...equalInput,
								id: "sched-2",
								name: "Second",
								allocations: [{ timeLocal: "12:00" }, { timeLocal: "20:00" }],
							},
							dailyFeedG: 200,
							rateGPerSecond: 4,
						},
					],
					dailyCapG: 400,
					maxDispenseMs: 300_000,
				},
				1,
			),
		).toThrow("450 g/day");
	});

	it("pauses rather than silently restoring a legacy schedule when every schedule is disabled", () => {
		const payload = compileDevicePayload(
			{
				schedules: [
					{ input: { ...equalInput, enabled: false }, dailyFeedG: 300, rateGPerSecond: 4 },
				],
				dailyCapG: null,
				maxDispenseMs: 300_000,
			},
			3,
		);
		expect(payload.paused).toBe(true);
		expect(payload.version).toBe(2);
		expect(payload.schedules).toEqual([]);
		expect(payload.feedsPerDay).toBe(0);
		expect(payload.scheduleStart).toBeNull();
	});

	it("uses v2 when a single schedule is unevenly spaced or does not match legacy device scalars", () => {
		const uneven = compileDevicePayload(
			{
				schedules: [
					{
						input: {
							...equalInput,
							allocations: [{ timeLocal: "06:00" }, { timeLocal: "12:00" }, { timeLocal: "20:00" }],
						},
						dailyFeedG: 300,
						rateGPerSecond: 4,
					},
				],
				dailyCapG: null,
				maxDispenseMs: 300_000,
			},
			1,
		);
		expect(uneven.version).toBe(2);

		const mismatchedScalar = compileDevicePayload(
			{
				schedules: [{ input: equalInput, dailyFeedG: 300, rateGPerSecond: 4 }],
				dailyCapG: null,
				maxDispenseMs: 300_000,
				legacyCompatibility: { gramsPerFeeding: 120, gramsPerSecond: 4 },
			},
			2,
		);
		expect(mismatchedScalar.version).toBe(2);
	});

	it("rejects a dose below the configured minimum pulse", () => {
		expect(() =>
			compileDevicePayload(
				{
					schedules: [
						{
							input: {
								...equalInput,
								allocationMode: "custom",
								allocations: [{ timeLocal: "06:00", grams: 0.5 }],
							},
							dailyFeedG: 0.5,
							rateGPerSecond: 4,
						},
					],
					dailyCapG: null,
					maxDispenseMs: 300_000,
					minPulseMs: 250,
				},
				1,
			),
		).toThrow("minimum pulse");
	});

	it("rejects duplicate feeding times across enabled schedules", () => {
		expect(() =>
			compileDevicePayload(
				{
					schedules: [
						{ input: equalInput, dailyFeedG: 300, rateGPerSecond: 4 },
						{
							input: {
								...equalInput,
								id: "sched-2",
								name: "Second",
								allocations: [{ timeLocal: "06:00" }, { timeLocal: "19:00" }],
							},
							dailyFeedG: 200,
							rateGPerSecond: 4,
						},
					],
					dailyCapG: null,
					maxDispenseMs: 300_000,
				},
				1,
			),
		).toThrow("06:00 is duplicated across schedules");
	});

	it("requires an approved positive calibration rate", () => {
		expect(() =>
			compileDevicePayload(
				{
					schedules: [{ input: equalInput, dailyFeedG: 300, rateGPerSecond: 0 }],
					dailyCapG: null,
					maxDispenseMs: 300_000,
				},
				1,
			),
		).toThrow("positive dispensing rate");
	});

	it("removes the old 5,000 g portal wall and treats dailyCapG 0 as unlimited (#1049)", () => {
		const payload = compileDevicePayload(
			{
				schedules: [{ input: equalInput, dailyFeedG: 6000, rateGPerSecond: 4 }],
				dailyCapG: 0,
				maxDispenseMs: 3_600_000,
			},
			4,
		);
		expect(payload.schedules[0]?.dailyFeedG).toBe(6000);
		expect(payload.schedules[0]?.allocations.map((allocation) => allocation.grams)).toEqual([
			3000, 3000,
		]);
	});

	it("still enforces a positive finite daily ceiling", () => {
		expect(() =>
			compileDevicePayload(
				{
					schedules: [{ input: equalInput, dailyFeedG: 6000, rateGPerSecond: 4 }],
					dailyCapG: 5000,
					maxDispenseMs: 3_600_000,
				},
				5,
			),
		).toThrow("6000 g/day");
	});

	it("produces a deterministic checksum and execution key", () => {
		const payload = compileDevicePayload(
			{
				schedules: [{ input: equalInput, dailyFeedG: 300, rateGPerSecond: 4 }],
				dailyCapG: null,
				maxDispenseMs: 300_000,
			},
			2,
		);
		expect(checksumPayload(payload)).toMatch(/^[a-f0-9]{64}$/);
		expect(executionKey("device-1", "sched-1", "2026-12-15", "06:00")).toBe(
			"device-1:sched-1:2026-12-15:06:00",
		);
	});
});
