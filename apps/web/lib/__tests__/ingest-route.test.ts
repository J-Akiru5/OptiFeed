import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
	default: {
		energyDevice: {
			findUnique: vi.fn(),
			update: vi.fn(),
		},
		feedEvent: {
			findFirst: vi.fn(),
			create: vi.fn(),
		},
		feedLevelLog: {
			findFirst: vi.fn(),
			create: vi.fn(),
		},
		waterTempLog: {
			findFirst: vi.fn(),
			create: vi.fn(),
		},
		pond: {
			findUnique: vi.fn(),
			update: vi.fn(),
		},
		feedRequest: {
			findUnique: vi.fn(),
			findMany: vi.fn(),
			update: vi.fn(),
			updateMany: vi.fn(),
		},
		feedProfile: { findUnique: vi.fn() },
		calibrationRun: { findFirst: vi.fn() },
		feedingSchedule: { findFirst: vi.fn() },
		scheduleCommand: {
			findFirst: vi.fn(),
			update: vi.fn(),
		},
		deviceConfigVersion: {
			update: vi.fn(),
		},
		deviceStateEvent: {
			findFirst: vi.fn(),
			create: vi.fn(),
		},
		notification: {
			create: vi.fn(),
			findFirst: vi.fn(),
			update: vi.fn(),
			updateMany: vi.fn(),
		},
		$transaction: vi.fn(async function (this: unknown, input: unknown) {
			if (Array.isArray(input)) return Promise.all(input);
			return (input as (tx: unknown) => Promise<unknown>)(this);
		}),
	},
}));

import { POST } from "@/app/api/ingest/route";
import { hashToken } from "@/lib/device-auth";
import prisma from "@/lib/prisma";

const mockEnergyDevice = vi.mocked(prisma.energyDevice);
const mockFeedEvent = vi.mocked(prisma.feedEvent);
const mockFeedLevelLog = vi.mocked(prisma.feedLevelLog);
const mockWaterTempLog = vi.mocked(prisma.waterTempLog);
const mockPond = vi.mocked(prisma.pond);
const mockFeedRequest = vi.mocked(prisma.feedRequest);
const mockDeviceStateEvent = vi.mocked(prisma.deviceStateEvent);
const mockNotification = vi.mocked(prisma.notification);
const mockScheduleCommand = vi.mocked(prisma.scheduleCommand);
const mockDeviceConfigVersion = vi.mocked(prisma.deviceConfigVersion);
const mockFeedProfile = vi.mocked(prisma.feedProfile);
const mockCalibrationRun = vi.mocked(prisma.calibrationRun);
const mockFeedingSchedule = vi.mocked(prisma.feedingSchedule);

function p2002(target: string[] = ["feedRequestId"]): Prisma.PrismaClientKnownRequestError {
	return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
		code: "P2002",
		clientVersion: "6.19.3",
		meta: { target },
	});
}

const DEVICE = {
	id: "dev-1",
	mac: "AA:BB:CC:DD:EE:FF",
	lastSeenAt: null as Date | null,
	pondId: null as string | null,
	label: "Feeder A",
	// Auth goes through hash lookup (device-auth) — the mock row must carry
	// the matching hash for the "test-token" header used by ingestRequest().
	tokenHash: hashToken("test-token"),
	approvalStatus: "APPROVED",
};

function ingestRequest(body: Record<string, unknown>): Request {
	return new Request("http://test.local/api/ingest", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-device-token": "test-token",
		},
		body: JSON.stringify(body),
	});
}

function feedDispensedBody(eventId: string, feedRequestId: string | null) {
	return {
		device_id: DEVICE.mac,
		event_type: "feed_dispensed",
		event_id: eventId,
		timestamp: "2026-10-13T00:00:00+00:00",
		grams: 150,
		source: "dashboard",
		feed_request_id: feedRequestId,
	};
}

describe("POST /api/ingest — feed_dispensed dedupe (Gap #2)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockEnergyDevice.findUnique.mockResolvedValue({ ...DEVICE } as never);
		mockEnergyDevice.update.mockResolvedValue({} as never);
		mockFeedEvent.findFirst.mockResolvedValue(null);
		mockFeedEvent.create.mockResolvedValue({} as never);
		mockFeedRequest.updateMany.mockResolvedValue({ count: 1 } as never);
		mockFeedRequest.findMany.mockResolvedValue([] as never);
		mockDeviceStateEvent.create.mockResolvedValue({} as never);
		mockNotification.create.mockResolvedValue({} as never);
	});

	it("accepts the first feed_dispensed and completes the FeedRequest", async () => {
		const res = await POST(ingestRequest(feedDispensedBody("evt-0001", "req-1")));
		expect(res.status).toBe(204);
		expect(mockFeedEvent.create).toHaveBeenCalledTimes(1);
		expect(mockFeedRequest.updateMany).toHaveBeenCalledTimes(1);
	});

	it("treats a retry with the same requestId and a different event_id as a duplicate", async () => {
		mockFeedEvent.findFirst
			.mockResolvedValueOnce(null as never)
			.mockResolvedValueOnce({ id: "fe-1" } as never);

		const first = await POST(ingestRequest(feedDispensedBody("evt-0002", "req-2")));
		expect(first.status).toBe(204);
		expect(mockFeedEvent.create).toHaveBeenCalledTimes(1);

		const retry = await POST(ingestRequest(feedDispensedBody("evt-0002-retry", "req-2")));
		expect(retry.status).toBe(204);
		// No second FeedRequest row and no extra grams bookkeeping.
		expect(mockFeedEvent.create).toHaveBeenCalledTimes(1);
		expect(mockFeedRequest.updateMany).toHaveBeenCalledTimes(1);
	});

	it("treats a retry with the same event_id as a duplicate", async () => {
		mockFeedEvent.findFirst
			.mockResolvedValueOnce(null as never)
			.mockResolvedValueOnce({ id: "fe-2" } as never);

		const first = await POST(ingestRequest(feedDispensedBody("evt-0003", "req-3")));
		expect(first.status).toBe(204);
		expect(mockFeedEvent.create).toHaveBeenCalledTimes(1);

		const retry = await POST(ingestRequest(feedDispensedBody("evt-0003", "req-3")));
		expect(retry.status).toBe(204);
		expect(mockFeedEvent.create).toHaveBeenCalledTimes(1);
	});

	it("#727: a same-device replay of (deviceId, eventId) is still answered 204", async () => {
		// The compound unique index is the replay guard: the second insert for a
		// device that already stored this event id raises P2002 and the firmware
		// must read it as delivered, not as a server failure to retry forever.
		mockFeedEvent.create.mockRejectedValueOnce(p2002(["deviceId", "eventId"]) as never);

		const res = await POST(ingestRequest(feedDispensedBody("evt-replay-727", "req-727")));

		expect(res.status).toBe(204);
		expect(mockFeedEvent.create).toHaveBeenCalledTimes(1);
	});

	it("#727: two devices may store the same event id as two rows", async () => {
		// event ids are minted per unit. The route must not pre-filter on
		// eventId alone, and the schema's unique key includes deviceId, so the
		// second device's real dispense is accepted rather than deduped away.
		const deviceB = {
			...DEVICE,
			id: "dev-2",
			mac: "11:22:33:44:55:66",
		};
		mockEnergyDevice.findUnique
			.mockResolvedValueOnce({ ...DEVICE } as never)
			.mockResolvedValueOnce(deviceB as never);

		const first = await POST(ingestRequest(feedDispensedBody("evt-shared-727", "req-a")));
		const second = await POST(
			ingestRequest({
				...feedDispensedBody("evt-shared-727", "req-b"),
				device_id: deviceB.mac,
			}),
		);

		expect([first.status, second.status]).toEqual([204, 204]);
		expect(mockFeedEvent.create).toHaveBeenCalledTimes(2);
		const rows = mockFeedEvent.create.mock.calls.map(
			([arg]) => (arg as { data: { deviceId: string; eventId: string } }).data,
		);
		expect(rows).toEqual([
			expect.objectContaining({ deviceId: DEVICE.id, eventId: "evt-shared-727" }),
			expect.objectContaining({ deviceId: deviceB.id, eventId: "evt-shared-727" }),
		]);
	});

	it("still reconciles orphaned requests when no feed_request_id is present", async () => {
		const res = await POST(ingestRequest(feedDispensedBody("evt-0004", null)));
		expect(res.status).toBe(204);
		expect(mockFeedRequest.findMany).toHaveBeenCalledTimes(1);
		expect(mockFeedEvent.create).toHaveBeenCalledTimes(1);
	});

	it("rejects a PENDING device with 403 (org approval policy)", async () => {
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			approvalStatus: "PENDING",
		} as never);

		const res = await POST(ingestRequest(feedDispensedBody("evt-0005", "req-5")));
		expect(res.status).toBe(403);
		expect(mockFeedEvent.create).not.toHaveBeenCalled();
		expect(mockFeedRequest.updateMany).not.toHaveBeenCalled();
	});

	it("converges two concurrent feed_dispensed posts with the same request id on one row", async () => {
		// Both requests pass the pre-check (findFirst returns null), then the
		// partial unique index decides the winner: the second insert gets P2002
		// and the route answers 204 instead of 500. This is the race the index
		// closes; the old check-then-insert could not.
		mockFeedEvent.findFirst.mockResolvedValue(null as never);
		mockFeedEvent.create
			.mockResolvedValueOnce({ id: "fe-race-winner" } as never)
			.mockRejectedValueOnce(p2002() as never);

		const [first, second] = await Promise.all([
			POST(ingestRequest(feedDispensedBody("evt-race-a", "req-race"))),
			POST(ingestRequest(feedDispensedBody("evt-race-b", "req-race"))),
		]);

		expect([first.status, second.status]).toEqual([204, 204]);
		expect(mockFeedEvent.create).toHaveBeenCalledTimes(2);
		const losingInsert = mockFeedEvent.create.mock.results[1]?.value as Promise<unknown>;
		await expect(losingInsert).rejects.toMatchObject({ code: "P2002" });
	});
});

