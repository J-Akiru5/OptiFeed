import { inviteRoleError, isMemberRole } from "@/lib/auth/member-rules";
import { hasPermission } from "@/lib/auth/permissions";
import { getTenantAdminRole } from "@/lib/auth/tenant-admin";
import type { MemberRole } from "@prisma/client";

/**
 * Resolve the membership role a tenant admin may grant when creating a member.
 *
 * Extracted from `createPondWithFarmer` so the decision itself is testable and
 * the action stays one branch. The order of the checks is part of the contract:
 *
 * 1. An omitted `requested` keeps the historical OPERATOR default, but the
 *    caller must still administer `orgId` — creating a member in an
 *    organization you do not administer is never allowed, defaulted role or
 *    not.
 * 2. An explicit role must name a real membership role.
 * 3. An explicit role also needs `manage_members`: choosing an access level is
 *    member management, and the pond permission alone must not hand it out.
 * 4. The caller's own role comes from their membership in this organization
 *    (roles are per org, never their strongest role anywhere).
 * 5. The grant must pass `inviteRoleError`, the same create-time rule
 *    invitations use: an OWNER may grant any role; anyone else may not grant
 *    ADMIN or OWNER, so nobody can mint a member above their own role.
 *
 * This module performs database and permission reads, which is why it is not
 * part of `member-rules.ts` — that module is deliberately pure and synchronous.
 */
export type GrantedMemberRole = { role: MemberRole } | { error: string };

export async function resolveGrantedMemberRole(input: {
	orgId: string;
	requested: MemberRole | undefined;
}): Promise<GrantedMemberRole> {
	let role: MemberRole = "OPERATOR";
	if (input.requested !== undefined) {
		if (!isMemberRole(input.requested)) return { error: "Choose a valid role." };
		if (!(await hasPermission("manage_members"))) {
			return { error: "You need the Manage members permission to choose an access level." };
		}
		role = input.requested;
	}

	const actorRole = await getTenantAdminRole(input.orgId);
	if (!actorRole) return { error: "You do not administer that organization." };

	const ruleError = inviteRoleError(actorRole, role);
	if (ruleError) return { error: ruleError };

	return { role };
}
