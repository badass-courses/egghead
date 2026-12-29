import { createHmac } from 'node:crypto'
import { MUX_WEBHOOK_EVENT } from '@coursebuilder/core/events/video'
import type { DeviceIdentityRow } from '@/server/device-identity'
import type { SQL } from 'drizzle-orm'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { pauses } from './modes'

/**
 * Routes that programs call: Mux, an upload from a terminal, and the first two
 * steps of connecting an agent. Each request goes through the real proxy without
 * a session, then to the real handler. Only the token's row, the job queue and
 * the environment are made up.
 */

const fixture = vi.hoisted(() => ({
	send: vi.fn<(event: unknown) => Promise<unknown>>(),
	token: vi.fn<(query: { where: SQL }) => Promise<unknown>>(),
}))
vi.mock('server-only', () => ({}))
vi.mock('@/db', () => ({
	db: { query: { deviceAccessToken: { findFirst: fixture.token } } },
	courseBuilderAdapter: {},
}))
vi.mock('@/inngest/inngest.server', () => ({ inngest: { send: fixture.send } }))
// Nobody is signed in: these callers have no session.
vi.mock('@/server/auth', () => ({
	auth: (handler: (request: NextRequest) => unknown) => (request: NextRequest) => handler(request),
	getServerAuthSession: async () => {
		throw new Error('A program has no session to read')
	},
}))

const BUILDER = 'https://builder.egghead.io'
const MUX_SECRET = 'synthetic-mux-signing-secret'
const AWS_SECRET = 'synthetic-aws-secret'
const tokens = new Map<string, DeviceIdentityRow>()

beforeEach(() => {
	fixture.send.mockReset().mockResolvedValue({ ids: ['event'] })
	fixture.token.mockReset().mockImplementation(async ({ where }) => {
		const [token] = new MySqlDialect().sqlToQuery(where).params
		return typeof token === 'string' ? tokens.get(token) : undefined
	})
	tokens.clear()
	for (const [name, value] of Object.entries({
		NEXT_PUBLIC_URL: BUILDER,
		MUX_WEBHOOK_SIGNING_SECRET: MUX_SECRET,
		AWS_VIDEO_UPLOAD_REGION: 'us-east-1',
		AWS_VIDEO_UPLOAD_ACCESS_KEY_ID: 'synthetic-aws-key',
		AWS_VIDEO_UPLOAD_SECRET_ACCESS_KEY: AWS_SECRET,
		AWS_VIDEO_UPLOAD_BUCKET: 'synthetic-bucket',
		AWS_VIDEO_UPLOAD_FOLDER: 'synthetic-folder',
	}))
		vi.stubEnv(name, value)
	vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
	vi.resetModules()
})

/** The proxy's own answer, or null when it lets the request through. */
async function refusedByProxy(request: NextRequest) {
	const { proxy } = await import('@/proxy')
	const answer = await proxy(request, {})
	return answer?.headers.get('x-middleware-next') === '1' ? null : answer
}

describe('Mux tells us about a video', () => {
	const event = {
		type: 'video.asset.ready',
		request_id: null,
		object: { type: 'asset', id: 'asset' },
		id: 'event',
		environment: { name: 'Synthetic', id: 'environment' },
		data: { id: 'asset', passthrough: 'video', duration: 61.2, max_stored_resolution: 'HD' },
		created_at: '2026-12-28T00:00:00.000000Z',
		attempts: [],
		accessor_source: null,
		accessor: null,
	}
	const body = JSON.stringify(event)
	const now = () => Math.floor(Date.now() / 1000)
	const sign = (text: string, { secret = MUX_SECRET, at = now() } = {}) =>
		`t=${at},v1=${createHmac('sha256', secret).update(`${at}.${text}`).digest('hex')}`

	async function tell(text: string, signature?: string) {
		const request = new NextRequest(`${BUILDER}/api/mux/webhook`, {
			method: 'POST',
			body: text,
			headers: signature === undefined ? {} : { 'mux-signature': signature },
		})
		expect(await refusedByProxy(request)).toBeNull()
		const { POST } = await import('@/app/api/mux/webhook/route')
		return POST(request)
	}

	it('hands a signed event to the video jobs, whole', async () => {
		expect((await tell(body, sign(body))).status).toBe(200)
		expect(fixture.send.mock.calls).toEqual([
			[{ name: MUX_WEBHOOK_EVENT, data: { muxWebhookEvent: event } }],
		])
	})

	it('still does while staff sign-in and every write are paused', async () => {
		for (const flag of pauses) vi.stubEnv(flag, 'true')
		expect((await tell(body, sign(body))).status).toBe(200)
		expect(fixture.send).toHaveBeenCalledOnce()
	})

	it.each([
		['has no signature', undefined],
		['is signed with another secret', () => sign(body, { secret: 'another' })],
		['was changed after it was signed', () => sign(body.replace('asset.ready', 'asset.errored'))],
		['is six minutes old', () => sign(body, { at: now() - 360 })],
	])('refuses an event that %s', async (_name, signature) => {
		expect((await tell(body, signature?.())).status).toBe(401)
		expect(fixture.send).not.toHaveBeenCalled()
	})

	it('refuses every event while no secret is set', async () => {
		vi.stubEnv('MUX_WEBHOOK_SIGNING_SECRET', undefined)
		expect((await tell(body, sign(body, { secret: '' }))).status).toBe(401)
		expect(fixture.send).not.toHaveBeenCalled()
	})

	// Next answers an error with a 500, and Mux then sends the event again.
	it('never says yes to an event the job queue did not take', async () => {
		fixture.send.mockRejectedValue(new Error('queue down'))
		await expect(tell(body, sign(body))).rejects.toThrow('queue down')
	})

	it('passes nothing on when a signed body is not an event', async () => {
		const other = JSON.stringify({ type: 'video.asset.ready' })
		await expect(tell(other, sign(other))).rejects.toThrow(z.ZodError)
		expect(fixture.send).not.toHaveBeenCalled()
	})
})

