import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import mysql, { type Pool } from 'mysql2/promise'
import { expect, it, vi } from 'vitest'

// Opt in with STAFF_MYSQL_TEST_URL pointing at a disposable local *_test schema.
const mysqlUrl = process.env.STAFF_MYSQL_TEST_URL
if (mysqlUrl) {
	const url = new URL(mysqlUrl)
	if (url.protocol !== 'mysql:' || !['localhost', '127.0.0.1'].includes(url.hostname) ||
		!/^\/\w+_test$/.test(url.pathname) || url.search || url.hash) {
		throw new Error('STAFF_MYSQL_TEST_URL must point to a local *_test database')
	}
}

let pool: Pool
const bothRead = Promise.withResolvers<void>()
let reads = 0

vi.mock('@/coursebuilder/erasure-suppression', () => ({ isSuppressedRecipient: async () => false }))
vi.mock('@/coursebuilder/send-email', () => ({ sendAnEmail: vi.fn() }))
// Preserve Drizzle's PlanetScale SQL and rowsAffected contract, changing only the transport.
vi.mock('@planetscale/database', () => ({
	Client: class {
		async execute(sql: string, params: unknown[], options: { as: string }) {
			const [result] = await pool.query({ sql, values: params, rowsAsArray: options.as === 'array' })
			if (!Array.isArray(result)) return { rowsAffected: result.affectedRows, insertId: String(result.insertId) }
			// Neither request can delete until both have read the outstanding link.
			if (sql.includes('_VerificationToken')) {
				if (++reads === 2) bothRead.resolve()
				await bothRead.promise
				expect(result).toHaveLength(1)
			}
			return { rows: result }
		}
	},
}))
vi.mock('@/db', async () => {
	const { Client } = await import('@planetscale/database')
	const { drizzle } = await import('drizzle-orm/planetscale-serverless')
	const schema = await import('@/db/schema')
	return { db: drizzle(new Client({}), { schema }) }
})

it.skipIf(!mysqlUrl)('redeems a staff link once without changing another staff link on MySQL', async () => {
	// Connection-local temporary tables would hide the competing delete.
	const prefix = 'staff_' + randomUUID().replaceAll('-', '')
	vi.stubEnv('NEXT_PUBLIC_APP_NAME', prefix)
	vi.stubEnv('EGGHEAD_BUILDER_NATIVE_STAFF_LOGIN', 'true')
	vi.stubEnv('EGGHEAD_BUILDER_STAFF_PAUSED', undefined)
	pool = mysql.createPool({ uri: mysqlUrl, connectionLimit: 2, dateStrings: true })
	const tables: string[] = []
	try {
		const { createStaffSignIn } = await import('@/server/staff-sign-in')
		const ddl = readFileSync(new URL('../fixtures/live-schema.sql', import.meta.url), 'utf8').split(';')
		for (const name of ['User', 'Role', 'UserRole', 'VerificationToken']) {
			const statement = ddl.find((part) => part.trimStart().startsWith('CREATE TABLE `egghead_' + name + '` ('))
			if (!statement) throw new Error('Missing schema for ' + name)
			await pool.query(statement.replace('egghead_', prefix + '_'))
			tables.push(prefix + '_' + name)
		}

		const staff = [
			{ id: 'first', email: 'first@example.test', emailVerified: null, token: randomUUID() },
			{ id: 'second', email: 'second@example.test', emailVerified: null, token: randomUUID() },
		] as const
		await pool.query(`INSERT INTO ${prefix}_Role (id, name) VALUES ('editor', 'admin')`)
		const tokens = prefix + '_VerificationToken'
		for (const user of staff) {
			await pool.query(`INSERT INTO ${prefix}_User (id, email) VALUES (?, ?)`, [user.id, user.email])
			await pool.query(`INSERT INTO ${prefix}_UserRole (userId, roleId) VALUES (?, 'editor')`, [user.id])
			const token = 'staff:' + createHash('sha256').update(JSON.stringify([user.token, user.id])).digest('hex')
			await pool.query(`INSERT INTO ${tokens} (identifier, token, expires) VALUES (?, ?, NOW() + INTERVAL 15 MINUTE)`,
				[user.email, token])
		}
		const [untouched] = await pool.query(`SELECT * FROM ${tokens} WHERE identifier = ?`, [staff[1].email])
		expect(untouched).toHaveLength(1)

		function redeem() {
			const { adapter } = createStaffSignIn({
				getUserByEmail: async (email) => staff.find((user) => user.email === email) ?? null,
			})
			if (!adapter?.useVerificationToken) throw new Error('Missing token redemption')
			return adapter.useVerificationToken({ identifier: staff[0].email, token: staff[0].token })
		}
		const results = await Promise.all([redeem(), redeem()])
		expect(reads).toBe(2)
		expect(results).toEqual(expect.arrayContaining([
			null,
			expect.objectContaining({ identifier: staff[0].email }),
		]))
		const [remaining] = await pool.query(`SELECT * FROM ${tokens}`)
		expect(remaining).toEqual(untouched)
	} finally {
		vi.unstubAllEnvs()
		try {
			if (tables.length) await pool.query('DROP TABLE ' + tables.join(', '))
		} finally {
			await pool.end()
		}
	}
})
