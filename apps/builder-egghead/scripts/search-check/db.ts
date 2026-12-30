/**
 * `@/db` for a script (see tsconfig.search-check.json): the builder's own reads, over an
 * ordinary connection that can't write. It also works with a local database.
 */
import { drizzle } from 'drizzle-orm/mysql2'
import { createPool } from 'mysql2'

import * as schema from '@/db/schema'
import { mysqlConnectionOptionsFromUrl } from '@/db/smoke-probe'

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is required')

export const pool = createPool({
	...mysqlConnectionOptionsFromUrl(url),
	connectionLimit: 4,
})
pool.on('connection', (connection) => {
	// One that can't be made read only isn't used.
	connection.query('SET SESSION TRANSACTION READ ONLY', (error) => {
		if (error) connection.destroy()
	})
})

/** Asks in the same way as the builder does on PlanetScale. */
export const db = drizzle(pool.promise(), { schema, mode: 'planetscale' })
