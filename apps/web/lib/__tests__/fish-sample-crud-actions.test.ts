import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	const tx = {
		biomassLog: { findFirst: vi.fn(), update: vi.fn() },
		fishSample: {
			create: vi.fn(),
			update: vi.fn(),
			findMany: vi.fn(),
			deleteMany: vi.fn(),
		},
		energyDevice: { findFirst: vi.fn() },
		deviceStateEvent: { create: vi.fn() },
	};
	return {
		tx,
		prisma: {
			fishSample: { findFirst: vi.fn() },
			$transaction: vi.fn(),
		},
		requireWriteAccess: vi.fn(),
		getCurrentPondOwnerId: vi.fn(),
		revalidatePath: vi.fn(),
	};
});

vi.mock("@/lib/prisma", () => ({ default: mocks.prisma }));
vi.mock("@/lib/auth/session", () => ({
	requireWriteAccess: mocks.requireWriteAccess,
	getCurrentPondOwnerId: mocks.getCurrentPondOwnerId,
}));
vi.mock("@/lib/growth-plan-apply", () => ({
	applyGrowthPlanForPond: vi.fn(),
	deriveLiveCountInTransaction: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

import { createFishSample, deleteFishSample, updateFishSample } from "@/lib/actions/biomass";

const OWNER = "owner-1";
const LOG = "log-1";
const POND = "pond-1";

const ROWS = [
	{ id: "fs-a", weightGrams: 220, lengthCm: 24 },
	{ id: "fs-b", weightGrams: 220, lengthCm: 24 },
];

function logRow(overrides: Record<string, unknown> = {}) {
	return {
		id: LOG,
		pondId: POND,
		validatedAt: null,
		sampleCount: 2,
		sampleWeightKg: 0.44,
		avgWeightKg: 0.22,
		sampleLengthCm: 24,
		fishSamples: ROWS,
		...overrides,
	};
}

function eventMetadata(index = 0): Record<string, unknown> {
	const call = mocks.tx.deviceStateEvent.create.mock.calls[index]?.[0] as
		| { data: { metadata: Record<string, unknown> } }
		| undefined;
	if (!call) throw new Error("deviceStateEvent.create was not called");
	return call.data.metadata;
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.requireWriteAccess.mockResolvedValue(undefined);
	mocks.getCurrentPondOwnerId.mockResolvedValue(OWNER);
	mocks.prisma.$transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
		callback(mocks.tx),
	);
	mocks.tx.biomassLog.findFirst.mockResolvedValue(logRow());
	mocks.tx.biomassLog.update.mockResolvedValue({});
	mocks.tx.energyDevice.findFirst.mockResolvedValue({ id: "dev-1" });
	mocks.tx.deviceStateEvent.create.mockResolvedValue({});
	mocks.tx.fishSample.create.mockResolvedValue({ id: "fs-c" });
	mocks.tx.fishSample.update.mockResolvedValue({});
	mocks.tx.fishSample.deleteMany.mockResolvedValue({ count: 1 });
	mocks.tx.fishSample.findMany.mockResolvedValue([...ROWS, { weightGrams: 220, lengthCm: 24 }]);
});

describe("createFishSample", () => {
	it("adds a row, recomputes the aggregate, and uses Serializable isolation", async () => {
		const result = await createFishSample({
			biomassLogId: LOG,
			weightGrams: 220,
			lengthCm: 24,
		});

		expect(result).toEqual({ success: true });
		expect(mocks.tx.fishSample.create).toHaveBeenCalledWith({
			data: { biomassLogId: LOG, weightGrams: 220, lengthCm: 24 },
		});
		expect(mocks.tx.biomassLog.update).toHaveBeenCalledWith({
			where: { id: LOG },
			data: {
				sampleCount: 3,
				sampleWeightKg: 0.66,
				avgWeightKg: 0.22,
				sampleLengthCm: 24,
			},
		});
		expect(mocks.prisma.$transaction.mock.calls[0]?.[1]).toEqual({
			isolationLevel: "Serializable",
		});
		expect(eventMetadata().after).toEqual({ weightGrams: 220, lengthCm: 24 });
		expect(mocks.revalidatePath).toHaveBeenCalledWith("/[locale]/dashboard", "layout");
	});

	it("refuses an average-mode batch", async () => {
		mocks.tx.biomassLog.findFirst.mockResolvedValue(logRow({ sampleCount: 30, fishSamples: [] }));

		const result = await createFishSample({
			biomassLogId: LOG,
			weightGrams: 220,
			lengthCm: 24,
		});

		expect(result.success).toBe(false);
		expect(mocks.tx.fishSample.create).not.toHaveBeenCalled();
	});

	it("refuses when the stored totals were manually corrected", async () => {
		mocks.tx.biomassLog.findFirst.mockResolvedValue(
			logRow({ sampleWeightKg: 0.5, avgWeightKg: 0.25 }),
		);

		const result = await createFishSample({
			biomassLogId: LOG,
			weightGrams: 220,
			lengthCm: 24,
		});

		expect(result.success).toBe(false);
		expect(mocks.tx.fishSample.create).not.toHaveBeenCalled();
	});
});

describe("updateFishSample", () => {
	it("updates the row and records before and after", async () => {
		mocks.prisma.fishSample.findFirst.mockResolvedValue({
			id: "fs-a",
			biomassLogId: LOG,
			weightGrams: 220,
			lengthCm: 24,
		});
		mocks.tx.fishSample.findMany.mockResolvedValue([
			{ weightGrams: 230, lengthCm: 24 },
			{ weightGrams: 220, lengthCm: 24 },
		]);

		const result = await updateFishSample({ id: "fs-a", weightGrams: 230, lengthCm: 24 });

		expect(result).toEqual({ success: true });
		expect(mocks.tx.fishSample.update).toHaveBeenCalledWith({
			where: { id: "fs-a" },
			data: { weightGrams: 230, lengthCm: 24 },
		});
		expect(eventMetadata().before).toEqual({ weightGrams: 220, lengthCm: 24 });
		expect(eventMetadata().after).toEqual({ weightGrams: 230, lengthCm: 24 });
	});
});

describe("deleteFishSample", () => {
	it("removes a row and recomputes the aggregate", async () => {
		mocks.prisma.fishSample.findFirst.mockResolvedValue({
			id: "fs-a",
			biomassLogId: LOG,
			weightGrams: 220,
			lengthCm: 24,
		});
		mocks.tx.fishSample.findMany.mockResolvedValue([{ weightGrams: 220, lengthCm: 24 }]);

		const result = await deleteFishSample("fs-a");

		expect(result).toEqual({ success: true });
		expect(mocks.tx.fishSample.deleteMany).toHaveBeenCalledWith({ where: { id: "fs-a" } });
	});

	it("refuses to delete the last row", async () => {
		mocks.prisma.fishSample.findFirst.mockResolvedValue({
			id: "fs-a",
			biomassLogId: LOG,
			weightGrams: 220,
			lengthCm: 24,
		});
		mocks.tx.biomassLog.findFirst.mockResolvedValue(
			logRow({
				sampleCount: 1,
				sampleWeightKg: 0.22,
				avgWeightKg: 0.22,
				fishSamples: [ROWS[0]],
			}),
		);

		const result = await deleteFishSample("fs-a");

		expect(result.success).toBe(false);
		expect(mocks.tx.fishSample.deleteMany).not.toHaveBeenCalled();
	});
});
