import { expect, it, vi } from 'vitest'

import {
	VIDEO_RESOURCE_CREATED_EVENT,
	VIDEO_TRANSCRIPT_READY_EVENT,
} from '@coursebuilder/core/events/video'

type Job = {
	config: { id: string; idempotency?: string }
	trigger: unknown
	handler: (input: unknown) => Promise<unknown>
}

const h = vi.hoisted(() => ({
	served: [] as Job[],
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
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/inngest/functions/calendar-sync', () => ({
	calendarSync: { config: { id: 'calendar-sync' } },
}))
vi.mock('@/inngest/functions/post-event-purchase', () => ({
	postEventPurchase: { config: { id: 'post-event-purchase-calendar-sync' } },
}))

const retired = [
	'sync-post-to-egghead',
	'egghead video resource created sync',
	'notify-slack',
	'instructor invite created',
	'instructor-invite-completed',
]
const retained = [
	'egghead-mux-captions',
	'image-resource-created',
	'video-resource-attached',
	'video-resource-detached',
	'video-web-refresh',
	'calendar-sync',
	'post-event-purchase-calendar-sync',
]

async function serve() {
	vi.resetModules()
	await import('../../src/app/api/inngest/route')
	const { builderCoreFunctions } = await import('../../src/inngest/core-functions')
	const ids = h.served.map((job) => job.config.id)
	for (const id of [...retired, 'video-resource-created']) expect(ids).not.toContain(id)
	expect(ids.sort()).toEqual(
		[
			...builderCoreFunctions.map((fn) => fn.config.id),
			...retained,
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
	})
}

it('serves just the current jobs with the old settings absent', async () => {
	await serve()
})

it('refreshes the lesson of an uploaded or transcribed video, and tries again after a failure', async () => {
	await serve()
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
	h.refresh.mockRejectedValueOnce(new Error('missing or malformed'))
	await expect(
		invoke('video-web-refresh', { videoResourceId: 'video_1' }),
	).rejects.toThrow('missing or malformed')
	h.refresh.mockClear()
	await invoke('video-web-refresh', { videoResourceId: null })
	expect(h.refresh).not.toHaveBeenCalled()
})