function heartbeatBody(
	eventId: string,
	opts: {
		rtcOk?: boolean;
		feederActive?: boolean;
		feedLevelPercent?: number;
		feedLevelCm?: number;
		waterTempC?: number;
		waterTempOk?: boolean;
		wifiRssi?: unknown;
	} = {},
) {
	return {
		device_id: DEVICE.mac,
		event_type: "heartbeat",
		event_id: eventId,
		timestamp: "2026-10-13T00:00:00+00:00",
		rtc_ok: opts.rtcOk ?? true,
		feeder_active: opts.feederActive ?? false,
		...(opts.feedLevelPercent !== undefined ? { feed_level_percent: opts.feedLevelPercent } : {}),
		...(opts.feedLevelCm !== undefined ? { feed_level_cm: opts.feedLevelCm } : {}),
		...(opts.waterTempC !== undefined ? { water_temp_c: opts.waterTempC } : {}),
		...(opts.waterTempOk !== undefined ? { water_temp_ok: opts.waterTempOk } : {}),
		...(opts.wifiRssi !== undefined ? { wifi_rssi: opts.wifiRssi } : {}),
	};
}

describe("POST /api/ingest — heartbeat dedup and thinning (1.4)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockEnergyDevice.update.mockResolvedValue({} as never);
		mockFeedEvent.create.mockResolvedValue({} as never);
		mockFeedLevelLog.findFirst.mockResolvedValue(null as never);
		mockFeedLevelLog.create.mockResolvedValue({} as never);
		mockWaterTempLog.findFirst.mockResolvedValue(null as never);
		mockWaterTempLog.create.mockResolvedValue({} as never);
		mockFeedRequest.findMany.mockResolvedValue([] as never);
		mockFeedRequest.updateMany.mockResolvedValue({ count: 0 } as never);
		mockDeviceStateEvent.create.mockResolvedValue({} as never);
		mockDeviceStateEvent.findFirst.mockResolvedValue(null as never);
		mockNotification.create.mockResolvedValue({} as never);
		mockNotification.updateMany.mockResolvedValue({ count: 0 } as never);
		mockPond.findUnique.mockResolvedValue(null as never);
	});

	it("100 heartbeats at 3% produce at most one CRITICAL pellet notification", async () => {
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			lastSeenAt: new Date(Date.now() - 5000),
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);
		// The first heartbeat opens the episode; every later beat finds the same
		// open row (same tier, same message) and writes nothing (#534).
		mockNotification.findFirst.mockResolvedValueOnce(null as never).mockResolvedValue({
			id: "notif-crit",
			tier: "CRITICAL",
			message: "Feed hopper is nearly empty — refill immediately",
		} as never);
		mockNotification.create.mockResolvedValue({ id: "notif-crit" } as never);

		for (let i = 0; i < 100; i++) {
			const res = await POST(ingestRequest(heartbeatBody(`hb-crit-${i}`, { feedLevelPercent: 3 })));
			expect(res.status).toBe(204);
		}

		expect(mockNotification.create).toHaveBeenCalledTimes(1);
		expect(mockNotification.create).toHaveBeenCalledWith(
			expect.objectContaining({ data: expect.objectContaining({ tier: "CRITICAL" }) }),
		);
		// pellet_low follows the same gate — one event, not 100.
		expect(mockDeviceStateEvent.create).toHaveBeenCalledTimes(1);
		expect(mockDeviceStateEvent.create).toHaveBeenCalledWith(
			expect.objectContaining({ data: expect.objectContaining({ eventType: "pellet_low" }) }),
		);
		// Device is online — no connected events.
		const connectedCalls = mockDeviceStateEvent.create.mock.calls.filter(
			([arg]) => (arg as { data: { eventType: string } }).data.eventType === "connected",
		);
		expect(connectedCalls).toHaveLength(0);

		// The alert is in-app only (ADR-0007): exactly one Notification row — the
		// same dedup that gates the notification gates every repeat (none of the
		// 99).
		expect(mockNotification.create).toHaveBeenCalledTimes(1);
	});

	it("queues one hopper alert per heartbeat (no duplicate days-remaining warning)", async () => {
		// A low reading that also leaves under two days of feed used to satisfy
		// both the tier alert and the days-remaining alert in the same heartbeat,
		// creating two pellet notifications from one reading.
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			lastSeenAt: new Date(Date.now() - 5000),
			hopperCapacityG: 1000,
			gramsPerFeeding: 150,
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);
		mockNotification.findFirst.mockResolvedValue(null as never);
		mockPond.findUnique.mockResolvedValue({
			feedsPerDay: 2,
			ownerId: null,
			notificationPrefs: null,
		} as never);

		const res = await POST(ingestRequest(heartbeatBody("hb-dupe-1", { feedLevelPercent: 10 })));

		expect(res.status).toBe(204);
		const pelletNotifications = mockNotification.create.mock.calls.filter(
			([arg]) => (arg as { data: { category?: string } }).data.category === "pellet",
		);
		expect(pelletNotifications).toHaveLength(1);
		expect(pelletNotifications[0][0]).toMatchObject({ data: { tier: "WARNING" } });
	});

	it("does not downgrade an outstanding CRITICAL alert to a days-remaining WARNING", async () => {
		// With a CRITICAL alert still unacknowledged, the days-remaining branch
		// used to add a WARNING from the same reading. The next heartbeat then saw
		// a WARNING as the latest alert and re-fired CRITICAL, so the two
		// alternated on every heartbeat until someone acknowledged one.
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			lastSeenAt: new Date(Date.now() - 5000),
			hopperCapacityG: 1000,
			gramsPerFeeding: 150,
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);
		mockNotification.findFirst.mockResolvedValue({
			tier: "CRITICAL",
			createdAt: new Date(),
		} as never);
		mockPond.findUnique.mockResolvedValue({
			feedsPerDay: 2,
			ownerId: null,
			notificationPrefs: null,
		} as never);

		const res = await POST(ingestRequest(heartbeatBody("hb-crit-dupe", { feedLevelPercent: 3 })));

		expect(res.status).toBe(204);
		expect(mockNotification.create).not.toHaveBeenCalled();
	});

	it("escalates the open episode to CRITICAL in place (no second row)", async () => {
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			lastSeenAt: new Date(Date.now() - 5000),
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);
		mockNotification.findFirst.mockResolvedValue({
			id: "notif-warning",
			tier: "WARNING",
			message: "Feed hopper is running low — schedule a refill soon",
		} as never);

		const res = await POST(ingestRequest(heartbeatBody("hb-transition", { feedLevelPercent: 3 })));
		expect(res.status).toBe(204);
		expect(mockNotification.create).not.toHaveBeenCalled();
		expect(mockNotification.update).toHaveBeenCalledWith(
			expect.objectContaining({ data: expect.objectContaining({ tier: "CRITICAL" }) }),
		);
	});

	it("keeps a WARNING-level pellet alert at WARNING (CRITICAL only escalates)", async () => {
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			lastSeenAt: new Date(Date.now() - 5000),
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);
		mockNotification.findFirst.mockResolvedValue(null as never);

		const res = await POST(ingestRequest(heartbeatBody("hb-warning", { feedLevelPercent: 10 })));
		expect(res.status).toBe(204);
		expect(mockNotification.create).toHaveBeenCalledWith(
			expect.objectContaining({ data: expect.objectContaining({ tier: "WARNING" }) }),
		);
	});

	it("thins heartbeat FeedEvents: 100 beats with unchanged values write one row", async () => {
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			lastSeenAt: new Date(Date.now() - 5000),
		} as never);
		mockFeedEvent.findFirst.mockResolvedValueOnce(null as never).mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);

		for (let i = 0; i < 100; i++) {
			const res = await POST(ingestRequest(heartbeatBody(`hb-thin-${i}`)));
			expect(res.status).toBe(204);
		}

		expect(mockFeedEvent.create).toHaveBeenCalledTimes(1);
		// 100 online beats → no extra connected events (N15).
		const connectedCalls = mockDeviceStateEvent.create.mock.calls.filter(
			([arg]) => (arg as { data: { eventType: string } }).data.eventType === "connected",
		);
		expect(connectedCalls).toHaveLength(0);
	});

	it("writes a new heartbeat row when rtcOk or feederActive changes", async () => {
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			lastSeenAt: new Date(Date.now() - 5000),
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);

		const res = await POST(
			ingestRequest(heartbeatBody("hb-change", { rtcOk: false, feederActive: true })),
		);
		expect(res.status).toBe(204);
		expect(mockFeedEvent.create).toHaveBeenCalledTimes(1);
	});

	it("writes connected exactly once on offline→online reconnect", async () => {
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			lastSeenAt: new Date(Date.now() - 16 * 60 * 1000),
			pondId: "pond-1",
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue(null as never);

		const res = await POST(ingestRequest(heartbeatBody("hb-reconnect")));
		expect(res.status).toBe(204);
		const eventWrites = mockDeviceStateEvent.create.mock.calls.map(
			([arg]) => (arg as { data: { eventType: string } }).data.eventType,
		);
		expect(eventWrites.filter((type) => type === "connected")).toHaveLength(1);
		// #745: the reconnect must not write a `disconnected` row. Device-watch
		// uses that event type as its per-outage dedup marker, so one reconnect
		// used to suppress the next outage.
		expect(eventWrites).not.toContain("disconnected");
	});

	it("closes only the reconnected device's offline episode (#745)", async () => {
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			lastSeenAt: new Date(Date.now() - 16 * 60 * 1000),
			pondId: "pond-1",
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue(null as never);

		const res = await POST(ingestRequest(heartbeatBody("hb-reconnect-scope")));
		expect(res.status).toBe(204);

		// closeEpisode targets the stable per-device key. A pond-wide clear
		// matched `{ pondId, category: "connectivity" }` and recovered the other
		// feeders in the pond along with this one.
		const connectivityClears = mockNotification.updateMany.mock.calls.filter(
			([arg]) => (arg as { where?: { episodeKey?: string } }).where?.episodeKey === "offline:dev-1",
		);
		expect(connectivityClears).toHaveLength(1);
		expect(mockNotification.updateMany).not.toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({ pondId: "pond-1", category: "connectivity" }),
			}),
		);
	});

	it("records a new reported firmware version once, without a schema column", async () => {
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			lastSeenAt: new Date(Date.now() - 5000),
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);

		const res = await POST(
			ingestRequest({ ...heartbeatBody("hb-fw-0001"), firmware_version: "1.6.0" }),
		);

		expect(res.status).toBe(204);
		expect(mockDeviceStateEvent.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					eventType: "firmware_reported",
					source: "device",
					metadata: { version: "1.6.0" },
				}),
			}),
		);
	});

	it("does not write another firmware row when the reported version is unchanged", async () => {
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			lastSeenAt: new Date(Date.now() - 5000),
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);
		mockDeviceStateEvent.findFirst.mockResolvedValue({
			eventType: "firmware_reported",
			metadata: { version: "1.6.0" },
			createdAt: new Date(),
		} as never);

		const res = await POST(
			ingestRequest({ ...heartbeatBody("hb-fw-0002"), firmware_version: "1.6.0" }),
		);

		expect(res.status).toBe(204);
		const firmwareCalls = mockDeviceStateEvent.create.mock.calls.filter(
			([arg]) => (arg as { data: { eventType: string } }).data.eventType === "firmware_reported",
		);
		expect(firmwareCalls).toHaveLength(0);
	});
});

