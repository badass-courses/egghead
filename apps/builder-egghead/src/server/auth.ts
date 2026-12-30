import { createAuthJsAdapter } from './auth-js-adapter'
import { sdkAuthConfigFromSecret } from './sdk-auth-config'
import { getAbility } from '@/ability'
import { courseBuilderAdapter } from '@/db'
import type { NextRequest } from 'next/server'
import NextAuth, { type DefaultSession, type NextAuthRequest } from 'next-auth'

import { userSchema } from '@coursebuilder/core/schemas'

import { createStaffSignIn, staffLoginMode, staffUrl } from './staff-sign-in'
const authAdapter = createAuthJsAdapter(courseBuilderAdapter)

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

// This instance only reads sessions. Each sign-in request needs fresh
// verification state, even when two requests arrive at the same time.
export const authOptions = createStaffSignIn(authAdapter)
const sessions = NextAuth(authOptions)

function currentAuth() {
	return NextAuth(createStaffSignIn(authAdapter))
}

function handleAuth(request: NextRequest) {
	if (/^\/api\/auth\/(signin|callback)(\/|$)/.test(request.nextUrl.pathname)) {
		const mode = staffLoginMode()
		if (mode === 'paused') return Promise.resolve(new Response(null, { status: 503 }))
		// Auth.js defaults to the request origin when no callback was supplied.
		try {
			staffUrl(request.url)
		} catch {
			return Promise.resolve(new Response(null, { status: 400 }))
		}
	}
	const { handlers } = currentAuth()
	return request.method === 'POST' ? handlers.POST(request) : handlers.GET(request)
}
export { handleAuth as GET, handleAuth as POST }

export const signIn: typeof sessions.signIn = (...args) => {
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
	return args.length ? sessions.auth(...args) : sessions.auth()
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