describe('a program asks where to upload a video', () => {
	const soon = () => new Date(Date.now() + 60_000)
	const row = (name: string, times: Partial<DeviceIdentityRow> = {}): DeviceIdentityRow => {
		const role = {
			id: name,
			name,
			description: null,
			active: true,
			createdAt: null,
			updatedAt: null,
			deletedAt: null,
		}
		return {
			expiresAt: soon(),
			revokedAt: null,
			verifiedBy: {
				id: 'author',
				name: 'Synthetic Author',
				roles: [{ active: true, deletedAt: null, role }],
			},
			...times,
		}
	}
	async function ask(query: string, token?: string) {
		const request = new NextRequest(`${BUILDER}/api/uploads/signed-url${query}`, {
			headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
		})
		const refused = await refusedByProxy(request)
		if (refused) return refused
		const { GET } = await import('@/app/api/uploads/signed-url/route')
		return GET(request)
	}

	it('gives an editor an address for this one file, for an hour', async () => {
		tokens.set('editor', row('contributor'))
		const response = await ask('?objectName=intro.mp4', 'editor')
		expect(response.status).toBe(200)
		const text = await response.text()
		const answer = z
			.strictObject({
				signedUrl: z.string(),
				publicUrl: z.string(),
				filename: z.string(),
				objectName: z.string(),
			})
			.parse(JSON.parse(text))
		expect(answer.objectName).toBe('intro.mp4')
		expect(answer.filename).toMatch(/^[0-9a-f-]{36}\/intro\.mp4$/)
		expect(answer.publicUrl).toBe(
			`https://synthetic-bucket.s3.us-east-1.amazonaws.com/synthetic-folder/${answer.filename}`,
		)
		const signed = new URL(answer.signedUrl)
		expect(signed.origin + signed.pathname).toBe(answer.publicUrl)
		expect(signed.searchParams.get('X-Amz-Expires')).toBe('3600')
		expect(signed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
		expect(text).not.toContain(AWS_SECRET)
	})

	it('wants a file name', async () => {
		tokens.set('editor', row('contributor'))
		const response = await ask('', 'editor')
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ error: 'No filename provided' })
	})

	it.each([
		['no token', undefined, undefined],
		['an unknown token', 'unknown', undefined],
		['a revoked token', 'revoked', () => row('contributor', { revokedAt: new Date() })],
		['an expired token', 'expired', () => row('contributor', { expiresAt: new Date(0) })],
		["a learner's token", 'learner', () => row('user')],
	])('gives none for %s', async (_name, token, stored) => {
		if (token !== undefined && stored) tokens.set(token, stored())
		const response = await ask('?objectName=intro.mp4', token)
		expect(response.status).toBe(401)
		expect(await response.json()).toEqual({ error: 'Unauthorized' })
	})

	it('gives none when the token cannot be read, and logs neither the token nor the cause', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		fixture.token.mockRejectedValue(new Error('no answer about synthetic-token'))
		expect((await ask('?objectName=intro.mp4', 'synthetic-token')).status).toBe(401)
		expect(warn.mock.calls).toEqual([
			[JSON.stringify({ event: 'device_authentication_denied', reason: 'lookup_failed' })],
		])
	})
})

describe('an agent finds out how to connect', () => {
	const routes: Record<string, [method: string, load: () => Promise<object>]> = {
		'/oauth/token': ['POST', () => import('@/app/oauth/token/route')],
		'/oauth/register': ['POST', () => import('@/app/oauth/register/route')],
		'/oauth/device/code': ['POST', () => import('@/app/oauth/device/code/route')],
		'/oauth/userinfo': ['GET', () => import('@/app/oauth/userinfo/route')],
	}

	it('every address it is told is one of our routes, open without a session', async () => {
		const request = new NextRequest(`${BUILDER}/oauth/.well-known/openid-configuration`)
		expect(await refusedByProxy(request)).toBeNull()
		const { GET } = await import('@/app/oauth/.well-known/openid-configuration/route')
		const response = await GET()
		expect(response.status).toBe(200)
		const config = z.record(z.string(), z.unknown()).parse(await response.json())
		expect(config.issuer).toBe(BUILDER)
		const addresses = Object.entries(config).flatMap(([name, value]) =>
			name.endsWith('_endpoint') ? [z.string().parse(value)] : [],
		)
		expect(addresses.toSorted()).toEqual(
			Object.keys(routes)
				.map((path) => BUILDER + path)
				.toSorted(),
		)
		for (const [path, [method, load]] of Object.entries(routes)) {
			expect(await refusedByProxy(new NextRequest(BUILDER + path, { method })), path).toBeNull()
			expect(await load(), path).toHaveProperty(method, expect.any(Function))
		}
	})

	it('registers without a session, and nothing is stored', async () => {
		const request = new NextRequest(`${BUILDER}/oauth/register`, { method: 'POST' })
		expect(await refusedByProxy(request)).toBeNull()
		const { POST } = await import('@/app/oauth/register/route')
		const response = await POST()
		expect(response.status).toBe(201)
		expect(await response.json()).toEqual({
			client_id: expect.stringMatching(/^[A-P]{6}$/),
			client_secret: expect.stringMatching(/^[A-P]{6}$/),
		})
		expect(fixture.token).not.toHaveBeenCalled()
	})
})
