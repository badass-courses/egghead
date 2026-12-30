import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { AppRouter } from '@/trpc/api/root'
import { createTRPCClient, httpBatchStreamLink } from '@trpc/client'
import mysql, {
	type Connection,
	type Pool,
	type PoolConnection,
	type RowDataPacket,
} from 'mysql2/promise'
import { NextRequest } from 'next/server'
import SuperJSON from 'superjson'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { retiredSettings } from './modes'
import { numberedVideo } from './numbered-video'
import { fakeOldIndex } from '../content/fake-old-index'

/**
 * Publishing without a browser window open, from the first request to the last: a
 * program asks for a code, its owner signs in from an email and confirms it, and the
 * program publishes until its token is taken back.
 *
 * Every request goes through the real proxy to the real route, and everything they
 * keep is in MySQL. Made up are only the ends of the wires: the email, the search
 * server, egghead.io, the job queue and the database's HTTP transport.
 */

const mysqlUrl = process.env.STAFF_MYSQL_TEST_URL
if (mysqlUrl) {
	const url = new URL(mysqlUrl)
	if (
		url.protocol !== 'mysql:' ||
		!['localhost', '127.0.0.1'].includes(url.hostname) ||
		!/^\/\w+_test$/.test(url.pathname) ||
		url.search ||
		url.hash
	)
		throw new Error('STAFF_MYSQL_TEST_URL must point to a local *_test database')
}

const BUILDER = 'https://builder.egghead.io'
let pool: Pool
/** What egghead.io searches: what a visitor could find. */
const searched = fakeOldIndex()
/** A post is there under the last part of its id. */
const entryId = (id: string) => id.split('_').pop() ?? id
const inSearch = (id: string) => searched.entries.get(entryId(id))
const leaveInSearch = (id: string) =>
	searched.entries.set(entryId(id), { id: entryId(id), type: 'lesson' })

const wires = vi.hoisted(() => {
	// Read while modules load, so before any of them is imported. The rehearsal has set
	// the ones for payments, which a checkout beside this test uses.
	for (const [name, value] of Object.entries({
		NEXT_PUBLIC_APP_NAME: 'egghead',
		NEXT_PUBLIC_URL: 'https://builder.egghead.io',
		COURSEBUILDER_URL: 'https://builder.egghead.io',
		NEXTAUTH_SECRET: 'synthetic-auth-secret',
		EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: 'synthetic-suppression-key',
		STRIPE_WEBHOOK_SECRET: 'synthetic-stripe-secret',
		SKIP_ENV_VALIDATION: '1',
	}))
		process.env[name] = value
	for (const name of ['AUTH_SECRET', 'AUTH_URL', 'NEXTAUTH_URL', 'VERCEL_URL'])
		delete process.env[name]
	return {
		/** The headers of the request being answered, as Next hands them to a page or route. */
		headers: new Headers(),
		mail: vi.fn<(mail: unknown) => Promise<unknown>>(),
		job: vi.fn<(event: unknown) => Promise<unknown>>(),
		/** What runs after an answer is out. */
		later: new Array<Promise<unknown>>(),
		searchOffline: false,
		searchFailures: new Set<string>(),
		contentOffline: false,
		afterCommit: vi.fn<() => void | Promise<void>>(),
		beforeLock: vi.fn<() => Promise<void>>(),
		beforeRead: vi.fn<() => void>(),
	}
})

vi.mock('server-only', () => ({}))
vi.mock('@coursebuilder/core/providers/deepgram', async (original) => {
	const renderer = await original<typeof import('@coursebuilder/core/providers/deepgram')>()
	return { ...renderer, srtFromTranscriptResult: vi.fn(renderer.srtFromTranscriptResult) }
})
const requestScope = vi.hoisted(() => () => ({
	headers: async () => wires.headers,
	cookies: async () => ({ getAll: () => [], get: () => undefined, set: () => undefined }),
}))
vi.mock('next/headers', requestScope)
vi.mock('next/headers.js', requestScope)
vi.mock('next/cache', () => ({
	unstable_cache: (read: unknown) => read,
	revalidateTag: () => {},
	revalidatePath: () => {},
}))
vi.mock('next/server', async (original) => ({
	...(await original<typeof import('next/server')>()),
	after: (work: () => Promise<unknown>) => void wires.later.push(work()),
}))
vi.mock('@coursebuilder/ui', () => ({ Button: 'button' }))
vi.mock('@coursebuilder/utils/send-an-email', () => ({ sendAnEmail: wires.mail }))
vi.mock('@/inngest/inngest.server', () => ({
	inngest: {
		send: wires.job,
		createFunction: (config: unknown, trigger: unknown, handler: unknown) => ({ config, trigger, handler }),
	},
}))
vi.mock('@/coursebuilder/openai-provider', () => ({
	openaiProvider: { id: 'openai-test', name: 'OpenAI', type: 'llm', options: {} },
}))
vi.mock('@/coursebuilder/stripe-provider', () => ({
	stripeProvider: { id: 'stripe-test', name: 'Stripe', type: 'payment', options: {} },
}))
vi.mock('@/lib/typesense/client', () => ({
	getTypesenseCollectionName: () => 'lessons',
	createTypesenseClient: () => ({
		collections: (name: string) => {
			// Production has no other one.
			expect(name).toBe('lessons')
			if (wires.searchOffline) throw new Error('Search unavailable')
			const failing = (text: string) => {
				if ([...wires.searchFailures].some((id) => text.includes(entryId(id))))
					throw new Error('Search unavailable')
			}
			const { upsert, search, remove } = searched
			return {
				documents: () => ({
					search,
					upsert: async (entry: Parameters<typeof upsert>[0]) => {
						failing(entry.id)
						await upsert(entry)
					},
					delete: async (query: Parameters<typeof remove>[0]) => {
						failing(query.filter_by)
						return remove(query)
					},
				}),
			}
		},
	}),
}))
// Keep PlanetScale Drizzle's queries, mapping and error text; change only the transport.
vi.mock('@planetscale/database', () => {
	class Client {
		constructor(
			_config: object,
			private readonly held?: PoolConnection,
		) {}
		async transaction<T>(work: (client: Client) => Promise<T>) {
			const connection = await pool.getConnection()
			try {
				await connection.beginTransaction()
				const result = await work(new Client({}, connection))
				await connection.commit()
				await wires.afterCommit()
				return result
			} catch (error) {
				await connection.rollback()
				throw error
			} finally {
				connection.release()
			}
		}
		async execute(sql: string, params: unknown[], options: { as: string }) {
			if (wires.contentOffline && /^select .*egghead_(ContentResource|Tag)/is.test(sql))
				throw new Error('Read interrupted')
			if (this.held && /for update/i.test(sql)) await wires.beforeLock()
			if (!this.held && /^select/i.test(sql)) wires.beforeRead()
			const query = { sql, values: params, rowsAsArray: options.as === 'array' }
			const [result] = await (this.held ?? pool).query(query)
			return Array.isArray(result)
				? { rows: result }
				: { rowsAffected: result.affectedRows, insertId: String(result.insertId) }
		}
	}
	return { Client }
})

const author = { id: 'author', email: 'author@example.test', name: 'Synthetic Author' }
const VIDEO = 'synthetic-video'

/** What egghead.io was told to show again. */
const told: unknown[] = []

/** A database of its own next to the staff one, with the tables as they are on live. */
const database = `whole_way_${randomUUID().replaceAll('-', '')}_test`
let server: Connection | undefined

beforeAll(async () => {
	if (!mysqlUrl) return
	server = await mysql.createConnection(mysqlUrl)
	await server.query(`CREATE DATABASE ${database}`)
	const uri = new URL(mysqlUrl)
	uri.pathname = `/${database}`
	pool = mysql.createPool({
		uri: uri.toString(),
		connectionLimit: 4,
		dateStrings: true,
		multipleStatements: true,
	})
	await pool.query(readFileSync(new URL('../fixtures/live-schema.sql', import.meta.url), 'utf8'))
})
afterAll(async () => {
	await pool?.end()
	await server?.query(`DROP DATABASE ${database}`)
	await server?.end()
})
beforeEach(() => {
	wires.mail.mockReset().mockResolvedValue({ ErrorCode: 0 })
	wires.job.mockReset().mockResolvedValue({ ids: [] })
	searched.entries.clear()
	wires.later.length = 0
	told.length = 0
	// Only egghead.io's own address for this. The rehearsal counts and refuses the rest.
	const refuse = globalThis.fetch
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
		if (url === 'https://api.mux.com/video/v1/assets' && init?.method === 'POST')
			return Response.json({ data: {
				id: randomUUID(), status: 'preparing', playback_ids: [{ id: randomUUID(), policy: 'public' }],
			} })
		if (url !== 'https://egghead.io/api/content-refresh') return refuse(url, init)
		told.push(JSON.parse(z.string().parse(init?.body)))
		return new Response(null, { status: 204 })
	})
})
afterEach(() => vi.restoreAllMocks())

type Route = Partial<
	Record<
		'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
		(request: NextRequest) => Response | Promise<Response>
	>
