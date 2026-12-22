import { createHash } from 'node:crypto'
import { normalizeSuppressionEmail } from '@egghead/core/erasure-suppression'

/**
 * The Rails user id an invited instructor's builder row carries, so the egghead
 * OAuth sign-in (`createEggheadSignIn`) can prove the link the same way it does
 * for migrated users: Rails id AND exact Ruby-normalized email.
 *
 * `eggheadUser` is what Rails returns for
 * `/api/v1/users/<email>?by_email=true&minimal=true` (`getEggheadUserByEmail`;
 * Rails `_minimal_user.json.jbuilder`: `json.extract! user, ..., :id, :email`). Its `id`
 * is the same Rails `users.id` that `/api/v1/users/current` presents as the
 * OAuth profile id and `providerAccountId`.
 *
 * Returns null unless the id is a canonical positive integer (the same rule the
 * sign-in callback applies) and the Rails email matches the accepted invite
 * email under the same normalizer the callback uses.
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

export type EggheadLookup =
	| { kind: 'found'; railsUserId: string }
	| { kind: 'missing' }
	| { kind: 'refuse' }

/**
 * What a Rails lookup by email means for the invite. Rails answers 200 `{}`
 * when it has no user for the email (`set_user` finds nil and the minimal
 * partial renders nothing), so only that exact answer, a plain object with no
 * keys, is "no Rails user yet" and may lead to creating one. Anything else that
 * fails the id or email check (a null id, an email with no id, an error body,
 * null) is refused: no Rails or builder write follows.
 */
export function classifyEggheadLookup(
	eggheadUser: unknown,
	acceptedEmail: string,
): EggheadLookup {
	const railsUserId = railsUserIdForInvite(eggheadUser, acceptedEmail)
	if (railsUserId) return { kind: 'found', railsUserId }
	return isEmptyPlainObject(eggheadUser) ? { kind: 'missing' } : { kind: 'refuse' }
}

function isEmptyPlainObject(value: unknown): boolean {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return false
	const proto: unknown = Reflect.getPrototypeOf(value)
	return (
		(proto === Object.prototype || proto === null) &&
		Reflect.ownKeys(value).length === 0
	)
}

/**
 * The builder user id for an invite, derived from the invite id. Inngest
 * re-runs the function body on every step, so an id minted outside a step
 * changed per step; a derived id is the same on every replay and every retry,
 * which also makes the insert idempotent. UUID-shaped like the other user ids.
 */
export function builderUserIdForInvite(inviteId: string): string {
	return inviteDerivedId(inviteId, 'builder-user')
}

/**
 * A row id the invite job derives from the invite, so a step retried after its
 * insert committed but its result was lost hits the same primary key instead
 * of adding a second row.
 */
export function inviteDerivedId(
	inviteId: string,
	purpose: 'builder-user' | 'organization-membership' | 'instructor-profile',
): string {
	const h = createHash('sha256')
		.update(`${purpose}-for-instructor-invite:${inviteId}`)
		.digest('hex')
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}
