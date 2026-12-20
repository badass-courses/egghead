import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server'
import { NextRequest } from 'next/server'
import { afterEach, expect, it, vi } from 'vitest'
import {
	BUILDER_HOST,
	MEMBER_PATH,
	SETUP_PATH,
	signMembershipRequest,
	verifyMembershipRequest,
} from '@egghead/core/membership-request'

vi.mock('@/server/access-policy', { spy: true })
vi.mock('@/db/eggheadPostgres', () => {
	throw new Error('Rails Postgres unavailable')
})

afterEach(() => {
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
