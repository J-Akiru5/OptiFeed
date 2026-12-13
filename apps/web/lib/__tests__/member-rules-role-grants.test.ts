import { describe, expect, it } from "vitest";
import { MEMBER_ROLES, grantableMemberRoles, inviteRoleError } from "@/lib/auth/member-rules";
import type { MemberRole } from "@prisma/client";

/**
 * Access levels a tenant admin may hand to a new farmer.
 *
 * `grantableMemberRoles` is what the registration form offers and what the
 * create action enforces, so these tests pin the hierarchy rule itself: a
 * caller can never grant a role the invitation rule refuses, and an OPERATOR or
 * ADMIN actor can never mint an OWNER or ADMIN membership.
 */

const HIGH_ROLES: MemberRole[] = ["OWNER", "ADMIN"];

describe("grantableMemberRoles", () => {
	it("lets an OWNER grant every role", () => {
		expect(grantableMemberRoles("OWNER")).toEqual(["OWNER", "ADMIN", "OPERATOR", "VIEWER"]);
	});

	it("stops an ADMIN at the roles below admin", () => {
		expect(grantableMemberRoles("ADMIN")).toEqual(["OPERATOR", "VIEWER"]);
	});

	it("stops an OPERATOR at the roles below admin", () => {
		expect(grantableMemberRoles("OPERATOR")).toEqual(["OPERATOR", "VIEWER"]);
	});

	it("never offers OWNER or ADMIN to a non-owner actor", () => {
		for (const actorRole of MEMBER_ROLES) {
			if (actorRole === "OWNER") continue;
			const granted = grantableMemberRoles(actorRole);
			for (const high of HIGH_ROLES) {
				expect(granted, `${actorRole} must not be able to grant ${high}`).not.toContain(high);
			}
		}
	});

	it("cannot be used to escalate from an OPERATOR account", () => {
		// The literal requirement: an OPERATOR-granted actor cannot create an
		// OWNER or ADMIN, while an OWNER can.
		expect(grantableMemberRoles("OPERATOR")).not.toContain("OWNER");
		expect(grantableMemberRoles("OPERATOR")).not.toContain("ADMIN");
		expect(grantableMemberRoles("OWNER")).toContain("OWNER");
		expect(grantableMemberRoles("OWNER")).toContain("ADMIN");
	});

	it("agrees with inviteRoleError for every actor/role pair", () => {
		// The list is derived from the rule, so it can only ever offer what the
		// action's own `inviteRoleError` check accepts.
		for (const actorRole of MEMBER_ROLES) {
			const granted = grantableMemberRoles(actorRole);
			for (const role of MEMBER_ROLES) {
				expect(granted.includes(role), `${actorRole} → ${role}`).toBe(
					inviteRoleError(actorRole, role) === null,
				);
			}
		}
	});

	it("offers nothing for a role it does not recognise", () => {
		expect(grantableMemberRoles("SUPERUSER" as MemberRole)).toEqual([]);
	});
});
