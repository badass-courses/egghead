import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import {
	VIDEO_RESOURCE_CREATED_EVENT,
	VIDEO_TRANSCRIPT_READY_EVENT,
} from '@coursebuilder/core/events/video'

type InsertedInvite = { id: string; createdAt: Date; expiresAt?: Date }

type Job = {
	config: { id: string; idempotency?: string }
	trigger: unknown
	handler: (input: unknown) => Promise<unknown>
}

const h = vi.hoisted(() => ({
	served: [] as Job[],
	author: vi.fn(),
	legacy: vi.fn(),
	slack: vi.fn(),
	suppressed: vi.fn(),
	pg: vi.fn(),
	mail: vi.fn(),
	insert: vi.fn<(invite: InsertedInvite) => { onDuplicateKeyUpdate: () => void }>(),
	stored: vi.fn<() => InsertedInvite | undefined>(),
	commit: vi.fn(),
	lookup: vi.fn(),
	refresh: vi.fn(),
}))
vi.mock('@/lib/posts/refresh-web', () => ({ refreshWebNow: h.refresh }))
vi.mock('server-only', () => ({}))
vi.mock('@/env.mjs', () => ({ env: {} }))
vi.mock('@/server/with-skill', () => ({ withSkill: (handler: unknown) => handler }))
vi.mock('inngest/next', () => ({
	serve: ({ functions }: { functions: Job[] }) => {
		h.served = functions
		return {}
	},
}))
vi.mock('@/inngest/inngest.server', () => ({
	inngest: {
		createFunction: (config: unknown, trigger: unknown, handler: unknown) => ({
			config,
			trigger,
			handler,
		}),
	},
}))
vi.mock('@/db', () => ({
	db: {
		query: { users: { findFirst: h.author }, invites: { findFirst: h.stored } },
		insert: () => ({ values: h.insert }),
		select: () => ({ from: () => ({ where: () => ({ limit: h.lookup }) }) }),
	},
}))
vi.mock('@/coursebuilder/erasure-suppression', () => ({ isSuppressedRecipient: h.suppressed }))
vi.mock('@/coursebuilder/send-email', () => ({ sendAnEmail: h.mail }))
vi.mock('@/emails/instructor-invite-email', () => ({ default: () => null }))
vi.mock('@/lib/egghead', () => ({ getEggheadUserProfile: h.legacy }))
vi.hoisted(() => {
	if (!process.env.SWITCHB_REHEARSAL)
		vi.doMock('@/db/eggheadPostgres', () => ({
			eggheadPgQuery: h.pg,
			getEggheadPostgresClient: h.pg,
		}))
})
vi.mock('@/lib/posts/read', () => ({}))
vi.mock('@/lib/posts/write-internal', () => ({}))
vi.mock('@/lib/posts', () => ({}))
vi.mock('@/inngest/functions/calendar-sync', () => ({
	calendarSync: { config: { id: 'calendar-sync' } },
}))
vi.mock('@/inngest/functions/post-event-purchase', () => ({
	postEventPurchase: { config: { id: 'post-event-purchase-calendar-sync' } },
}))

const retired = [
	'sync-post-to-egghead',
	'egghead video resource created sync',
]
const retained = [
	'egghead-mux-captions',
	'image-resource-created',
	'notify-slack',
	'instructor invite created',
	'instructor-invite-completed',
	'video-resource-attached',
	'video-resource-detached',
	'video-web-refresh',
	'calendar-sync',
	'post-event-purchase-calendar-sync',
]

async function serve(mode?: string) {
	vi.stubEnv('EGGHEAD_BUILDER_CB_JOBS', mode)
	vi.resetModules()
	await import('../../src/app/api/inngest/route')
	const { builderCoreFunctions } = await import('../../src/inngest/core-functions')
	const ids = h.served.map((job) => job.config.id)
	if (mode === 'true') {
		for (const id of [...retired, 'video-resource-created']) expect(ids).not.toContain(id)
	}
	expect(ids.sort()).toEqual(
		[
			...builderCoreFunctions.map((fn) => fn.config.id),
			...retained,
			...(mode === 'true' ? [] : retired),
		].sort(),
	)
}

function job(id: string) {
	const target = h.served.find((fn) => fn.config.id === id)
	if (!target) throw new Error('Missing ' + id)
	return target
}

function invoke(id: string, data: unknown) {
	return job(id).handler({
		event: { data },
		step: { run: (_name: string, work: () => Promise<unknown>) => work() },
		notificationProvider: { sendNotification: h.slack },
	})
}

const post = { post: { id: 'p1', createdById: 'u1', fields: { title: 'Example' } } }
const invite = { email: 'synthetic@example.invalid', invitedById: 'admin' }
beforeEach(() => {
	vi.resetAllMocks()
	if (!process.env.SWITCHB_REHEARSAL) vi.stubGlobal('fetch', vi.fn())
	vi.stubEnv('EGGHEAD_BUILDER_INSTRUCTOR_INVITES', undefined)
	vi.stubEnv('EGGHEAD_BUILDER_POST_SLACK', undefined)
	h.insert.mockReturnValue({ onDuplicateKeyUpdate: h.commit })
	h.stored.mockImplementation(() => h.insert.mock.calls[0]?.[0])
	h.slack.mockResolvedValue({ ok: true })
	h.suppressed.mockResolvedValue(false)
})
afterEach(() => {
	if (!process.env.SWITCHB_REHEARSAL) expect(fetch).not.toHaveBeenCalled()
	expect(h.pg).not.toHaveBeenCalled()
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
})

