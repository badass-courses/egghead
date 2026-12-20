import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server'
import { NextRequest } from 'next/server'
import { afterEach, expect, it, vi } from 'vitest'
import {
	BUILDER_HOST,
	MEMBER_PATH,
	SETUP_PATH,
	signMembershipRequest,
	openMembershipReply,
	verifyMembershipRequest,
} from '@egghead/core/membership-request'

vi.mock('@/server/access-policy', { spy: true })
vi.mock('@/db/eggheadPostgres', () => {
	throw new Error('Rails Postgres unavailable')
})

afterEach(() => {
	vi.unstubAllEnvs()
	vi.doUnmock('@/server/membership/provider')
	vi.doUnmock('@/server/auth')
	vi.resetModules()
	vi.clearAllMocks()
})

it.each([MEMBER_PATH, SETUP_PATH] as const)(
	'passes the signed POST to %s intact when editor auth cannot load',
	async (path) => {
		const loadAuth = vi.fn(() => {
			throw new Error('Editor auth unavailable')
		})
		vi.doMock('@/server/auth', loadAuth)
		const { config, proxy } = await import('@/proxy')
		const { decideAccess } = await import('@/server/access-policy')
		const key = (path === MEMBER_PATH ? 'a' : 'b').repeat(64)
		const input =
			path === MEMBER_PATH
				? { action: 'customer', userId: 'synthetic', email: 'synthetic@example.invalid' }
				: { action: 'create-membership-portal' }
		const body = JSON.stringify(input)
		const url = BUILDER_HOST + path
		const headers = signMembershipRequest(path, body, key)
		expect(unstable_doesMiddlewareMatch({ config, url, headers })).toBe(true)
		async function throughProxy(signed: typeof headers) {
			const request = new NextRequest(url, { method: 'POST', headers: signed, body })
			const response = await proxy(request, {})
			expect(response?.headers.get('x-middleware-next')).toBe('1')
			expect(response?.headers.has('location')).toBe(false)
			expect(request.bodyUsed).toBe(false)
			return verifyMembershipRequest(request, path, key)
		}

		// In-window retries retain the same request ID for Stripe idempotency.
		const expected = { requestId: headers['x-membership-id'], input }
		expect(await throughProxy(headers)).toEqual(expected)
		expect(await throughProxy(headers)).toEqual(expected)
		// Signature checks still belong to the handler, after the proxy.
		const wrongKey = signMembershipRequest(path, body, 'c'.repeat(64))
		const expired = signMembershipRequest(path, body, key, Math.floor(Date.now() / 1000) - 31)
		expect(await throughProxy(wrongKey)).toBeNull()
		expect(await throughProxy(expired)).toBeNull()
		expect(decideAccess).toHaveBeenCalledWith(path, {
			signedIn: false,
			roles: [],
			hasBearer: false,
			preflight: false,
			serverAction: false,
			post: true,
		})
		expect(loadAuth).not.toHaveBeenCalled()
	}
)

it.each([MEMBER_PATH, SETUP_PATH])('denies server actions on %s before editor auth', async (path) => {
	vi.doMock('@/server/auth', () => {
		throw new Error('Editor auth unavailable')
	})
	const { proxy } = await import('@/proxy')
	const request = new NextRequest(BUILDER_HOST + path, {
		method: 'POST',
		headers: { 'next-action': 'action' },
	})
	expect((await proxy(request, {}))?.status).toBe(401)
})

async function withSession(user?: { id: string; roles: { name: string }[] }) {
	const auth = vi.fn(() => (user ? { user } : null))
	vi.doMock('@/server/auth', () => ({
		auth: (handler: (request: NextRequest) => Response) => (request: NextRequest) =>
			handler(Object.assign(request, { auth: auth() })),
	}))
	const { proxy } = await import('@/proxy')
	return { auth, proxy }
}

