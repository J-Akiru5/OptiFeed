import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TenancyDb } from "./helpers/tenancy";

/**
 * "Delete a feeder" from Device Management — soft removal, not a row delete.
 *
 * The suite runs the real `resolveOrgScope`, `requireTenantAdmin` and
 * `requirePermission` against the two-org in-memory database, so a refusal here
 * is the same refusal production makes. It covers the four promises the action
 * makes:
 *
 * 1. another tenant's device cannot be removed, and the attempt does not reveal
 *    that the id exists;
 * 2. a caller without `manage_farms_ponds` cannot remove anything;
 * 3. a successful removal detaches the unit, revokes the credential and writes
 *    the `device_removed` + platform audit rows;
 * 4. the removed unit is gone from the admin lists and can no longer
 *    authenticate as a device.
 */

const holder = vi.hoisted(() => ({ db: undefined as TenancyDb | undefined }));
const auth = vi.hoisted(() => ({
	createUser: vi.fn(),
	deleteUser: vi.fn(),
}));

vi.mock("@/lib/prisma", async () => {
	const { createTenancyDb } = await import("./helpers/tenancy");
	holder.db = createTenancyDb();
	return { default: holder.db.client };
});

vi.mock("@/lib/auth/session", () => ({
	getCurrentUser: vi.fn(),
	assertPasswordChanged: vi.fn(async () => undefined),
	buildPondEmail: (farmId: string) => `${farmId.toLowerCase().trim()}@pond.optifeed.local`,
}));

vi.mock("@/lib/auth/session-cache", () => ({ invalidateFarm: vi.fn() }));

vi.mock("@/lib/actions/admin-internal", () => ({
	deleteUserSubtree: vi.fn(async () => undefined),
}));

vi.mock("@/lib/supabase/admin", () => ({
	createAdminClient: () => ({ auth: { admin: auth } }),
}));

vi.mock("@/lib/rate-limit", () => ({
	checkDeviceTokenRevealRateLimit: vi.fn(async () => ({ success: true, remaining: 9 })),
}));

vi.mock("@/i18n/routing", () => ({
	redirect: vi.fn(() => {
		throw new Error("NEXT_REDIRECT");
	}),
}));

