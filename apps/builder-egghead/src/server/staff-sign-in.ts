import { createHash } from 'node:crypto'
import type { Adapter, AdapterUser } from '@auth/core/adapters'
import type { EmailConfig } from '@auth/core/providers/email'
import { isErasureSentinelUser } from '@egghead/core/erasure-sentinel'
import { normalizeSuppressionEmail } from '@egghead/core/erasure-suppression'
import { and, eq, gt } from 'drizzle-orm'
import type { NextAuthConfig } from 'next-auth'
import { after } from 'next/server'
import { createElement } from 'react'
import { z } from 'zod'
import { isSuppressedRecipient } from '@/coursebuilder/erasure-suppression'
import { sendAnEmail } from '@/coursebuilder/send-email'
import { db } from '@/db'
import { verificationTokens } from '@/db/schema'
import { isEditorRole } from './access-policy'
import { activeRoles } from './active-roles'
import { isSafeSignInEmail } from './sign-in-email-guard'

export function staffLoginMode() {
	if (process.env.EGGHEAD_BUILDER_STAFF_PAUSED === 'true') return 'paused'
	return 'native'
}

function refuse(): never {
	throw new Error('Staff sign-in unavailable')
}

function normalizeIdentifier(email: string) {
	if (!isSafeSignInEmail(email)) refuse()
	const normalized = normalizeSuppressionEmail(email)
	if (!z.email().max(254).safeParse(normalized).success) refuse()
	return normalized
}

export function staffUrl(url: string) {
	const configured = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL ?? process.env.COURSEBUILDER_URL
	const { origin, protocol, hostname } = new URL(configured ?? 'https://builder.egghead.io')
	if (protocol !== 'https:' && !(protocol === 'http:' && ['localhost', '127.0.0.1'].includes(hostname))) refuse()
	const target = new URL(url, origin)
	if (target.origin !== origin || target.username || target.password || target.protocol !== protocol) refuse()
	return target
}

async function staffIdentity(adapter: Adapter, email: string, expectedId?: string) {
	if (!isSafeSignInEmail(email)) return null
	const identifier = normalizeIdentifier(email)
	if (await isSuppressedRecipient(identifier)) return null
	// MySQL may return an accent-insensitive twin. Refuse ambiguity even if
	// the guarded adapter would have returned the first matching row.
	const matches = await db.query.users.findMany({
		where: (users, { eq }) => eq(users.email, identifier),
		columns: { id: true, email: true },
		limit: 2,
	})
	const row = matches[0]
	if (matches.length !== 1 || !row?.id || isErasureSentinelUser(row) ||
		(expectedId !== undefined && row.id !== expectedId) ||
		!isSafeSignInEmail(row.email) || normalizeSuppressionEmail(row.email) !== identifier) return null
	const user = await adapter.getUserByEmail?.(identifier)
	if (!user || user.id !== row.id || user.email !== row.email) return null
	const assignments = await db.query.userRoles.findMany({
		where: (ur, { eq }) => eq(ur.userId, user.id),
		with: { role: true },
	})
	const roles = activeRoles(assignments.filter((assignment) => assignment.userId === user.id))
	if (!isEditorRole(roles.map((role) => role.name))) return null
	return { ...user, role: 'user', roles }
}

// Keep Builder links separate from other Auth.js clients sharing the CB
// tables. Reassigning an address cannot transfer an outstanding link.
function staffToken(token: string, userId: string) {
	return 'staff:' + createHash('sha256').update(JSON.stringify([token, userId])).digest('hex')
}

async function claimToken(identifier: string, token: string) {
	// The SDK's useVerificationToken intentionally permits repeat clicks for
	// 90 seconds. Require an exact pair and win a single DELETE instead.
	const pair = and(eq(verificationTokens.identifier, identifier), eq(verificationTokens.token, token))
	const row = await db.query.verificationTokens.findFirst({ where: pair })
	if (!row || row.identifier !== identifier || row.token !== token) return null
	const result = await db.delete(verificationTokens).where(and(pair, gt(verificationTokens.expires, new Date())))
	return result.rowsAffected === 1 ? row : null
}

function StaffLink({ url }: { url: string }) {
	return createElement('p', null, createElement('a', { href: url }, 'Sign in to egghead Builder'),
		'. This link works once and expires in 15 minutes. If you didn’t request it, ignore this email.')
}

/** Postmark's number only. The rest of its answer can name the address. */
function mailCode(response: unknown) {
	const answer = z.object({ ErrorCode: z.number().int() }).safeParse(response)
	return answer.success ? answer.data.ErrorCode : 'none'
}

