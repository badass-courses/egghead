import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { AppRouter } from '@/trpc/api/root'
import { EGGHEAD_TYPESENSE_COLLECTION_SCHEMA } from '@egghead/core/typesense-schema'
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
		/** The search collection: what a visitor could find. */
		found: new Map<string, unknown>(),
	}
})

vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ headers: async () => wires.headers }))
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
vi.mock('@/components/app/layout', () => ({ Layout: 'div' }))
vi.mock('@coursebuilder/utils/send-an-email', () => ({ sendAnEmail: wires.mail }))
vi.mock('@/inngest/inngest.server', () => ({ inngest: { send: wires.job } }))
vi.mock('@/lib/typesense/client', () => ({
	getTypesenseCollectionName: () => 'lessons',
	createTypesenseClient: () => ({
		collections: (name: string) => {
			expect(name).toBe('staged_test')
			return {
				retrieve: async () => ({ ...EGGHEAD_TYPESENSE_COLLECTION_SCHEMA, name }),
				documents: (id?: string) => ({
					upsert: async (document: { id: string }) => void wires.found.set(document.id, document),
					delete: async () => {
						if (id === undefined || !wires.found.delete(id))
							throw Object.assign(new Error('Not found'), { httpStatus: 404 })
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
				return result
			} catch (error) {
				await connection.rollback()
				throw error
			} finally {
				connection.release()
			}
		}
		async execute(sql: string, params: unknown[], options: { as: string }) {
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
	wires.job.mockReset().mockRejectedValue(new Error('Nothing here starts a job'))
	wires.found.clear()
	wires.later.length = 0
	told.length = 0
	// Only egghead.io's own address for this. The rehearsal counts and refuses the rest.
	const refuse = globalThis.fetch
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
		if (url !== 'https://egghead.io/api/content-refresh') return refuse(url, init)
		told.push(JSON.parse(z.string().parse(init?.body)))
		return new Response(null, { status: 204 })
	})
})
afterEach(() => vi.restoreAllMocks())

type Route = Partial<Record<string, (request: NextRequest) => Response | Promise<Response>>>
const routes: [path: RegExp, load: () => Promise<Route>][] = [
	[/^\/api\/auth\//, () => import('@/app/api/auth/[...nextauth]/route')],
	[/^\/api\/trpc\//, () => import('@/app/api/trpc/[trpc]/route')],
	[/^\/oauth\/device\/code$/, () => import('@/app/oauth/device/code/route')],
	[/^\/oauth\/token$/, () => import('@/app/oauth/token/route')],
	[/^\/oauth\/revoke$/, () => import('@/app/oauth/revoke/route')],
	[/^\/api\/posts$/, () => import('@/app/api/posts/route')],
]

/** The proxy's own answer, or null when it lets the request through. */
async function refusedByProxy(request: NextRequest) {
	wires.headers = request.headers
	const { proxy } = await import('@/proxy')
	const answer = await proxy(request, {})
	return answer?.headers.get('x-middleware-next') === '1' ? null : answer
}

async function send(url: string | URL, init: ConstructorParameters<typeof NextRequest>[1] = {}) {
	const request = new NextRequest(new URL(url, BUILDER), init)
	const refused = await refusedByProxy(request)
	if (refused) return refused
	const [, load] = routes.find(([path]) => path.test(request.nextUrl.pathname)) ?? []
	const handler = (await load?.())?.[request.method]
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

const Post = z.object({
	id: z.string(),
	fields: z.looseObject({ slug: z.string(), state: z.string() }),
})

it.skipIf(!mysqlUrl)(
	'a program is let in, publishes a lesson with a video, and is shut out again',
	async () => {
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

		const program = (method: string, path: string, body?: object) =>
			send(path, {
				method,
				headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
				...(body && { body: JSON.stringify(body) }),
			})

		// It creates a lesson with the video: a draft in its owner's name, not in search.
		const created = await program('POST', '/api/posts', {
			title: 'A lesson from a program',
			postType: 'lesson',
			videoResourceId: VIDEO,
		})
		expect(created.status).toBe(201)
		const draft = Post.parse(await created.json())
		expect(draft.fields.state).toBe('draft')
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
		expect(wires.found.size).toBe(0)
		expect(wires.later).toEqual([])

		// It publishes: the lesson is in search under its own id, and egghead.io is told.
		const published = await program('PUT', '/api/posts?action=publish', {
			id: draft.id,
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
		expect([...wires.found]).toEqual([
			[
				draft.id,
				expect.objectContaining({
					id: draft.id,
					type: 'lesson',
					slug: draft.fields.slug,
					instructorNames: [author.name],
				}),
			],
		])
		await Promise.all(wires.later)
		expect(told).toEqual([{ ids: [draft.id], slugs: [draft.fields.slug] }])
		const read = await program('GET', `/api/posts?slug=${draft.fields.slug}`)
		expect([read.status, Post.parse(await read.json()).id]).toEqual([200, draft.id])

		// It gives the token back. From then on the token opens nothing, and nothing changes.
		expect((await program('POST', '/oauth/revoke')).status).toBe(204)
		const refused = [
			await program('GET', `/api/posts?slug=${draft.fields.slug}`),
			await program('POST', '/api/posts', { title: 'One more lesson', postType: 'lesson' }),
			await program('PUT', '/api/posts?action=unpublish', {
				id: draft.id,
				fields: { title: 'Taken over' },
			}),
			await program('DELETE', `/api/posts?id=${draft.id}`),
			await program('POST', '/oauth/revoke'),
		]
		expect(refused.map(({ status }) => status)).toEqual([401, 401, 401, 401, 401])
		expect(await stored(draft.id)).toEqual(after)
		expect(await rows("SELECT id FROM egghead_ContentResource WHERE type = 'post'")).toEqual([
			{ id: draft.id },
		])
		expect(wires.found.size).toBe(1)
		expect(wires.later).toHaveLength(1)
		expect(wires.job).not.toHaveBeenCalled()
	},
)