it('keeps non-POST methods and adjacent paths behind the normal auth wrapper', async () => {
	const { auth, proxy } = await withSession()
	for (const path of [MEMBER_PATH, SETUP_PATH]) {
		// The exact routes export only POST. Other methods still reach auth
		// before Next handles unsupported methods.
		for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
			auth.mockClear()
			await proxy(new NextRequest(BUILDER_HOST + path, { method }), {})
			expect(auth, method).toHaveBeenCalledOnce()
		}
		for (const adjacent of [
			path + '/extra',
			path + '-other',
			path + '/',
			path + '%2Fextra',
			path + '/%2e',
			path + '/membership',
			path.replace('membership', 'Membership'),
		]) {
			auth.mockClear()
			const request = new NextRequest(BUILDER_HOST + adjacent, { method: 'POST' })
			expect((await proxy(request, {}))?.status).toBe(401)
			expect(auth, adjacent).toHaveBeenCalledOnce()
		}
	}
})

it.each(['/oauth/token', '/api/inngest'])('still runs auth for public POSTs to %s', async (path) => {
	const { auth, proxy } = await withSession()
	const request = new NextRequest(BUILDER_HOST + path, { method: 'POST' })
	expect((await proxy(request, {}))?.headers.get('x-middleware-next')).toBe('1')
	expect(auth).toHaveBeenCalledOnce()
})

it('applies the active editor roles from auth to page actions', async () => {
	const { auth, proxy } = await withSession({ id: 'editor', roles: [{ name: 'contributor' }] })
	const { decideAccess } = await import('@/server/access-policy')
	const path = '/posts/some-lesson/edit'
	const request = new NextRequest(BUILDER_HOST + path, {
		method: 'POST',
		headers: { 'next-action': 'save' },
	})
	expect((await proxy(request, {}))?.headers.get('x-middleware-next')).toBe('1')
	expect(auth).toHaveBeenCalledOnce()
	expect(decideAccess).toHaveBeenCalledWith(path, {
		signedIn: true,
		roles: ['contributor'],
		hasBearer: false,
		preflight: false,
		serverAction: true,
		post: true,
	})
})