describe("POST /api/ingest — hopper sensor arbitration", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			lastSeenAt: new Date(Date.now() - 5000),
			hopperCapacityG: 1000,
			gramsPerFeeding: 150,
		} as never);
		mockEnergyDevice.update.mockResolvedValue({} as never);
		mockPond.findUnique.mockResolvedValue({
			feedsPerDay: 2,
			ownerId: null,
			notificationPrefs: null,
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);
		mockFeedEvent.create.mockResolvedValue({} as never);
		mockFeedLevelLog.findFirst.mockResolvedValue(null as never);
		mockFeedLevelLog.create.mockResolvedValue({} as never);
		mockWaterTempLog.findFirst.mockResolvedValue(null as never);
		mockWaterTempLog.create.mockResolvedValue({} as never);
		mockFeedRequest.findMany.mockResolvedValue([] as never);
		mockFeedRequest.updateMany.mockResolvedValue({ count: 0 } as never);
		mockDeviceStateEvent.create.mockResolvedValue({} as never);
		mockNotification.create.mockResolvedValue({} as never);
		mockNotification.findFirst.mockResolvedValue(null as never);
		mockNotification.updateMany.mockResolvedValue({ count: 0 } as never);
	});

	function levelUpdateCalls() {
		return mockEnergyDevice.update.mock.calls.filter(
			([arg]) => "feedLevelPercent" in (arg as { data: Record<string, unknown> }).data,
		);
	}

	it("ignores the firmware's no-echo sentinel (0 % with a 0 cm distance)", async () => {
		// The HC-SR04 timeout path reports 0 % and 0 cm. Treating that as a real
		// reading overwrote the level and fired a false CRITICAL refill alert.
		const res = await POST(
			ingestRequest(heartbeatBody("hb-sentinel", { feedLevelPercent: 0, feedLevelCm: 0 })),
		);

		expect(res.status).toBe(204);
		// The heartbeat itself still lands (lastSeenAt); only the level is skipped.
		expect(mockEnergyDevice.update).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ lastSeenAt: expect.any(Date) }),
			}),
		);
		expect(levelUpdateCalls()).toHaveLength(0);
		expect(mockFeedLevelLog.create).not.toHaveBeenCalled();
		expect(mockNotification.create).not.toHaveBeenCalled();
	});

	it("accepts a real empty hopper (0 % but a non-zero distance)", async () => {
		const res = await POST(
			ingestRequest(heartbeatBody("hb-empty", { feedLevelPercent: 0, feedLevelCm: 28 })),
		);

		expect(res.status).toBe(204);
		expect(levelUpdateCalls()).toHaveLength(1);
		expect(mockNotification.create).toHaveBeenCalledWith(
			expect.objectContaining({ data: expect.objectContaining({ tier: "CRITICAL" }) }),
		);
	});

	it("keeps the last known distance when the heartbeat omits feed_level_cm", async () => {
		const res = await POST(ingestRequest(heartbeatBody("hb-no-cm", { feedLevelPercent: 45 })));

		expect(res.status).toBe(204);
		const [update] = levelUpdateCalls();
		expect((update[0] as { data: Record<string, unknown> }).data).toEqual({
			feedLevelPercent: 45,
			feedLevelUpdatedAt: expect.any(Date),
		});
	});

	it("stores the distance when the heartbeat reports one", async () => {
		const res = await POST(
			ingestRequest(heartbeatBody("hb-with-cm", { feedLevelPercent: 45, feedLevelCm: 9.5 })),
		);

		expect(res.status).toBe(204);
		const [update] = levelUpdateCalls();
		expect((update[0] as { data: Record<string, unknown> }).data).toEqual({
			feedLevelPercent: 45,
			feedLevelCm: 9.5,
			feedLevelUpdatedAt: expect.any(Date),
		});
	});

	it("warns two days ahead using the shared days-of-feed estimate", async () => {
		// 25 % of 1,000 g = 250 g; 150 g × 2 meals = 300 g/day → 0.83 days.
		// 25 % is above the 20 % low threshold, so only the days alert fires.
		const res = await POST(
			ingestRequest(heartbeatBody("hb-days-1", { feedLevelPercent: 25, feedLevelCm: 18 })),
		);

		expect(res.status).toBe(204);
		const pellet = mockNotification.create.mock.calls.filter(
			([arg]) => (arg as { data: { category?: string } }).data.category === "pellet",
		);
		expect(pellet).toHaveLength(1);
		expect(pellet[0][0]).toMatchObject({
			data: { tier: "WARNING", message: expect.stringContaining("run out") },
		});
	});

	it("does not invent a 99-day sentinel when the device has no capacity", async () => {
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			lastSeenAt: new Date(Date.now() - 5000),
			hopperCapacityG: 0,
			gramsPerFeeding: 150,
		} as never);

		const res = await POST(
			ingestRequest(heartbeatBody("hb-no-cap", { feedLevelPercent: 25, feedLevelCm: 18 })),
		);

		expect(res.status).toBe(204);
		const pellet = mockNotification.create.mock.calls.filter(
			([arg]) => (arg as { data: { category?: string } }).data.category === "pellet",
		);
		expect(pellet).toHaveLength(0);
	});
});