>
const routes: [path: RegExp, load: () => Promise<Route>][] = [
	[/^\/api\/auth\//, () => import('@/app/api/auth/[...nextauth]/route')],
	[/^\/api\/trpc\//, () => import('@/app/api/trpc/[trpc]/route')],
	[/^\/oauth\/device\/code$/, () => import('@/app/oauth/device/code/route')],
	[/^\/oauth\/token$/, () => import('@/app/oauth/token/route')],
	[/^\/oauth\/revoke$/, () => import('@/app/oauth/revoke/route')],
	[/^\/api\/posts$/, () => import('@/app/api/posts/route')],
	[/^\/api\/uploads\/new$/, () => import('@/app/api/uploads/new/route')],
	[/^\/api\/content-mcp$/, () => import('@/app/api/content-mcp/route')],
]

/** The proxy's own answer, or null when it lets the request through. */
async function refusedByProxy(request: NextRequest) {
	wires.headers = request.headers
	const { proxy } = await import('@/proxy')
	const answer = await proxy(request, {})
	return answer?.headers.get('x-middleware-next') === '1' ? null : answer
}

// Loading all of this takes about as long as the whole way through it, and says nothing
// about it. So it is here already when the case and its clock start.
beforeAll(async () => {
	if (!mysqlUrl) return
	await Promise.all([
		...routes.map(([, load]) => load()),
		import('@/proxy'),
		import('@/app/(user)/activate/page'),
		import('@/lib/posts/read'),
	])
}, 60_000)

async function send(url: string | URL, init: ConstructorParameters<typeof NextRequest>[1] = {}) {
	const request = new NextRequest(new URL(url, BUILDER), init)
	const refused = await refusedByProxy(request)
	if (refused) return refused
	const [, load] = routes.find(([path]) => path.test(request.nextUrl.pathname)) ?? []
	const handler = (await load?.())?.[request.method as keyof Route]
	if (!handler) throw new Error(`No route for ${request.method} ${request.nextUrl.pathname}`)
	return handler(request)
}

/** The owner's browser: it keeps its cookies and doesn't follow redirects by itself. */
function browser() {
	const jar = new Map<string, string>()
	const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
	const headers = (more: HeadersInit = {}) => {
		const all = new Headers(more)
		all.set('host', new URL(BUILDER).host)
		if (jar.size) all.set('cookie', cookie())
		return all
	}
	async function visit(
		url: string | URL,
		init: { method?: string; body?: BodyInit; headers?: HeadersInit } = {},
	) {
		const response = await send(url, { ...init, headers: headers(init.headers) })
		for (const line of response.headers.getSetCookie()) {
			const [name = '', ...value] = (line.split(';')[0] ?? '').split('=')
			jar.set(name, value.join('='))
		}
		return response
	}
	return { visit, headers }
}

const form = (fields: Record<string, string>) => ({
	method: 'POST',
	headers: { 'content-type': 'application/x-www-form-urlencoded' },
	body: new URLSearchParams(fields).toString(),
})

async function rows(sql: string, values: unknown[] = []) {
	const [found] = await pool.query<RowDataPacket[]>(sql, values)
	return found
}

/** What the database has of the post, its video, its author and its versions. */
const stored = async (id: string) => ({
	post: (
		await rows('SELECT createdById, fields, deletedAt FROM egghead_ContentResource WHERE id = ?', [
			id,
		])
	)[0],
	linked: await rows(
		'SELECT resourceId FROM egghead_ContentResourceResource WHERE resourceOfId = ?',
		[id],
	),
	credited: await rows(
		'SELECT userId, contributionTypeId FROM egghead_ContentContribution WHERE contentId = ?',
		[id],
	),
	versions: await rows(
		'SELECT versionNumber, fields FROM egghead_ContentResourceVersion WHERE resourceId = ? ORDER BY versionNumber',
		[id],
	),
})

function expectTextConflict(reply: unknown) {
	expect(reply).toMatchObject({ code: 'Conflict' })
	const message = JSON.stringify(reply)
	expect(message).not.toMatch(/"currentVersion"|"version"|version~/i)
	expect(message).toMatch(/text .*changed.*get_post.*GET \/api\/posts/i)
}

const Post = z.object({
	version: z.string().min(1),
	id: z.string(),
	fields: z.looseObject({ slug: z.string(), state: z.string() }),
})

it.skipIf(!mysqlUrl)(
	'without mode settings a program publishes, saves and deletes, then loses access',
	async () => {
		for (const key of retiredSettings) expect(process.env[key], key).toBeUndefined()
		await pool.query('INSERT INTO egghead_User (id, email, name) VALUES (?, ?, ?)', [
			author.id,
			author.email,
			author.name,
		])
		await pool.query("INSERT INTO egghead_Role (id, name) VALUES ('role', 'contributor')")
		await pool.query("INSERT INTO egghead_UserRole (userId, roleId) VALUES (?, 'role')", [
			author.id,
		])
		await pool.query(
			"INSERT INTO egghead_ContributionType (id, slug, name) VALUES ('writes', 'author', 'Author')",
		)
		await pool.query(
			"INSERT INTO egghead_ContentResource (id, type, createdById, fields) VALUES (?, 'videoResource', ?, ?)",
			[
				VIDEO,
				author.id,
				JSON.stringify({ state: 'ready', muxAssetId: 'asset', muxPlaybackId: 'playback' }),
			],
		)

		// The program asks for a code and shows its owner an address.
		const asked = await send('/oauth/device/code', { method: 'POST' })
		expect(asked.status).toBe(200)
		const grant = z
			.object({
				device_code: z.string(),
				user_code: z.string(),
				verification_uri_complete: z.url(),
			})
			.parse(await asked.json())
		const exchange = () =>
			send(
				'/oauth/token',
				form({
					grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
					device_code: grant.device_code,
				}),
			)
		const early = await exchange()
		expect([early.status, await early.json()]).toEqual([403, { error: 'authorization_pending' }])

		// Its owner opens the address and has to sign in first.
		const owner = browser()
		const login = new URL(
			(await owner.visit(grant.verification_uri_complete)).headers.get('location') ?? '',
		)
		expect(login.pathname).toBe('/login')
		const back = login.searchParams.get('callbackUrl') ?? ''
		const { csrfToken } = z
			.object({ csrfToken: z.string() })
			.parse(await (await owner.visit('/api/auth/csrf')).json())
		const mailed = await owner.visit(
			'/api/auth/signin/staff',
			form({ email: author.email, csrfToken, callbackUrl: back }),
		)
		expect(mailed.headers.get('location')).toContain('/api/auth/verify-request')
		// The mail goes out once the answer is there.
		await Promise.all(wires.later.splice(0))
		expect(wires.mail).toHaveBeenCalledOnce()
		const mail = z
			.object({ To: z.string(), componentProps: z.object({ url: z.url() }) })
			.parse(wires.mail.mock.calls[0]?.[0])
		expect(mail.To).toBe(author.email)

		// The link in the email signs them in and leads back to the same address.
		const opened = await owner.visit(mail.componentProps.url)
		const activate = opened.headers.get('location') ?? ''
		expect(activate).toBe(grant.verification_uri_complete)
		expect(await refusedByProxy(new NextRequest(activate, { headers: owner.headers() }))).toBeNull()
		const { default: Activate } = await import('@/app/(user)/activate/page')
		const page = await Activate({
			searchParams: Promise.resolve(Object.fromEntries(new URL(activate).searchParams)),
		})
		const { userCode } = z.object({ userCode: z.string() }).parse(page.props.children.props)
		expect(userCode).toBe(grant.user_code)

		// Its button, with the page's own way to call the server.
		const button = createTRPCClient<AppRouter>({
			links: [
				httpBatchStreamLink({
					transformer: SuperJSON,
					url: `${BUILDER}/api/trpc`,
					fetch: (url, init) =>
						owner.visit(String(url), {
							method: init?.method,
							headers: new Headers(z.record(z.string(), z.string()).parse(init?.headers)),
							body: z.string().parse(init?.body),
						}),
				}),
			],
		})
		expect(await button.deviceVerification.verify.mutate({ userCode })).toEqual({
			status: 'device-verified',
		})

		// Now the program gets its token, once.
		const exchanged = await exchange()
		expect(exchanged.status).toBe(200)
		const { access_token: token } = z
			.object({ access_token: z.string(), token_type: z.literal('bearer') })
			.parse(await exchanged.json())
		expect((await exchange()).status).toBe(403)

		const program = (method: string, path: string, body?: object, bearer = token) =>
			send(path, {
				method,
				headers: {
					authorization: `Bearer ${bearer}`,
					'content-type': 'application/json',
					'X-Actor-Label': 'switchb-proof',
				},
				...(body && { body: JSON.stringify(body) }),
			})
		const call = (name: string, args: object, bearer = token) =>
			send('/api/content-mcp', {
				method: 'POST',
				headers: {
					authorization: `Bearer ${bearer}`,
					accept: 'application/json, text/event-stream',
					'content-type': 'application/json',
					'MCP-Protocol-Version': '2025-11-25',
					'X-Actor-Label': 'switchb-proof',
				},
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: randomUUID(),
					method: 'tools/call',
					params: { name, arguments: args },
				}),
			})
		const mcp = async (name: string, args: object, bearer = token) => {
			const response = await call(name, args, bearer)
			expect(response.status).toBe(200)
			const result = (await response.json()).result
			expect(JSON.stringify(result)).not.toContain('contentMcpAudit')
			expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
			return z.record(z.string(), z.unknown()).parse(result.structuredContent)
		}
		const refusal = async (name: string, args: object, bearer = token) => {
			const result = (await (await call(name, args, bearer)).json()).result
			expect(result.isError).toBe(true)
			return JSON.parse(result.content[0].text)
		}

		// It creates a lesson with the video: a draft in its owner's name, not in search.
		expect((await program('POST', '/api/posts', { title: 'Missing key' })).status).toBe(400)
		const invalidCreate = await program('POST', '/api/posts', { title: ' x ' })
		expect(invalidCreate.status).toBe(400)
		const invalidFields = await invalidCreate.json()
		expect(invalidFields.error).toContain('title')
		expect(invalidFields.error).toContain('idempotencyKey')
		const created = await program('POST', '/api/posts', {
			idempotencyKey: 'first lesson',
			title: 'A lesson from a program',
			postType: 'lesson',
			videoResourceId: VIDEO,
		})
		expect(created.status).toBe(201)
		const original = await created.json()
		expect(original.created).toBe(true)
		const draft = Post.parse(original)
		const replay = await program('POST', '/api/posts', {
			title: 'Different text',
			idempotencyKey: 'first lesson',
		})
		expect(replay.status).toBe(200)
		expect(await replay.json()).toMatchObject({
			id: draft.id,
			created: false,
			fields: { title: 'A lesson from a program' },
		})
		expect(draft.fields.state).toBe('draft')
		const withoutText = await mcp('get_post', { id: draft.id })
		expect(withoutText.fields).not.toHaveProperty('body')
		expect(withoutText.fields).not.toHaveProperty('description')
		expect(withoutText.version).toBe(draft.version)
		expect((await mcp('list_posts', { limit: 50 })).posts).toContainEqual(
			expect.objectContaining({ id: draft.id, version: withoutText.version }),
		)
		expect(await stored(draft.id)).toMatchObject({
			post: {
				createdById: author.id,
				fields: { state: 'draft', access: 'pro', postType: 'lesson' },
				deletedAt: null,
			},
			linked: [{ resourceId: VIDEO }],
			credited: [{ userId: author.id, contributionTypeId: 'writes' }],
			versions: [{ versionNumber: 1 }],
		})
		const initial = await stored(draft.id)
		const { contentMcpAudit, ...versionFields } = initial.post?.fields
		expect(contentMcpAudit).toHaveLength(1)
		expect(initial.versions[0]?.fields).toEqual(versionFields)
		expect(searched.entries.size).toBe(0)
		expect(wires.later).toEqual([])
		const create = {
			idempotencyKey: 'one lesson',
			title: 'Creating a lesson',
			postType: 'lesson',
			body: 'First version.',
		}
		const [first, concurrent] = await Promise.all([
			mcp('create_post', create),
			mcp('create_post', create),
		])
		const {
			id,
			fields: { slug },
		} = Post.parse(first)
		expect([first.created, concurrent.created].sort()).toEqual([false, true])
		expect(concurrent).toEqual({ ...first, created: !first.created })
		expect(await mcp('create_post', { ...create, body: 'Changed text' })).toEqual({
			...first,
			created: false,
		})
		expect(await stored(id)).toMatchObject({
			credited: [{ userId: author.id, contributionTypeId: 'writes' }],
			versions: [{ versionNumber: 1 }],
			linked: [],
		})
		expect(first.version).toEqual(expect.stringMatching(/^version~/))
		expect(await refusal('publish_post', { id, lastKnownState: 'draft' })).toMatchObject({
			code: 'InvalidInput',
		})
		const publish = { id, lastKnownState: 'draft', version: first.version }
		expect(await refusal('publish_post', { id })).toMatchObject({ code: 'InvalidInput' })
		expect(await refusal('publish_post', publish)).toMatchObject({
			code: 'Conflict',
			message: expect.stringMatching(/video/i),
		})
		expect(await refusal('update_post', { id, fields: { state: 'published' } })).toMatchObject({
			code: 'InvalidInput',
		})
		const pending = 'processing-video'
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES (?, 'videoResource', ?, JSON_OBJECT('state', 'processing'))",
			[pending, author.id],
		)
		expect(await mcp('attach_video', { id, videoResourceId: pending })).toMatchObject({
			video: { id: pending, ready: false },
		})
		expect(await refusal('publish_post', publish)).toMatchObject({
			code: 'Conflict',
			message: expect.stringContaining('processing'),
		})
		expect(await mcp('attach_video', { id, videoResourceId: VIDEO })).toMatchObject({
			video: { id: VIDEO, ready: true },
		})
		expect((await stored(id)).linked).toEqual([{ resourceId: VIDEO }])
		await mcp('update_post', {
			id,
			fields: { summary: 'Summary', access: 'free', visibility: 'unlisted' },
		})
		expect(
			await mcp('update_post', { id, fields: { body: 'Second version.', visibility: 'public' } }),
		).toMatchObject({
			fields: {
				title: create.title,
				state: 'draft',
				access: 'free',
				summary: 'Summary',
				visibility: 'public',
			},
		})
		const version = (await mcp('get_post', { id })).version
		expect(version).not.toEqual(publish.version)
		const beforeConflict = await stored(id)
		expectTextConflict(await refusal('publish_post', publish))
		expectTextConflict(
			await refusal('update_post', {
				id,
				version: publish.version,
				fields: { body: 'Older text' },
			}),
		)
		const stale = await program('PUT', '/api/posts?action=publish', publish)
		expect(stale.status).toBe(409)
		expectTextConflict(await stale.json())
		expect(
			(await program('PUT', '/api/posts?action=publish', { id, lastKnownState: 'draft' })).status,
		).toBe(400)
		expect(await stored(id)).toEqual(beforeConflict)
		publish.version = version
		expect(await mcp('publish_post', publish)).toMatchObject({
			post: { fields: { state: 'published' } },
			warnings: expect.arrayContaining([
				expect.stringMatching(/audio/i),
				expect.stringMatching(/description/i),
				expect.stringMatching(/title/i),
				expect.stringMatching(/font/i),
				expect.stringMatching(/SEO/),
			]),
		})
		expect(inSearch(id)).toBeDefined()
		const publishedPost = await mcp('get_post', { id })
		expect(publishedPost).toMatchObject({
			url: `https://egghead.io/${slug}`,
			fields: {
				access: 'free',
				visibility: 'public',
				firstPublishedAt: expect.any(String),
				state: 'published',
			},
			tags: [],
			courses: [],
			video: { id: VIDEO, ready: true },
		})
		expect(await refusal('publish_post', publish)).toMatchObject({
			code: 'Conflict',
			currentState: 'published',
		})
		expect(await refusal('update_draft', { id, body: 'Draft only' })).toMatchObject({
			code: 'Conflict',
		})
		expect(
			await mcp('update_post', { id, fields: { github: 'https://example.test/code' } }),
		).toMatchObject({ fields: { state: 'published' } })
		const audit = (await stored(id)).post?.fields.contentMcpAudit
		expect(audit).toEqual(
			Array.from({ length: 7 }, () => ({
				userId: author.id,
				actorLabel: 'switchb-proof',
				tokenId: createHash('sha256').update(token).digest('hex'),
				at: expect.any(String),
			})),
		)
		const { getPost } = await import('@/lib/posts/read')
		expect(JSON.stringify(await getPost(id))).not.toContain('contentMcpAudit')
		expect(JSON.stringify((await stored(id)).versions)).not.toContain('contentMcpAudit')
		expect(await (await program('GET', `/api/posts?slug=${slug}`)).text()).not.toContain(
			'contentMcpAudit',
		)
		// The tag list omits the hidden tag and uses a stable order.
		await pool.query('INSERT INTO egghead_Tag (id,type,fields,deletedAt) VALUES ?', [
			[
				['one', 'topic', 'One', null],
				['two', 'topic', 'Two', null],
				['kind', 'category', 'Kind', null],
				['hidden', 'topic', 'Hidden', '2026-01-02 00:00:00.000'],
			].map(([tag, type, name, hiddenAt]) => [
				tag,
				type,
				JSON.stringify({ name, label: name, slug: tag, description: null }),
				hiddenAt,
			]),
		])
		expect(await mcp('list_tags', {})).toEqual({
			tags: [
				{ id: 'kind', name: 'Kind' },
				{ id: 'one', name: 'One' },
				{ id: 'two', name: 'Two' },
			],
		})
		const tagging = { id, tagIds: ['two', 'one'], primaryTagId: 'one' }
		expect(await mcp('set_tags', tagging)).toMatchObject({
			version: publishedPost.version,
			tags: [
				{ id: 'two', name: 'Two', primary: false },
				{ id: 'one', name: 'One', primary: true },
			],
		})
		expect(inSearch(id)).toMatchObject({ _tags: ['Two', 'One'], primary_tag: { id: 'one' } })
		const tagged = await stored(id)
		expect(tagged.post?.fields.contentMcpAudit).toHaveLength(8)
		for (const unknown of ['missing', 'hidden', 'TWO']) {
			expect(await refusal('set_tags', { ...tagging, tagIds: ['one', unknown] })).toMatchObject({
				code: 'Conflict',
				id: unknown,
			})
		}
		expect(await refusal('set_tags', { ...tagging, tagIds: ['two'] })).toMatchObject({
			code: 'Conflict',
		})
		expect(await stored(id)).toEqual(tagged)
		expect(await mcp('set_tags', { id, tagIds: [], primaryTagId: null })).toMatchObject({
			tags: [],
		})
		expect(inSearch(id)).toMatchObject({ _tags: [] })
		expect(inSearch(id)).not.toHaveProperty('primary_tag')
		await mcp('set_tags', { id, tagIds: ['one'], primaryTagId: 'one' })
		expect(await mcp('unpublish_post', { id })).toMatchObject({ fields: { state: 'draft' } })
		expect(inSearch(id)).toBeUndefined()
		expect(await mcp('archive_post', { id })).toMatchObject({ fields: { state: 'archived' } })
		expect(inSearch(id)).toBeUndefined()
		await Promise.all(wires.later)
		expect(told).toEqual(Array.from({ length: 11 }, () => ({ ids: [id], slugs: [slug] })))
		told.length = wires.later.length = 0

		// It publishes: the lesson is in search under its own id, and egghead.io is told.
		const published = await program('PUT', '/api/posts?action=publish', {
			id: draft.id,
			version: withoutText.version,
			lastKnownState: 'draft',
			fields: { title: 'A lesson from a program', body: 'Written by a program.' },
		})
		expect(published.status).toBe(200)
		expect(Post.parse(await published.json())).toMatchObject({
			id: draft.id,
			fields: { state: 'published' },
		})
		const after = await stored(draft.id)
		expect(after).toMatchObject({
			post: {
				createdById: author.id,
				fields: {
					state: 'published',
					visibility: 'public',
					access: 'pro',
					body: 'Written by a program.',
				},
				deletedAt: null,
			},
			linked: [{ resourceId: VIDEO }],
			credited: [{ userId: author.id, contributionTypeId: 'writes' }],
		})
		expect(after.versions.at(-1)).toMatchObject({
			versionNumber: 2,
			fields: { state: 'published', body: 'Written by a program.' },
		})
		expect(after.post?.fields?.contentMcpAudit).toEqual(
			Array.from({ length: 2 }, () =>
				expect.objectContaining({
					userId: author.id,
					actorLabel: 'switchb-proof',
					tokenId: expect.any(String),
					at: expect.any(String),
				}),
			),
		)
		expect([...searched.entries]).toEqual([
			[
				entryId(draft.id),
				expect.objectContaining({
					type: 'lesson',
					slug: draft.fields.slug,
					instructor_name: author.name,
					access_state: 'pro',
				}),
			],
		])
		await Promise.all(wires.later)
		expect(told).toEqual([{ ids: [draft.id], slugs: [draft.fields.slug] }])
		const read = await program('GET', `/api/posts?slug=${draft.fields.slug}`)
		expect([read.status, Post.parse(await read.json()).id]).toEqual([200, draft.id])

		// A combined save and publish either commits both changes or keeps the draft intact.
		const apiLesson = Post.parse(
			await (
				await program('POST', '/api/posts', {
					title: 'A second lesson',
					postType: 'lesson',
					idempotencyKey: 'device lesson',
				})
			).json(),
		)
		// The site also reads playback sources saved directly on older lessons.
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.muxPlaybackId','old','$.currentVideoHlsUrl','old','$.currentVideoDashUrl','old','$.videoUrl','old') WHERE id=?",
			[apiLesson.id],
		)
		const apiInput = {
			id: apiLesson.id,
			videoResourceId: pending,
			fields: { description: 'Short description' },
		}
		expect((await program('PUT', '/api/posts?action=publish', apiInput)).status).toBe(400)
		expect(
			(
				await program('PUT', '/api/posts?action=publish', {
					...apiInput,
					version: apiLesson.version,
					lastKnownState: 'draft',
				})
			).status,
		).toBe(409)
		expect((await stored(apiLesson.id)).linked).toEqual([])
		const unchanged = (await stored(apiLesson.id)).post?.fields
		expect(unchanged).not.toHaveProperty('description')
		expect(unchanged.muxPlaybackId).toBe('old')
		expect(await (await program('PUT', '/api/posts', apiInput)).json()).toMatchObject({
			video: { ready: false },
		})
		expect(
			await (
				await program('PUT', '/api/posts?action=publish', {
					id: apiLesson.id,
					version: (await mcp('get_post', { id: apiLesson.id })).version,
					lastKnownState: 'draft',
					videoResourceId: VIDEO,
				})
			).json(),
		).toMatchObject({
			fields: { description: 'Short description', state: 'published' },
			warnings: expect.any(Array),
		})
		expect((await stored(apiLesson.id)).linked).toEqual([{ resourceId: VIDEO }])
		const replaced = (await stored(apiLesson.id)).post?.fields
		for (const field of ['muxPlaybackId', 'currentVideoHlsUrl', 'currentVideoDashUrl', 'videoUrl'])
			expect(replaced).not.toHaveProperty(field)
		const live = await stored(apiLesson.id)
		expect(
			await refusal('attach_video', { id: apiLesson.id, videoResourceId: pending }),
		).toMatchObject({
			code: 'Conflict',
			message: expect.stringContaining('processing'),
		})
		expect((await program('PUT', '/api/posts', apiInput)).status).toBe(409)
		expect(await stored(apiLesson.id)).toEqual(live)

		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.muxPlaybackId','another') WHERE id=?",
			[apiLesson.id],
		)
		expect(
			await mcp('update_post', { id: apiLesson.id, fields: { summary: 'Edit' } }),
		).toMatchObject({ fields: { summary: 'Edit' } })
		expect(
			await refusal('publish_post', {
				id: apiLesson.id,
				version: (await mcp('get_post', { id: apiLesson.id })).version,
				lastKnownState: 'published',
			}),
		).toMatchObject({
			code: 'Conflict',
			message: expect.stringMatching(/attach the video again/i),
		})
		await mcp('attach_video', { id: apiLesson.id, videoResourceId: VIDEO })
		expect((await stored(apiLesson.id)).post?.fields).not.toHaveProperty('muxPlaybackId')

		wires.searchOffline = true
		const incomplete = await refusal('update_post', {
			id: apiLesson.id,
			fields: { title: 'Updated lesson' },
		})
		expect(incomplete).toMatchObject({
			code: 'SavedIncomplete',
			id: apiLesson.id,
			currentState: 'published',
			message: expect.stringContaining('update_post'),
		})
		wires.searchOffline = false
		expect((await stored(apiLesson.id)).post?.fields.title).toBe('Updated lesson')
		expect(inSearch(apiLesson.id)).not.toMatchObject({ title: 'Updated lesson' })
		const savedVersions = (await stored(apiLesson.id)).versions
		await mcp('update_post', { id: apiLesson.id })
		// It has been public, and nothing finds a hand-made post by its ending.
		expect(inSearch(apiLesson.id)).toMatchObject({
			title: 'Updated lesson', slug: apiLesson.fields.slug,
		})
		expect((await stored(apiLesson.id)).post?.fields.slug).toBe(apiLesson.fields.slug)
		expect((await stored(apiLesson.id)).versions).toEqual(savedVersions)

		// A video that's still processing cannot stop a correction or taking a page down.
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.state','processing') WHERE id=?",
			[VIDEO],
		)
		await mcp('update_post', { id: apiLesson.id, fields: { summary: 'Processing' } })
		await mcp('update_post', { id: apiLesson.id })
		for (const action of ['unpublish', 'archive']) {
			leaveInSearch(apiLesson.id)
			wires.searchOffline = true
			const response = await program('PUT', '/api/posts?action=' + action, { id: apiLesson.id })
			expect(await response.json()).toMatchObject({
				code: 'post_saved_update_incomplete',
				currentState: action === 'unpublish' ? 'draft' : 'archived',
			})
			wires.searchOffline = false
			expect(inSearch(apiLesson.id)).toBeDefined()
			await mcp('update_post', { id: apiLesson.id })
			expect(inSearch(apiLesson.id)).toBeUndefined()
			leaveInSearch(apiLesson.id)
			expect((await program('PUT', '/api/posts', { id: apiLesson.id })).status).toBe(200)
			expect(inSearch(apiLesson.id)).toBeUndefined()
		}
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.state','ready') WHERE id=?",
			[VIDEO],
		)

		await pool.query('UPDATE egghead_ContentResource SET deletedAt=NOW() WHERE id=?', [pending])
		expect(
			await refusal('attach_video', { id: apiLesson.id, videoResourceId: pending }),
		).toMatchObject({ code: 'Unauthorized' })
		expect((await stored(apiLesson.id)).linked).toEqual([{ resourceId: VIDEO }])

		// An older title can have trailing spaces and an address unrelated to its words.
		const oldTitle = 'Title with padding '
		const oldSlug = 'original-address'
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('padded','post',?,JSON_OBJECT('postType','article','state','draft','title',?,'slug',?))",
			[author.id, oldTitle, oldSlug],
		)
		await mcp('update_post', { id: 'padded', fields: { body: 'Only the body' } })
		expect((await stored('padded')).post?.fields).toMatchObject({
			title: oldTitle, slug: oldSlug, body: 'Only the body',
		})
		await mcp('update_post', { id: 'padded', fields: { title: oldTitle, body: 'Another edit' } })
		expect((await stored('padded')).post?.fields).toMatchObject({
			title: 'Title with padding', slug: oldSlug, body: 'Another edit',
		})

		// A new title. Only an address nobody can have yet, or one whose ending is the
		// post's id, follows it.
		const PUBLIC_SINCE = '2026-01-01T00:00:00.000Z'
		const titled = async (id: string, fields: object, sent: object = {}) => {
			await pool.query(
				"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES (?,'post',?,?)",
				[id, author.id, JSON.stringify({ title: 'Old words', postType: 'article', ...fields })],
			)
			told.length = wires.later.length = 0
			const answer = Post.parse(await mcp('update_post', {
				id, fields: { title: 'New words', ...sent },
			}))
			expect((await stored(id)).post?.fields).toMatchObject({
				title: 'New words', slug: answer.fields.slug,
			})
			const page = await mcp('get_post', { id })
			expect(page.url).toBe('https://egghead.io/' + answer.fields.slug)
			await Promise.all(wires.later)
			expect(told.at(-1)).toMatchObject({
				ids: [id], slugs: expect.arrayContaining([answer.fields.slug]),
			})
			return answer.fields.slug
		}
		const out = { state: 'published', publishedAt: PUBLIC_SINCE }
		expect(await titled('oldcourse', { ...out, postType: 'course', slug: 'old-course' }))
			.toBe('old-course')
		expect(inSearch('oldcourse')).toMatchObject({ title: 'New words', slug: 'old-course' })
		expect(await titled('post_e1d1t', { ...out, slug: 'old-words~e1d1t' })).toBe('new-words~e1d1t')
		expect(inSearch('post_e1d1t')).toMatchObject({ slug: 'new-words~e1d1t' })
		expect(await titled('post_byhandlive', { ...out, slug: 'old-words~h4nd1' }))
			.toBe('old-words~h4nd1')
		expect(inSearch('post_byhandlive')).toMatchObject({ title: 'New words', slug: 'old-words~h4nd1' })
		expect(await titled('post_byhanddraft', { state: 'draft', slug: 'old-words~h4nd2' }))
			.toBe('new-words~h4nd2')

		// Only those who were given the address have it, and nothing leads them on.
		const unlisted = { visibility: 'unlisted' }
		expect(await titled('post_unl1a', { ...out, ...unlisted, slug: 'old-words~unl1a' }))
			.toBe('old-words~unl1a')
		expect(await titled('post_unl2a', { ...out, slug: 'old-words~unl2a' }, unlisted))
			.toBe('old-words~unl2a')
		expect(inSearch('post_unl2a')).toBeUndefined()
		// Opened in the same save, and closed only by the old site's mark.
		const toEveryone = { visibility: 'public' }
		expect(await titled('post_unl3a', { ...out, ...unlisted, slug: 'old-words~unl3a' }, toEveryone))
			.toBe('new-words~unl3a')
		const closedByMark = { ...out, ...toEveryone, visibilityState: 'private' }
		expect(await titled('post_mark1', { ...closedByMark, slug: 'old-words~mark1' }))
			.toBe('old-words~mark1')

		// Taken back through the tool, it keeps its address too.
		await mcp('unpublish_post', { id: 'post_byhandlive' })
		await mcp('update_post', { id: 'post_byhandlive', fields: { title: 'Newer words' } })
		expect((await stored('post_byhandlive')).post?.fields).toMatchObject({
			title: 'Newer words', state: 'draft', firstPublishedAt: PUBLIC_SINCE, slug: 'old-words~h4nd1',
		})
		await mcp('update_draft', { id: 'post_byhandlive', title: 'Newest words' })
		expect((await stored('post_byhandlive')).post?.fields.slug).toBe('old-words~h4nd1')

		// Out for years, without a date. The feeds then take the day the row was made.
		const MADE = '2021-03-04T05:06:07.000Z'
		expect(await titled('post_undated', { state: 'published', slug: 'old-words~h4nd3' }))
			.toBe('old-words~h4nd3')
		await pool.query(
			"UPDATE egghead_ContentResource SET createdAt=FROM_UNIXTIME(?), fields=JSON_REMOVE(fields,'$.firstPublishedAt','$.publishedAt','$.published_at') WHERE id='post_undated'",
			[Date.parse(MADE) / 1000],
		)
		const undated = async () => (await stored('post_undated')).post?.fields
		await mcp('update_post', { id: 'post_undated', fields: { body: 'A typo less' } })
		expect(await undated()).toMatchObject({
			body: 'A typo less', state: 'published',
			firstPublishedAt: MADE, publishedAt: MADE, published_at: MADE,
		})
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_REMOVE(fields,'$.firstPublishedAt','$.publishedAt','$.published_at') WHERE id='post_undated'",
		)
		await mcp('unpublish_post', { id: 'post_undated' })
		await mcp('update_post', { id: 'post_undated', fields: { title: 'Newer words' } })
		expect(await undated()).toMatchObject({
			title: 'Newer words', slug: 'old-words~h4nd3', state: 'draft',
			firstPublishedAt: MADE, publishedAt: null,
		})
		const publishNow = async (id: string) => {
			const { version, fields } = z.object({
				version: z.string(), fields: z.object({ state: z.string() }),
			}).parse(await mcp('get_post', { id }))
			await mcp('publish_post', { id, version, lastKnownState: fields.state })
			return (await stored(id)).post?.fields.publishedAt
		}
		expect(await publishNow('post_undated')).toBe(MADE)

		// Only an older date says that this one was out. A save without a title comes first.
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('post_olddate','post',?,?)",
			[author.id, JSON.stringify({
				title: 'Old words', postType: 'article', state: 'draft', slug: 'old-words~h4nd4', publishedAt: MADE,
			})],
		)
		// An import wrote no version, and a repair by hand doesn't either. The next save keeps
		// the text it finds, as a version before its own. Nothing else has it afterwards.
		const texts = async () => (await stored('post_olddate')).versions.map(
			({ versionNumber, fields }) => [versionNumber, fields.title, fields.body],
		)
		expect(await texts()).toEqual([])
		await mcp('update_post', { id: 'post_olddate', fields: { body: 'Text' } })
		const kept = [[1, 'Old words', undefined], [2, 'Old words', 'Text']]
		expect(await texts()).toEqual(kept)
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.body','By hand') WHERE id='post_olddate'",
		)
		await mcp('update_post', { id: 'post_olddate', fields: { title: 'New words' } })
		expect(await texts()).toEqual([...kept, [3, 'Old words', 'By hand'], [4, 'New words', 'By hand']])
		expect((await stored('post_olddate')).post?.fields).toMatchObject({
			title: 'New words', slug: 'old-words~h4nd4', firstPublishedAt: MADE, publishedAt: null,
		})

		// A first publication is dated now, also from the archive.
		const beforePublishing = Date.now()
		await titled('post_shelved', { state: 'draft', slug: 'old-words~h4nd5' })
		await mcp('archive_post', { id: 'post_shelved' })
		expect((await stored('post_shelved')).post?.fields).toMatchObject({
			state: 'archived', firstPublishedAt: null, publishedAt: null,
		})
		await pool.query("UPDATE egghead_ContentResource SET createdAt=FROM_UNIXTIME(?) WHERE id='post_shelved'", [
			Date.parse(MADE) / 1000,
		])
		expect(Date.parse(String(await publishNow('post_shelved')))).toBeGreaterThanOrEqual(beforePublishing)

		// While search is paused, nothing is deleted. It would stay in search otherwise.
		const beforeDelete = await stored('post_shelved')
		vi.stubEnv('BUILDER_INDEX_PAUSED', 'true')
		try {
			expect((await program('DELETE', '/api/posts?id=post_shelved')).status).toBe(503)
		} finally {
			vi.unstubAllEnvs()
		}
		expect(await stored('post_shelved')).toEqual(beforeDelete)
		expect(beforeDelete.post?.deletedAt).toBeNull()
		expect(inSearch('post_shelved')).toBeDefined()

		// Renamed by somebody else between our reading and our saving, which sends no title.
		wires.beforeLock.mockImplementationOnce(async () => {
			await pool.query(
				"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.title','Their words','$.slug','their-words~h4nd2') WHERE id='post_byhanddraft'",
			)
		})
		await mcp('update_post', { id: 'post_byhanddraft', fields: { summary: 'Ours' } })
		expect((await stored('post_byhanddraft')).post?.fields).toMatchObject({
			title: 'Their words', summary: 'Ours', slug: 'their-words~h4nd2',
		})

		// Published by somebody else in the same moment.
		wires.beforeLock.mockImplementationOnce(async () => {
			await pool.query(
				"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.state','published') WHERE id='post_byhanddraft'",
			)
		})
		await mcp('update_post', { id: 'post_byhanddraft', fields: { title: 'Newer words' } })
		expect((await stored('post_byhanddraft')).post?.fields).toMatchObject({
			title: 'Newer words', state: 'published', slug: 'their-words~h4nd2',
		})
		for (const id of [
			'oldcourse', 'post_e1d1t', 'post_byhandlive', 'post_byhanddraft', 'post_unl1a', 'post_unl2a',
			'post_unl3a', 'post_mark1', 'post_undated', 'post_olddate', 'post_shelved',
		]) {
			await pool.query('DELETE FROM egghead_ContentResource WHERE id=?', [id])
			searched.entries.delete(entryId(id))
		}

		const articleInput = {
			title: 'An article',
			postType: 'article',
			body: 'First draft',
			fields: { summary: 'Short summary' },
		}
		const drafts = () => rows("SELECT id FROM egghead_ContentResource WHERE type='post' ORDER BY id")
		const beforeDraft = await drafts()
		expect(await refusal('create_draft', articleInput)).toMatchObject({
			code: 'InvalidInput',
			message: expect.stringMatching(/send .*idempotencyKey/i),
		})
		expect(await drafts()).toEqual(beforeDraft)
		const titleAtLimit = 'a'.repeat(90)
		const keyedDraft = { ...articleInput, title: ' ' + titleAtLimit + ' ', idempotencyKey: 'article draft' }
		const firstDraft = await mcp('create_draft', keyedDraft)
		expect(firstDraft).toMatchObject({
			created: true, fields: { title: titleAtLimit, state: 'draft' },
		})
		const article = Post.parse(firstDraft)
		const repeatedDraft = await mcp('create_draft', { ...keyedDraft, body: 'Different text' })
		expect(repeatedDraft).toMatchObject({
			id: article.id, created: false, fields: { body: keyedDraft.body },
		})
		expect(await mcp('create_post', keyedDraft)).toMatchObject({ id: article.id, created: false })
		expect(await drafts()).toHaveLength(beforeDraft.length + 1)
		const latestDraft = await mcp('update_draft', { id: article.id, body: 'Second draft' })
		expect(latestDraft.version).not.toBe(article.version)
		expect(latestDraft.version).toBe((await mcp('get_post', { id: article.id })).version)
		const postPage = await mcp('list_posts', { limit: 50 })
		expect(postPage.posts).toContainEqual(
			expect.objectContaining({ id: article.id, version: latestDraft.version }),
		)
		wires.beforeLock.mockImplementationOnce(async () => {
			await pool.query(
				"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.body','Racing edit') WHERE id=?",
				[article.id],
			)
		})
		const raced = await program('PUT', '/api/posts', {
			id: article.id,
			version: latestDraft.version,
			fields: { body: 'Earlier text' },
		})
		expect(raced.status).toBe(409)
		const racingDraft = await mcp('get_post', { id: article.id })
		expect(racingDraft.version).not.toBe(latestDraft.version)
		expectTextConflict(await raced.json())
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.body','Second draft') WHERE id=?",
			[article.id],
		)
		expect(await stored(article.id)).toMatchObject({
			post: {
				fields: {
					body: 'Second draft',
					summary: 'Short summary',
					visibility: 'public',
					contentMcpAudit: [{ userId: author.id }, { userId: author.id }],
				},
			},
			credited: [{ userId: author.id, contributionTypeId: 'writes' }],
			versions: [{ versionNumber: 1 }, { versionNumber: 2 }],
		})
		// A repeated edit adds an audit entry and keeps the text, credit and versions.
		expect(await mcp('get_post', { id: article.id })).toMatchObject({
			url: 'https://egghead.io/' + article.fields.slug,
		})
		const edited = await stored(article.id)
		const repeat = { id: article.id, fields: { title: titleAtLimit, body: 'Second draft' } }
		await mcp('update_post', repeat)
		await mcp('update_post', repeat)
		expect(await stored(article.id)).toEqual({
			...edited,
			post: {
				...edited.post,
				fields: {
					...edited.post?.fields,
					contentMcpAudit: [
						...edited.post?.fields.contentMcpAudit,
						expect.objectContaining({ userId: author.id }),
						expect.objectContaining({ userId: author.id }),
					],
				},
			},
		})

		// A different client can edit a draft without adding a version row.
		const readDraft = await mcp('get_post', { id: article.id })
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.body','A later draft','$.description','New description') WHERE id=?",
			[article.id],
		)
		const changedDraft = await stored(article.id)
		expect(changedDraft.versions).toEqual(edited.versions)
		const staleDraft = await refusal('publish_post', {
			id: article.id,
			lastKnownState: 'draft',
			version: readDraft.version,
		})
		expectTextConflict(staleDraft)
		const reread = await mcp('get_post', { id: article.id })
		expect(reread.version).not.toBe(readDraft.version)
		expect((await mcp('list_posts', { limit: 50 })).posts).toContainEqual(
			expect.objectContaining({ id: article.id, version: reread.version }),
		)
		expect(await stored(article.id)).toEqual(changedDraft)

		const other = randomUUID()
		const admin = randomUUID()
		await pool.query(
			"INSERT INTO egghead_User (id,email) VALUES ('other','other@example.test'),('admin','admin@example.test')",
		)
		await pool.query("INSERT INTO egghead_Role (id,name) VALUES ('admin','admin')")
		await pool.query(
			"INSERT INTO egghead_UserRole (userId,roleId) VALUES ('other','role'),('admin','role'),('admin','admin')",
		)
		await pool.query(
			"INSERT INTO egghead_DeviceAccessToken (token,userId,expiresAt) VALUES (?, 'other', NOW()+INTERVAL 1 HOUR), (?, 'admin', NOW()+INTERVAL 1 HOUR)",
			[other, admin],
		)
		const separate = await mcp('create_post', create, other)
		expect(separate.id).not.toBe(id)
		expect(separate.createdById).toBe('other')
		expect(
			await refusal(
				'create_post',
				{ ...create, idempotencyKey: 'other video', videoResourceId: VIDEO },
				other,
			),
		).toMatchObject({ code: 'Unauthorized' })
		expect(
			await refusal('attach_video', { id: separate.id, videoResourceId: VIDEO }, other),
		).toMatchObject({ code: 'Unauthorized' })
		const beforeAttach = await stored(String(separate.id))
		const foreign = await program('PUT', '/api/posts', {
			id: separate.id, fields: { body: 'Must not be saved' }, videoResourceId: VIDEO,
		}, other)
		expect(foreign.status).toBe(403)
		expect(await stored(String(separate.id))).toEqual(beforeAttach)
		// A foreign post uses a video we own. Only the admin manages both posts.
		const sharedVideo = 'shared-video'
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES (?, 'videoResource', ?, JSON_OBJECT('state','ready','muxPlaybackId','shared'))",
			[sharedVideo, author.id],
		)
		await pool.query('INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES (?,?)',
			[separate.id, sharedVideo])
		const replacement = { id: apiLesson.id, videoResourceId: sharedVideo }
		const beforeReplace = await stored(apiLesson.id)
		expect(beforeReplace.linked).toEqual([{ resourceId: VIDEO }])
		const beforeVideoRefresh = wires.later.length
		expect(await refusal('attach_video', replacement)).toMatchObject({ code: 'Unauthorized' })
		expect(await stored(apiLesson.id)).toEqual(beforeReplace)
		expect(wires.later).toHaveLength(beforeVideoRefresh)
		await pool.query(
			"CREATE TRIGGER reject_link BEFORE INSERT ON egghead_ContentResourceResource FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Insert failed'",
		)
		try {
			expect(await refusal('attach_video', replacement, admin)).toMatchObject({ code: 'StoreUnavailable' })
			expect(await stored(apiLesson.id)).toEqual(beforeReplace)
			expect(wires.later).toHaveLength(beforeVideoRefresh)
		} finally {
			await pool.query('DROP TRIGGER reject_link')
		}
		await mcp('attach_video', replacement, admin)
		expect((await stored(apiLesson.id)).linked).toEqual([{ resourceId: sharedVideo }])
		expect((await stored(z.string().parse(separate.id))).linked).toEqual([{ resourceId: sharedVideo }])
		expect(wires.later).toHaveLength(beforeVideoRefresh + 1)
		await Promise.all(wires.later)
		expect(told.at(-1)).toMatchObject({ ids: expect.arrayContaining([apiLesson.id]) })
		await mcp('attach_video', { id: apiLesson.id, videoResourceId: VIDEO }, admin)

		const actions: [string, object][] = [
			['get_post', {}],
			['update_draft', { title: 'Revised article' }],
			['update_post', { fields: { body: 'Edited article' } }],
			['attach_video', { videoResourceId: VIDEO }],
			['set_tags', { tagIds: ['one'], primaryTagId: 'one' }],
			['publish_post', { lastKnownState: 'draft' }],
			['unpublish_post', {}],
			['archive_post', {}],
		]
		for (const [name, args] of actions) {
			const input = {
				id: article.id,
				...args,
				...(name === 'publish_post' && {
					version: (await mcp('get_post', { id: article.id }, admin)).version,
				}),
			}
			expect(await refusal(name, input, other)).toMatchObject({ code: 'NotFound' })
			await mcp(name, input, admin)
		}
		expect((await stored(article.id)).post?.fields).toMatchObject({
			state: 'archived',
			title: 'Revised article',
			body: 'Edited article',
		})
		expect((await stored(article.id)).post?.fields.contentMcpAudit.at(-1)).toMatchObject({
			userId: 'admin',
		})
		const course = Post.parse(
			await mcp('create_post', { ...create, postType: 'course', title: 'A course' }, admin),
		)
		expect(await mcp('get_post', { id: course.id }, admin)).toMatchObject({
			url: 'https://egghead.io/' + course.fields.slug,
		})
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById) VALUES ('section','section','admin')",
		)
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES (?, 'section'), ('section', ?)",
			[course.id, id],
		)
		expect(await mcp('get_post', { id })).toMatchObject({
			courses: [{ id: course.id, title: 'A course', slug: course.fields.slug }],
			tags: [{ id: 'one', name: 'One', primary: true }],
		})
		const outline = (id: string, bearer = token) => mcp('get_course', { id }, bearer)
		const order = [{ id: 'section', lessonIds: [id] }]
		const editOrder = (lastKnown: unknown, order: unknown) => ({ id: course.id, lastKnown, order })
		expect(await refusal('get_course', { id: course.id }, other)).toMatchObject({
			code: 'NotFound',
		})
		expect(await outline(course.id, admin)).toMatchObject({
			id: course.id,
			title: 'A course',
			slug: course.fields.slug,
			access: 'pro',
			state: 'draft',
			order,
			items: [
				{
					id: 'section',
					kind: 'section',
					lessons: [
						{ id, kind: 'lesson', title: create.title, slug, state: 'archived', access: 'free' },
					],
				},
			],
		})
		expect(await refusal('set_course_lessons', editOrder(order, []), admin)).toMatchObject({
			code: 'Conflict',
		})
		expect(await refusal('delete_empty_section', {
			id: course.id, sectionId: 'section', lastKnown: order,
		}, admin)).toMatchObject({ code: 'Conflict', message: expect.stringContaining('Move its lessons first') })
		expect((await outline(course.id, admin)).order).toEqual(order)
		expect(await refusal('set_course_lessons', { id: course.id, order }, admin)).toMatchObject({
			code: 'InvalidInput',
		})
		const another = Post.parse(
			await mcp('create_post', {
				...create,
				postType: 'course',
				idempotencyKey: 'second course',
				title: 'Second course',
			}),
		)
		const lesson = Post.parse(
			await mcp('create_post', {
				...create,
				idempotencyKey: 'added lesson',
				videoResourceId: VIDEO,
			}),
		)
		await mcp('publish_post', { id: lesson.id, version: lesson.version, lastKnownState: 'draft' })
		// Changing the outline does not count as reading a colleague's edit to the text.
		const courseText = await mcp('get_post', { id: another.id })
		const revision = {
			body: 'Revised course text',
			description: 'Revised description',
		}
		const savedText = await mcp('update_post', { id: another.id, fields: revision }, admin)
		const fullText = { ...revision, title: 'Second course', slug: another.fields.slug }
		expect(savedText.fields).toMatchObject(fullText)
		expect(savedText.version).not.toBe(courseText.version)
		const courseOrder = await outline(another.id)
		const savedOrder = await mcp('set_course_lessons', {
			id: another.id,
			lastKnown: courseOrder.order,
			order: [{ id: lesson.id }],
		})
		expect(courseOrder).not.toHaveProperty('version')
		expect(savedOrder).not.toHaveProperty('version')
		const staleCourse = await refusal('publish_post', {
			id: another.id,
			version: courseText.version,
			lastKnownState: 'draft',
		})
		expectTextConflict(staleCourse)
		const revisedCourse = await mcp('get_post', { id: another.id })
		expect(revisedCourse.fields).toMatchObject({ ...fullText, state: 'draft' })
		expect(revisedCourse.version).toBe(savedText.version)
		expect((await mcp('list_posts', { limit: 50 })).posts).toContainEqual(
			expect.objectContaining({
				id: another.id,
				version: revisedCourse.version,
				fields: expect.objectContaining(fullText),
			}),
		)
		await mcp('set_course_lessons', { id: another.id, lastKnown: savedOrder.order, order: [] })
		await mcp('publish_post', { id: another.id, version: revisedCourse.version, lastKnownState: 'draft' })
		const originalLesson = await stored(lesson.id)
		const added = [{ id: lesson.id }, { id }]
		const link = { id: another.id, lastKnown: [], order: added }
		vi.stubEnv('BUILDER_STRUCTURE_PAUSED', 'true')
		try {
			const beforePause = await stored(another.id)
			expect(await refusal('set_course_lessons', link)).toMatchObject({
				code: 'StructurePaused',
			})
			expect((await outline(another.id)).order).toEqual([])
			expect(await stored(another.id)).toEqual(beforePause)
		} finally {
			vi.unstubAllEnvs()
		}
		expect(await refusal('set_course_lessons', link, other)).toMatchObject({ code: 'NotFound' })
		expect(
			await refusal('set_course_lessons', {
				...link,
				order: [{ id }, { id: separate.id }, { id: lesson.id }],
			}),
		).toMatchObject({ code: 'NotFound', id: separate.id })
		expect((await outline(another.id)).order).toEqual([])
		expect(await refusal('set_course_lessons', { ...link, order: [{ id }, { id }] })).toMatchObject(
			{ code: 'Conflict' },
		)
		await Promise.all(wires.later)
		const refreshesBeforeOrder = wires.later.length
		await pool.query(
			"CREATE TRIGGER reject_link BEFORE INSERT ON egghead_ContentResourceResource FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Insert failed'",
		)
		try {
			const before = await stored(another.id)
			expect(await refusal('set_course_lessons', link)).toMatchObject({ code: 'StoreUnavailable' })
			expect(await stored(another.id)).toEqual(before)
			expect((await outline(another.id)).order).toEqual([])
			expect(wires.later).toHaveLength(refreshesBeforeOrder)
		} finally {
			await pool.query('DROP TRIGGER reject_link')
		}
		const races = await Promise.all([
			call('set_course_lessons', link),
			call('set_course_lessons', link),
		])
		const results = await Promise.all(races.map(async (response) => (await response.json()).result))
		expect(results.filter((result) => !result.isError)).toHaveLength(1)
		expect(JSON.parse(results.find((result) => result.isError).content[0].text)).toMatchObject({
			code: 'Conflict',
		})
		expect(wires.later).toHaveLength(refreshesBeforeOrder + 1)
		await Promise.all(wires.later)
		expect(told.at(-1)).toMatchObject({ ids: expect.arrayContaining([another.id, lesson.id, id]) })
		expect((await outline(another.id)).order).toEqual(added)
		expect(inSearch(lesson.id)).toMatchObject({
			slug: lesson.fields.slug,
			belongs_to_resource_slug: another.fields.slug,
		})
		expect(inSearch(another.id)).toBeDefined()
		expect(await stored(lesson.id)).toEqual(originalLesson)
		expect((await stored(another.id)).post?.fields.contentMcpAudit.at(-1)).toMatchObject({
			userId: author.id,
			actorLabel: 'switchb-proof',
		})
		const nested = [{ id: 'section', lessonIds: [id, lesson.id] }]
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES ('section', ?)",
			[VIDEO],
		)
		const withVideo = await stored(course.id)
		expect((await outline(course.id, admin)).order).toEqual(order)
		expect(await refusal('set_course_lessons', editOrder(order, nested), admin)).toMatchObject({
			code: 'UnsupportedCourse',
			id: VIDEO,
		})
		expect(await stored(course.id)).toEqual(withVideo)
		expect((await outline(course.id, admin)).order).toEqual(order)
		await pool.query(
			"DELETE FROM egghead_ContentResourceResource WHERE resourceOfId='section' AND resourceId=?",
			[VIDEO],
		)
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES (?, 'section')",
			[another.id],
		)
		expect(await refusal('set_course_lessons', editOrder(order, nested), admin)).toMatchObject({
			code: 'UnsupportedCourse',
		})
		await pool.query(
			"DELETE FROM egghead_ContentResourceResource WHERE resourceOfId=? AND resourceId='section'",
			[another.id],
		)
		await mcp('set_course_lessons', editOrder(order, nested), admin)
		expect((await outline(course.id, admin)).order).toEqual(nested)
		expect((await mcp('get_post', { id: lesson.id })).courses).toHaveLength(2)
		const moved = [{ id: lesson.id }, { id: 'section', lessonIds: [id] }]
		await pool.query(
			'INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId,deletedAt) VALUES (?,?,NOW())',
			[course.id, lesson.id],
		)
		expect((await outline(course.id, admin)).order).toEqual(nested)
		await mcp('set_course_lessons', editOrder(nested, moved), admin)
		expect((await outline(course.id, admin)).order).toEqual(moved)
		expect(
			await rows(
				"SELECT resourceOfId,deletedAt FROM egghead_ContentResourceResource WHERE resourceId=? AND resourceOfId IN (?, 'section')",
				[lesson.id, course.id],
			),
		).toEqual([{ resourceOfId: course.id, deletedAt: null }])
		expect(await refusal('set_course_lessons', editOrder(nested, order), admin)).toMatchObject({
			code: 'Conflict',
		})
		expect(await mcp('set_course_lessons', editOrder(moved, order), admin)).toMatchObject({
			removedLessonIds: [lesson.id],
			order,
		})
		expect((await mcp('get_post', { id: lesson.id })).courses).toHaveLength(1)
		expect(await stored(lesson.id)).toEqual(originalLesson)
		// The course owner can shift a colleague's lesson without reading or moving it elsewhere.
		const reversed = [...added].reverse()
		await pool.query("UPDATE egghead_ContentResource SET createdById='other' WHERE id=?", [
			lesson.id,
		])
		const linkedOnly = { id: lesson.id, kind: 'lesson' }
		const mixed = await outline(another.id)
		expect(mixed.order).toEqual(added)
		expect(mixed.items).toEqual([linkedOnly, expect.objectContaining({ id, title: create.title })])
		const shifted = await mcp('set_course_lessons', {
			id: another.id,
			lastKnown: mixed.order,
			order: reversed,
		})
		expect(shifted.order).toEqual(reversed)
		expect(shifted.items).toEqual([expect.objectContaining({ id, title: create.title }), linkedOnly])
		expect(await refusal('get_post', { id: lesson.id })).toMatchObject({ code: 'NotFound' })
		expect(
			await refusal('set_course_lessons', { id: another.id, lastKnown: reversed, order: [{ id }] }),
		).toMatchObject({ code: 'NotFound', id: lesson.id })
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById) VALUES ('part','section',?)",
			[author.id],
		)
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId,position) VALUES (?, 'part', 2)",
			[another.id],
		)
		const withSection = [...reversed, { id: 'part', lessonIds: [] }]
		expect(
			await refusal('set_course_lessons', {
				id: another.id,
				lastKnown: withSection,
				order: [{ id }, { id: 'part', lessonIds: [lesson.id] }],
			}),
		).toMatchObject({ code: 'NotFound', id: lesson.id })
		expect((await outline(another.id)).order).toEqual(withSection)
		const removePart = { id: another.id, sectionId: 'part', lastKnown: withSection }
		// Another save puts a lesson in the section just before we take the course lock.
		const occupied = [{ id: lesson.id }, { id: 'part', lessonIds: [id] }]
		wires.beforeLock.mockImplementationOnce(async () => {
			await mcp('set_course_lessons', { id: another.id, lastKnown: withSection, order: occupied })
		})
		expect(await refusal('delete_empty_section', removePart)).toMatchObject({ code: 'Conflict' })
		expect((await outline(another.id)).order).toEqual(occupied)
		await mcp('set_course_lessons', { id: another.id, lastKnown: occupied, order: withSection })
		const beforeSectionRemoval = await stored(another.id)
		expect(await refusal('delete_empty_section', removePart, other)).toMatchObject({ code: 'NotFound' })
		expect(await refusal('delete_empty_section', { ...removePart, sectionId: id })).toMatchObject({
			code: 'NotFound',
		})
		expect(await refusal('delete_empty_section', { ...removePart, lastKnown: reversed })).toMatchObject({
			code: 'Conflict',
		})
		vi.stubEnv('BUILDER_STRUCTURE_PAUSED', 'true')
		try {
			expect(await refusal('delete_empty_section', removePart)).toMatchObject({ code: 'StructurePaused' })
		} finally {
			vi.unstubAllEnvs()
		}
		await pool.query("UPDATE egghead_ContentResource SET createdById='other' WHERE id='part'")
		expect(await refusal('delete_empty_section', removePart)).toMatchObject({ code: 'NotFound' })
		await pool.query("UPDATE egghead_ContentResource SET createdById=? WHERE id='part'", [author.id])
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES (?, 'part')",
			[course.id],
		)
		expect(await refusal('delete_empty_section', removePart, admin)).toMatchObject({
			code: 'UnsupportedCourse',
		})
		await pool.query(
			"DELETE FROM egghead_ContentResourceResource WHERE resourceOfId=? AND resourceId='part'",
			[course.id],
		)
		// A link hidden from the outline can still count towards access on the site.
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId,deletedAt) VALUES ('part',?,NOW())",
			[id],
		)
		expect((await outline(another.id)).order).toEqual(withSection)
		expect(await refusal('delete_empty_section', removePart)).toMatchObject({
			code: 'Conflict', message: 'This section has hidden links. Ask Support to check them.',
		})
		await pool.query(
			"DELETE FROM egghead_ContentResourceResource WHERE resourceOfId='part' AND resourceId=?",
			[id],
		)
		expect(await stored(another.id)).toEqual(beforeSectionRemoval)
		expect((await stored('part')).post?.deletedAt).toBeNull()
		const refreshesBeforeRemoval = wires.later.length
		// Fail the course audit after the section update. Both writes must roll back.
		const beforePart = await stored('part')
		await pool.query(
			"CREATE TRIGGER reject_audit BEFORE UPDATE ON egghead_ContentResource FOR EACH ROW BEGIN IF OLD.id <> 'part' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Audit failed'; END IF; END",
		)
		try {
			expect(await refusal('delete_empty_section', removePart)).toMatchObject({ code: 'StoreUnavailable' })
			expect(await stored('part')).toEqual(beforePart)
			expect(await stored(another.id)).toEqual(beforeSectionRemoval)
			expect((await outline(another.id)).order).toEqual(withSection)
			expect(wires.later).toHaveLength(refreshesBeforeRemoval)
		} finally {
			await pool.query('DROP TRIGGER reject_audit')
		}
		expect(await mcp('delete_empty_section', removePart)).toMatchObject({
			id: another.id, order: reversed, removedLessonIds: [],
		})
		expect(wires.later).toHaveLength(refreshesBeforeRemoval + 1)
		await Promise.all(wires.later)
		expect(told.at(-1)).toMatchObject({ ids: expect.arrayContaining([another.id]) })
		const deletedSection = (await stored('part')).post
		expect(deletedSection?.deletedAt).toBeTruthy()
		expect(deletedSection?.fields.state).toBe('deleted')
		expect(deletedSection?.fields.contentMcpAudit.at(-1)).toMatchObject({ userId: author.id })
		const afterSectionRemoval = await stored(another.id)
		expect(afterSectionRemoval.linked).toEqual(beforeSectionRemoval.linked)
		expect(afterSectionRemoval.versions).toEqual(beforeSectionRemoval.versions)
		expect(afterSectionRemoval.post?.fields.contentMcpAudit).toEqual([
			...beforeSectionRemoval.post?.fields.contentMcpAudit,
			expect.objectContaining({ userId: author.id, actorLabel: 'switchb-proof' }),
		])
		expect((await outline(another.id)).order).toEqual(reversed)
		expect(await refusal('delete_empty_section', removePart)).toMatchObject({ code: 'Conflict' })
		await pool.query('UPDATE egghead_ContentResource SET createdById=? WHERE id=?', [
			author.id,
			lesson.id,
		])
		expect((await outline(another.id)).order).toEqual(reversed)
		// Two search updates fail. The last lesson must still get its new address.
		wires.searchFailures.add(another.id)
		wires.searchFailures.add(id)
		leaveInSearch(id)
		const partial = await refusal('set_course_lessons', {
			id: another.id,
			lastKnown: reversed,
			order: [],
		})
		wires.searchFailures.clear()
		expect((await outline(another.id)).order).toEqual([])
		expect(inSearch(lesson.id)).toMatchObject({
			slug: lesson.fields.slug,
			belongs_to_resource_slug: '',
		})
		expect(partial).toMatchObject({
			code: 'SavedIncomplete',
			id: another.id,
			failedIds: [id, another.id],
			message: expect.stringContaining('update_post'),
		})
		expect(inSearch(id)).toBeDefined()
		for (const failed of partial.failedIds) await mcp('update_post', { id: failed })
		expect(inSearch(id)).toBeUndefined()
		expect(await stored(lesson.id)).toEqual(originalLesson)
		// All of them fail, so the reply has everything in the order it was tried: what
		// left the course, what came, then the course and the one that stayed.
		const newcomer = await mcp('create_post', { ...create, idempotencyKey: 'comes later' })
		const filled = [{ id: lesson.id }, { id }]
		await mcp('set_course_lessons', { id: another.id, lastKnown: [], order: filled })
		const swapped = [{ id: lesson.id }, { id: newcomer.id }]
		wires.searchOffline = true
		const swap = await refusal('set_course_lessons', {
			id: another.id,
			lastKnown: filled,
			order: swapped,
		})
		wires.searchOffline = false
		expect(swap).toMatchObject({
			code: 'SavedIncomplete',
			failedIds: [id, newcomer.id, another.id, lesson.id],
		})
		for (const failed of swap.failedIds) await mcp('update_post', { id: failed })
		await mcp('set_course_lessons', { id: another.id, lastKnown: swapped, order: [] })
		expect((await program('DELETE', '/api/posts?id=' + newcomer.id)).status).toBe(200)
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('private-lesson','lesson','other',JSON_OBJECT('title','Private title','state','published'))",
		)
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES (?, 'private-lesson')",
			[another.id],
		)
		const privateOrder = await outline(another.id)
		expect(privateOrder.items).toEqual([{ id: 'private-lesson', kind: 'lesson' }])
		const refusedShift = await refusal('set_course_lessons', {
			id: another.id,
			lastKnown: privateOrder.order,
			order: [{ id: lesson.id }, { id: 'private-lesson' }],
		})
		expect(refusedShift).toMatchObject({ code: 'NotFound', id: 'private-lesson' })
		expect(JSON.stringify(refusedShift)).not.toMatch(/imported|private title|access|before|after/i)
		expect((await outline(another.id)).order).toEqual(privateOrder.order)
		await pool.query(
			"DELETE FROM egghead_ContentResourceResource WHERE resourceOfId=? AND resourceId='private-lesson'",
			[another.id],
		)
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('imported','course',?,JSON_OBJECT('slug','imported','title','Imported')), ('unmarked','post',?,JSON_OBJECT('postType','lesson','slug','unmarked','title','Unmarked','state','published'))",
			[author.id, author.id],
		)
		expect(await refusal('get_course', { id: 'imported' })).toMatchObject({
			code: 'UnsupportedCourse',
		})
		expect(
			await refusal('set_course_lessons', { id: 'imported', lastKnown: [], order: [] }),
		).toMatchObject({ code: 'UnsupportedCourse' })
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('older-lesson','lesson',?,JSON_OBJECT('slug','older-lesson','title','Imported lesson','state','published'))",
			[author.id],
		)
		const adding = { ...link, order: [{ id: 'unmarked' }] }
		const unchangedCourse = await stored(another.id)
		const unchangedLesson = await stored('unmarked')
		const unchangedImported = await stored('older-lesson')
		const previousRefreshes = wires.later.length
		const accessRefusal = await refusal('set_course_lessons', {
			...adding,
			order: [...adding.order, { id: 'older-lesson' }],
		})
		expect(accessRefusal).toMatchObject({
			code: 'LessonAccessChange',
			changes: expect.arrayContaining([
				{
					id: 'unmarked',
					before: 'free',
					after: 'pro',
					next: expect.stringMatching(/update_post.*order/i),
				},
				{
					id: 'older-lesson',
					before: 'free',
					after: 'pro',
					next: expect.stringMatching(/imported/i),
				},
			]),
		})
		expect(accessRefusal.changes).toHaveLength(2)
		expect(
			accessRefusal.changes.find((item: { id: string }) => item.id === 'older-lesson').next,
		).not.toContain('update_post')
		expect(await stored(another.id)).toEqual(unchangedCourse)
		expect(await refusal('set_course_lessons', adding)).toMatchObject({
			code: 'LessonAccessChange',
			changes: [{ id: 'unmarked', before: 'free', after: 'pro' }],
		})
		expect((await outline(another.id)).order).toEqual([])
		expect(await stored(another.id)).toEqual(unchangedCourse)
		expect(await stored('unmarked')).toEqual(unchangedLesson)
		expect(await stored('older-lesson')).toEqual(unchangedImported)
		expect(wires.later).toHaveLength(previousRefreshes)
		await mcp('update_post', { id: 'unmarked', fields: { access: 'free' } })
		const marked = await stored('unmarked')
		expect(await mcp('set_course_lessons', adding)).toMatchObject({
			items: [{ id: 'unmarked', access: 'free' }],
		})
		expect(await stored('unmarked')).toEqual(marked)
		await mcp('set_course_lessons', { id: another.id, lastKnown: adding.order, order: [] })
		await mcp('unpublish_post', { id: 'unmarked' })

		// A link from before access was chosen can also matter when a lesson leaves.
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('leaving','post',?,JSON_OBJECT('postType','lesson','slug','leaving','title','Leaving','state','published'))",
			[author.id],
		)
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES (?, 'leaving')",
			[another.id],
		)
		// The course controls an unmarked lesson, including through a section.
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('parts','section',?,JSON_OBJECT('state','published'))",
			[author.id],
		)
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES (?, 'parts'), ('parts','older-lesson'), ('parts','private-lesson'), (?, 'unmarked')",
			[another.id, another.id],
		)
		const close = { id: another.id }
		const open = { ...close, version: revisedCourse.version, lastKnownState: 'draft' }
		const privateChange = "Lesson private-lesson: you can't read it. Tell its owner that this course changed."
		const newlyFree = ['Lesson leaving: pro to free', 'Lesson older-lesson: pro to free', privateChange]
		const restricted = ['Lesson leaving: free to pro', 'Lesson older-lesson: free to pro', privateChange]
		await pool.query("UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.state','draft') WHERE id IN ('older-lesson','private-lesson')")
		const hiddenCourse = await mcp('update_post', { ...close, fields: { visibility: 'private' } })
		expect(hiddenCourse.fields).toMatchObject({ state: 'published', visibility: 'private' })
		expect(hiddenCourse.warnings).toEqual(expect.arrayContaining([
			'Lesson leaving: pro to free', 'Lesson older-lesson (draft): pro to free', privateChange,
		]))
		await pool.query("UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.state','published') WHERE id IN ('older-lesson','private-lesson')")
		expect(hiddenCourse.warnings).toHaveLength(3)
		expect((await mcp('get_post', { id: 'leaving' })).fields).toMatchObject({ access: 'free' })
		const visibleCourse = await program('PUT', '/api/posts', { ...close, fields: { visibility: 'public' } })
		expect((await visibleCourse.json()).warnings).toEqual(expect.arrayContaining(restricted))
		expect((await mcp('get_post', { id: 'leaving' })).fields).toMatchObject({ access: 'pro' })
		const unpublished = await mcp('unpublish_post', close)
		expect(unpublished.warnings).toEqual(expect.arrayContaining(newlyFree))
		expect(unpublished.warnings).toHaveLength(3)
		expect((await mcp('get_post', { id: 'leaving' })).fields).toMatchObject({ access: 'free' })
		const republished = await mcp('publish_post', open)
		expect(republished.warnings).toEqual(expect.arrayContaining(restricted))
		expect((await mcp('get_post', { id: 'leaving' })).fields).toMatchObject({ access: 'pro' })
		const again = await mcp('publish_post', { ...open, lastKnownState: 'published' })
		expect(JSON.stringify(again.warnings)).not.toMatch(/leaving|older-lesson|private-lesson/)
		const deviceUnpublish = await program('PUT', '/api/posts?action=unpublish', close)
		expect((await deviceUnpublish.json()).warnings).toEqual(expect.arrayContaining(newlyFree))
		const devicePublish = await program('PUT', '/api/posts?action=publish', open)
		expect((await devicePublish.json()).warnings).toEqual(expect.arrayContaining(restricted))
		const archivedCourse = await mcp('archive_post', close)
		expect(archivedCourse.warnings).toEqual(expect.arrayContaining(newlyFree))
		wires.searchFailures.add(another.id)
		const unfinished = await refusal('publish_post', { ...open, lastKnownState: 'archived' })
		wires.searchFailures.delete(another.id)
		expect(unfinished).toMatchObject({ code: 'SavedIncomplete', warnings: expect.arrayContaining(restricted) })
		expect(await mcp('get_post', close)).toMatchObject({ fields: { state: 'published' } })
		await pool.query(
			"DELETE FROM egghead_ContentResourceResource WHERE resourceOfId='parts' OR (resourceOfId=? AND resourceId IN ('parts','unmarked'))",
			[another.id],
		)
		const removing = { id: another.id, lastKnown: [{ id: 'leaving' }], order: [] }
		const beforeRemoval = await stored(another.id)
		const beforeLeaving = await stored('leaving')
		expect(await refusal('set_course_lessons', removing)).toMatchObject({
			code: 'LessonAccessChange',
			changes: [{ id: 'leaving', before: 'pro', after: 'free' }],
		})
		expect(await stored(another.id)).toEqual(beforeRemoval)
		expect(await stored('leaving')).toEqual(beforeLeaving)
		await mcp('update_post', { id: 'leaving', fields: { access: 'pro' } })
		expect(await mcp('set_course_lessons', removing)).toMatchObject({
			removedLessonIds: ['leaving'],
		})
		expect(await mcp('get_post', { id: 'leaving' })).toMatchObject({ fields: { access: 'pro' } })
		await mcp('unpublish_post', { id: 'leaving' })
		await mcp('unpublish_post', { id: another.id })
		await mcp('unpublish_post', { id: lesson.id })
		const deleteCourse = Post.parse(await mcp('create_post', {
			...create, postType: 'course', title: 'Temporary course', idempotencyKey: 'temporary course',
		}))
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES (?, 'older-lesson')",
			[deleteCourse.id],
		)
		await mcp('publish_post', { id: deleteCourse.id, version: deleteCourse.version, lastKnownState: 'draft' })
		const courseDeleted = await program('DELETE', '/api/posts?id=' + deleteCourse.id)
		expect(await courseDeleted.json()).toMatchObject({ warnings: ['Lesson older-lesson: pro to free'] })
		const repeatedDelete = await program('DELETE', '/api/posts?id=' + deleteCourse.id)
		expect(await repeatedDelete.json()).toMatchObject({ warnings: [] })

		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.postType','unsupported-format') WHERE id=?",
			[id],
		)
		const unsupported = await refusal('update_post', { id, fields: { title: 'New title' } })
		expect(unsupported).toMatchObject({ code: 'UnsupportedPost', fields: ['fields.postType'] })
		expect(JSON.stringify(unsupported)).not.toContain('unsupported-format')
		expect(await refusal('get_post', { id }, other)).toMatchObject({ code: 'NotFound' })
		const unsupportedRead = await program('GET', '/api/posts?id=' + id)
		expect(unsupportedRead.status).toBe(422)
		expect(await unsupportedRead.json()).toMatchObject({
			code: 'unsupported_post',
			fields: ['fields.postType'],
		})
		await Promise.all(wires.later)

		wires.contentOffline = true
		try {
			for (const [name, args] of [
				['list_tags', {}],
				['get_course', { id: another.id }],
				['get_post', { id: article.id }],
			] as const) {
				const failedRead = await refusal(name, args)
				expect(failedRead.code).toBe('StoreUnavailable')
				expect(failedRead.message).toMatch(/read/i)
				expect(failedRead.message).not.toMatch(/sav|update_post/i)
			}
			const failedGet = await program('GET', '/api/posts?id=' + article.id)
			expect(failedGet.status).toBe(503)
			expect((await failedGet.json()).error).not.toMatch(/sav|update_post/i)
		} finally {
			wires.contentOffline = false
		}

		// A read after a committed insert may fail. The caller still gets the id.
		await Promise.all(wires.later)
		wires.afterCommit.mockImplementationOnce(() => {
			wires.beforeRead.mockImplementationOnce(() => {
				throw new Error('Read interrupted')
			})
		})
		const late = await refusal('create_post', { ...create, idempotencyKey: 'read after commit' })
		expect(late).toMatchObject({
			code: 'SavedIncomplete',
			id: expect.any(String),
			currentState: 'draft',
			message: expect.stringContaining('update_post'),
		})
		expect(await mcp('get_post', { id: late.id })).toMatchObject({
			fields: { title: create.title },
		})

		const taggingLater = await mcp('create_post', { ...create, idempotencyKey: 'tag later' })
		wires.beforeLock.mockImplementationOnce(async () => {
			await pool.query(
				"UPDATE egghead_ContentResource SET deletedAt=NOW(), fields=JSON_SET(fields,'$.state','deleted') WHERE id=?",
				[taggingLater.id],
			)
		})
		expect(
			await refusal('set_tags', { id: taggingLater.id, tagIds: ['one'], primaryTagId: 'one' }),
		).toMatchObject({ code: 'Conflict', currentState: 'deleted' })
		expect(
			await rows('SELECT tagId FROM egghead_ContentResourceTag WHERE contentResourceId=?', [
				taggingLater.id,
			]),
		).toEqual([])

		// The reply to an edit must still describe the edit if someone deletes it.
		const gone = Post.parse(
			await mcp('create_post', { ...create, idempotencyKey: 'deleted after save' }),
		)
		wires.afterCommit.mockImplementationOnce(async () => {
			await pool.query(
				"UPDATE egghead_ContentResource SET deletedAt=NOW(), fields=JSON_SET(fields,'$.state','deleted') WHERE id=?",
				[gone.id],
			)
		})
		const goneReply = await refusal('update_post', {
			id: gone.id,
			fields: { title: 'Saved first' },
		})
		expect(goneReply).toMatchObject({
			code: 'SavedIncomplete',
			currentState: 'deleted',
			message: expect.stringMatching(/nothing to do/i),
		})
		expect(goneReply.message).not.toContain('DELETE')
		expect((await stored(gone.id)).post?.fields.title).toBe('Saved first')

		wires.afterCommit.mockImplementationOnce(() => {
			wires.beforeRead.mockImplementationOnce(() => {
				throw new Error('Read interrupted')
			})
			wires.beforeRead.mockImplementationOnce(() => {
				throw new Error('Read interrupted')
			})
		})
		const unknown = await refusal('create_post', { ...create, idempotencyKey: 'unknown state' })
		expect(unknown.code).toBe('SavedIncomplete')
		expect(unknown).not.toHaveProperty('currentState')
		wires.beforeRead.mockReset()
		const lostReply = () => {
			throw new Error('Commit interrupted')
		}
		const createdRows = (title: string) =>
			rows("SELECT id FROM egghead_ContentResource WHERE type='post' AND fields->>'$.title'=?", [
				title,
			])
		for (const name of ['create_draft', 'create_post']) {
			const input = { ...articleInput, title: 'Retry ' + name, idempotencyKey: 'retry ' + name }
			wires.afterCommit.mockImplementationOnce(lostReply)
			const uncertain = await refusal(name, input)
			expect(uncertain).toMatchObject({
				code: 'StoreUnavailable',
				message: expect.stringMatching(/repeat .*same .*idempotencyKey/i),
			})
			const committed = await createdRows(input.title)
			const recovered = await mcp(name, input)
			expect(committed).toEqual([{ id: recovered.id }])
			expect(await createdRows(input.title)).toEqual(committed)
		}
		const deviceInput = { ...create, title: 'Retry device creation', idempotencyKey: 'retry device' }
		wires.afterCommit.mockImplementationOnce(lostReply)
		const uncertain = await program('POST', '/api/posts', deviceInput)
		expect(uncertain.status).toBe(503)
		expect(await uncertain.json()).toMatchObject({
			code: 'StoreUnavailable',
			error: expect.stringMatching(/repeat .*same .*idempotencyKey/i),
		})
		const committed = await createdRows(deviceInput.title)
		const retry = await (await program('POST', '/api/posts', deviceInput)).json()
		expect(retry.created).toBe(false)
		expect(committed).toEqual([{ id: retry.id }])
		expect(await createdRows(deviceInput.title)).toEqual(committed)
		wires.afterCommit.mockImplementationOnce(lostReply)
		const interrupted = await refusal('update_post', {
			id: retry.id,
			fields: { body: 'Changed after creation' },
		})
		expect(interrupted).toMatchObject({
			code: 'StoreUnavailable',
			message: expect.stringMatching(/read the post first.*if .*update_post with only the id/i),
		})
		wires.afterCommit.mockImplementationOnce(lostReply)
		const unclearOrder = await refusal('set_course_lessons', {
			id: another.id,
			lastKnown: [],
			order: [],
		})
		expect(unclearOrder.message).toMatch(/get_course.*update_post/i)
		wires.beforeLock.mockImplementationOnce(async () => {
			throw new Error('Connection interrupted')
		})
		const stillThere = await program('DELETE', '/api/posts?id=' + retry.id)
		expect(stillThere.status).toBe(503)
		expect((await stillThere.json()).error).toMatch(/read .*again.*decide/i)
		expect((await stored(retry.id)).post?.deletedAt).toBeNull()
		wires.afterCommit.mockImplementationOnce(lostReply)
		const unclearDelete = await program('DELETE', '/api/posts?id=' + retry.id)
		expect(unclearDelete.status).toBe(503)
		const deletion = await unclearDelete.json()
		expect(deletion.error).toMatch(/retry DELETE.*still deleted/i)
		expect(deletion.error).not.toContain('update_post')

		// A transfer after authorization must be checked against the locked row.
		const transfer = async () => {
			await pool.query("UPDATE egghead_ContentResource SET createdById='other' WHERE id=?", [
				late.id,
			])
		}
		wires.beforeLock.mockImplementationOnce(transfer)
		expect(
			await refusal('update_post', { id: late.id, fields: { title: 'New title' } }),
		).toMatchObject({ code: 'Conflict' })
		expect((await stored(late.id)).post?.fields.title).toBe(create.title)
		await pool.query('UPDATE egghead_ContentResource SET createdById=? WHERE id=?', [
			author.id,
			late.id,
		])
		wires.beforeLock.mockImplementationOnce(transfer)
		expect((await program('DELETE', '/api/posts?id=' + late.id)).status).toBe(409)
		expect((await stored(late.id)).post?.deletedAt).toBeNull()

		// A retried deletion finishes search cleanup without another change to the post.
		leaveInSearch(apiLesson.id)
		wires.searchOffline = true
		const remove = () => program('DELETE', '/api/posts?id=' + apiLesson.id)
		const deleted = await remove()
		expect(deleted.status).toBe(500)
		expect(await deleted.json()).toMatchObject({
			code: 'post_saved_update_incomplete',
			id: apiLesson.id,
			currentState: 'deleted',
			error: expect.stringContaining('DELETE'),
		})
		expect(inSearch(apiLesson.id)).toBeDefined()
		wires.searchOffline = false
		const beforeRetry = await stored(apiLesson.id)
		expect((await remove()).status).toBe(200)
		expect(inSearch(apiLesson.id)).toBeUndefined()
		expect(await stored(apiLesson.id)).toEqual(beforeRetry)
		expect(
			await refusal('create_post', { ...create, idempotencyKey: 'device lesson' }),
		).toMatchObject({
			code: 'Conflict',
			message: expect.stringMatching(/use a new key/i),
		})
		const retired = (await stored(apiLesson.id)).post
		expect(retired?.fields.state).toBe('deleted')
		expect(retired?.fields.contentMcpAudit).toEqual(beforeRetry.post?.fields.contentMcpAudit)
		wires.beforeLock.mockImplementationOnce(async () => {
			await pool.query("UPDATE egghead_ContentResource SET createdById='other' WHERE id=?", [
				apiLesson.id,
			])
		})
		expect((await remove()).status).toBe(409)
		await pool.query('UPDATE egghead_ContentResource SET createdById=? WHERE id=?', [
			author.id,
			apiLesson.id,
		])
		wires.beforeLock.mockImplementationOnce(async () => {
			await pool.query(
				"UPDATE egghead_ContentResource SET deletedAt=NULL, fields=JSON_SET(fields,'$.state','draft') WHERE id=?",
				[apiLesson.id],
			)
		})
		expect((await remove()).status).toBe(409)
		expect((await stored(apiLesson.id)).post?.deletedAt).toBeNull()

		await Promise.all(wires.later)
		for (const method of ['POST', 'PUT', 'DELETE']) {
			const invalid = await program(method, '/api/posts', {})
			expect(invalid.status).toBe(400)
			expect(invalid.headers.get('Access-Control-Allow-Headers')).toContain('X-Actor-Label')
		}
		// An administrator publishes a lesson for its author.
		const videoResourceId = 'guest-video'
		await pool.query("UPDATE egghead_User SET name='Second teacher' WHERE id='other'")
		await pool.query("UPDATE egghead_User SET name='Program editor' WHERE id='admin'")
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES (?,'videoResource','admin',?)",
			[videoResourceId, JSON.stringify({ state: 'ready', muxAssetId: 'asset', muxPlaybackId: 'ready' })],
		)
		const guest = Post.parse(await mcp('create_post', {
			title: 'A guest lesson',
			postType: 'lesson',
			idempotencyKey: 'guest',
			videoResourceId,
		}, admin))
		const assignment = { id: guest.id, userId: author.id }
		const beforeAssignment = await stored(guest.id)
		expect(await refusal('set_author', assignment)).toMatchObject({ code: 'Unauthorized' })
		expect(await refusal('set_author', { ...assignment, userId: 'unknown' }, admin)).toMatchObject({
			code: 'AuthorUnavailable', id: 'unknown',
		})
		expect(await stored(guest.id)).toEqual(beforeAssignment)
		await pool.query(
			"INSERT INTO egghead_ContributionType (id,slug,name) VALUES ('teaches','instructor','Instructor'), ('edits','editor','Editor')",
		)
		await pool.query(
			"INSERT INTO egghead_ContentContribution (id,userId,contentId,contributionTypeId) VALUES ('coauthor','other',?,'edits')",
			[guest.id],
		)
		for (const role of ['edits', 'teaches']) {
			await pool.query("UPDATE egghead_ContentContribution SET contributionTypeId=? WHERE id='coauthor'", [role])
			const original = await stored(guest.id)
			expect(await refusal('set_author', assignment, admin)).toMatchObject({ code: 'UnsupportedCredits' })
			expect(await stored(guest.id)).toEqual(original)
		}
		await pool.query("UPDATE egghead_ContentContribution SET contributionTypeId='writes' WHERE id='coauthor'")
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.instructor',JSON_OBJECT('name','Explicit teacher')) WHERE id=?",
			[guest.id],
		)
		expect(await refusal('set_author', assignment, admin)).toMatchObject({ code: 'UnsupportedCredits' })
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_REMOVE(fields,'$.instructor') WHERE id=?",
			[guest.id],
		)
		await pool.query(
			"INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('talk','post','admin',JSON_OBJECT('postType','talk','title','Talk','slug','talk'))",
		)
		for (const id of ['talk', 'imported', 'older-lesson']) {
			expect(await refusal('set_author', { ...assignment, id }, admin)).toMatchObject({ code: 'UnsupportedPost' })
		}
		const assigned = await mcp('set_author', assignment, admin)
		expect(assigned).toMatchObject({ createdById: author.id, version: guest.version })
		expect(await refusal('set_author', { id: guest.id, userId: 'other' })).toMatchObject({ code: 'Unauthorized' })
		const handedOver = await stored(guest.id)
		expect(handedOver.credited).toEqual(expect.arrayContaining([
			{ userId: author.id, contributionTypeId: 'writes' },
			{ userId: 'other', contributionTypeId: 'writes' },
		]))
		expect(handedOver.credited).toHaveLength(2)
		expect(handedOver.post?.fields.contentMcpAudit.at(-1)).toMatchObject({
			userId: 'admin', tokenId: expect.any(String), actorLabel: 'switchb-proof',
		})
		await mcp('publish_post', { id: guest.id, lastKnownState: 'draft', version: guest.version }, admin)
		expect(inSearch(guest.id)).toMatchObject({ instructor_name: author.name })
		const series = Post.parse(await mcp('create_post', {
			title: 'A guest course', postType: 'course', idempotencyKey: 'series',
		}, admin))
		await mcp('publish_post', { id: series.id, lastKnownState: 'draft', version: series.version }, admin)
		await pool.query("UPDATE egghead_ContentContribution SET contributionTypeId='teaches' WHERE contentId=?", [series.id])
		await mcp('set_author', { ...assignment, id: series.id }, admin)
		expect((await stored(series.id)).credited).toEqual([{ userId: author.id, contributionTypeId: 'teaches' }])
		expect(inSearch(series.id)).toMatchObject({ instructor_name: author.name })
		expect(await mcp('get_post', { id: guest.id })).toMatchObject({
			createdById: author.id, fields: { state: 'published' },
		})
		const video = { videoResourceId }
		const rawId = 'raw-transcript-' + videoResourceId
		const timed = (text: string) => {
			const word = { word: text, punctuated_word: text, start: 0, end: 1, confidence: 1 }
			return {
				channels: [{ alternatives: [{ transcript: text, words: [word] }] }],
				utterances: [{ id: 'line', channel: 0, transcript: text, words: [word], start: 0, end: 1, confidence: 1 }],
			}
		}
		// A second transcription must replace the words used for the next correction.
		const { POST: callback } = await import('@/app/api/coursebuilder/[...nextCourseBuilder]/route')
		const { signTranscriptionCallback } = await import('@/coursebuilder/transcription-callback-signature')
		const exp = Math.floor(Date.now() / 1000) + 3600
		const sig = signTranscriptionCallback('synthetic-auth-secret', videoResourceId, exp)
		const receive = (text: string) => callback(new NextRequest(
			BUILDER + '/api/coursebuilder/webhook/deepgram?' + new URLSearchParams({
				videoResourceId, exp: String(exp), sig,
			}),
			{
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ results: timed(text) }),
			},
		))
		const media = async () => [await stored(videoResourceId), await stored(rawId), await stored(guest.id)]
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.duration',3) WHERE id=?",
			[videoResourceId],
		)
		const expectFailedDelivery = async (text: string, reason: string) => {
			const before = await media()
			const sends = wires.job.mock.calls.length
			const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
			try {
				const failure = await receive(text)
				expect(failure.status).toBe(500)
				expect(await failure.text()).toBe('')
				expect(await media()).toEqual(before)
				expect(wires.job.mock.calls).toHaveLength(sends)
				const event = 'transcription.callback.failed'
				const reports = log.mock.calls.filter(([line]) => typeof line === 'string' && line.includes(event))
				expect(reports).toEqual([[JSON.stringify({ event, reason })]])
			} finally {
				log.mockRestore()
			}
		}
		const setDeleted = async (resourceId: string, deletedAt: Date | null) =>
			pool.query('UPDATE egghead_ContentResource SET deletedAt=? WHERE id=?', [deletedAt, resourceId])
		await setDeleted(videoResourceId, new Date())
		await expectFailedDelivery('Deleted video', 'video_unavailable')
		await setDeleted(videoResourceId, null)

		// Abort the last write. Even a new words row and link must roll back.
		const interrupt = async (text: string) => {
			await pool.query(
				"CREATE TRIGGER interrupt_callback BEFORE UPDATE ON egghead_ContentResource FOR EACH ROW BEGIN IF NEW.id='guest-video' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Write interrupted'; END IF; END",
			)
			try {
				await expectFailedDelivery(text, 'save_failed')
			} finally {
				await pool.query('DROP TRIGGER interrupt_callback')
			}
		}
		await interrupt('Before')
		expect((await receive('Before')).status).toBe(200)
		expect((await stored(videoResourceId)).linked).toEqual([{ resourceId: rawId }])
		expect((await stored(rawId)).post).toMatchObject({
			createdById: 'admin', fields: { deepgramResults: timed('Before') },
		})
		await setDeleted(rawId, new Date())
		await expectFailedDelivery('Deleted words', 'transcript_unavailable')
		await setDeleted(rawId, null)

		// Read outside the writer's transaction at each send. Neither ready
		// event should reach a worker while it can still see the old words.
		const atSend: Awaited<ReturnType<typeof media>>[] = []
		const ready = async () => {
			atSend.push(await media())
			return { ids: [] }
		}
		const sentBefore = wires.job.mock.calls.length
		wires.job.mockImplementationOnce(ready).mockImplementationOnce(ready)
		expect((await receive('Replacement')).status).toBe(200)
		expect(wires.job.mock.calls).toHaveLength(sentBefore + 2)
		expect(atSend).toHaveLength(2)
		for (const [video, raw] of atSend) {
			expect(raw?.post?.fields.deepgramResults).toEqual(timed('Replacement'))
			for (const field of ['transcript', 'srt', 'wordLevelSrt'])
				expect(video?.post?.fields[field]).toContain('Replacement')
		}
		const transcriptRead = await mcp('get_transcript', video)
		expect(transcriptRead).toEqual({
			...video, version: expect.any(String), transcript: expect.stringContaining('Replacement'),
		})
		const originalWords = timed('Replacement')
		const withTimes = await mcp('get_transcript', { ...video, timestamps: true }, admin)
		expect(withTimes).toEqual({ ...transcriptRead, deepgramResults: originalWords })
		const afterCallback = await media()
		expect(afterCallback[0]?.post?.fields).toMatchObject({ muxPlaybackId: 'ready', duration: 3 })
		// A duplicate must still send both events, even with updates forbidden.
		await pool.query(
			"CREATE TRIGGER reject_duplicate BEFORE UPDATE ON egghead_ContentResource FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Duplicate update'",
		)
		try {
			expect((await receive('Replacement')).status).toBe(200)
			expect(await media()).toEqual(afterCallback)
			expect(wires.job.mock.calls).toHaveLength(sentBefore + 4)
		} finally {
			await pool.query('DROP TRIGGER reject_duplicate')
		}
		await interrupt('Interrupted')
		const punctuation = JSON.parse(JSON.stringify(withTimes.deepgramResults).replaceAll('Replacement', 'Replacement!'))
		const correctionFromRead = await mcp('set_transcript', {
			...video, version: withTimes.version, deepgramResults: punctuation,
		})
		expect(correctionFromRead.transcript).toContain('Replacement!')
		expect((await stored(rawId)).post?.fields.deepgramResults).toEqual(punctuation)
		const { srtFromTranscriptResult: captions } = await import('@coursebuilder/core/providers/deepgram')
		vi.mocked(captions).mockClear()
		const fix = { ...video, version: correctionFromRead.version, deepgramResults: timed('After') }
		const initialMedia = await media()
		const jobCount = wires.job.mock.calls.length
		for (const [name, input] of [
			['get_transcript', video], ['set_transcript', fix], ['redo_transcript', video],
		] as const) expect(await refusal(name, input, other)).toMatchObject({ code: 'Unauthorized' })
		expect(await refusal('set_transcript', { ...video, deepgramResults: originalWords })).toMatchObject({
			code: 'InvalidInput',
		})
		const backwards = timed('Bad')
		backwards.channels[0]!.alternatives[0]!.words[0]!.start = 2
		const tooLong = timed('Long')
		tooLong.utterances[0]!.end = 30
		const noCaption = timed('Missing')
		noCaption.channels[0]!.alternatives[0]!.words[0]!.punctuated_word = ' '
		for (const deepgramResults of [{}, timed(''), { channels: [], utterances: [] }, backwards, tooLong, noCaption]) {
			expect(await refusal('set_transcript', { ...fix, deepgramResults })).toMatchObject({
				code: 'InvalidTranscript',
			})
		}
		expect(captions).not.toHaveBeenCalled()
		expect(await media()).toEqual(initialMedia)
		expect(wires.job.mock.calls).toHaveLength(jobCount)
		// Both caption formats and the editable words change together or not at all.
		await pool.query(
			"CREATE TRIGGER reject_captions BEFORE UPDATE ON egghead_ContentResource FOR EACH ROW BEGIN IF NEW.id='guest-video' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Caption write interrupted'; END IF; END",
		)
		try {
			expect(await refusal('set_transcript', fix)).toMatchObject({ code: 'StoreUnavailable' })
		} finally {
			await pool.query('DROP TRIGGER reject_captions')
		}
		expect(await media()).toEqual(initialMedia)
		expect(wires.job.mock.calls).toHaveLength(jobCount)
		const corrected = await mcp('set_transcript', fix)
		expect(corrected.transcript).toContain('After')
		expect(corrected.version).not.toBe(transcriptRead.version)
		const savedMedia = await media()
		expect(savedMedia[0]?.post?.fields).toMatchObject({
			srt: expect.stringContaining('After'), wordLevelSrt: expect.stringContaining('After'),
		})
		expect(savedMedia[0]?.post?.fields).not.toHaveProperty('contentMcpAudit')
		expect(savedMedia[1]?.post?.fields).toMatchObject({ deepgramResults: fix.deepgramResults })
		expect(savedMedia[2]?.post?.fields.contentMcpAudit.at(-1)).toMatchObject({ userId: author.id })
		expect(wires.job.mock.calls).toHaveLength(jobCount + 2)
		expect(await refusal('set_transcript', { ...fix, deepgramResults: originalWords }, admin)).toMatchObject({
			code: 'Conflict',
		})
		expect(await media()).toEqual(savedMedia)
		expect(wires.job.mock.calls).toHaveLength(jobCount + 2)
		const byAdmin = await mcp('set_transcript', {
			...video, version: corrected.version, deepgramResults: timed('Corrected'),
		}, admin)
		expect(await mcp('get_transcript', video)).toEqual(byAdmin)
		expect(byAdmin.transcript).toContain('Corrected')
		expect(await mcp('get_post', { id: guest.id })).toMatchObject({ createdById: author.id })
		const concurrentEdits = await Promise.all(['First', 'Second'].map(async (text) => {
			const args = { ...video, version: byAdmin.version, deepgramResults: timed(text) }
			const reply = (await (await call('set_transcript', args)).json()).result
			return reply.isError ? JSON.parse(reply.content[0].text) : reply.structuredContent
		}))
		const winner = await mcp('get_transcript', video)
		expect(concurrentEdits).toEqual(expect.arrayContaining([winner, expect.objectContaining({ code: 'Conflict' })]))
		expect(winner.transcript).toMatch(/First|Second/)
		// The page uses paragraph sentences, and both caption formats use timed words.
		const line = (caption: string, sentence = caption, end = 1, start = 0) => ({
			channels: [{ alternatives: [{
				transcript: sentence,
				words: [{ word: caption, punctuated_word: caption, start, end, confidence: 1 }],
				paragraphs: { paragraphs: [{ sentences: [{ text: sentence, start, end }] }] },
			}] }],
			utterances: [],
		})
		const correction = (version: unknown, deepgramResults: ReturnType<typeof line>) =>
			({ ...video, version, deepgramResults })
		await mcp('set_transcript', correction(winner.version, line('Original')))
		const originalLine = await mcp('get_transcript', video)
		const beforeCorrection = await media()
		const previousJobs = wires.job.mock.calls.length
		for (const partial of [line('Changed', 'Original'), line('Original', 'Changed')]) {
			expect(await refusal('set_transcript', correction(originalLine.version, partial))).toMatchObject({
				code: 'InvalidTranscript', message: expect.stringMatching(/punctuated_word.*sentence.*text/i),
			})
			expect(await media()).toEqual(beforeCorrection)
			expect(wires.job.mock.calls).toHaveLength(previousJobs)
		}
		const firstLine = await mcp('set_transcript', correction(originalLine.version, line('Changed', ' Changed  ')))
		expect(firstLine.transcript).toContain('Changed')
		expect((await stored(videoResourceId)).post?.fields.srt).toContain('Changed')
		expect(await mcp('get_transcript', video)).toEqual(firstLine)
		const nextLine = await mcp('set_transcript', correction(firstLine.version, line('Again')))
		expect(await mcp('get_transcript', video)).toEqual(nextLine)
		// With no video duration the final stored timestamp is the outer bound.
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_REMOVE(fields,'$.duration') WHERE id=?",
			[videoResourceId],
		)
		expect(await refusal('set_transcript', correction(nextLine.version, line('Later', 'Later', 2))))
			.toMatchObject({ code: 'InvalidTranscript' })
		expect(await mcp('get_transcript', video)).toEqual(nextLine)
		// Existing times may remain untouched during a text correction.
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.deepgramResults',CAST(? AS JSON)) WHERE id=?",
			[JSON.stringify(line('Earlier', 'Earlier', 1, 2)), rawId],
		)
		const olderTiming = await mcp('get_transcript', video)
		const keptTimes = await mcp('set_transcript', correction(olderTiming.version, line('Fixed', 'Fixed', 1, 2)))
		expect(keptTimes.transcript).toContain('Fixed')
		expect(await refusal('set_transcript', correction(keptTimes.version, line('Other', 'Other', 1, 3))))
			.toMatchObject({ code: 'InvalidTranscript' })
		// An earlier word may finish later than the last one and the rounded video duration.
		const unsorted = timed('Repair')
		unsorted.channels = [{ alternatives: [{
			transcript: 'Repair times',
			words: [
				{ word: 'Repair', punctuated_word: 'Repair', start: 1, end: 2.5, confidence: 1 },
				{ word: 'times', punctuated_word: 'times', start: 0, end: 1, confidence: 1 },
			],
		}] }]
		await pool.query(
			"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.deepgramResults',CAST(? AS JSON)) WHERE id=?",
			[JSON.stringify(unsorted), rawId],
		)
		await pool.query("UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.duration',2) WHERE id=?", [videoResourceId])
		const beforeRepair = await mcp('get_transcript', video)
		const repaired = await mcp('set_transcript', correction(beforeRepair.version, line('Repaired', 'Repaired', 2.5)))
		expect(repaired.transcript).toContain('Repaired')
		expect(await refusal('set_transcript', correction(repaired.version, line('Long', 'Long', 2.6))))
			.toMatchObject({ code: 'InvalidTranscript' })
		const denied = await refusal('redo_transcript', video, other)
		expect(denied.code).toBe('Unauthorized')
		const checkDenied = async (videoResourceId: string) => {
			for (const name of ['get_transcript', 'set_transcript', 'redo_transcript'])
				expect(await refusal(name, name === 'set_transcript' ? { ...fix, videoResourceId } : { videoResourceId }, other))
					.toEqual(denied)
		}
		await checkDenied('absent-video')
		const restarts = wires.job.mock.calls.length
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES (?,?)",
			[series.id, videoResourceId],
		)
		await checkDenied(videoResourceId)
		expect(await refusal('redo_transcript', video, admin)).toMatchObject({
			code: 'VideoParentConflict', message: expect.stringMatching(/one post/i),
		})
		await pool.query("DELETE FROM egghead_ContentResourceResource WHERE resourceId=?", [videoResourceId])
		await checkDenied(videoResourceId)
		expect(await refusal('redo_transcript', video, admin)).toMatchObject({
			code: 'VideoParentConflict', message: expect.stringMatching(/no post/i),
		})
		expect(wires.job.mock.calls).toHaveLength(restarts)
		await pool.query(
			"INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES (?,?)",
			[guest.id, videoResourceId],
		)
		expect(await mcp('redo_transcript', video)).toMatchObject({ ...video, queued: true })
		expect(await mcp('redo_transcript', video, admin)).toMatchObject({ ...video, queued: true })
		expect(wires.job.mock.calls).toHaveLength(restarts + 2)
		expect((await stored(guest.id)).post?.fields.contentMcpAudit.at(-1)).toMatchObject({ userId: 'admin' })
		wires.job.mockRejectedValueOnce(new Error('local send failure'))
		const unconfirmed = await refusal('redo_transcript', video)
		expect(unconfirmed).toMatchObject({
			code: 'StoreUnavailable',
			message: expect.stringMatching(/did not confirm.*wait.*get_transcript.*version.*redo_transcript/i),
		})
		expect(unconfirmed.message).toMatch(/no transcript/i)
		expect(JSON.stringify(unconfirmed)).not.toContain('local send failure')
		expect((await stored(guest.id)).post?.fields.contentMcpAudit.at(-1)).toMatchObject({ userId: author.id })
		await checkUploadRetries()
		async function checkUploadRetries() {
			const uploadDraft = Post.parse(await mcp('create_post', {
				title: 'A video upload', postType: 'lesson', idempotencyKey: 'upload draft',
			}))
			await pool.query(
				"UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.eggheadLessonId',123456) WHERE id=?",
				[uploadDraft.id],
			)
			const videoJobs = await numberedVideo()
			const upload = () => program('POST', '/api/uploads/new', {
				file: { name: 'intro.mp4', url: 'https://files.test/intro.mp4' },
				metadata: { parentResourceId: uploadDraft.id },
				idempotencyKey: 'one upload',
			})
			const start = wires.job.mock.calls.length
			const responses = await Promise.all([upload(), upload()])
			const [first, second] = await Promise.all(responses.map((response) => response.json()))
			expect(first).toMatchObject({ success: true, videoResourceId: expect.any(String) })
			expect(second).toEqual(first)
			const events = wires.job.mock.calls.slice(start)
			expect(events).toHaveLength(2)
			// Deliver both events, even if the queue would normally collapse them into one.
			for (const [event] of events) {
				expect(event).toMatchObject({
					id: first.videoResourceId,
					data: { resourceId: first.videoResourceId, fileName: first.videoResourceId, parentResourceId: uploadDraft.id },
				})
				await videoJobs.deliver(event)
			}
			expect(await rows("SELECT id FROM egghead_ContentResource WHERE fields->>'$.originalMediaUrl'=?", ['https://files.test/intro.mp4']))
				.toEqual([{ id: first.videoResourceId }])
			expect(await rows('SELECT resourceId FROM egghead_ContentResourceResource WHERE resourceOfId=?', [uploadDraft.id]))
				.toEqual([{ resourceId: first.videoResourceId }])
			const muxCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === 'https://api.mux.com/video/v1/assets').length
			const assets = muxCalls()
			expect(assets).toBeGreaterThan(0)
			expect(await (await upload()).json()).toEqual(first)
			expect(wires.job.mock.calls).toHaveLength(start + 2)
			expect(muxCalls()).toBe(assets)
			// The queue normally delivers just one of those identical upload requests.
			const video = { videoResourceId: first.videoResourceId }
			const created = videoJobs.sent.filter((event) => event.name === 'video-resource/created')
			expect(created).toHaveLength(2)
			expect(created[0]).toEqual(created[1])
			await Promise.all(wires.later)
			for (const text of ['Initial', 'Replacement']) {
				told.length = 0
				if (text === 'Initial') {
					await videoJobs.deliver(created[0])
				} else {
					expect(await mcp('redo_transcript', video)).toMatchObject({ ...video, queued: true })
					await videoJobs.deliver(wires.job.mock.lastCall?.[0])
				}
				expect(told).toEqual([{ ids: [uploadDraft.id], slugs: [uploadDraft.fields.slug] }])
				const start = wires.job.mock.calls.length
				await videoJobs.complete(timed(text), first.videoResourceId)
				const events = wires.job.mock.calls.slice(start)
				expect(events).toHaveLength(2)
				for (const [event] of events) await videoJobs.deliver(event)
				expect(told).toEqual(Array.from({ length: 2 }, () => ({
					ids: [uploadDraft.id], slugs: [uploadDraft.fields.slug],
				})))
				expect((await stored(uploadDraft.id)).linked).toEqual([{ resourceId: first.videoResourceId }])
				for (const field of ['transcript', 'srt', 'wordLevelSrt']) {
					expect((await stored(first.videoResourceId)).post?.fields[field]).toContain(text)
				}
				expect(videoJobs.captions.at(-1)).toContain(text)
			}
			expect(videoJobs.captions).toHaveLength(2)
		}
		await mcp('unpublish_post', { id: series.id })
		await mcp('unpublish_post', { id: guest.id })
		await Promise.all(wires.later)
		const snapshot = await rows(
			"SELECT id,fields FROM egghead_ContentResource WHERE type='post' ORDER BY id",
		)
		const refreshCount = wires.later.length
		// It gives the token back. From then on the token opens nothing, and nothing changes.
		expect((await program('POST', '/oauth/revoke')).status).toBe(204)
		const refused = [
			await call('get_post', { id }),
			await call('publish_post', publish),
			await program('GET', `/api/posts?slug=${draft.fields.slug}`),
			await program('POST', '/api/posts', { title: 'One more lesson', postType: 'lesson' }),
			await program('PUT', '/api/posts?action=unpublish', {
				id: draft.id,
				fields: { title: 'Taken over' },
			}),
			await program('DELETE', `/api/posts?id=${draft.id}`),
			await program('POST', '/oauth/revoke'),
		]
		expect(refused.map(({ status }) => status)).toEqual(Array(refused.length).fill(401))
		expect(await stored(draft.id)).toEqual(after)
		expect(
			await rows("SELECT id,fields FROM egghead_ContentResource WHERE type='post' ORDER BY id"),
		).toEqual(snapshot)
		expect(searched.entries.size).toBe(1)
		expect(wires.later).toHaveLength(refreshCount)
		expect(
			wires.job.mock.calls.map(([event]) => z.object({ name: z.string() }).parse(event).name),
		).not.toContain('post/created')
	},
	60_000,
)
