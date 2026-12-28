import { createAuthJsAdapter } from './auth-js-adapter'
import { sdkAuthConfigFromSecret } from './sdk-auth-config'
import { getAbility } from '@/ability'
import { courseBuilderAdapter, db } from '@/db'
import { accounts } from '@/db/schema'
import type { NextRequest } from 'next/server'
import { USER_CREATED_EVENT } from '@/inngest/events/user-created'
import { inngest } from '@/inngest/inngest.server'
import { addRoleToUser } from '@/lib/users'
import NextAuth, { type DefaultSession, type NextAuthConfig, type NextAuthRequest } from 'next-auth'
import { z } from 'zod'

import { userSchema } from '@coursebuilder/core/schemas'

import { createStaffSignIn, nativeStaffLogin, staffLoginMode, staffUrl } from './staff-sign-in'
import { activeRoles } from './active-roles'
import { accountRowMatch } from './auth-account-tokens'
import egghead from './egghead-auth-provider'
import { createEggheadSignIn } from './egghead-sign-in'

const authAdapter = createAuthJsAdapter(courseBuilderAdapter)
const authorizeEgghead = createEggheadSignIn({
	adapter: authAdapter,
	findLegacyUser: async (railsId) => {
		const found = await db.query.users.findFirst({
			columns: { id: true, email: true, legacyRailsUserId: true },
			where: (users, { eq }) => eq(users.legacyRailsUserId, railsId),
		})
		return found ?? null
	},
})

type Role = 'admin' | 'user' | string

/**
 * Module augmentation for `next-auth` types. Allows us to add custom properties to the `session`
 * object and keep type safety.
 *
 * @see https://next-auth.js.org/getting-started/typescript#module-augmentation
 */
declare module 'next-auth' {
	interface Session extends DefaultSession {
		user: {
			id: string
			role: Role
		} & DefaultSession['user']
	}

	interface User {
		// ...other properties
		role?: Role
		roles?: {
			id: string
			name: string
			description: string | null
			active: boolean
			createdAt: Date | null
			updatedAt: Date | null
			deletedAt: Date | null
		}[]
	}
}

/**
 * Options for NextAuth.js used to configure adapters, providers, callbacks, etc.
 *
 * @see https://next-auth.js.org/configuration/options
 */
export const authOptions: Omit<NextAuthConfig, 'providers'> & { providers: ReturnType<typeof egghead>[] } = {
	events: {
		createUser: async ({ user }) => {
			await inngest.send({ name: USER_CREATED_EVENT, user, data: {} })
		},
		linkAccount: async () => {
			// Intentionally silent: OAuth account payloads carry access tokens and
			// profiles carry addresses; never log them.
		},
		signIn: async (params) => {
			const { user, account } = params
			const profile = z
				.object({
					roles: z.array(z.string()),
				})
				.parse(params.profile)

			if (account) {
				await db
					.update(accounts)
					.set({
						access_token: account.access_token,
						expires_at: account.expires_at,
					})
					.where(accountRowMatch(accounts, account))
			}

			if (user.id && profile.roles.includes('instructor')) {
				await addRoleToUser(user.id, 'contributor')
			}
		},
	},
	callbacks: {
		// Both incoming/returned email checks and the Rails-id bridge run before registration.
		signIn: authorizeEgghead,
		session: async ({ session, user }) => {
			const dbUser = await db.query.users.findFirst({
				where: (users, { eq }) => eq(users.id, user.id),
			})

			const userRoles = await db.query.userRoles.findMany({
				where: (ur, { eq }) => eq(ur.userId, user.id),
				with: {
					role: true,
				},
			})

			const role: Role = dbUser?.role || 'user'

			// The browser reads this answer. Auth.js passes in whole stored rows,
			// so name each value the pages use, as the staff sign-in does.
			return {
				expires: session.expires,
				user: {
					id: user.id,
					email: user.email,
					name: user.name,
					image: user.image,
					role,
					// Inactive or deleted assignments and roles grant nothing (sec-044).
					roles: activeRoles(userRoles),
				},
			}
		},
	},
	adapter: authAdapter,
	providers: [
		egghead({
			clientId: process.env.EGGHEAD_CLIENT_ID,
			clientSecret: process.env.EGGHEAD_CLIENT_SECRET,
			allowDangerousEmailAccountLinking: false,
		}),
	],
	pages: {
		signIn: '/login',
		error: '/login',
		verifyRequest: '/check-your-email',
	},
}

const rails = NextAuth(authOptions)

function currentAuth() {
	return nativeStaffLogin() ? NextAuth(createStaffSignIn(authAdapter)) : rails
}

export function loginProps() {
	const mode = staffLoginMode()
	return { mode, providers: mode === 'rails' ? getProviders() : null } as const
}

function handleAuth(request: NextRequest) {
	if (/^\/api\/auth\/(signin|callback)(\/|$)/.test(request.nextUrl.pathname)) {
		const mode = staffLoginMode()
		if (mode === 'paused') return Promise.resolve(new Response(null, { status: 503 }))
		// Auth.js defaults to the request origin when no callback was supplied.
		if (mode === 'native') {
			try {
				staffUrl(request.url)
			} catch {
				return Promise.resolve(new Response(null, { status: 400 }))
			}
		}
	}
	const { handlers } = currentAuth()
	return request.method === 'POST' ? handlers.POST(request) : handlers.GET(request)
}
export { handleAuth as GET, handleAuth as POST }

export const signIn: typeof rails.signIn = (...args) => {
	if (staffLoginMode() === 'paused') throw new Error('Staff sign-in paused')
	return currentAuth().signIn(...args)
}

// Builder uses the server session and proxy overloads of Auth.js.
type ProxyArgs = [handler: (request: NextAuthRequest) => Response]
export function auth(): Promise<import('next-auth').Session | null>
export function auth(
	...args: ProxyArgs
): (request: NextRequest, context: { params: Promise<object> }) => void | Response | Promise<void | Response>
export function auth(...args: [] | ProxyArgs) {
	const selected = currentAuth()
	return args.length ? selected.auth(...args) : selected.auth()
}

/** Share only the secret selected by Auth.js, never its adapter or callbacks. */
export function getSdkAuthConfig() {
	return sdkAuthConfigFromSecret(authOptions.secret)
}

export const getServerAuthSession = async () => {
	const session = await auth()
	const user = userSchema.optional().nullable().parse(session?.user)
	const ability = getAbility({ user: session?.user ? { ...session.user, roles: session.user.roles ?? [] } : undefined })

	return { session: { ...session, user }, ability }
}

export type Provider = {
	id: string
	name: string
	type: string
	style: {
		logo: string
		bg: string
		text: string
	}
	signinUrl: string
}

export function getProviders(): Record<string, Provider> | null {
	const providerKeys: (keyof Provider)[] = ['id', 'name', 'type', 'style']
	return authOptions.providers.reduce((acc, provider) => {
		return {
			...acc,
			[provider.id]: {
				...getKeyValuesFromObject<Provider>(provider, providerKeys),
				signinUrl: `/api/auth/signin/${provider.id}`,
			},
		}
	}, {})
}

function getKeyValuesFromObject<T>(source: object, keys: (keyof T)[]): T {
	const obj = source as T
	return keys.reduce((acc, key) => {
		if (obj[key]) {
			acc[key] = obj[key]
		}
		return acc
	}, {} as T)
}