describe("POST /api/ingest — hopper alerts are episodes (#534, supersedes #412)", () => {
	// One row per low-hopper episode: the open row is reused on every heartbeat,
	// escalated in place when the level crosses into CRITICAL, and closed when
	// the level recovers. Acknowledging never re-arms a second row (#534).
	beforeEach(() => {
		vi.clearAllMocks();
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			lastSeenAt: new Date(Date.now() - 5000),
			hopperCapacityG: 1000,
			gramsPerFeeding: 150,
		} as never);
		mockEnergyDevice.update.mockResolvedValue({} as never);
		mockPond.findUnique.mockResolvedValue({
			feedsPerDay: 2,
			ownerId: null,
			notificationPrefs: null,
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);
		mockFeedEvent.create.mockResolvedValue({} as never);
		mockFeedLevelLog.findFirst.mockResolvedValue(null as never);
		mockFeedLevelLog.create.mockResolvedValue({} as never);
		mockWaterTempLog.findFirst.mockResolvedValue(null as never);
		mockWaterTempLog.create.mockResolvedValue({} as never);
		mockFeedRequest.findMany.mockResolvedValue([] as never);
		mockFeedRequest.updateMany.mockResolvedValue({ count: 0 } as never);
		mockDeviceStateEvent.create.mockResolvedValue({} as never);
		mockNotification.create.mockResolvedValue({ id: "notif-new" } as never);
		mockNotification.update.mockResolvedValue({} as never);
		mockNotification.updateMany.mockResolvedValue({ count: 0 } as never);
	});

	function pelletCreates() {
		return mockNotification.create.mock.calls.filter(
			([arg]) => (arg as { data: { category?: string } }).data.category === "pellet",
		);
	}

	it("reuses the open episode instead of opening a second row", async () => {
		mockNotification.findFirst.mockResolvedValue({
			id: "notif-open",
			tier: "WARNING",
			message: "Feed hopper is running low — schedule a refill soon",
		} as never);

		const res = await POST(ingestRequest(heartbeatBody("hb-ep-01", { feedLevelPercent: 10 })));

		expect(res.status).toBe(204);
		expect(pelletCreates()).toHaveLength(0);
		expect(mockNotification.update).not.toHaveBeenCalled();
	});

	it("scopes the episode lookup to the open row of this device", async () => {
		mockNotification.findFirst.mockResolvedValue({
			id: "notif-open",
			tier: "WARNING",
			message: "Feed hopper is running low — schedule a refill soon",
		} as never);

		await POST(ingestRequest(heartbeatBody("hb-ep-02", { feedLevelPercent: 10 })));

		expect(mockNotification.findFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					episodeKey: "pellet:dev-1",
					resolvedAt: null,
					autoCleared: false,
					supersededById: null,
				},
			}),
		);
	});

	it("updates the open row when the episode escalates", async () => {
		mockNotification.findFirst.mockResolvedValue({
			id: "notif-open",
			tier: "WARNING",
			message: "Feed hopper is running low — schedule a refill soon",
		} as never);

		await POST(ingestRequest(heartbeatBody("hb-ep-03", { feedLevelPercent: 3 })));

		expect(mockNotification.update).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { id: "notif-open" },
				data: expect.objectContaining({ tier: "CRITICAL", read: false }),
			}),
		);
		expect(pelletCreates()).toHaveLength(0);
	});

	it("opens a fresh episode when nothing is open", async () => {
		mockNotification.findFirst.mockResolvedValue(null as never);

		await POST(ingestRequest(heartbeatBody("hb-ep-04", { feedLevelPercent: 10 })));

		expect(pelletCreates()).toHaveLength(1);
	});

	it("closes the hopper episodes once the level recovers", async () => {
		// A recovered level closes the episode that was open. Since #903 the route
		// reads the open row first and writes only when there is one, so the
		// fixture has to contain the episode this recovery is closing; a recovery
		// with nothing open writes nothing (covered in the #903 block below).
		mockNotification.findFirst.mockResolvedValue({
			id: "notif-open",
			tier: "WARNING",
			message: "Feed hopper is running low — schedule a refill soon",
		} as never);

		const res = await POST(ingestRequest(heartbeatBody("hb-ep-05", { feedLevelPercent: 80 })));

		expect(res.status).toBe(204);
		const closed = mockNotification.updateMany.mock.calls.filter(([arg]) =>
			String((arg as { where?: { episodeKey?: string } }).where?.episodeKey ?? "").startsWith(
				"pellet",
			),
		);
		expect(closed.length).toBeGreaterThan(0);
	});

	it("keeps the episode write inside the heartbeat transaction on a rolled-back 204 (concurrency-safe)", async () => {
		const txNotification = {
			findFirst: vi.fn().mockResolvedValue(null),
			create: vi.fn().mockResolvedValue({ id: "tx-notif" }),
			update: vi.fn(),
			updateMany: vi.fn(),
		};
		const tx = { ...prisma, notification: txNotification };
		vi.mocked(prisma.$transaction).mockImplementationOnce((async (input: unknown) =>
			(input as (client: unknown) => Promise<unknown>)(tx)) as never);
		// A later write in the same transaction fails with P2002, so the route
		// returns 204 and a real transaction would roll the episode insert back.
		mockFeedLevelLog.create.mockRejectedValueOnce(p2002());

		const res = await POST(
			ingestRequest(heartbeatBody("hb-ep-tx-rollback", { feedLevelPercent: 10 })),
		);

		expect(res.status).toBe(204);
		// The episode write went through the transaction client, not the
		// top-level client that used to survive the rollback (#588).
		expect(mockNotification.create).not.toHaveBeenCalled();
		expect(txNotification.create).toHaveBeenCalledTimes(1);
		expect(txNotification.create.mock.calls[0][0]).toMatchObject({
			data: { category: "pellet", episodeKey: "pellet:dev-1" },
		});
	});
});

