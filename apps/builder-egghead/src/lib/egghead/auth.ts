import 'server-only'

import { db } from '@/db'
import { users } from '@/db/schema'
import { EggheadApiError } from '@/errors/egghead-api-error'
import { eq } from 'drizzle-orm'
import { NonRetriableError } from 'inngest'

import { EggheadCurrentUserSchema } from './types'

/**
 * Retrieves the Egghead API access token for a user
 * @param userId - The user's ID
 * @returns The Egghead API access token
 */
export async function getEggheadToken(userId: string) {
	const user = await db.query.users.findFirst({
		where: eq(users.id, userId),
		with: {
			accounts: true,
		},
	})

	if (!user) {
		throw new Error('no-user')
	}

	const eggheadAccount = user?.accounts?.find(
		(account) => account.provider === 'egghead',
	)

	if (!eggheadAccount) {
		throw new Error('no-account')
	}

	const eggheadToken = eggheadAccount.access_token
	const eggheadExpiresAt = eggheadAccount.expires_at

	if (!eggheadToken) {
		throw new Error('no-token')
	}

	if (eggheadExpiresAt && new Date(eggheadExpiresAt * 1000) < new Date()) {
		throw new Error('token-expired')
	}

	return eggheadToken
}

/**
 * Gets the user profile from Egghead API
 * @param userId - The user's ID
 * @returns The user's Egghead profile
 */
export async function getEggheadUserProfile(userId: string) {
	const eggheadToken = await getEggheadToken(userId)
	const eggheadUserUrl = 'https://app.egghead.io/api/v1/users/current'

	const res = await fetch(eggheadUserUrl, {
		headers: {
			Authorization: `Bearer ${eggheadToken}`,
			'User-Agent': 'authjs',
		},
	})

	if (!res.ok) {
		console.error(
			JSON.stringify({
				event: 'egghead_profile_fetch_failed',
				userId,
				status: res.status,
			}),
		)
		// A fixed message with the status code: the upstream status text is
		// free text, and callers and Inngest log this error.
		throw new EggheadApiError(
			`egghead profile fetch failed: ${res.status}`,
			res.status,
		)
	}

	const profile = await res.json()
	const parsedProfile = EggheadCurrentUserSchema.safeParse(profile)

	if (!parsedProfile.success) {
		const fieldErrors = parsedProfile.error.flatten().fieldErrors
		// Paths, codes and the zod message only: never the received value,
		// which can be the user's email, name or other profile data.
		const issues = parsedProfile.error.issues.map((issue) => ({
			path: issue.path.join('.'),
			code: issue.code,
			message: issue.message,
		}))

		console.error(
			JSON.stringify({
				event: 'egghead_profile_parse_failed',
				userId,
				eggheadUserId: profile?.id,
				fieldErrors,
				issues,
				rawKeys: Object.keys(profile ?? {}),
				instructorKeys: profile?.instructor
					? Object.keys(profile.instructor)
					: null,
			}),
		)

		throw new Error('Failed to parse egghead profile', {
			cause: fieldErrors,
		})
	}

	return parsedProfile.data
}

/**
 * The Rails support bot's token, scoped to read-only lookups (Rails
 * `support_bot_read_only_permissions`: `can :search, User`). Missing means the
 * lookup can't work, so say so instead of sending `Bearer undefined`.
 */
function supportBotToken(): string {
	const token = process.env.EGGHEAD_SUPPORT_BOT_TOKEN
	// Retrying can't conjure a token: stop the run instead of burning retries,
	// and say so in the logs, not only as an Inngest failure.
	if (!token) {
		console.error(
			JSON.stringify({
				event: 'egghead_user_by_email_failed',
				alert: 'egghead-support-bot-token-missing',
			}),
		)
		throw new NonRetriableError('EGGHEAD_SUPPORT_BOT_TOKEN is not set')
	}
	return token
}

/**
 * Gets a user from egghead API by email. `minimal=true` returns the `id` and
 * `email` the invite flow needs (Rails `_minimal_user.json.jbuilder`) without
 * the support view's view-as link and per-call short-URL write, and `{}` when no
 * user has the email.
 * @param email - The user's email
 * @returns The user's egghead profile
 */
export async function getEggheadUserByEmail(email: string) {
	const token = supportBotToken()
	return await fetch(
		`https://app.egghead.io/api/v1/users/${encodeURIComponent(email)}?by_email=true&minimal=true`,
		{
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: 'application/json',
				'Content-Type': 'application/json',
			},
		},
	).then(async (res) => {
		if (!res.ok) {
			// The status code only: the headers can carry cookies, the URL holds the
			// email, and the status text is whatever the upstream chose to send.
			// A 401 or 403 means the support bot token is expired, revoked or
			// lacks the role: say so as its own alert, and stop instead of retrying.
			// Rerun: have the secret desk replace EGGHEAD_SUPPORT_BOT_TOKEN on
			// builder-egghead Production and redeploy, then replay the failed
			// `instructor-invite-completed` runs from Inngest; every step is idempotent.
			const rejected = res.status === 401 || res.status === 403
			console.error(
				JSON.stringify({
					event: 'egghead_user_by_email_failed',
					status: res.status,
					...(rejected ? { alert: 'egghead-support-bot-token-rejected' } : {}),
				}),
			)
			const message = `Failed to get egghead user: ${res.status}`
			throw rejected ? new NonRetriableError(message) : new Error(message)
		}
		return await res.json()
	})
}

/**
 * Creates a new user in egghead API via /users/send_token
 * @param email - The user's email
 * @returns The created user's profile
 */
export async function createEggheadUser(email: string) {
	return await fetch('https://app.egghead.io/api/v1/users/send_token', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json',
		},
		body: JSON.stringify({
			email,
		}),
	}).then(async (res) => {
		if (!res.ok) {
			// The status code only: status text is whatever the upstream chose to send.
			throw new Error(`Failed to create egghead user: ${res.status}`)
		}
		const data = await res.json()
		if (!data) {
			throw new Error('No data returned from egghead API')
		}
		return data
	})
}
