import { BUILDER_HOST, MEMBER_PATH, SETUP_PATH } from '@egghead/core/membership-request'
import { VIDEO_RESOURCE_CREATED_EVENT } from '@coursebuilder/core/events/video'
import { getAbility } from '@/ability'
import { NextRequest } from 'next/server'
import { afterEach, expect, it, vi } from 'vitest'
import { pauses, switches } from './modes'
import { paymentMatrix } from './payments'

const fixture = vi.hoisted(() => ({
	authImports: 0,
	send: vi.fn(),
	parentOwner: 'editor',
}))
vi.mock('server-only', () => ({}))
vi.mock('@/db', () => ({
	db: {
		transaction: (work: (tx: unknown) => Promise<unknown>) => {
			const query = {
				select: () => query,
				from: () => query,
				innerJoin: () => query,
				where: () => query,
				for: vi.fn()
					.mockResolvedValueOnce([{ id: 'video', fields: { muxPlaybackId: 'local' } }])
					.mockResolvedValueOnce([{ post: { id: 'post', type: 'post', createdById: fixture.parentOwner } }]),
			}
			return work(query)
		},
	},
	courseBuilderAdapter: {},
}))
vi.mock('@/inngest/inngest.server', () => ({ inngest: { send: fixture.send } }))

afterEach(() => {
	vi.doUnmock('@/server/auth')
	vi.unstubAllEnvs()
	vi.resetModules()
})

it('reprocesses a transcript through the shared event without the retired video mirror', async () => {
	vi.doMock('@/server/auth', () => ({
		getServerAuthSession: async () => ({
			session: { user: { id: 'editor' } },
			ability: getAbility({ user: {
				id: 'editor',
				roles: [{ id: 'role', name: 'contributor', active: true, description: null }],
			} }),
		}),
	}))
	const { reprocessTranscript } = await import('@/app/(content)/posts/[slug]/edit/actions')
	fixture.parentOwner = 'other'
	await expect(reprocessTranscript({ videoResourceId: 'video' })).rejects.toThrow('Unauthorized')
	expect(fixture.send).not.toHaveBeenCalled()
	fixture.parentOwner = 'editor'
	await reprocessTranscript({ videoResourceId: 'video' })
	expect(fixture.send).toHaveBeenCalledOnce()
	expect(fixture.send).toHaveBeenCalledWith(
		expect.objectContaining({
			name: VIDEO_RESOURCE_CREATED_EVENT,
			data: expect.objectContaining({ videoResourceId: 'video' }),
		}),
	)
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	try {
		fixture.send.mockRejectedValueOnce(new TypeError('local send failure'))
		await expect(reprocessTranscript({ videoResourceId: 'video' })).rejects.toThrow(/did not confirm/i)
		expect(log.mock.calls).toEqual([[JSON.stringify({
			event: 'transcript_restart_unconfirmed', cause: 'TypeError',
		})]])
	} finally {
		log.mockRestore()
	}
})

const blocked = [
	['POST', '/api/auth/signin/staff'],
	['GET', '/api/auth/callback/staff'],
	['POST', '/api/auth/signin/egghead'],
	['GET', '/api/auth/callback/egghead'],
	// These two go when the screens do.
	['POST', '/posts/lesson/edit'],
	['POST', '/api/trpc/users.updateProfile'],
	['POST', '/activate'],
	['POST', '/api/trpc/deviceVerification.verify'],
	['POST', '/api/posts'],
	['PUT', '/api/posts'],
	['DELETE', '/api/posts'],
	['POST', '/api/tags/lesson'],
	['POST', '/api/content-mcp'],
	['GET', '/api/uploads/signed-url'],
	['POST', '/api/uploads/new'],
	['POST', '/api/uploadthing?actionType=upload'],
	['POST', '/oauth/device/code'],
	['POST', '/oauth/token'],
	['POST', MEMBER_PATH + '/extra'],
	['POST', SETUP_PATH + '/extra'],
] as const

it.each(['staff only', 'all editor writes'])(
	'rollback: keeps payments open with broken auth and %s paused',
	async (mode) => {
		for (const flag of switches) expect(process.env[flag]).toBe('true')
		for (const flag of mode === 'staff only' ? ['EGGHEAD_BUILDER_STAFF_PAUSED'] : pauses)
			vi.stubEnv(flag, 'true')
		fixture.authImports = 0
		vi.doMock('@/server/auth', () => {
			fixture.authImports++
			throw new Error('Editor auth unavailable')
		})
		const { proxy } = await import('@/proxy')
		const editorTraffic = async () => {
			for (const [method, path] of blocked) {
				const request = new NextRequest(BUILDER_HOST + path, {
					method,
					headers: path.startsWith('/posts/')
						? { 'next-action': 'save' }
						: { authorization: 'Bearer synthetic' },
				})
				expect((await proxy(request, {}))?.status, path).toBe(503)
			}
		}
		await Promise.all([paymentMatrix(), editorTraffic()])
		expect(fixture.authImports).toBe(0)
	},
)

it('cold-loads the real legacy bridge without constructing a Postgres pool', async () => {
	const bridge =
		await vi.importActual<typeof import('@/db/eggheadPostgres')>('@/db/eggheadPostgres')
	expect(typeof bridge.eggheadPgQuery).toBe('function')
	expect(typeof bridge.getEggheadPostgresClient).toBe('function')
})