/** NextAuth constructs this closure once per request. No link or verified
 * identity is shared across concurrent requests or carried in client state. */
export function createStaffSignIn(adapter: Adapter): NextAuthConfig {
	let pending: { identifier: string; url: string } | undefined
	let bound: Pick<AdapterUser, 'id' | 'email'> | undefined

	async function currentStaff(id: string) {
		if (staffLoginMode() !== 'native' || !bound || bound.id !== id) refuse()
		return (await staffIdentity(adapter, bound.email, id)) ?? refuse()
	}

	const provider: EmailConfig = {
		id: 'staff',
		name: 'Staff email',
		type: 'email',
		maxAge: 15 * 60,
		normalizeIdentifier,
		// Auth.js starts delivery and persistence in parallel. Stage the link
		// here so only the guarded, successful token write can release it.
		sendVerificationRequest({ identifier, url }) {
			const link = staffUrl(url)
			if (link.pathname !== '/api/auth/callback/staff') refuse()
			staffUrl(link.searchParams.get('callbackUrl') ?? '/')
			pending = { identifier, url: link.href }
		},
	}

	return {
		providers: [provider],
		pages: { signIn: '/login', error: '/login', verifyRequest: '/check-your-email' },
		// Auth.js's default error details can include links and adapter arguments.
		logger: { error: () => console.error('Builder staff sign-in failed') },
		adapter: {
			...adapter,
			createUser: refuse,
			linkAccount: refuse,
			async getUserByEmail(email) {
				return staffIdentity(adapter, email, bound?.id)
			},
			async createVerificationToken(input) {
				if (!bound || !pending || pending.identifier !== input.identifier ||
					normalizeIdentifier(bound.email) !== input.identifier || !adapter.createVerificationToken) refuse()
				const { url } = pending
				const { id } = bound
				const store = adapter.createVerificationToken
				// Every address gets its answer first. Storing and sending come after.
				after(async () => {
					try {
						await store({ ...input, token: staffToken(input.token, id) })
						await currentStaff(id)
						const response: unknown = await sendAnEmail({
							Component: StaffLink,
							componentProps: { url },
							To: input.identifier,
							Subject: 'Sign in to egghead Builder',
							type: 'transactional',
						})
						// The transport can resolve with a provider error or a suppression.
						const code = mailCode(response)
						if (code !== 0) console.error('Builder staff sign-in mail was not accepted, ErrorCode', code)
					} catch {
						// The error can hold the address or the link.
						console.error('Builder staff sign-in failed')
					}
				})
				return input
			},
			async useVerificationToken({ identifier, token }) {
				if (staffLoginMode() !== 'native' || !identifier || normalizeIdentifier(identifier) !== identifier) return null
				const user = await staffIdentity(adapter, identifier)
				if (!user) return null
				const claimed = await claimToken(identifier, staffToken(token, user.id))
				if (!claimed) return null
				bound = user
				return claimed
			},
			// Auth.js normally writes emailVerified or creates a user after a
			// second lookup. This flow has no permission to modify identities.
			updateUser: ({ id }) => currentStaff(id),
			async createSession(session) {
				await currentStaff(session.userId)
				if (!adapter.createSession) refuse()
				return adapter.createSession(session)
			},
			async getSessionAndUser(token) {
				// A write pause doesn't sign existing staff out. The proxy still
				// denies writes and each read needs a live assignment.
				const found = await adapter.getSessionAndUser?.(token)
				if (!found || found.session.userId !== found.user.id) return null
				const user = await staffIdentity(adapter, found.user.email, found.user.id)
				return user ? { session: found.session, user } : null
			},
		},
		callbacks: {
			redirect({ url, baseUrl }) {
				staffUrl(baseUrl)
				return staffUrl(url).href
			},
			async signIn({ account, user, email }) {
				if (staffLoginMode() !== 'native') return false
				if (account?.type !== 'email' || account.provider !== provider.id || !user.id || !user.email) return false
				if (email?.verificationRequest) {
					const staff = await staffIdentity(adapter, user.email, user.id)
					// Use the same Auth.js acknowledgement for every safe address.
					if (!staff) return '/api/auth/verify-request?provider=staff&type=email'
					bound = staff
					return true
				}
				return bound?.id === user.id && bound.email === user.email
			},
			session({ session, user }) {
				return { expires: session.expires, user: {
					id: user.id, email: user.email, name: user.name, image: user.image,
					role: 'user', roles: user.roles ?? [],
				} }
			},
		},
	}
}
