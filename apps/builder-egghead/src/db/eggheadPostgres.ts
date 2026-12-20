import { Pool } from 'pg'

// CB-only workers still import the compatibility bridge until its retirement.
// Keep a single legacy pool, but never construct it for an idle import.
let pool: Pool | undefined
function legacyPool() {
	return (pool ??= new Pool({
		connectionString: process.env.EGGHEAD_POSTGRES_DATABASE_URL,
		ssl: { rejectUnauthorized: false },
	}))
}

export const eggheadPgQuery = async (sql: string, params?: unknown[]) => {
	const start = Date.now()
	const res = await legacyPool().query(sql, params)
	const duration = Date.now() - start
	console.log('executed query', { sql, duration, rows: res.rowCount })
	return res
}

export const getEggheadPostgresClient = async () => {
	return await legacyPool().connect()
}
