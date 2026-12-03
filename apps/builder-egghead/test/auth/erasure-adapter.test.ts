import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	it,
	vi,
} from 'vitest'
import mysql, { type Connection, type RowDataPacket } from 'mysql2/promise'
import type { Transport } from 'nodemailer'
import type { NextAuthConfig } from 'next-auth'
import {
	requestEmailLink,
	linkFromText,
	consumeEmailLink,
	verifyRequestResponse,
} from '../../../web/test/auth/requested-email-flow'
import { suppressionHmac } from '@egghead/core/erasure-suppression'
import { getTableConfig } from 'drizzle-orm/mysql-core'

// Run the actual db/index.ts, Drizzle driver and published CourseBuilder adapter.
// Only env/Stripe/PlanetScale transport are substituted. In CI the transport
// executes the emitted SQL on the preceding web wiring step's disposable DB.
const driver = vi.hoisted(() => ({
	lifted: false,
	restore: (): void => {},
	smtp: new Array<string>(),
	queries: new Array<string>(),
	execute: async (
		_sql: string,
		_params: readonly unknown[],
		_array: boolean,
	): Promise<{ rows: unknown[]; rowsAffected: number; insertId: string }> => {
		throw new Error('Transport not prepared')
	},
}))
vi.mock('@/env.mjs', () => ({
	env: {
		DATABASE_URL: 'https://unused.example.test',
		NEXT_PUBLIC_SUPPORT_EMAIL: 'support@example.test',
		EMAIL_SERVER_HOST: 'smtp.fixture.example.test',
		EMAIL_SERVER_PORT: '2525',
		POSTMARK_KEY: 'synthetic-smtp-key',
	},
}))
vi.mock('@/coursebuilder/stripe-provider', () => ({ stripeProvider: {} }))
vi.mock('@planetscale/database', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@planetscale/database')>()
	const descriptor = Object.getOwnPropertyDescriptor(
		actual.Client.prototype,
		'execute',
	)
	if (!descriptor) throw new Error('Missing external SQL transport')
	Object.defineProperty(actual.Client.prototype, 'execute', {
		...descriptor,
		value: async (
			sql: string,
			params: readonly unknown[] = [],
			options?: { as?: string },
		) => {
			driver.queries.push(sql)
			const result = await driver.execute(sql, params, options?.as === 'array')
			return {
				...result,
				headers: [],
				types: {},
				fields: [],
				size: result.rows.length,
				statement: sql,
				time: 0,
			}
		},
	})
	driver.restore = () => {
		Object.defineProperty(actual.Client.prototype, 'execute', descriptor)
	}
	return actual
})
const RUN = crypto.randomUUID()
const EMAIL = `builder-returned-${RUN}@example.test`
const USER_ID = `synthetic-builder-${RUN}`
const KEY = 'synthetic-builder-adapter-key'
const rawUrl = process.env['ERASURE_BUILDER_MYSQL_URL']
let connection: Connection | undefined
let digest = ''
const createSmtpTransport = (): Transport<{
	accepted: string[]
	rejected: string[]
	pending: string[]
	messageId: string
}> => ({
	name: 'synthetic-requested-email',
	version: '1',
	send(mail, callback) {
		if (typeof mail.data.to !== 'string' || typeof mail.data.text !== 'string')
			return callback(new Error('Invalid synthetic SMTP mail'), {
				accepted: [],
				rejected: [],
				pending: [],
				messageId: 'synthetic-refusal',
			})
		driver.smtp.push(mail.data.text)
		callback(null, {
			accepted: [mail.data.to],
			rejected: [],
			pending: [],
			messageId: 'synthetic-message',
		})
	},
})