describe("POST /api/ingest — one hopper alert per episode, not per heartbeat (#903)", () => {
	// The days-remaining warning has its own episode key. Before #903 the route
	// closed that episode on every beat where the level tier was null — the
	// normal state above `hopperLowPct` — and immediately re-opened it while the
	// projection was still inside the two-day window. Each beat therefore wrote
	// one closed row and one new row: a ~6,000-row supersede chain in production.
	//
	// These tests run against a stateful Notification double so "one row" means
	// one row, not one create call on a mock that always answers null.

	type NotificationRow = {
		id: string;
		pondId: string;
		category: string;
		tier: string;
		message: string;
		linkTo: string | null;
		episodeKey: string | null;
		createdAt: Date;
		resolvedAt: Date | null;
		autoCleared: boolean;
		supersededById: string | null;
		resolutionReason: string | null;
		read: boolean;
	};

	function statefulNotifications() {
		const rows: NotificationRow[] = [];
		let nextId = 1;

		const matches = (row: NotificationRow, where: Record<string, unknown>) =>
			Object.entries(where).every(
				([key, value]) => (row as unknown as Record<string, unknown>)[key] === value,
			);

		mockNotification.findFirst.mockImplementation((async (args: {
			where: Record<string, unknown>;
		}) => {
			const open = rows
				.filter((row) => matches(row, args.where))
				.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
			const found = open[0];
			return found ? { id: found.id, tier: found.tier, message: found.message } : null;
		}) as never);

		mockNotification.create.mockImplementation((async (args: {
			data: Omit<
				NotificationRow,
				| "id"
				| "createdAt"
				| "resolvedAt"
				| "autoCleared"
				| "supersededById"
				| "resolutionReason"
				| "read"
			>;
		}) => {
			const id = `notif-${nextId}`;
			rows.push({
				id,
				...args.data,
				createdAt: new Date(Date.UTC(2026, 10, 7, 0, 0, nextId)),
				resolvedAt: null,
				autoCleared: false,
				supersededById: null,
				resolutionReason: null,
				read: false,
			});
			nextId += 1;
			return { id };
		}) as never);

		mockNotification.update.mockImplementation((async (args: {
			where: { id: string };
			data: Partial<NotificationRow>;
		}) => {
			const row = rows.find((candidate) => candidate.id === args.where.id);
			if (!row) throw new Error(`no notification ${args.where.id}`);
			Object.assign(row, args.data);
			return row;
		}) as never);

		mockNotification.updateMany.mockImplementation((async (args: {
			where: Record<string, unknown>;
			data: Partial<NotificationRow>;
		}) => {
			const found = rows.filter((row) => matches(row, args.where));
			for (const row of found) Object.assign(row, args.data);
			return { count: found.length };
		}) as never);

		return rows;
	}

	function notificationWrites() {
		return {
			create: mockNotification.create.mock.calls.length,
			update: mockNotification.update.mock.calls.length,
			updateMany: mockNotification.updateMany.mock.calls.length,
		};
	}

	beforeEach(() => {
		vi.clearAllMocks();
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			lastSeenAt: new Date(Date.now() - 5000),
			hopperCapacityG: 1000,
			gramsPerFeeding: 150,
		} as never);
		mockEnergyDevice.update.mockResolvedValue({} as never);
		mockPond.findUnique.mockResolvedValue({
			feedsPerDay: 2,
			ownerId: null,
			notificationPrefs: null,
		} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);
		mockFeedEvent.create.mockResolvedValue({} as never);
		mockFeedLevelLog.findFirst.mockResolvedValue(null as never);
		mockFeedLevelLog.create.mockResolvedValue({} as never);
		mockWaterTempLog.findFirst.mockResolvedValue(null as never);
		mockWaterTempLog.create.mockResolvedValue({} as never);
		mockFeedRequest.findMany.mockResolvedValue([] as never);
		mockFeedRequest.updateMany.mockResolvedValue({ count: 0 } as never);
		mockDeviceStateEvent.create.mockResolvedValue({} as never);
	});

	it("keeps one row for a repeated projection and writes nothing on the second beat", async () => {
		// 25 % of 1,000 g = 250 g; 150 g x 2 meals = 300 g/day -> 0.83 days.
		// 25 % is above the 20 % level threshold, so this is the days episode.
		const rows = statefulNotifications();

		expect(
			(await POST(ingestRequest(heartbeatBody("hb-903-1a", { feedLevelPercent: 25 })))).status,
		).toBe(204);
		expect(rows).toHaveLength(1);
		const afterFirst = notificationWrites();

		expect(
			(await POST(ingestRequest(heartbeatBody("hb-903-1b", { feedLevelPercent: 25 })))).status,
		).toBe(204);

		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			episodeKey: "pellet-days:dev-1",
			tier: "WARNING",
			resolvedAt: null,
			autoCleared: false,
		});
		// A no-op heartbeat issues no write at all against Notification.
		expect(notificationWrites()).toEqual(afterFirst);
	});

	it("rewrites the message in place when the projection drifts inside the window", async () => {
		const rows = statefulNotifications();

		// 45 % -> 1.5 days -> "~2 day(s)".
		await POST(ingestRequest(heartbeatBody("hb-903-2a", { feedLevelPercent: 45 })));
		expect(rows).toHaveLength(1);
		expect(rows[0].message).toContain("~2 day(s)");
		const firstId = rows[0].id;

		// 25 % -> 0.83 days -> "~1 day(s)": the same row, reworded.
		await POST(ingestRequest(heartbeatBody("hb-903-2b", { feedLevelPercent: 25 })));

		expect(rows).toHaveLength(1);
		expect(rows[0].id).toBe(firstId);
		expect(rows[0].message).toContain("~1 day(s)");
		expect(rows[0].resolvedAt).toBeNull();
	});

	it("updates the same row when the level tier changes", async () => {
		const rows = statefulNotifications();

		// 10 % -> WARNING; 3 % -> CRITICAL. Both are the `pellet:` episode.
		await POST(ingestRequest(heartbeatBody("hb-903-3a", { feedLevelPercent: 10 })));
		await POST(ingestRequest(heartbeatBody("hb-903-3b", { feedLevelPercent: 3 })));

		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			episodeKey: "pellet:dev-1",
			tier: "CRITICAL",
			resolvedAt: null,
		});
	});

	it("resolves on a refill and opens a genuinely new row on the next dip", async () => {
		const rows = statefulNotifications();

		await POST(ingestRequest(heartbeatBody("hb-903-4a", { feedLevelPercent: 25 })));
		await POST(ingestRequest(heartbeatBody("hb-903-4b", { feedLevelPercent: 25 })));
		expect(rows).toHaveLength(1);

		// 80 % -> 2.67 days, above the warning window: the episode closes.
		await POST(ingestRequest(heartbeatBody("hb-903-4c", { feedLevelPercent: 80 })));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			episodeKey: "pellet-days:dev-1",
			autoCleared: true,
			resolutionReason: "condition_recovered",
		});
		expect(rows[0].resolvedAt).toBeInstanceOf(Date);

		// The next dip is a second, genuinely new episode.
		await POST(ingestRequest(heartbeatBody("hb-903-4d", { feedLevelPercent: 25 })));

		expect(rows).toHaveLength(2);
		expect(rows[0].resolvedAt).toBeInstanceOf(Date);
		expect(rows[1]).toMatchObject({
			episodeKey: "pellet-days:dev-1",
			tier: "WARNING",
			resolvedAt: null,
			autoCleared: false,
		});
	});
});

