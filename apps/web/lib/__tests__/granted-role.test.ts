import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/permissions", () => ({ hasPermission: vi.fn() }));
vi.mock("@/lib/auth/tenant-admin", () => ({ getTenantAdminRole: vi.fn() }));

import { resolveGrantedMemberRole } from "@/lib/auth/granted-role";
import { hasPermission } from "@/lib/auth/permissions";
import { getTenantAdminRole } from "@/lib/auth/tenant-admin";
import type { MemberRole } from "@prisma/client";

/**
 * The access-level a tenant admin may grant when creating a member.
 *
 * `createPondWithFarmer` delegates here (it used to inline these branches), so
 * this is where the rule order, the messages and the escalation guard are
 * pinned. `admin-tenancy.test.ts` still exercises the same rules through the
 * real action against the two-tenant database.
 */

const mockHasPermission = vi.mocked(hasPermission);
const mockActorRole = vi.mocked(getTenantAdminRole);

const ORG = "org-a";

function allowActor(role: MemberRole | null, canManageMembers = true) {
	mockActorRole.mockResolvedValue(role as Awaited<ReturnType<typeof getTenantAdminRole>>);
	mockHasPermission.mockImplementation(async (permission) =>
		permission === "manage_members" ? canManageMembers : true,
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	allowActor("OWNER");
});

describe("resolveGrantedMemberRole", () => {
	describe("an omitted role keeps the OPERATOR default but still needs tenancy", () => {
		it("defaults to OPERATOR for an owner without asking for manage_members", async () => {
			allowActor("OWNER", false);

			await expect(resolveGrantedMemberRole({ orgId: ORG, requested: undefined })).resolves.toEqual(
				{ role: "OPERATOR" },
			);
			expect(mockHasPermission).not.toHaveBeenCalled();
		});

		it("refuses when the caller does not administer the organization", async () => {
			allowActor(null);

			await expect(resolveGrantedMemberRole({ orgId: ORG, requested: undefined })).resolves.toEqual(
				{ error: "You do not administer that organization." },
			);
			expect(mockActorRole).toHaveBeenCalledWith(ORG);
		});
	});

	describe("an explicit role", () => {
		it("is granted unchanged when the caller may grant it", async () => {
			await expect(resolveGrantedMemberRole({ orgId: ORG, requested: "VIEWER" })).resolves.toEqual({
				role: "VIEWER",
			});
		});

		it("must name a real membership role, before any permission read", async () => {
			await expect(
				resolveGrantedMemberRole({ orgId: ORG, requested: "SUPERUSER" as MemberRole }),
			).resolves.toEqual({ error: "Choose a valid role." });
			expect(mockHasPermission).not.toHaveBeenCalled();
			expect(mockActorRole).not.toHaveBeenCalled();
		});

		it("needs manage_members, before the caller's role is even resolved", async () => {
			allowActor("OWNER", false);

			await expect(resolveGrantedMemberRole({ orgId: ORG, requested: "VIEWER" })).resolves.toEqual({
				error: "You need the Manage members permission to choose an access level.",
			});
			expect(mockActorRole).not.toHaveBeenCalled();
		});

		it("refuses when the caller does not administer the organization", async () => {
			allowActor(null);

			await expect(resolveGrantedMemberRole({ orgId: ORG, requested: "VIEWER" })).resolves.toEqual({
				error: "You do not administer that organization.",
			});
		});
	});

	describe("escalation guard", () => {
		const message = "Only an owner can invite another admin or owner.";

		it("stops an ADMIN granting OWNER", async () => {
			allowActor("ADMIN");

			await expect(resolveGrantedMemberRole({ orgId: ORG, requested: "OWNER" })).resolves.toEqual({
				error: message,
			});
		});

		it("stops an ADMIN granting ADMIN", async () => {
			allowActor("ADMIN");

			await expect(resolveGrantedMemberRole({ orgId: ORG, requested: "ADMIN" })).resolves.toEqual({
				error: message,
			});
		});

		it("lets an ADMIN grant OPERATOR and VIEWER", async () => {
			allowActor("ADMIN");

			await expect(
				resolveGrantedMemberRole({ orgId: ORG, requested: "OPERATOR" }),
			).resolves.toEqual({ role: "OPERATOR" });
			await expect(resolveGrantedMemberRole({ orgId: ORG, requested: "VIEWER" })).resolves.toEqual({
				role: "VIEWER",
			});
		});

		it("stops an OPERATOR actor granting OWNER or ADMIN", async () => {
			// Not reachable through the admin console (requireTenantAdmin runs
			// first), but the guard must not depend on the caller for safety.
			allowActor("OPERATOR");

			await expect(resolveGrantedMemberRole({ orgId: ORG, requested: "OWNER" })).resolves.toEqual({
				error: message,
			});
			await expect(resolveGrantedMemberRole({ orgId: ORG, requested: "ADMIN" })).resolves.toEqual({
				error: message,
			});
		});

		it("lets an OWNER grant every role", async () => {
			allowActor("OWNER");

			for (const role of ["OWNER", "ADMIN", "OPERATOR", "VIEWER"] as MemberRole[]) {
				await expect(resolveGrantedMemberRole({ orgId: ORG, requested: role })).resolves.toEqual({
					role,
				});
			}
		});
	});
});