it.each([undefined, 'false'])(
	'preserves the live registry, Slack and mail with CB jobs %s',
	async (mode) => {
		await serve(mode)
		h.legacy.mockResolvedValue({ instructor: { slack_group_id: 'C1', full_name: 'Legacy' } })
		await invoke('notify-slack', post)
		expect(h.legacy).toHaveBeenCalledWith('u1')
		expect(h.slack).toHaveBeenCalledWith(expect.objectContaining({ channel: 'C1' }))
		expect(job('notify-slack').config.idempotency).toBeUndefined()
		await invoke('instructor invite created', invite)
		expect(h.insert.mock.calls[0]?.[0]).not.toHaveProperty('userId')
		expect(h.mail).toHaveBeenCalledOnce()
		expect(h.lookup).not.toHaveBeenCalled()
	},
)

it('serves only retained jobs and pauses both optional operations by default', async () => {
	await serve('true')
	await invoke('notify-slack', post)
	await expect(invoke('instructor invite created', invite)).rejects.toMatchObject({
		name: 'RetryAfterError',
		retryAfter: '900',
	})
	await expect(invoke('instructor-invite-completed', { inviteId: 'old' })).rejects.toMatchObject({
		name: 'RetryAfterError',
		retryAfter: '900',
	})
	for (const fn of [h.legacy, h.lookup, h.author, h.insert, h.suppressed, h.mail, h.slack])
		expect(fn).not.toHaveBeenCalled()
})

it('retries an accepted invite after unpause and mails the stored seven-day link once', async () => {
	await serve('true')
	const run = () => invoke('instructor invite created', invite)
	await expect(run()).rejects.toMatchObject({ name: 'RetryAfterError' })
	expect(h.insert).not.toHaveBeenCalled()
	expect(h.mail).not.toHaveBeenCalled()

	vi.stubEnv('EGGHEAD_BUILDER_INSTRUCTOR_INVITES', 'true')
	h.lookup.mockResolvedValue([{ id: 'one', email: invite.email, emailVerified: new Date() }])
	await expect(run()).resolves.toEqual({ email: invite.email })
	expect(h.insert).toHaveBeenCalledOnce()
	expect(h.stored).toHaveBeenCalledOnce()
	const stored = h.stored.mock.results[0]?.value
	if (!stored) throw new Error('Expected a stored invite')
	expect(stored.expiresAt).toEqual(new Date(stored.createdAt.getTime() + 7 * 86_400_000))
	expect(h.mail).toHaveBeenCalledOnce()
	expect(h.mail).toHaveBeenCalledWith(expect.objectContaining({
		componentProps: { inviteUrl: expect.stringContaining('/invites/' + stored.id) },
	}))
})

it('keys Slack by post and sends only to the CB author channel, independently of invites', async () => {
	await serve('true')
	vi.stubEnv('EGGHEAD_BUILDER_POST_SLACK', 'true')
	expect(job('notify-slack').config.idempotency).toBe('event.data.post.id')
	for (const fields of [{}, { slackChannelId: ' ' }, null]) {
		h.author.mockResolvedValue({ id: 'u1', fields })
		await invoke('notify-slack', post)
	}
	expect(h.slack).not.toHaveBeenCalled()
	h.author.mockResolvedValue({
		id: 'u1',
		fields: { slackChannelId: 'C2' },
		name: 'CB',
		image: 'icon',
	})
	await invoke('notify-slack', post)
	expect(h.slack).toHaveBeenCalledOnce()
	expect(h.slack).toHaveBeenCalledWith(
		expect.objectContaining({
			channel: 'C2',
			attachments: [expect.objectContaining({ author_name: 'CB', author_icon: 'icon' })],
		}),
	)
	await expect(invoke('instructor invite created', invite)).rejects.toThrow('paused')
	expect(h.mail).not.toHaveBeenCalled()
	expect(h.legacy).not.toHaveBeenCalled()
})

it('binds the exact existing user before mail, with Slack still paused', async () => {
	await serve('true')
	vi.stubEnv('EGGHEAD_BUILDER_INSTRUCTOR_INVITES', 'true')
	const user = { id: 'one', email: invite.email, emailVerified: new Date() }
	for (const rows of [[], [user, user], [{ ...user, email: 'other@example.invalid' }]]) {
		h.lookup.mockResolvedValue(rows)
		await expect(invoke('instructor invite created', invite)).rejects.toThrow('requires review')
	}
	h.suppressed.mockResolvedValueOnce(true)
	await invoke('instructor invite created', invite)
	expect(h.insert).not.toHaveBeenCalled()
	expect(h.mail).not.toHaveBeenCalled()
	h.lookup.mockResolvedValue([user])
	await invoke('instructor invite created', invite)
	expect(h.insert).toHaveBeenCalledOnce()
	expect(h.insert).toHaveBeenCalledWith(expect.objectContaining({ userId: user.id }))
	expect(h.mail).toHaveBeenCalledOnce()
	expect(h.mail).toHaveBeenCalledWith(expect.objectContaining({ To: invite.email }))
	await invoke('notify-slack', post)
	expect(h.slack).not.toHaveBeenCalled()
	expect(h.legacy).not.toHaveBeenCalled()
})