describe("POST /api/ingest — water temperature history (I-06)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			lastSeenAt: new Date(Date.now() - 5000),
		} as never);
		mockEnergyDevice.update.mockResolvedValue({} as never);
		mockPond.findUnique.mockResolvedValue({ farmId: "farm-1" } as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);
		mockFeedEvent.create.mockResolvedValue({} as never);
		mockWaterTempLog.findFirst.mockResolvedValue(null as never);
		mockWaterTempLog.create.mockResolvedValue({} as never);
	});

	it("writes a WaterTempLog row for an accepted probe reading", async () => {
		const res = await POST(
			ingestRequest(heartbeatBody("hb-temp-1", { waterTempC: 28.4, waterTempOk: true })),
		);

		expect(res.status).toBe(204);
		expect(mockWaterTempLog.create).toHaveBeenCalledTimes(1);
		expect(mockWaterTempLog.create).toHaveBeenCalledWith({
			data: { deviceId: DEVICE.id, tempC: 28.4, farmId: "farm-1" },
		});
	});

	it("throttles to one row per device per 5 minutes", async () => {
		// Last row 2 minutes ago → still inside the window, no new row.
		mockWaterTempLog.findFirst.mockResolvedValue({
			recordedAt: new Date(Date.now() - 2 * 60 * 1000),
		} as never);
		const recent = await POST(
			ingestRequest(heartbeatBody("hb-temp-2", { waterTempC: 27.9, waterTempOk: true })),
		);
		expect(recent.status).toBe(204);
		expect(mockWaterTempLog.create).not.toHaveBeenCalled();

		// Last row 6 minutes ago → due again.
		mockWaterTempLog.findFirst.mockResolvedValue({
			recordedAt: new Date(Date.now() - 6 * 60 * 1000),
		} as never);
		const due = await POST(
			ingestRequest(heartbeatBody("hb-temp-3", { waterTempC: 28.1, waterTempOk: true })),
		);
		expect(due.status).toBe(204);
		expect(mockWaterTempLog.create).toHaveBeenCalledTimes(1);
		expect(mockWaterTempLog.create).toHaveBeenCalledWith({
			data: { deviceId: DEVICE.id, tempC: 28.1, farmId: "farm-1" },
		});
	});

	it("writes no row when the probe is undetected, and flags the device offline", async () => {
		const res = await POST(
			ingestRequest(heartbeatBody("hb-temp-bad", { waterTempC: -127, waterTempOk: false })),
		);

		expect(res.status).toBe(204);
		expect(mockWaterTempLog.create).not.toHaveBeenCalled();
		expect(mockEnergyDevice.update).toHaveBeenCalledWith(
			expect.objectContaining({ data: expect.objectContaining({ waterTempOk: false }) }),
		);
	});

	it("writes no row when the heartbeat omits the probe fields", async () => {
		const res = await POST(ingestRequest(heartbeatBody("hb-temp-absent")));

		expect(res.status).toBe(204);
		expect(mockWaterTempLog.create).not.toHaveBeenCalled();
	});
});

