import { guardVerificationToken } from '@egghead/core/erasure-verification'
import { guardEmailOperation } from '@egghead/core/erasure-identity'
import { createSuppressionCheck } from '@egghead/core/erasure-suppression'
import { eq } from 'drizzle-orm'
import { erasureSuppression } from './erasure-suppression'
import { stripeProvider } from '@/coursebuilder/stripe-provider'
import { mysqlTable } from '@/db/mysql-table'
import { env } from '@/env.mjs'
import { Client } from '@planetscale/database'
import { MySqlDatabase } from 'drizzle-orm/mysql-core'
import { drizzle } from 'drizzle-orm/planetscale-serverless'

import { DrizzleAdapter } from '@coursebuilder/adapter-drizzle'

import * as schema from './schema'

export const db = drizzle(
	new Client({
		url: env.DATABASE_URL,
	}),
	{ schema },
)

const unguardedCourseBuilderAdapter = DrizzleAdapter<
	MySqlDatabase<any, any, any>
>(db, mysqlTable, stripeProvider)

const checkIdentitySuppression = createSuppressionCheck({
  // Published SDK mail has no requested-link capability. Keep its default
  // token path all-tombstone and fail-closed, even after an account lift.
  purpose: 'marketing',
  key: () => process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'],
  contains: async (hmac) => {
    const rows = await db.select({ hmac: erasureSuppression.hmac }).from(erasureSuppression)
      .where(eq(erasureSuppression.hmac, hmac)).limit(1)
    return rows.length > 0
  },
})

const createToken = unguardedCourseBuilderAdapter.createVerificationToken?.bind(unguardedCourseBuilderAdapter)
if (!createToken) throw new Error('Erasure mail guard requires the verification token adapter')
const blockRegistration = () => process.env['EGGHEAD_ERASURE_BLOCK_REGISTRATION'] === 'true'

export const courseBuilderAdapter = {
  ...unguardedCourseBuilderAdapter,
  createVerificationToken: guardVerificationToken(checkIdentitySuppression, createToken),
  findOrCreateUser: guardEmailOperation(checkIdentitySuppression, unguardedCourseBuilderAdapter.findOrCreateUser.bind(unguardedCourseBuilderAdapter), blockRegistration),
  ...(unguardedCourseBuilderAdapter.getUserByEmail ? {
    getUserByEmail: guardEmailOperation(checkIdentitySuppression, unguardedCourseBuilderAdapter.getUserByEmail.bind(unguardedCourseBuilderAdapter), blockRegistration),
  } : {}),
}
