import { and, eq, isNull, sql } from 'drizzle-orm'
import { normalizeSuppressionEmail } from '@egghead/core/erasure-suppression'
import { users } from '@/db/schema'

/**
 * The Rails user id an invited instructor's builder row should carry, so the
 * egghead OAuth sign-in (`createEggheadSignIn`) can prove the link the same way
 * it does for migrated users: Rails id AND exact Ruby-normalized email.
 *
 * `eggheadUser` is what the invite flow resolved through
 * `/api/v1/users/<email>?by_email=true&support=true` (Rails
 * `_support.json.jbuilder`: `json.extract! user, :id, :email`). Its `id` is the
 * same Rails `users.id` that `/api/v1/users/current` presents as the OAuth
 * profile id and `providerAccountId`.
 *
 * Returns null unless the id is a canonical positive integer (the same rule the
 * sign-in callback applies) and the Rails email matches the accepted invite
 * email, so a wrong lookup can never stamp another person's identity.
 */
export function railsUserIdForInvite(
	eggheadUser: unknown,
	acceptedEmail: string,
): string | null {
	if (typeof eggheadUser !== 'object' || eggheadUser === null) return null
	const id: unknown = Reflect.get(eggheadUser, 'id')
	const railsId =
		typeof id === 'number' && Number.isSafeInteger(id) && id > 0
			? String(id)
			: typeof id === 'string' && /^[1-9][0-9]*$/.test(id)
				? id
				: null
	if (!railsId) return null
	const email: unknown = Reflect.get(eggheadUser, 'email')
	if (typeof email !== 'string') return null
	if (normalizeSuppressionEmail(email) !== normalizeSuppressionEmail(acceptedEmail))
		return null
	return railsId
}

/** `fields` with `legacyRailsUserId` set; the column of that name is generated from it. */
export const withLegacyRailsUserId = (railsId: string) =>
	sql`JSON_SET(COALESCE(${users.fields}, JSON_OBJECT()), '$.legacyRailsUserId', ${railsId})`

/**
 * Only the invite's own row, and only while it has no Rails id: a retry is a
 * no-op, and an existing link is never overwritten. The unique index on
 * `legacyRailsUserId` refuses an id another builder user already holds.
 */
export const unlinkedBuilderUser = (builderUserId: string) =>
	and(eq(users.id, builderUserId), isNull(users.legacyRailsUserId))
