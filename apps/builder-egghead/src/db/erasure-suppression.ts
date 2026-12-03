import { sql } from 'drizzle-orm'
import { mysqlTable, timestamp, varchar } from 'drizzle-orm/mysql-core'

export const erasureSuppression = mysqlTable('egghead_ErasureSuppression', {
	hmac: varchar('hmac', { length: 64 }).primaryKey(),
	source: varchar('source', { length: 64 }).notNull(),
	createdAt: timestamp('createdAt', { mode: 'date', fsp: 3 })
		.defaultNow()
		.notNull(),
	liftedAt: timestamp('liftedAt', { mode: 'date', fsp: 3 }),
	liftedSource: varchar('liftedSource', { length: 64 }),
	selfSignInRequestedAt: timestamp('selfSignInRequestedAt', {
		mode: 'date',
		fsp: 3,
	}),
	selfSignInExpiresAt: timestamp('selfSignInExpiresAt', {
		mode: 'date',
		fsp: 3,
	}),
	selfSignInNonce: varchar('selfSignInNonce', { length: 64 }),
	selfSignInTokenHash: varchar('selfSignInTokenHash', { length: 255 }),
})

// TIMESTAMP is session-rendered; UNIX_TIMESTAMP is an absolute UTC epoch.
export const suppressionLiftUtc =
	sql`UNIX_TIMESTAMP(${erasureSuppression.liftedAt})`.mapWith({
		mapFromDriverValue(value: unknown) {
			if (value === null) return null
			const seconds = Number(value)
			if (!Number.isFinite(seconds))
				throw new Error('Invalid suppression lift epoch')
			return new Date(seconds * 1000)
		},
	})