vi.mock("next-intl/server", () => ({
	getLocale: vi.fn(async () => "en"),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { removeTenantDevice } from "@/lib/actions/admin-devices";
import { getDevices, getDevicesForLabels } from "@/lib/actions/admin";
import { getCurrentUser } from "@/lib/auth/session";
import { hashToken, verifyDeviceToken } from "@/lib/device-auth";
import {
	ADMIN_A_ID,
	DEVICE_A_1,
	DEVICE_A_2,
	DEVICE_B_1,
	FIXED_NOW,
	MEMBERSHIP_ADMIN_A,
	ORG_A_ID,
	POND_A_1,
	POND_A_2,
	POND_B_1,
	VIEWER_A_ID,
	userById,
} from "./helpers/tenancy";

const mockUser = vi.mocked(getCurrentUser);

function tenancy(): TenancyDb {
	if (!holder.db) throw new Error("tenancy database was not initialised");
	return holder.db;
}

function signInAs(userId: string) {
	mockUser.mockResolvedValue(userById(tenancy(), userId) as never);
}

function device(id: string) {
	const row = tenancy().tables.energyDevices.find((candidate) => candidate.id === id);
	if (!row) throw new Error(`fixture device ${id} is missing`);
	return row;
}

function eventsFor(id: string, eventType: string) {
	return tenancy().tables.deviceStateEvents.filter(
		(candidate) => candidate.deviceId === id && candidate.eventType === eventType,
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	tenancy().reset();
	auth.createUser.mockReset();
	auth.deleteUser.mockReset();
});

describe("removeTenantDevice — tenant scope", () => {
	it("refuses another tenant's device and reports it as absent", async () => {
		signInAs(ADMIN_A_ID);

		const result = await removeTenantDevice(DEVICE_B_1, { confirmOnlyDevice: true });

		expect(result).toEqual({
			success: false,
			error: "Device not found in your organization.",
			code: "device_not_found",
		});

		// Org B's unit is untouched: same pond, same live credential.
		expect(device(DEVICE_B_1).pondId).toBe(POND_B_1);
		expect(device(DEVICE_B_1).tokenHash).toBe("hash_b_one");
		expect(eventsFor(DEVICE_B_1, "device_removed")).toHaveLength(0);
	});

	it("refuses a caller without manage_farms_ponds", async () => {
		tenancy().tables.membershipPermissions.push({
			id: "revoke-a-manage-farms",
			membershipId: MEMBERSHIP_ADMIN_A,
			permission: "manage_farms_ponds",
			grantedAt: FIXED_NOW,
			revokedAt: FIXED_NOW,
		});
		signInAs(ADMIN_A_ID);

		const result = await removeTenantDevice(DEVICE_A_2, { confirmOnlyDevice: true });

		expect(result.success).toBe(false);
		expect(result.success ? undefined : result.code).toBe("forbidden");
		expect(device(DEVICE_A_2).pondId).toBe(POND_A_2);
		expect(eventsFor(DEVICE_A_2, "device_removed")).toHaveLength(0);
	});

	it("refuses a caller who is not a tenant admin", async () => {
		signInAs(VIEWER_A_ID);

		const result = await removeTenantDevice(DEVICE_A_2, { confirmOnlyDevice: true });

		expect(result.success ? undefined : result.code).toBe("wrong_role");
		expect(device(DEVICE_A_2).pondId).toBe(POND_A_2);
	});
});

describe("removeTenantDevice — the only feeder on a pond", () => {
	it("asks for a second confirmation instead of removing the pond's only unit", async () => {
		signInAs(ADMIN_A_ID);

		const first = await removeTenantDevice(DEVICE_A_2);

		expect(first.success ? undefined : first.code).toBe("only_device_on_pond");
		// Nothing happened yet.
		expect(device(DEVICE_A_2).pondId).toBe(POND_A_2);
		expect(device(DEVICE_A_2).tokenHash).toBe("hash_a_two");
	});

	it("removes the only unit once the caller confirms again", async () => {
		signInAs(ADMIN_A_ID);

		const result = await removeTenantDevice(DEVICE_A_2, { confirmOnlyDevice: true });

		expect(result).toEqual({ success: true });
	});

	it("removes a unit without escalation when the pond has another feeder", async () => {
		// Move the second feeder onto pond A1 so the pond has two units.
		device(DEVICE_A_2).pondId = POND_A_1;
		signInAs(ADMIN_A_ID);

		const result = await removeTenantDevice(DEVICE_A_2);

		expect(result).toEqual({ success: true });
		expect(device(DEVICE_A_1).pondId).toBe(POND_A_1);
	});
});

describe("removeTenantDevice — the removal itself", () => {
	it("detaches the unit, revokes the credential and records who did it", async () => {
		signInAs(ADMIN_A_ID);

		const result = await removeTenantDevice(DEVICE_A_2, { confirmOnlyDevice: true });

		expect(result).toEqual({ success: true });

		const removed = device(DEVICE_A_2);
		expect(removed.pondId).toBeNull();
		expect(removed.tokenHash).toBeNull();
		expect(removed.token.startsWith("revoked-")).toBe(true);
		expect(removed.feederActive).toBe(false);
		expect(removed.isPaused).toBe(true);
		// The row and its identity survive: history is preserved, not deleted.
		expect(removed.mac).toBe("A4:CF:12:7E:00:FF");
		expect(removed.label).toBe("Feeder A Two");

		const events = eventsFor(DEVICE_A_2, "device_removed");
		expect(events).toHaveLength(1);
		expect(events[0].actorId).toBe(ADMIN_A_ID);
		expect(events[0].source).toBe("user");
		expect(events[0].metadata).toMatchObject({
			orgId: ORG_A_ID,
			fromPondId: POND_A_2,
			removedBy: ADMIN_A_ID,
			tokenRevoked: true,
			onlyDeviceOnPond: true,
		});

		const audit = tenancy().tables.platformAuditLogs.filter(
			(row) => row.action === "pond.device.remove",
		);
		expect(audit).toHaveLength(1);
		expect(audit[0].actorUserId).toBe(ADMIN_A_ID);
		expect(audit[0].targetId).toBe(DEVICE_A_2);
		expect(audit[0].orgId).toBe(ORG_A_ID);
	});

	it("refuses a unit that is dispensing or has a pending feed request", async () => {
		device(DEVICE_A_2).feederActive = true;
		signInAs(ADMIN_A_ID);

		const result = await removeTenantDevice(DEVICE_A_2, { confirmOnlyDevice: true });

		expect(result.success ? undefined : result.code).toBe("device_busy");
		expect(device(DEVICE_A_2).pondId).toBe(POND_A_2);
		expect(device(DEVICE_A_2).tokenHash).toBe("hash_a_two");
	});

	it("cannot be repeated: a detached unit is no longer in scope", async () => {
		signInAs(ADMIN_A_ID);
		await removeTenantDevice(DEVICE_A_2, { confirmOnlyDevice: true });

		const again = await removeTenantDevice(DEVICE_A_2, { confirmOnlyDevice: true });

		expect(again.success ? undefined : again.code).toBe("device_not_found");
		expect(eventsFor(DEVICE_A_2, "device_removed")).toHaveLength(1);
	});
});

describe("a removed feeder is gone from the device surfaces", () => {
	it("drops out of the admin device list and the label selection", async () => {
		signInAs(ADMIN_A_ID);
		const before = await getDevices();
		expect(before.rows.map((row) => row.id)).toContain(DEVICE_A_2);

		await removeTenantDevice(DEVICE_A_2, { confirmOnlyDevice: true });

		const after = await getDevices();
		expect(after.rows.map((row) => row.id)).not.toContain(DEVICE_A_2);
		expect(after.total).toBe(before.total - 1);

		// Not selectable for a sticker either, by id or by "every device in scope".
		expect(await getDevicesForLabels([DEVICE_A_2])).toEqual([]);
		const everyLabel = await getDevicesForLabels([]);
		expect(everyLabel.map((row) => row.id)).not.toContain(DEVICE_A_2);
	});

	it("stops authenticating with its old token", async () => {
		const live = device(DEVICE_A_2);
		const token = live.token;
		live.tokenHash = hashToken(token);

		// The credential works while the unit is registered…
		expect((await verifyDeviceToken(token))?.id).toBe(DEVICE_A_2);

		signInAs(ADMIN_A_ID);
		await removeTenantDevice(DEVICE_A_2, { confirmOnlyDevice: true });

		// …and nothing authenticates once it is removed, so every ingest route
		// answers 401 instead of accepting telemetry from a deleted feeder.
		expect(await verifyDeviceToken(token)).toBeNull();
	});
});
