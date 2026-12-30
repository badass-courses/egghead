import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Tag } from '@/lib/tags'
import { GET } from '@/app/api/tags/route'

const h = vi.hoisted(() => ({ list: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/server/ability-for-request', () => ({ getUserAbilityForRequest: vi.fn() }))
vi.mock('@/db', () => ({ db: { query: { tag: { findMany: h.list } } } }))

const timestamp = new Date('2026-01-01')
const topic = (id: number): Tag => ({
	id: 'tag_' + id,
	type: 'topic',
	fields: {
		name: 'topic-' + id,
		label: 'Topic ' + id,
		slug: 'topic-' + id,
		description: null,
		contexts: ['topics'],
		image_url: 'https://example.test/' + id,
		url: null,
		popularity_order: id,
	},
	createdAt: timestamp,
	updatedAt: timestamp,
})
const added = topic(8)
const previous = topic(3)
const listed = [added, previous]
/** As they go over the wire. */
const sent = (tags: Tag[]) => JSON.parse(JSON.stringify(tags))
const api = () => GET(new Request('https://example.test/api/tags'))


beforeEach(() => { h.list.mockReset().mockResolvedValue(listed) })
afterEach(() => vi.unstubAllEnvs())

describe('tags', () => {
	if (process.env.SWITCHB_REHEARSAL) {
		it('rollback: the tag list stays local after a restart', async () => {
			const { switches } = await import('../switchb/modes')
			const { paymentMatrix } = await import('../switchb/payments')
			for (const flag of switches) vi.stubEnv(flag, undefined)
			expect(await (await api()).json()).toEqual(sent(listed))
			await paymentMatrix()
			for (const flag of switches) vi.stubEnv(flag, 'true')
			vi.resetModules()
			const { getTopics } = await import('@/lib/tags-query')
			expect(await getTopics()).toEqual(listed)
		})
	}

	it('offers only visible topics', async () => {
		const answer = await api()
		expect(answer.headers.get('cache-control')).toBe('no-store')
		expect(await answer.json()).toEqual(sent(listed))
		expect(new MySqlDialect().sqlToQuery(h.list.mock.calls[0]?.[0].where)).toMatchObject({
			sql: expect.stringMatching(/^\(`\w+_Tag`\.`type` = \? and `\w+_Tag`\.`deletedAt` is null\)$/),
			params: ['topic'],
		})
	})

	it('shows new and renamed topics on the next read', async () => {
		expect(await (await api()).json()).toEqual(sent(listed))
		const changed = [{ ...added, fields: { ...added.fields, label: 'Renamed' } }, previous, topic(42)]
		h.list.mockResolvedValue(changed)
		expect(await (await api()).json()).toEqual(sent(changed))
	})
})
