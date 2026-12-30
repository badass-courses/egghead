import { MySqlDialect } from 'drizzle-orm/mysql-core'
import type { SQL } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Tag } from '@/lib/tags'
import { getAbility } from '@/ability'
import { GET } from '@/app/api/tags/route'
import { createTag, getTags } from '@/lib/tags-query'
import { getCachedEggheadInstructors, getInstructorByline } from '@/lib/users'
import { tagsRouter } from '@/trpc/api/routers/tags'
import { usersRouter } from '@/trpc/api/routers/users'
import { createTRPCContext } from '@/trpc/api/trpc'

const h = vi.hoisted(() => ({
	cache: new Map<string, string>(),
	session: vi.fn(),
	fetch: vi.fn(),
	pg: vi.fn(),
	account: vi.fn(),
	user: vi.fn(),
	picker: vi.fn(),
	list: vi.fn(),
	insert: vi.fn(),
	update: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('@/server/auth', () => ({ getServerAuthSession: h.session }))
vi.hoisted(() => {
	if (!process.env.SWITCHB_REHEARSAL)
		vi.doMock('@/db/eggheadPostgres', () => ({ eggheadPgQuery: h.pg }))
})
vi.mock('next/cache', () => ({
	unstable_cache:
		(load: (...args: unknown[]) => Promise<unknown>, keys: string[]) =>
		async (...args: unknown[]) => {
			const key = JSON.stringify([keys, args])
			const hit = h.cache.get(key)
			if (hit) return JSON.parse(hit)
			const result = await load(...args)
			h.cache.set(key, JSON.stringify(result))
			return result
		},
	revalidateTag: (tag: string) => {
		if (tag === 'tags') h.cache.clear()
	},
}))
vi.mock('@/db', async () => {
	const { drizzle } = await import('drizzle-orm/mysql-proxy')
	const picker = drizzle(h.picker)
	const writes = { insert: h.insert, update: h.update }
	return {
		db: {
			...writes,
			transaction: (fn: (tx: typeof writes) => Promise<void>) => fn(writes),
			select: picker.select.bind(picker),
			query: {
				tag: { findMany: h.list, findFirst: async () => undefined },
				users: { findFirst: h.user },
				accounts: { findFirst: h.account },
			},
		},
	}
})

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

beforeEach(() => {
	vi.resetAllMocks()
	h.cache.clear()
	for (const flag of [
		'TAG_WRITES_PAUSED',
		'LOCAL_PROFILES',
		'PROFILE_WRITES_PAUSED',
	]) {
		vi.stubEnv('EGGHEAD_BUILDER_' + flag, undefined)
	}
	if (process.env.SWITCHB_REHEARSAL) vi.stubEnv('EGGHEAD_BUILDER_LOCAL_PROFILES', 'true')
	else vi.stubGlobal('fetch', h.fetch)
	h.fetch.mockRejectedValue(new Error('Rails HTTP blocked'))
	h.pg.mockRejectedValue(new Error('Rails Postgres blocked'))
	h.account.mockRejectedValue(new Error('No provider account'))
})
afterEach(() => {
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
})

describe('tags', () => {
	if (process.env.SWITCHB_REHEARSAL) {
		it('rollback: the tag list stays our own, and profiles read cold after a restart', async () => {
			const { switches } = await import('../switchb/modes')
			const { paymentMatrix } = await import('../switchb/payments')
			const { localProfilesEnabled } = await import('@/lib/users')
			h.list.mockResolvedValue(listed)
			h.user.mockResolvedValue(author)
			expect(await getInstructorByline('author')).toBe('Author')
			for (const flag of switches) vi.stubEnv(flag, undefined)
			expect(localProfilesEnabled()).toBe(false)
			expect(await getTags()).toEqual(listed)
			expect(await (await api()).json()).toEqual(sent(listed))
			await paymentMatrix()
			for (const flag of switches) vi.stubEnv(flag, 'true')
			h.cache.clear()
			vi.resetModules()
			const tags = await import('@/lib/tags-query')
			const profiles = await import('@/lib/users')
			expect(await tags.getTags()).toEqual(listed)
			expect(await profiles.getInstructorByline('author')).toBe('Author')
			expect(h.insert).not.toHaveBeenCalled()
			expect(h.update).not.toHaveBeenCalled()
			expect(h.account).not.toHaveBeenCalled()
		})
	}

	it('offers every type in the editor and only topics to a program, without the hidden ones', async () => {
		const category = { ...topic(5), type: 'category' }
		h.list.mockResolvedValueOnce([...listed, category]).mockResolvedValueOnce(listed)
		expect(await getTags()).toEqual([...listed, category])
		const answer = await api()
		expect(answer.headers.get('cache-control')).toBe('no-store')
		expect(await answer.json()).toEqual(sent(listed))
		const [all, topicsOnly] = h.list.mock.calls.map(([query]) =>
			new MySqlDialect().sqlToQuery(query.where),
		)
		expect(all).toMatchObject({
			sql: expect.stringMatching(/^`\w+_Tag`\.`deletedAt` is null$/),
			params: [],
		})
		expect(topicsOnly).toMatchObject({
			sql: expect.stringMatching(/^\(`\w+_Tag`\.`type` = \? and `\w+_Tag`\.`deletedAt` is null\)$/),
			params: ['topic'],
		})
		expect(h.fetch).not.toHaveBeenCalled()
		expect(h.pg).not.toHaveBeenCalled()
		expect(h.insert).not.toHaveBeenCalled()
	})

	it('shows a new or renamed tag on the next read, without asking Rails', async () => {
		const local = [...listed]
		h.list.mockImplementation(async () => local)
		h.insert.mockReturnValue({ values: (row: Tag) => local.push(row) })
		const created = await createTag(topic(42))
		expect(await getTags()).toEqual([...listed, created])
		const renamed = { ...added, fields: { ...added.fields, label: 'Renamed' } }
		local[0] = renamed
		expect(await getTags()).toEqual([renamed, previous, created])
		expect(await (await api()).json()).toEqual(sent([renamed, previous, created]))
		expect(h.insert).toHaveBeenCalledTimes(1)
		expect(h.fetch).not.toHaveBeenCalled()
		expect(h.pg).not.toHaveBeenCalled()
	})
})

const profile = {
	userId: 'author',
	name: 'New Name',
	twitter: 'handle',
	website: '',
	blueSky: '',
	bio: 'Edited',
}
const slack = { userId: 'author', slackId: 'member', slackChannelId: 'channel' }
const active = { active: true, deletedAt: null }
const contributor = { ...active, role: { ...active, name: 'contributor' } }
const author = { id: 'author', name: 'Author', profiles: [], roles: [contributor] }

async function caller(id = 'author', name = 'contributor') {
	const user = { id, roles: [{ id: name, name, description: null, ...active }] }
	h.session.mockResolvedValue({ session: { user }, ability: getAbility({ user }) })
	return usersRouter.createCaller(await createTRPCContext({ headers: new Headers() }))
}

// Capture the parameterized patch sent to MySQL, not the original form input.
function mergeFields(existing: Record<string, unknown>, fields: SQL) {
	const query = new MySqlDialect().sqlToQuery(fields)
	expect(query.sql).toContain('JSON_MERGE_PATCH(COALESCE(')
	if (typeof query.params[0] !== 'string') throw new Error('Missing JSON patch')
	return { ...existing, ...JSON.parse(query.params[0]) }
}

describe('Builder profiles', () => {
	beforeEach(() => {
		vi.stubEnv('EGGHEAD_BUILDER_LOCAL_PROFILES', 'true')
		h.user.mockResolvedValue(author)
	})
	afterEach(() => {
		if (process.env.EGGHEAD_BUILDER_LOCAL_PROFILES === 'true') {
			expect(h.account).not.toHaveBeenCalled()
			expect(h.pg).not.toHaveBeenCalled()
			expect(h.fetch).not.toHaveBeenCalled()
		}
	})

	it('keeps the provider byline and instructor mirror by default', async () => {
		vi.stubEnv('EGGHEAD_BUILDER_LOCAL_PROFILES', undefined)
		h.account.mockResolvedValue({ providerAccountId: 'legacy' })
		h.pg.mockResolvedValue({ rows: [{ first_name: 'Legacy', last_name: 'Author' }] })
		h.update.mockReturnValue({ set: () => ({ where: vi.fn() }) })
		h.insert.mockReturnValue({ values: () => ({ onDuplicateKeyUpdate: vi.fn() }) })
		expect(await getInstructorByline('author')).toBe('Legacy Author')
		await (await caller()).updateProfile(profile)
		await (await caller('admin', 'admin')).updateInstructorAccount(slack)
		expect(h.pg).toHaveBeenCalledWith(
			expect.stringContaining('UPDATE instructors SET twitter'),
			['handle', '', 'Edited', 'legacy'],
		)
		expect(h.pg).toHaveBeenCalledWith(
			expect.stringContaining('UPDATE instructors SET slack_group_id'),
			['channel', 'member', 'legacy'],
		)
	})

	it('uses only the CB name or public instructor name, never the email', async () => {
		expect(await getInstructorByline('author')).toBe('Author')
		const lookup = h.user.mock.calls[0]?.[0]
		expect(new MySqlDialect().sqlToQuery(lookup.where).params).toEqual(['author'])
		expect(new MySqlDialect().sqlToQuery(lookup.with.profiles.where).params).toEqual([
			'instructor',
		])
		expect(lookup.with.accounts).toBeUndefined()
		h.user.mockResolvedValue({
			name: null,
			profiles: [{ fields: { displayName: ' Pen Name ' } }],
		})
		expect(await getInstructorByline('author')).toBe('Pen Name')
		h.user.mockResolvedValue({ name: ' ', email: 'hidden@example.test', profiles: [] })
		expect(await getInstructorByline('author')).toBeNull()
		h.user.mockResolvedValue(undefined)
		expect(await getInstructorByline('missing')).toBeNull()
	})

	it('filters both the assignment and role in the picker query', async () => {
		h.picker.mockResolvedValue({ rows: [] })
		await getCachedEggheadInstructors()
		const [sql, params] = h.picker.mock.calls[0] ?? []
		for (const table of ['_UserRole', '_Role']) {
			expect(sql).toContain(table + '`.`active` = ?')
			expect(sql).toContain(table + '`.`deletedAt` is null')
		}
		expect(params).toEqual(['contributor', true, true])
	})

	it('preserves unrelated profile and user fields on self and admin changes', async () => {
		const stored = {
			...author,
			fields: { preserved: true, private: 'stored' },
			profiles: [{ fields: { preserved: true } }],
		}
		h.user.mockResolvedValue(stored)
		h.update.mockReturnValue({
			set: ({ name, fields }: { name?: string; fields?: SQL }) => ({
				where: () => {
					if (name) stored.name = name
					if (fields) stored.fields = mergeFields(stored.fields, fields)
				},
			}),
		})
		h.insert.mockReturnValue({
			values: () => ({
				onDuplicateKeyUpdate: ({ set }: { set: { fields: SQL } }) => {
					stored.profiles = [{ fields: mergeFields({ preserved: true }, set.fields) }]
				},
			}),
		})
		await (await caller()).updateProfile(profile)
		h.cache.clear()
		expect(await getInstructorByline('author')).toBe('New Name')
		expect(stored.profiles[0]?.fields).toEqual({
			preserved: true,
			twitter: 'handle',
			website: '',
			blueSky: '',
			bio: 'Edited',
		})
		const admin = await caller('admin', 'admin')
		// The answer repeats the edit and nothing else from the stored row.
		const { userId: _, ...edited } = { ...profile, name: 'Admin Edit' }
		expect(await admin.updateProfile({ ...profile, name: 'Admin Edit' })).toEqual(edited)
		await admin.updateInstructorAccount(slack)
		expect(await getInstructorByline('author')).toBe('Admin Edit')
		expect(stored.fields).toEqual({
			preserved: true,
			private: 'stored',
			slackId: 'member',
			slackChannelId: 'channel',
		})
	})

	it('has no call that looks up a member', () => {
		expect(Object.keys(usersRouter._def.procedures).sort()).toEqual([
			'githubConnected',
			'updateInstructorAccount',
			'updateProfile',
		])
	})

	it('refuses cross-user edits and non-admin Slack changes before writes', async () => {
		await expect((await caller('other')).updateProfile(profile)).rejects.toMatchObject({
			code: 'FORBIDDEN',
		})
		await expect((await caller()).updateInstructorAccount(slack)).rejects.toMatchObject({
			code: 'FORBIDDEN',
		})
		expect(h.user).not.toHaveBeenCalled()
		expect(h.update).not.toHaveBeenCalled()
		expect(h.insert).not.toHaveBeenCalled()
	})

	it('denies profile edits and tag creation to an instructor with no roles', async () => {
		const user = {
			...author,
			profiles: [{ type: 'instructor', fields: { displayName: 'Author' } }],
			roles: [],
		}
		h.user.mockResolvedValue(user)
		h.session.mockResolvedValue({ session: { user }, ability: getAbility({ user }) })
		const ctx = await createTRPCContext({ headers: new Headers() })
		await expect(usersRouter.createCaller(ctx).updateProfile(profile)).rejects.toMatchObject({
			code: 'FORBIDDEN',
		})
		await expect(tagsRouter.createCaller(ctx).createTag(topic(42))).rejects.toMatchObject({
			code: 'UNAUTHORIZED',
		})
		expect(h.update).not.toHaveBeenCalled()
		expect(h.insert).not.toHaveBeenCalled()
	})

	it('does not grant contributor rights from a stale role or missing metadata', async () => {
		const self = await caller()
		for (const roles of [
			[],
			[{ ...contributor, active: false }],
			[{ ...contributor, role: { ...contributor.role, deletedAt: timestamp } }],
		]) {
			h.user.mockResolvedValue({ ...author, roles })
			await expect(self.updateProfile(profile)).rejects.toMatchObject({
				code: 'FORBIDDEN',
			})
		}
		expect(h.update).not.toHaveBeenCalled()
		expect(h.insert).not.toHaveBeenCalled()
	})

	it.each(['true', undefined])(
		'never reports a save for someone who is not a contributor (local profiles: %s)',
		async (local) => {
			vi.stubEnv('EGGHEAD_BUILDER_LOCAL_PROFILES', local)
			h.user.mockResolvedValue({ ...author, roles: [] })
			const admin = await caller('admin', 'admin')
			for (const who of [await caller(), admin])
				await expect(who.updateProfile(profile)).rejects.toMatchObject({
					code: 'FORBIDDEN',
					message: 'Only contributors have a profile to save.',
				})
			expect(h.update).not.toHaveBeenCalled()
			expect(h.insert).not.toHaveBeenCalled()
		},
	)

	it('pauses each writer independently while keeping reads available', async () => {
		h.list.mockResolvedValue(listed)
		const admin = await caller('admin', 'admin')
		vi.stubEnv('EGGHEAD_BUILDER_PROFILE_WRITES_PAUSED', 'true')
		await expect(admin.updateProfile(profile)).rejects.toThrow('paused')
		await expect(admin.updateInstructorAccount(slack)).rejects.toThrow('paused')
		expect(h.update).not.toHaveBeenCalled()
		expect(h.insert).not.toHaveBeenCalled()
		h.insert.mockReturnValue({ values: vi.fn() })
		await createTag(topic(42))
		vi.stubEnv('EGGHEAD_BUILDER_PROFILE_WRITES_PAUSED', 'false')
		vi.stubEnv('EGGHEAD_BUILDER_TAG_WRITES_PAUSED', 'true')
		await expect(createTag(topic(43))).rejects.toThrow('paused')
		expect(h.insert).toHaveBeenCalledTimes(1)
		h.update.mockReturnValue({ set: () => ({ where: vi.fn() }) })
		await admin.updateInstructorAccount(slack)
		expect(h.update).toHaveBeenCalledTimes(1)
		expect(await getTags()).toEqual(listed)
		expect(await getInstructorByline('author')).toBe('Author')
	})
})
