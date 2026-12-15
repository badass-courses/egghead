/**
 * The role list a session or a device token may act with. A role counts only
 * when both the assignment and the role itself are active and not deleted
 * (sec-044). Shared by the browser session callback and device tokens, so the
 * proxy gate and getServerAuthSession see the same roles.
 * @example
 * `activeRoles(await db.query.userRoles.findMany({ with: { role: true } }))`
 */
export function activeRoles<
	Role extends { active: boolean; deletedAt: Date | null },
>(
	assignments: readonly {
		active: boolean
		deletedAt: Date | null
		role: Role
	}[],
): Role[] {
	return assignments
		.filter((assignment) => assignment.active && !assignment.deletedAt)
		.map(({ role }) => role)
		.filter((role) => role.active && !role.deletedAt)
}
