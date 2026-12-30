import { MEMBER_PATH, SETUP_PATH } from '@egghead/core/membership-request'
import { NextResponse, type NextRequest } from 'next/server'
import { decideAccess, isEditorBookmark } from '@/server/access-policy'

/**
 * Closes the builder's pages and API routes to anyone without a contributor or
 * admin session. Only editors can submit page actions. The public route
 * handlers listed in `src/server/access-policy.ts` check their own callers.
 */
export async function proxy(req: NextRequest, context = {}) {
	const { pathname } = req.nextUrl
	// Old bookmarks need neither sign-in nor a content lookup. The response
	// is identical even when the bookmark never pointed to a real post.
	if (req.method === 'GET' && !req.headers.has('next-action') && isEditorBookmark(pathname)) {
		return new NextResponse(
			'<!doctype html><html lang="en"><head><meta charset="utf-8">' +
			'<meta name="viewport" content="width=device-width,initial-scale=1">' +
			'<title>Publishing on egghead</title></head><body><main><p>' +
			'Publishing now goes through <a href="mailto:support@egghead.io">support@egghead.io</a>.' +
			'</p></main></body></html>',
			{ headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' } },
		)
	}

	// The handlers verify the signed body. Apply the anonymous policy before
	// loading editor auth and its Rails dependencies, even for server actions.
	if (req.method === 'POST' && (pathname === MEMBER_PATH || pathname === SETUP_PATH)) {
		return applyAccess(req)
	}

	// Pause interactive sign-in and writes, including bearer APIs and native
	// form posts. Signed worker callbacks keep their own authentication.
	if (process.env.EGGHEAD_BUILDER_STAFF_PAUSED === 'true') {
		const login = /^\/api\/auth\/(signin|callback)(\/|$)/.test(pathname)
		const write = !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
		const uploadCallback = pathname === '/api/uploadthing' && req.headers.has('uploadthing-hook') &&
			!req.nextUrl.searchParams.has('actionType')
		const machine = uploadCallback || /^\/api\/(inngest|mux\/webhook|coursebuilder\/webhook)(\/|$)/.test(pathname)
		if (login || req.headers.has('next-action') || /^\/api\/uploads\/signed-url\/?$/.test(pathname) ||
			(write && !machine && pathname !== '/api/auth/signout' && pathname !== '/oauth/revoke')) {
			return NextResponse.json({ error: 'Staff access paused' }, { status: 503 })
		}
	}

	const { auth } = await import('@/server/auth')
	// Auth.js types this as a route handler, so it asks for params. Nothing reads them.
	return auth((request) => applyAccess(request, request.auth?.user))(req, {
		params: Promise.resolve({}),
		...context,
	})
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