describe("POST /api/ingest - firmware 1.6.0 fail-safe diagnostics", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			lastSeenAt: null,
		} as never);
		mockEnergyDevice.update.mockResolvedValue({} as never);
		mockFeedEvent.findFirst.mockResolvedValue(null as never);
		mockFeedEvent.create.mockResolvedValue({} as never);
		mockFeedLevelLog.findFirst.mockResolvedValue(null as never);
		mockFeedLevelLog.create.mockResolvedValue({} as never);
		mockWaterTempLog.findFirst.mockResolvedValue(null as never);
		mockWaterTempLog.create.mockResolvedValue({} as never);
		mockFeedRequest.findMany.mockResolvedValue([] as never);
		mockFeedRequest.updateMany.mockResolvedValue({ count: 0 } as never);
		mockDeviceStateEvent.create.mockResolvedValue({} as never);
		mockNotification.create.mockResolvedValue({} as never);
		mockNotification.findFirst.mockResolvedValue(null as never);
		mockNotification.updateMany.mockResolvedValue({ count: 0 } as never);
		mockPond.findUnique.mockResolvedValue({ farmId: "farm-1" } as never);
	});

	it("accepts the extra heartbeat keys and strips them from the persisted row", async () => {
		// The firmware sends safe_mode, last_reset_reasons and a nested diag
		// object. The heartbeat must still parse (204) and the FeedEvent row
		// keeps its shape: since #454 the diag object is stored on the device
		// row instead, and safe_mode / last_reset_reasons stay stripped.
		const res = await POST(
			ingestRequest({
				...heartbeatBody("hb-failsafe-1"),
				firmware_version: "1.6.0",
				safe_mode: true,
				last_reset_reasons: "task_wdt,brownout",
				diag: {
					fw: "1.6.0",
					safe_mode: true,
					relay_overruns: 1,
					queue_drops: 0,
					refusals_by_reason: { too_soon: 2 },
				},
			}),
		);

		expect(res.status).toBe(204);
		const call = mockFeedEvent.create.mock.calls[0];
		expect(call).toBeDefined();
		const data = (call?.[0] as { data: Record<string, unknown> }).data;
		expect(data).not.toHaveProperty("safe_mode");
		expect(data).not.toHaveProperty("diag");
		expect(data).toMatchObject({ eventType: "heartbeat", rtcOk: true, feederActive: false });
	});

	it("accepts every new refusal reason on the unchanged feed_refused contract", async () => {
		const reasons = ["too_soon", "hourly_limit", "safe_mode", "brownout_hold", "relay_overrun"];
		for (const reason of reasons) {
			const res = await POST(
				ingestRequest({
					device_id: DEVICE.mac,
					event_type: "feed_refused",
					event_id: `evt-${reason}`,
					timestamp: "2026-10-28T00:00:00+00:00",
					grams: 80,
					source: "button",
					reason,
				}),
			);
			expect(res.status).toBe(204);
		}

		const recorded = mockDeviceStateEvent.create.mock.calls.map(
			(call) =>
				(call[0] as unknown as { data: { metadata: { reason: string } } }).data.metadata.reason,
		);
		expect(recorded).toEqual(reasons);
	});
});

describe("POST /api/ingest — heartbeat Wi-Fi RSSI (I-97)", () => {
	function wifiWrites(): Record<string, unknown>[] {
		return mockEnergyDevice.update.mock.calls
			.map(([arg]) => (arg as { data: Record<string, unknown> }).data)
			.filter((data) => "wifiRssiDbm" in data);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			lastSeenAt: new Date(Date.now() - 5000),
		} as never);
		mockEnergyDevice.update.mockResolvedValue({} as never);
		mockFeedEvent.findFirst.mockResolvedValue({
			receivedAt: new Date(),
			rtcOk: true,
			feederActive: false,
		} as never);
		mockFeedEvent.create.mockResolvedValue({} as never);
		mockFeedLevelLog.findFirst.mockResolvedValue(null as never);
		mockFeedLevelLog.create.mockResolvedValue({} as never);
		mockWaterTempLog.findFirst.mockResolvedValue(null as never);
		mockWaterTempLog.create.mockResolvedValue({} as never);
		mockDeviceStateEvent.create.mockResolvedValue({} as never);
		mockDeviceStateEvent.findFirst.mockResolvedValue(null as never);
		mockNotification.create.mockResolvedValue({} as never);
		mockNotification.findFirst.mockResolvedValue(null as never);
		mockNotification.updateMany.mockResolvedValue({ count: 0 } as never);
		mockPond.findUnique.mockResolvedValue(null as never);
	});

	it("stores a plausible RSSI with the heartbeat write already made", async () => {
		const res = await POST(ingestRequest(heartbeatBody("hb-rssi-1", { wifiRssi: -72 })));

		expect(res.status).toBe(204);
		const writes = wifiWrites();
		expect(writes).toHaveLength(1);
		expect(writes[0]).toMatchObject({
			lastSeenAt: expect.any(Date),
			wifiRssiDbm: -72,
			wifiRssiUpdatedAt: expect.any(Date),
		});
	});

	it("accepts both ends of the ESP32 range", async () => {
		for (const dbm of [-127, 0, -80]) {
			vi.clearAllMocks();
			mockEnergyDevice.update.mockResolvedValue({} as never);
			mockFeedEvent.findFirst.mockResolvedValue(null as never);
			mockFeedEvent.create.mockResolvedValue({} as never);
			mockEnergyDevice.findUnique.mockResolvedValue({
				...DEVICE,
				lastSeenAt: new Date(Date.now() - 5000),
			} as never);

			const res = await POST(ingestRequest(heartbeatBody(`hb-rssi-ok-${dbm}`, { wifiRssi: dbm })));
			expect(res.status).toBe(204);
			expect(wifiWrites()[0]).toMatchObject({ wifiRssiDbm: dbm });
		}
	});

	it.each([
		["below the range", -128],
		["above the range", 1],
		["a non-integer", -72.5],
		["a string", "-72"],
		["null", null],
		["a boolean", true],
	])("ignores %s without failing the heartbeat", async (_label, value) => {
		const res = await POST(ingestRequest(heartbeatBody("hb-rssi-bad", { wifiRssi: value })));

		// The heartbeat itself is still accepted and still refreshes lastSeenAt.
		expect(res.status).toBe(204);
		expect(wifiWrites()).toHaveLength(0);
		expect(mockEnergyDevice.update).toHaveBeenCalledWith(
			expect.objectContaining({ data: expect.objectContaining({ lastSeenAt: expect.any(Date) }) }),
		);
	});

	it("leaves the stored signal untouched when old firmware omits the field", async () => {
		const res = await POST(ingestRequest(heartbeatBody("hb-rssi-old")));

		expect(res.status).toBe(204);
		expect(wifiWrites()).toHaveLength(0);
	});
});