it('reuses the bound link on insert retry and refuses a collision before mail', async () => {
	await serve('true')
	vi.stubEnv('EGGHEAD_BUILDER_INSTRUCTOR_INVITES', 'true')
	h.lookup.mockResolvedValue([{ id: 'one', email: invite.email, emailVerified: new Date() }])
	const memo = new Map<string, unknown>()
	const retry = () =>
		job('instructor invite created').handler({
			event: { data: invite },
			step: {
				run: async (name: string, work: () => Promise<unknown>) => {
					if (!memo.has(name)) memo.set(name, await work())
					return memo.get(name)
				},
			},
		})
	h.commit.mockRejectedValueOnce(new Error('write response lost'))
	await expect(retry()).rejects.toThrow('write response lost')
	h.stored.mockReturnValueOnce({ id: 'another-link', createdAt: new Date() })
	await expect(retry()).rejects.toThrow('requires review')
	expect(h.insert).toHaveBeenCalledTimes(2)
	expect(h.insert.mock.calls[1]?.[0].id).toBe(h.insert.mock.calls[0]?.[0].id)
	expect(h.mail).not.toHaveBeenCalled()
})

it.each([
	['invite', 'instructor invite created', invite, h.mail],
	['Slack', 'notify-slack', post, h.slack],
])('restarts the CB registry and replays completed %s steps without another send', async (_name, id, data, sent) => {
	await serve('true')
	vi.stubEnv('EGGHEAD_BUILDER_INSTRUCTOR_INVITES', 'true')
	vi.stubEnv('EGGHEAD_BUILDER_POST_SLACK', 'true')
	h.lookup.mockResolvedValue([{ id: 'one', email: invite.email, emailVerified: new Date() }])
	h.author.mockResolvedValue({ id: 'u1', fields: { slackChannelId: 'C2' }, name: 'CB' })
	const completed = new Map<string, unknown>()
	const replay = () => job(id).handler({
		event: { data },
		notificationProvider: { sendNotification: h.slack },
		step: {
			run: async (name: string, work: () => Promise<unknown>) => {
				const key = id + '/' + name
				if (!completed.has(key)) completed.set(key, await work())
				return completed.get(key)
			},
		},
	})
	for (let run = 0; run < 2; run++) {
		if (run) await serve('true')
		await replay()
	}
	expect(sent).toHaveBeenCalledOnce()
	expect(h.mail.mock.calls.length + h.slack.mock.calls.length).toBe(1)
	expect(h.insert).toHaveBeenCalledTimes(sent === h.mail ? 1 : 0)
	expect(h.legacy).not.toHaveBeenCalled()
})

if (process.env.SWITCHB_REHEARSAL) {
	it('rollback: re-registers the old workers only for a pre-B deployment and retires them again', async () => {
		const { switches } = await import('../switchb/modes')
		const { paymentMatrix } = await import('../switchb/payments')
		await serve('true')
		for (const flag of switches) vi.stubEnv(flag, undefined)
		await Promise.all([serve(), paymentMatrix()])
		for (const id of retired) expect(job(id).config.id).toBe(id)
		for (const flag of switches) vi.stubEnv(flag, 'true')
		await serve('true')
		expect(h.mail).not.toHaveBeenCalled()
		expect(h.slack).not.toHaveBeenCalled()
	})
}

it('refreshes the lesson of an uploaded or transcribed video, and tries again after a failure', async () => {
	await serve('true')
	expect(job('video-web-refresh').trigger).toEqual([
		{ event: VIDEO_RESOURCE_CREATED_EVENT },
		{ event: VIDEO_TRANSCRIPT_READY_EVENT },
	])
	h.refresh.mockResolvedValueOnce({ requests: 1, missed: 0 })
	await invoke('video-web-refresh', { videoResourceId: 'video_1' })
	expect(h.refresh.mock.calls).toEqual([[['video_1']]])
	h.refresh.mockResolvedValueOnce({ requests: 1, missed: 1 })
	await expect(
		invoke('video-web-refresh', { videoResourceId: 'video_1' }),
	).rejects.toThrow('did not take')
	// The key is missing on the live builder.
	h.refresh.mockRejectedValueOnce(new Error('missing or malformed'))
	await expect(
		invoke('video-web-refresh', { videoResourceId: 'video_1' }),
	).rejects.toThrow('missing or malformed')
	h.refresh.mockClear()
	await invoke('video-web-refresh', { videoResourceId: null })
	expect(h.refresh).not.toHaveBeenCalled()
})
