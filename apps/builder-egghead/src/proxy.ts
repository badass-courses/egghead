import { MEMBER_PATH, SETUP_PATH } from '@egghead/core/membership-request'
import { NextResponse, type NextRequest } from 'next/server'
import { decideAccess } from '@/server/access-policy'

/**
 * Closes the builder's pages and API routes to anyone without a contributor or
 * admin session. Only editors can submit page actions. The public route
 * handlers listed in `src/server/access-policy.ts` check their own callers.
 */
export async function proxy(req: NextRequest, context = {}) {
	const { pathname } = req.nextUrl
	// The handlers verify the signed body. Apply the anonymous policy before
	// loading editor auth and its Rails dependencies, even for server actions.
	if (req.method === 'POST' && (pathname === MEMBER_PATH || pathname === SETUP_PATH)) {
		return applyAccess(req)
	}

	const { auth } = await import('@/server/auth')
	return auth((request) => applyAccess(request, request.auth?.user))(req, context)
}

function applyAccess(req: NextRequest, user?: { id?: string; roles?: { name: string }[] }) {
	const { pathname } = req.nextUrl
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
}

export const config = {
	matcher: ['/((?!_next/static|_next/image).*)'],
}