it.each([MEMBER_PATH, SETUP_PATH] as const)(
	'serves signed %s through the real handler with staff paused and auth unavailable',
	async (path) => {
		vi.stubEnv('EGGHEAD_BUILDER_STAFF_PAUSED', 'true')
		vi.stubEnv('EGGHEAD_BUILDER_NATIVE_STAFF_LOGIN', 'true')
		const loadAuth = vi.fn(() => { throw new Error('Editor auth unavailable') })
		vi.doMock('@/server/auth', loadAuth)
		const setup = path === SETUP_PATH
		const key = (setup ? 'b' : 'a').repeat(64)
		vi.stubEnv('VERCEL_ENV', 'production')
		vi.stubEnv('VERCEL_PROJECT_ID', 'prj_OtARiXifs2peRMefbLqjN0PxguRg')
		vi.stubEnv('STRIPE_SECRET_TOKEN', 'sk_live_synthetic')
		vi.stubEnv('EGGHEAD_MEMBERSHIP_ORIGIN', undefined)
		vi.stubEnv('SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION', undefined)
		vi.stubEnv('SUBSCRIPTION_BUILDER_HMAC_KEY', setup ? undefined : key)
		vi.stubEnv('SUBSCRIPTION_PORTAL_SETUP_KEY', setup ? key : undefined)
		vi.stubEnv('EGGHEAD_MEMBERSHIP_PORTAL_SETUP', setup ? '1' : undefined)
		vi.stubEnv('EGGHEAD_MEMBERSHIP_ADAPTER', setup ? undefined : '1')
		vi.stubEnv('EGGHEAD_MEMBERSHIP_SALES', setup ? undefined : '1')

		const profile = {
			id: 'bpc_synthetic', active: true, livemode: true, is_default: false,
			metadata: { egghead_portal: 'egghead-individual-v1' },
			default_return_url: 'https://egghead-web.vercel.app/profile',
			features: {
				customer_update: { enabled: false }, invoice_history: { enabled: false },
				subscription_update: { enabled: false }, payment_method_update: { enabled: true },
				subscription_cancel: { enabled: true, mode: 'at_period_end', proration_behavior: 'none' },
			},
		}
		const stripe = {
			customers: { create: async (input: object) => ({ ...input, id: 'cus_synthetic', livemode: true }) },
			billingPortal: { configurations: {
				list: async () => ({ has_more: false, data: [{ active: true, livemode: true, is_default: true }, profile] }),
				retrieve: async () => profile,
			} },
		}
		vi.doMock('@/server/membership/provider', () => ({ membershipStripe: async () => stripe }))
		const { proxy } = await import('@/proxy')
		const { POST } = setup ? await import('@/app/api/egghead/membership-setup/route') :
			await import('@/app/api/egghead/membership/route')
		const body = JSON.stringify(setup ? { action: 'create-membership-portal' } :
			{ action: 'customer', userId: 'synthetic', email: 'synthetic@example.invalid' })
		async function dispatch(signingKey: string) {
			const headers = signMembershipRequest(path, body, signingKey)
			const request = new NextRequest(BUILDER_HOST + path, { method: 'POST', headers, body })
			const next = await proxy(request, {})
			expect(next?.headers.get('x-middleware-next')).toBe('1')
			expect(request.bodyUsed).toBe(false)
			const result = await POST(request)
			return { result, headers: request.headers }
		}
		const { result, headers } = await dispatch(key)
		expect(result.status).toBe(200)
		expect(result.headers.get('cache-control')).toContain('no-store')
		const reply = await result.json()
		expect(setup ? reply : openMembershipReply(reply, key, headers)).toEqual({
			id: setup ? profile.id : 'cus_synthetic',
		})
		expect((await dispatch('c'.repeat(64))).result.status).toBe(401)
		expect(loadAuth).not.toHaveBeenCalled()
	}
)

it.each([
	['GET', '/api/auth/callback/staff'],
	['GET', '/api/auth/callback/egghead'],
	['POST', '/api/auth/signin/egghead'],
	['POST', '/api/auth/signin/staff'],
	['POST', '/posts/edit'],
	['POST', '/api/trpc/content.update'],
	['PUT', '/api/posts'],
	['DELETE', '/api/posts'],
	['POST', '/api/tags/lesson'],
	['GET', '/api/uploads/signed-url'],
	['POST', '/api/uploadthing?actionType=upload'],
	['POST', '/api/content-mcp'],
	['POST', '/oauth/token'],
] as const)('pauses staff login and editor/device writes on %s %s', async (method, path) => {
	vi.stubEnv('EGGHEAD_BUILDER_STAFF_PAUSED', 'true')
	const { auth, proxy } = await withSession({ id: 'editor', roles: [{ name: 'admin' }] })
	const req = new NextRequest(BUILDER_HOST + path, {
		method, headers: { authorization: 'Bearer synthetic' },
	})
	expect((await proxy(req, {}))?.status).toBe(503)
	expect(auth).not.toHaveBeenCalled()
})

it('keeps the pause notice and machine callbacks reachable but refuses page actions', async () => {
	vi.stubEnv('EGGHEAD_BUILDER_STAFF_PAUSED', 'true')
	const { proxy } = await withSession({ id: 'editor', roles: [{ name: 'admin' }] })
	for (const path of ['/login', '/api/inngest', '/api/mux/webhook']) {
		const method = path === '/login' ? 'GET' : 'POST'
		const req = new NextRequest(BUILDER_HOST + path, { method })
		expect((await proxy(req, {}))?.headers.get('x-middleware-next')).toBe('1')
	}
	const action = new NextRequest(BUILDER_HOST + '/posts/edit', {
		method: 'POST', headers: { 'next-action': 'save' },
	})
	expect((await proxy(action, {}))?.status).toBe(503)
})