beforeAll(async () => {
	digest = await suppressionHmac(EMAIL, KEY)
	if (rawUrl) {
		const url = new URL(rawUrl)
		if (
			!['127.0.0.1', 'localhost'].includes(url.hostname) ||
			url.protocol !== 'mysql:' ||
			!/^\/erasure_wiring(?:_[a-z0-9]+)?_test$/.test(url.pathname)
		)
			throw new Error('Only the owned loopback wiring fixture is permitted')
		connection = await mysql.createConnection({ uri: rawUrl, timezone: 'Z' })
		const [markers] = await connection.query(
			'SELECT hmac FROM egghead_ErasureSuppression WHERE source = ?',
			['wiring_fixture'],
		)
		if (!Array.isArray(markers) || markers.length !== 1)
			throw new Error('Missing native wiring fixture marker')
		await connection.execute(
			'INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, ?)',
			[digest, 'builder_fixture'],
		)
		await connection.execute(
			'INSERT INTO egghead_User (id, email) VALUES (?, ?)',
			[USER_ID, EMAIL],
		)
		await connection.execute(
			'INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES (?, ?, ?, ?)',
			[USER_ID, 'oauth', 'egghead', `linked-${RUN}`],
		)
	}
	driver.execute = async (sql, params, array) => {
		if (connection) {
			const [rows] = await connection.query(
				{ sql, rowsAsArray: array, dateStrings: true },
				[...params],
			)
			return Array.isArray(rows)
				? { rows, rowsAffected: 0, insertId: '0' }
				: {
						rows: [],
						rowsAffected: rows.affectedRows,
						insertId: String(rows.insertId),
					}
		}
		if (sql.includes('from `egghead_ErasureSuppression`'))
			return {
				rows:
					driver.lifted && sql.includes('is null')
						? []
						: [
								[
									digest,
									driver.lifted
										? new Date('2026-11-01T00:00:00Z').getTime() / 1000
										: null,
								],
							],
				rowsAffected: 0,
				insertId: '0',
			}
		if (sql.includes('from `egghead_Account`'))
			return { rows: [], rowsAffected: 0, insertId: '0' }
		if (sql.includes('from `egghead_User`')) {
			const row = {
				id: USER_ID,
				email: EMAIL,
				name: 'Synthetic',
				role: 'user',
				emailVerified: null,
				image: null,
				fields: '{}',
				createdAt: '2026-11-01 00:00:00',
			}
			const projection = sql.slice(7, sql.indexOf(' from '))
			return {
				rows: [
					projection.split(', ').map((column) => {
						const name = [...column.matchAll(/`([^`]+)`/g)].at(-1)?.[1]
						return name ? Reflect.get(row, name) : null
					}),
				],
				rowsAffected: 0,
				insertId: '0',
			}
		}
		throw new Error('Unexpected synthetic SQL')
	}
})
beforeEach(async () => {
	vi.stubEnv('NEXT_PUBLIC_APP_NAME', 'egghead')
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', KEY)
	vi.stubEnv('EGGHEAD_ERASURE_BLOCK_REGISTRATION', 'true')
	driver.lifted = false
	driver.queries.length = 0
	driver.smtp.length = 0
	if (connection)
		await connection.execute(
			'UPDATE egghead_ErasureSuppression SET liftedAt = NULL WHERE hmac = ?',
			[digest],
		)
})
afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})
afterAll(async () => {
	await connection?.end()
	driver.restore()
})
async function lift() {
	driver.lifted = true
	if (connection)
		await connection.execute(
			'UPDATE egghead_ErasureSuppression SET liftedAt = ? WHERE hmac = ?',
			[new Date('2026-11-01'), digest],
		)
}

it.each(['production', 'beta'])(
	'actual builder startup alarms without crashing with a missing key in %s',
	async (runtime) => {
		vi.stubEnv('EGGHEAD_RUNTIME', runtime)
		vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
		const alarm = vi.spyOn(console, 'error').mockImplementation(() => {})
		const { register } = await import('@/instrumentation')
		expect(register()).toBeUndefined()
		expect(alarm).toHaveBeenCalledOnce()
		expect(alarm).toHaveBeenCalledWith(
			'erasure_suppression_key_missing: startup_alarm count=1',
		)
	},
)
it('builder auth SQL fixture has equivalent own-schema columns, types, nullability and keys', async () => {
	const builder = {
		...(await import('@/db/schema')),
		erasureSuppression: (await import('@/db/erasure-suppression'))
			.erasureSuppression,
	}
	const web = {
		...(await import('../../../web/src/db/schema')),
		erasureSuppression: (
			await import('../../../web/src/db/erasure-suppression')
		).erasureSuppression,
	}
	const describe = (
		columns: readonly {
			name: string
			getSQLType: () => string
			notNull: boolean
			primary: boolean
		}[],
	) =>
		Object.fromEntries(
			columns.map((column) => [
				column.name,
				{
					type: column.getSQLType(),
					notNull: column.notNull,
					primary: column.primary,
				},
			]),
		)
	for (const name of [
		'users',
		'verificationTokens',
		'sessions',
		'accounts',
		'erasureSuppression',
	] as const) {
		const actual = describe(getTableConfig(builder[name]).columns)
		const fixture = describe(getTableConfig(web[name]).columns)
		// The installed adapter's identity/auth queries use the shared published
		// columns. App-only legacy extensions are not used by these tested ports.
		for (const column of [
			'id',
			'email',
			'name',
			'role',
			'image',
			'emailVerified',
			'fields',
			'createdAt',
			'identifier',
			'token',
			'expires',
			'sessionToken',
			'userId',
			'provider',
			'providerAccountId',
			'hmac',
			'liftedAt',
			'source',
			'selfSignInRequestedAt',
			'loadedAt',
		].filter((column) => column in actual)) {
			expect(fixture[column]).toEqual(actual[column])
		}
	}
})
it.each([false, true])(
	'real builder SDK adapter refuses the tombstone with lifted=%s and emits no lift-filtered token query',
	async (lifted) => {
		if (lifted) await lift()
		const { courseBuilderAdapter } = await import('@/db')
		await expect(
			courseBuilderAdapter.createVerificationToken({
				identifier: EMAIL,
				token: 'synthetic-blocked',
				expires: new Date('2030-01-01'),
			}),
		).rejects.toThrow('verification refused')
		expect(driver.queries).toHaveLength(1)
		expect(driver.queries[0]).toContain('egghead_ErasureSuppression')
		expect(driver.queries[0]).not.toContain('is null')
	},
)
it('real builder account lookups/finds permit a lifted returning buyer, never an active tombstone', async () => {
	const { courseBuilderAdapter } = await import('@/db')
	await expect(courseBuilderAdapter.getUserByEmail?.(EMAIL)).rejects.toThrow(
		'identity operation refused',
	)
	await expect(courseBuilderAdapter.findOrCreateUser(EMAIL)).rejects.toThrow(
		'identity operation refused',
	)
	await lift()
	await expect(
		courseBuilderAdapter.getUserByEmail?.(EMAIL),
	).resolves.toMatchObject({ email: EMAIL })
	await expect(
		courseBuilderAdapter.findOrCreateUser(EMAIL),
	).resolves.toMatchObject({ user: { email: EMAIL }, isNewUser: false })
	expect(
		driver.queries.some(
			(query) =>
				query.includes('egghead_ErasureSuppression') &&
				query.includes('is null'),
		),
	).toBe(true)
})
it.skipIf(!rawUrl)(
	'native schema preserves email candidate collation and binary suppression digests',
	async () => {
		if (!connection) throw new Error('Native connection required')
		const [rows] = await connection.query<
			Array<
				RowDataPacket & {
					tableName: string
					columnName: string
					collation: string
				}
			>
		>(
			"SELECT TABLE_NAME AS tableName, COLUMN_NAME AS columnName, COLLATION_NAME AS collation FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND ((TABLE_NAME = 'egghead_User' AND COLUMN_NAME = 'email') OR (TABLE_NAME = 'egghead_ErasureSuppression' AND COLUMN_NAME = 'hmac'))",
		)
		const collations = new Map(
			rows.map((row) => [row.tableName, row.collation]),
		)
		expect(collations.get('egghead_User')).toBe('utf8mb4_0900_ai_ci')
		expect(collations.get('egghead_ErasureSuppression')).toBe('ascii_bin')
		const builder = await import('@/db/erasure-suppression')
		const web = await import('../../../web/src/db/erasure-suppression')
		expect(
			getTableConfig(builder.erasureSuppression).indexes.map(
				(index) => index.config.name,
			),
		).toEqual(
			getTableConfig(web.erasureSuppression).indexes.map(
				(index) => index.config.name,
			),
		)
	},
)

it('purchase-only token refuses a missing key even when called outside the purchase handler', async () => {
	const { createPurchaseEmailVerificationToken } = await import('@/db')
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
	await expect(
		createPurchaseEmailVerificationToken({
			identifier: EMAIL,
			token: 'synthetic-strict-purchase',
			expires: new Date('2026-12-01T00:00:00Z'),
		}),
	).rejects.toThrow('erasure_purchase_token_configuration_missing')
	expect(driver.queries).toHaveLength(0)
})

it.each([
	' One@Example.test ',
	'one@localhost',
	'SIGMAΣ@example.test',
	'one+tag@example.test',
])('both apps use the same requested-email normalizer: %s', async (input) => {
	const { emailProvider } = await import('@/coursebuilder/email-provider')
	const { normalizeRequestedEmailIdentifier } =
		await import('@egghead/core/erasure-identity')
	expect(emailProvider.normalizeIdentifier?.(input)).toBe(
		normalizeRequestedEmailIdentifier(input),
	)
})

it.skipIf(!rawUrl)(
	'published purchase verification permits a lifted buyer while generic tokens still refuse',
	async () => {
		await lift()
		const { courseBuilderAdapter, createPurchaseEmailVerificationToken } =
			await import('@/db')
		const { createVerificationUrl, sendServerEmail } =
			await import('@coursebuilder/email/send-server-email')
		const provider = {
			id: 'synthetic-purchase',
			name: 'Synthetic purchase',
			type: 'email' as const,
			from: 'fixture@example.test',
			maxAge: 600,
		}
		const options = {
			email: EMAIL,
			callbackUrl: 'https://example.test/welcome',
			baseUrl: 'https://example.test',
			emailProvider: provider,
			authOptions: {
				providers: [provider],
				secret: 'synthetic-purchase-secret',
			},
		}
		await expect(
			createVerificationUrl({ ...options, adapter: courseBuilderAdapter }),
		).rejects.toThrow()
		await expect(
			createVerificationUrl({
				...options,
				adapter: {
					...courseBuilderAdapter,
					createVerificationToken: createPurchaseEmailVerificationToken,
				},
			}),
		).resolves.toMatchObject({ url: expect.any(String) })
		vi.stubEnv('SKIP_EMAIL', 'false')
		vi.stubEnv('POSTMARK_API_TOKEN', 'synthetic-purchase-postmark')
		const delivery = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response('{}', { status: 200 }))
		await expect(
			sendServerEmail({
				...options,
				adapter: {
					...courseBuilderAdapter,
					createVerificationToken: createPurchaseEmailVerificationToken,
				},
				type: 'purchase',
				html: async () => '<p>Synthetic purchase</p>',
				text: async () => 'Synthetic purchase',
			}),
		).resolves.toBeUndefined()
		expect(delivery).toHaveBeenCalledOnce()
		expect(delivery).toHaveBeenCalledWith(
			'https://api.postmarkapp.com/email',
			expect.objectContaining({ method: 'POST' }),
		)
	},
)

it.skipIf(!rawUrl)(
	'native UTC lift boundary preserves the exact hour and minute on a Pacific host',
	async () => {
		vi.stubEnv('TZ', 'America/Los_Angeles')
		if (!connection) throw new Error('Native connection required')
		const at = new Date('2026-11-01T15:45:00.000Z')
		expect(at.getTimezoneOffset()).not.toBe(0)
		await connection.execute(
			'UPDATE egghead_ErasureSuppression SET liftedAt = ? WHERE hmac = ?',
			[at, digest],
		)
		const [rows] = await connection.query<
			Array<RowDataPacket & { at: string }>
		>(
			"SELECT DATE_FORMAT(liftedAt, '%Y-%m-%dT%H:%i:%s.000Z') AS at FROM egghead_ErasureSuppression WHERE hmac = ?",
			[digest],
		)
		expect(rows[0]?.at).toBe(at.toISOString())
		const { isSuppressedPaidIdentity } =
			await import('@/coursebuilder/erasure-suppression')
		expect(
			await isSuppressedPaidIdentity(EMAIL, new Date(at.getTime() - 60_000)),
		).toBe(true)
		expect(await isSuppressedPaidIdentity(EMAIL, at)).toBe(true)
		expect(
			await isSuppressedPaidIdentity(EMAIL, new Date(at.getTime() + 60_000)),
		).toBe(false)
	},
)

it.each(['false', 'true'])(
	'missing key refuses both account operations even when registration block=%s',
	async (flag) => {
		const { courseBuilderAdapter } = await import('@/db')
		vi.stubEnv('EGGHEAD_ERASURE_BLOCK_REGISTRATION', flag)
		vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
		await expect(courseBuilderAdapter.getUserByEmail?.(EMAIL)).rejects.toThrow(
			'erasure_identity_configuration_missing',
		)
		await expect(courseBuilderAdapter.findOrCreateUser(EMAIL)).rejects.toThrow(
			'erasure_identity_configuration_missing',
		)
		expect(driver.queries).toHaveLength(0)
	},
)
it('missing key refuses real builder SDK token creation before SQL', async () => {
	const { courseBuilderAdapter } = await import('@/db')
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
	vi.spyOn(console, 'warn').mockImplementation(() => {})
	await expect(
		courseBuilderAdapter.createVerificationToken({
			identifier: EMAIL,
			token: 'synthetic-blocked',
			expires: new Date('2030-01-01'),
		}),
	).rejects.toThrow('verification refused')
	expect(driver.queries).toHaveLength(0)
})
it('actual builder SMTP checker alone uses the lift-filtered SQL; generic checker retains the row', async () => {
	const { isSignInSuppressed, isSuppressedRecipient } =
		await import('@/coursebuilder/erasure-suppression')
	await expect(isSignInSuppressed(EMAIL)).resolves.toBe(true)
	await lift()
	await expect(isSignInSuppressed(EMAIL)).resolves.toBe(false)
	await expect(isSuppressedRecipient(EMAIL)).resolves.toBe(true)
	expect(
		driver.queries.filter((query) => query.includes('is null')),
	).toHaveLength(2)
	expect(driver.queries.at(-1)).not.toContain('is null')
})
it('requested adapter has a last-boundary missing-key creation refusal', async () => {
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
	vi.spyOn(console, 'warn').mockImplementation(() => {})
	const { requestedSignInAdapter } = await import('@/db')
	const create = requestedSignInAdapter.createUser?.bind(requestedSignInAdapter)
	if (!create) throw new Error('Requested creator missing')
	await expect(
		create({ email: EMAIL, name: null, emailVerified: null }),
	).rejects.toThrow('Existing account required')
	expect(driver.queries).toHaveLength(0)
})
it('actual builder authorizer refuses an unlinked provider without creating or linking', async () => {
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
	const { authorizeBuilderSignIn } =
		await import('@/server/requested-email-sign-in')
	const oauth = vi.fn(async () => true)
	await expect(
		authorizeBuilderSignIn(oauth)({
			user: { id: USER_ID, email: EMAIL, emailVerified: null },
			account: { provider: 'egghead', providerAccountId: '1', type: 'oauth' },
		}),
	).resolves.toBe(false)
	expect(oauth).not.toHaveBeenCalled()
	expect(driver.queries).toHaveLength(1)
	expect(driver.queries[0]).toContain('from `egghead_Account`')
	expect(warn).toHaveBeenCalledWith(
		'erasure_suppression: missing_key_new_user_or_link_refused count=1',
	)
})
it('requested auth adapter refuses a last-boundary new provider link without the key', async () => {
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
	vi.spyOn(console, 'warn').mockImplementation(() => {})
	const { requestedSignInAdapter } = await import('@/db')
	const link = requestedSignInAdapter.linkAccount?.bind(requestedSignInAdapter)
	if (!link) throw new Error('Auth linker missing')
	await expect(
		link({
			userId: USER_ID,
			type: 'oauth',
			provider: 'egghead',
			providerAccountId: `new-${RUN}`,
		}),
	).rejects.toThrow('Existing provider link required')
	expect(driver.queries).toHaveLength(0)
})
it.skipIf(!rawUrl)(
	'native existing provider link permits missing-key OAuth, never email matching or a new link',
	async () => {
		vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
		vi.spyOn(console, 'warn').mockImplementation(() => {})
		const { authorizeBuilderSignIn } =
			await import('@/server/requested-email-sign-in')
		const oauth = vi.fn(async () => false)
		const authorize = authorizeBuilderSignIn(oauth)
		const params = {
			user: { id: USER_ID, email: EMAIL, emailVerified: null },
			account: {
				provider: 'egghead',
				providerAccountId: `linked-${RUN}`,
				type: 'oauth' as const,
			},
		}
		await expect(authorize(params)).resolves.toBe(true)
		await expect(
			authorize({
				...params,
				user: { ...params.user, id: `not-the-linked-user-${RUN}` },
			}),
		).resolves.toBe(false)
		await expect(
			authorize({
				...params,
				account: { ...params.account, provider: 'unlinked-provider' },
			}),
		).resolves.toBe(false)
		expect(oauth).not.toHaveBeenCalled()
		expect(driver.queries.every((sql) => sql.startsWith('select '))).toBe(true)
	},
)
it.skipIf(!rawUrl).each(['lifted', 'missing-key', 'erased-after-send'])(
	'full builder Auth.js SMTP request, token, verified click and session: %s',
	async (mode) => {
		const native = connection
		if (!native) throw new Error('Native fixture required')
		if (mode !== 'missing-key') await lift()
		else vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
		vi.spyOn(console, 'warn').mockImplementation(() => {})
		const { requestedSignInAdapter } = await import('@/db')
		const { createAuthJsAdapter } = await import('@/server/auth-js-adapter')
		const { authorizeBuilderSignIn } =
			await import('@/server/requested-email-sign-in')
		const { emailProvider } = await import('@/coursebuilder/email-provider')
		const base = 'https://builder-requested.example.test'
		const config = {
			basePath: '/api/auth',
			trustHost: true,
			secret: 'synthetic-builder-auth-secret',
			adapter: createAuthJsAdapter(requestedSignInAdapter),
			providers: [
				() => {
					// Nodemailer attaches a cyclic mailer property to its transport.
					// A fresh transport per Auth.js request avoids re-merging it.
					const server = createSmtpTransport()
					return {
						...emailProvider,
						server,
						options: { ...emailProvider.options, server },
					}
				},
			],
			callbacks: { signIn: authorizeBuilderSignIn(async () => false) },
		} satisfies NextAuthConfig
		const countUsers = async () => {
			const [rows] = await native.query<
				Array<import('mysql2').RowDataPacket & { count: number }>
			>('SELECT COUNT(*) AS count FROM egghead_User')
			return rows[0]?.count
		}
		const before = await countUsers()
		const knownResponse = await requestEmailLink(config, {
			base,
			provider: emailProvider.id,
			email: EMAIL,
		})
		expect(driver.smtp.length).toBe(1)
		const text = driver.smtp[0]
		if (!text) throw new Error('No synthetic SMTP response')
		if (mode === 'erased-after-send')
			await native.execute(
				'UPDATE egghead_ErasureSuppression SET liftedAt = NULL WHERE hmac = ?',
				[digest],
			)
		if (mode === 'erased-after-send')
			await expect(
				consumeEmailLink(config, linkFromText(text), base),
			).rejects.toThrow('did not establish a synthetic session')
		else
			expect(await consumeEmailLink(config, linkFromText(text), base)).toBe(
				EMAIL,
			)
		expect(await countUsers()).toBe(before)
		if (mode === 'missing-key') {
			driver.smtp.length = 0
			const unknownResponse = await requestEmailLink(config, {
				base,
				provider: emailProvider.id,
				email: `unknown-${RUN}@example.test`,
			})
			expect(await verifyRequestResponse(unknownResponse)).toEqual(
				await verifyRequestResponse(knownResponse),
			)
			expect(knownResponse.headers.get('location')).toContain(
				'/api/auth/verify-request',
			)
			expect(driver.smtp.length).toBe(0)
			expect(await countUsers()).toBe(before)
		}
	},
)
it.skipIf(!rawUrl).each(['active', 'lifted'])(
	'native paid metadata-owner lookup checks the stored identity with general registration blocking off: %s',
	async (state) => {
		if (state === 'lifted') await lift()
		vi.stubEnv('EGGHEAD_ERASURE_BLOCK_REGISTRATION', 'false')
		const alarm = vi.spyOn(console, 'error').mockImplementation(() => {})
		const { courseBuilderAdapter } = await import('@/db')
		const { isSuppressedPaidIdentity } =
			await import('@/coursebuilder/erasure-suppression')
		const { guardPaidOrder } = await import('@/coursebuilder/erasure-workflow')
		const context = {
			event: {
				id: `synthetic-native-event-${RUN}`,
				data: {
					stripeEvent: {
						id: 'evt_syntheticNative',
						data: {
							object: { created: Date.parse('2026-11-02T00:00:00Z') / 1000 },
						},
					},
				},
			},
			runId: 'synthetic-native-paid-run',
			db: courseBuilderAdapter,
		}
		const handler = guardPaidOrder(async (ctx: typeof context) => {
			const user = await ctx.db.getUserById(USER_ID)
			return { fulfilled: Boolean(user) }
		}, isSuppressedPaidIdentity)
		if (state === 'active') {
			await expect(handler(context)).rejects.toThrow(
				'erasure_parked_paid_order',
			)
			expect(alarm).toHaveBeenCalled()
		} else {
			await expect(handler(context)).resolves.toEqual({ fulfilled: true })
			expect(alarm).not.toHaveBeenCalled()
		}
		expect(driver.queries.every((sql) => sql.startsWith('select '))).toBe(true)
		expect(JSON.stringify(alarm.mock.calls)).not.toContain(USER_ID)
		expect(JSON.stringify(alarm.mock.calls)).not.toContain(EMAIL)
	},
)
it.skipIf(!rawUrl)(
	'native builder account creation is allowed for a lifted person buying again',
	async () => {
		if (!connection) throw new Error('Native fixture required')
		const email = `builder-new-returned-${RUN}@example.test`
		const hmac = await suppressionHmac(email, KEY)
		await connection.execute(
			'INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, ?, ?)',
			[hmac, 'builder_fixture', new Date('2026-11-01')],
		)
		const { courseBuilderAdapter } = await import('@/db')
		await expect(
			courseBuilderAdapter.findOrCreateUser(email),
		).resolves.toMatchObject({ user: { email }, isNewUser: true })
		await expect(
			courseBuilderAdapter.findOrCreateUser(email),
		).resolves.toMatchObject({ user: { email }, isNewUser: false })
	},
)
