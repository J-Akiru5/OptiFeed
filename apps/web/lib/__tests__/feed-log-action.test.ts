import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, session, pond } = vi.hoisted(() => ({
	db: {
		energyDevice: { findFirst: vi.fn() },
		feedEvent: { findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
		deviceStateEvent: { create: vi.fn() },
		$transaction: vi.fn(),
	},
	session: { requireWriteAccess: vi.fn(), getCurrentPondOwnerId: vi.fn() },
	pond: { getActivePond: vi.fn() },
}));

vi.mock("@/lib/prisma", () => ({ default: db }));
vi.mock("@/lib/auth/session", () => session);
vi.mock("@/lib/pond-selection", () => pond);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { logManualFeed } from "@/lib/actions/feed-log";

const FED_AT = "2026-09-06T08:00:00.000Z";

beforeEach(() => {
	vi.clearAllMocks();
	session.requireWriteAccess.mockResolvedValue(undefined);
	session.getCurrentPondOwnerId.mockResolvedValue("owner-1");
	pond.getActivePond.mockResolvedValue({ id: "pond-1", farmId: "farm-1" });
	db.energyDevice.findFirst.mockResolvedValue({ id: "dev-1" });
	db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
	db.feedEvent.create.mockResolvedValue({ id: "feed-new" });
	db.deviceStateEvent.create.mockResolvedValue({ id: "audit-1" });
});

describe("logManualFeed", () => {
	it("creates a new hand-fed row with manual provenance", async () => {
		db.feedEvent.findMany.mockResolvedValue([]);

		const result = await logManualFeed({
			deviceId: "dev-1",
			grams: 185.24,
			source: "hand_fed",
			fedAt: FED_AT,
		});

		expect(result).toMatchObject({
			success: true,
			id: "feed-new",
			grams: 185.2,
			source: "hand_fed",
			replaced: false,
		});
		expect(db.feedEvent.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					deviceId: "dev-1",
					grams: 185.2,
					source: "hand_fed",
					dataSource: "manual",
					farmId: "farm-1",
				}),
			}),
		);
		expect(db.deviceStateEvent.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					metadata: expect.objectContaining({
						kind: "manual_feed_entry",
						previous: [],
					}),
				}),
			}),
		);
	});

	it("replaces one hand-fed daily total and zeroes duplicates", async () => {
		db.feedEvent.findMany.mockResolvedValue([
			{ id: "older", grams: 100 },
			{ id: "duplicate", grams: 50 },
		]);

		const result = await logManualFeed({
			deviceId: "dev-1",
			grams: 185.2,
			source: "hand_fed",
			fedAt: FED_AT,
		});

		expect(result).toMatchObject({ success: true, id: "older", replaced: true });
		expect(db.feedEvent.update).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { id: "older" },
				data: expect.objectContaining({ grams: 185.2, dataSource: "manual" }),
			}),
		);
		expect(db.feedEvent.update).toHaveBeenCalledWith({
			where: { id: "duplicate" },
			data: { grams: 0, dataSource: "adjusted" },
		});
		expect(db.feedEvent.create).not.toHaveBeenCalled();
	});

	it("creates a one-off dashboard dispense without a duplicate lookup", async () => {
		const result = await logManualFeed({
			deviceId: "dev-1",
			grams: 1499.4,
			source: "dashboard",
			fedAt: FED_AT,
		});

		expect(result).toMatchObject({ success: true, source: "dashboard", replaced: false });
		expect(db.feedEvent.findMany).not.toHaveBeenCalled();
		expect(db.feedEvent.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ source: "dashboard", dataSource: "manual" }),
			}),
		);
	});

	it("rejects a future feed time before writing", async () => {
		const result = await logManualFeed({
			deviceId: "dev-1",
			grams: 100,
			source: "button",
			fedAt: new Date(Date.now() + 60 * 60_000).toISOString(),
		});

		expect(result).toEqual({ success: false, error: "The feed time cannot be in the future." });
		expect(db.$transaction).not.toHaveBeenCalled();
	});

	it("rejects a device that is not on the active pond", async () => {
		db.energyDevice.findFirst.mockResolvedValue(null);

		const result = await logManualFeed({
			deviceId: "other",
			grams: 100,
			source: "button",
			fedAt: FED_AT,
		});

		expect(result).toEqual({ success: false, error: "Feeder not found for this pond." });
	});
});
