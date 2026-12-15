import { NextResponse } from 'next/server'
import { decideAccess } from '@/server/access-policy'
import { auth } from '@/server/auth'

/**
 * Closes the builder's pages and API routes to anyone without a contributor or
 * admin session. Only editors can submit page actions. The public route
 * handlers listed in `src/server/access-policy.ts` check their own callers.
 */
export const proxy = auth((req) => {
	const { pathname } = req.nextUrl
	const user = req.auth?.user as
		| { id?: string; roles?: { name: string }[] }
		| undefined
	// Only the session's active role assignments count (sec-044). The legacy
	// users.role column isn't read: removing an assignment doesn't touch it, and
	// the CASL ability ignores it too.
	const roles = (user?.roles ?? []).map((r) => r.name)

	const access = decideAccess(pathname, {
		signedIn: Boolean(user?.id),
		roles,
		hasBearer: /^Bearer\s+\S+/i.test(req.headers.get('authorization') ?? ''),
		preflight: req.method === 'OPTIONS',
		serverAction: req.headers.has('next-action'),
		post: req.method === 'POST',
	})

	if (access === 'allow') return NextResponse.next()

	const isPageNavigation =
		access === 'login' &&
		(req.method === 'GET' || req.method === 'HEAD') &&
		!req.headers.get('next-action')

	if (isPageNavigation) {
		const login = new URL('/login', req.nextUrl.origin)
		login.searchParams.set('callbackUrl', `${pathname}${req.nextUrl.search}`)
		return NextResponse.redirect(login)
	}

	return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
})

export const config = {
	matcher: ['/((?!_next/static|_next/image).*)'],
}