describe("POST /api/ingest — configured feeding provenance and acks", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockEnergyDevice.findUnique.mockResolvedValue({
			...DEVICE,
			pondId: "pond-1",
			pond: { farmId: "farm-1" },
		} as never);
		mockEnergyDevice.update.mockResolvedValue({} as never);
		mockFeedEvent.findFirst.mockResolvedValue(null as never);
		mockFeedEvent.create.mockResolvedValue({} as never);
		mockFeedRequest.findUnique.mockResolvedValue(null as never);
		mockFeedRequest.updateMany.mockResolvedValue({ count: 1 } as never);
		mockFeedRequest.findMany.mockResolvedValue([] as never);
		mockFeedProfile.findUnique.mockResolvedValue({
			id: "profile-1",
			name: "Grower",
			classification: "grower",
			pelletSizeMm: 2.5,
		} as never);
		mockCalibrationRun.findFirst.mockResolvedValue({
			id: "cal-1",
			durationMs: 10_000,
			measuredGrams: 40,
			gramsPerSecondAfter: 4,
			createdAt: new Date("2026-12-15T08:00:00.000Z"),
		} as never);
		mockFeedingSchedule.findFirst.mockResolvedValue({ id: "sched-1" } as never);
		mockScheduleCommand.findFirst.mockResolvedValue(null as never);
		mockScheduleCommand.update.mockResolvedValue({} as never);
		mockDeviceConfigVersion.update.mockResolvedValue({} as never);
		mockDeviceStateEvent.create.mockResolvedValue({} as never);
		mockPond.update.mockResolvedValue({} as never);
	});

	it("accepts calibration-sourced dispenses and stores immutable provenance metadata", async () => {
		const res = await POST(
			ingestRequest({
				device_id: DEVICE.mac,
				event_type: "feed_dispensed",
				event_id: "evt-cal-0001",
				timestamp: "2026-12-15T00:00:00+00:00",
				grams: 42,
				source: "calibration",
				feed_profile_id: "profile-1",
				feeding_schedule_id: "sched-1",
				calibration_run_id: "cal-1",
				execution_key: "68:09:47:25:E1:80:sched-1:20261214:06:00",
				target_duration_ms: 10500,
				actual_duration_ms: 10420,
				actual_grams: 41.5,
				device_response: "ok",
				initiated_by_id: "user-1",
			}),
		);

		expect(res.status).toBe(204);
		const data = mockFeedEvent.create.mock.calls[0][0].data as Record<string, unknown>;
		expect(data).toMatchObject({
			source: "calibration",
			classification: "calibration",
			feedProfileId: "profile-1",
			feedingScheduleId: "sched-1",
			calibrationRunId: "cal-1",
			executionKey: "68:09:47:25:E1:80:sched-1:20261214:06:00",
			targetGrams: 42,
			targetDurationMs: 10500,
			actualDurationMs: 10420,
			actualGrams: 41.5,
			deviceResponse: "ok",
			initiatedById: "user-1",
		});
	});

	it("accepts a v2 schedule ack, acknowledges the version and skips legacy Pond projection", async () => {
		mockScheduleCommand.findFirst.mockResolvedValue({
			id: "cmd-1",
			status: "sent",
			scheduleStart: new Date("1970-01-01T00:00:00Z"),
			scheduleEnd: new Date("1970-01-01T00:00:00Z"),
			feedsPerDay: 0,
			feedingRatePct: 0,
			configVersion: {
				id: "cv-1",
				version: 2,
				checksum: "checksum-v2",
				payload: { version: 2, paused: false, schedules: [{ id: "sched-1" }] },
			},
		} as never);

		const res = await POST(
			ingestRequest({
				device_id: DEVICE.mac,
				event_type: "schedule_acked",
				event_id: "evt-ack-0001",
				command_id: "cmd-1",
				timestamp: "2026-12-15T00:00:00+00:00",
				accepted: true,
				schema_version: 2,
				config_rev: 2,
				config_checksum: "checksum-v2",
			}),
		);

		expect(res.status).toBe(204);
		expect(mockDeviceConfigVersion.update).toHaveBeenCalledWith({
			where: { id: "cv-1" },
			data: expect.objectContaining({ status: "acked" }),
		});
		expect(mockPond.update).not.toHaveBeenCalled();
		const applied = mockScheduleCommand.update.mock.calls.find(
			([arg]) => (arg as { data: { status?: string } }).data.status === "applied",
		);
		expect(applied).toBeDefined();
	});

	it("marks a rejected v2 config failed and does not apply its schedule command", async () => {
		mockScheduleCommand.findFirst.mockResolvedValue({
			id: "cmd-2",
			status: "sent",
			scheduleStart: new Date("1970-01-01T00:00:00Z"),
			scheduleEnd: new Date("1970-01-01T00:00:00Z"),
			feedsPerDay: 0,
			feedingRatePct: 0,
			configVersion: {
				id: "cv-2",
				version: 5,
				checksum: "checksum-v2",
				payload: { version: 2, paused: false, schedules: [] },
			},
		} as never);

		const res = await POST(
			ingestRequest({
				device_id: DEVICE.mac,
				event_type: "schedule_acked",
				event_id: "evt-ack-0002",
				command_id: "cmd-2",
				timestamp: "2026-12-15T00:00:00+00:00",
				accepted: false,
				schema_version: 2,
				config_rev: 5,
				config_checksum: "checksum-v2",
			}),
		);

		expect(res.status).toBe(204);
		expect(mockDeviceConfigVersion.update).toHaveBeenCalledWith({
			where: { id: "cv-2" },
			data: expect.objectContaining({ status: "failed" }),
		});
		expect(mockScheduleCommand.update).toHaveBeenCalledWith({
			where: { id: "cmd-2" },
			data: { status: "failed" },
		});
		expect(mockPond.update).not.toHaveBeenCalled();
		const applied = mockScheduleCommand.update.mock.calls.find(
			([arg]) => (arg as { data: { status?: string } }).data.status === "applied",
		);
		expect(applied).toBeUndefined();
	});

	it("rejects a v2 payload acknowledged without schema_version 2", async () => {
		mockScheduleCommand.findFirst.mockResolvedValue({
			id: "cmd-3",
			status: "sent",
			scheduleStart: new Date("1970-01-01T00:00:00Z"),
			scheduleEnd: new Date("1970-01-01T00:00:00Z"),
			feedsPerDay: 0,
			feedingRatePct: 0,
			configVersion: {
				id: "cv-3",
				version: 6,
				checksum: "checksum-v2",
				payload: { version: 2, paused: false, schedules: [] },
			},
		} as never);

		const res = await POST(
			ingestRequest({
				device_id: DEVICE.mac,
				event_type: "schedule_acked",
				event_id: "evt-ack-0003",
				command_id: "cmd-3",
				timestamp: "2026-12-15T00:00:00+00:00",
				accepted: true,
			}),
		);

		expect(res.status).toBe(204);
		expect(mockDeviceConfigVersion.update).toHaveBeenCalledWith({
			where: { id: "cv-3" },
			data: expect.objectContaining({ status: "failed" }),
		});
		expect(mockPond.update).not.toHaveBeenCalled();
	});
});
