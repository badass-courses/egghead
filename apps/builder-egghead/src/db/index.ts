import '@/coursebuilder/privacy-logger'
import {
	guardRequestedVerificationToken,
	guardVerificationToken,
} from '@egghead/core/erasure-verification'
import { terminalIdentityOperation } from '@/coursebuilder/erasure-workflow'
import {
	guardEmailOperation,
	requestedEmailLookup,
	requestedEmailCandidateLookup,
} from '@egghead/core/erasure-identity'
import { createSuppressionCheck } from '@egghead/core/erasure-suppression'
import { and, eq, isNull } from 'drizzle-orm'
import { erasureSuppression } from './erasure-suppression'
import { stripeProvider } from '@/coursebuilder/stripe-provider'
import { mysqlTable } from '@/db/mysql-table'
import { db } from './connection'
export { db } from './connection'

import { DrizzleAdapter } from '@coursebuilder/adapter-drizzle'
import type { mySqlDrizzleAdapter } from '@coursebuilder/adapter-drizzle/mysql'

import * as schema from './schema'

// Keep the existing published factory for every unwrapped port. The public
// MySQL signature supplies its type without reintroducing the old any generic.
const unguardedCourseBuilderAdapter = DrizzleAdapter<
	Parameters<typeof mySqlDrizzleAdapter>[0]
>(db, mysqlTable, stripeProvider)

function suppressionCheck(purpose: 'marketing' | 'identity' | 'send') {
	return createSuppressionCheck({
		purpose,
		key: () => process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'],
		contains: async (hmac) => {
			const rows = await db
				.select({ hmac: erasureSuppression.hmac })
				.from(erasureSuppression)
				.where(
					purpose !== 'marketing'
						? and(
								eq(erasureSuppression.hmac, hmac),
								isNull(erasureSuppression.liftedAt),
							)
						: eq(erasureSuppression.hmac, hmac),
				)
				.limit(1)
			return rows.length > 0
		},
	})
}

// Generic SDK mail never inherits a lift. A returned buyer's identity operation
// may use the account lift, but never the requested-link missing-key allowance.
const checkSdkMail = suppressionCheck('marketing')
const checkAccountIdentity = suppressionCheck('identity')
const createToken = unguardedCourseBuilderAdapter.createVerificationToken?.bind(
	unguardedCourseBuilderAdapter,
)
if (!createToken)
	throw new Error('Erasure mail guard requires the verification token adapter')
const blockRegistration = () =>
	process.env['EGGHEAD_ERASURE_BLOCK_REGISTRATION'] === 'true'
const keyConfigured = () =>
	Boolean(process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'])

const checkSdkMailRecipient = async (email: string) => {
	if (await checkSdkMail(email)) return true
	const target = await unguardedCourseBuilderAdapter.getUserByEmail?.(email)
	return target ? checkSdkMail(target.email) : false
}

export const courseBuilderAdapter = {
	...unguardedCourseBuilderAdapter,
	createVerificationToken: guardVerificationToken(
		checkSdkMailRecipient,
		createToken,
	),
	findOrCreateUser: terminalIdentityOperation(
		guardEmailOperation(
			checkAccountIdentity,
			unguardedCourseBuilderAdapter.findOrCreateUser.bind(
				unguardedCourseBuilderAdapter,
			),
			blockRegistration,
			keyConfigured,
		),
	),
	...(unguardedCourseBuilderAdapter.getUserByEmail
		? {
				getUserByEmail: terminalIdentityOperation(
					guardEmailOperation(
						checkAccountIdentity,
						unguardedCourseBuilderAdapter.getUserByEmail.bind(
							unguardedCourseBuilderAdapter,
						),
						blockRegistration,
						keyConfigured,
					),
				),
			}
		: {}),
}

const existing = unguardedCourseBuilderAdapter.getUserByEmail?.bind(
	unguardedCourseBuilderAdapter,
)
if (!existing) throw new Error('Requested email requires existing-user lookup')
const requestedLookup = requestedEmailLookup({
	keyConfigured,
	existing: requestedEmailCandidateLookup(async (email) =>
		db.select().from(schema.users).where(eq(schema.users.email, email)),
	),
	ordinary: async (email) =>
		(await courseBuilderAdapter.getUserByEmail?.(email)) ?? null,
})
const requestedPermission = suppressionCheck('send')
/** Transactional purchase mail only. Generic SDK tokens above still refuse
 * every tombstone. This strict (never quiet) token boundary honors a lift and
 * independently checks the stored SDK/NFC target before persistence. */
export const createPurchaseEmailVerificationToken = guardVerificationToken(
	async (email) => {
		if (!keyConfigured())
			throw new Error('erasure_purchase_token_configuration_missing')
		if (await requestedPermission(email)) return true
		const target = await existing(email)
		const refused = target ? await requestedPermission(target.email) : false
		if (!keyConfigured())
			throw new Error('erasure_purchase_token_configuration_missing')
		return refused
	},
	createToken,
)
/** Auth.js requested links only; SDK/commerce retain courseBuilderAdapter. */
export const requestedSignInAdapter = {
	...courseBuilderAdapter,
	...(unguardedCourseBuilderAdapter.createUser
		? {
				createUser: async (
					input: Parameters<
						NonNullable<typeof unguardedCourseBuilderAdapter.createUser>
					>[0],
				) => {
					if (!keyConfigured()) {
						console.warn(
							'erasure_suppression: requested_link_new_user_refused count=1',
						)
						throw new Error(
							'Existing account required for degraded requested email',
						)
					}
					const create = unguardedCourseBuilderAdapter.createUser?.bind(
						unguardedCourseBuilderAdapter,
					)
					if (!create) throw new Error('Auth identity creator unavailable')
					return create(input)
				},
			}
		: {}),
	...(unguardedCourseBuilderAdapter.linkAccount
		? {
				linkAccount: async (
					input: Parameters<
						NonNullable<typeof unguardedCourseBuilderAdapter.linkAccount>
					>[0],
				) => {
					if (!keyConfigured()) {
						console.warn(
							'erasure_suppression: missing_key_new_link_refused count=1',
						)
						throw new Error(
							'Existing provider link required for degraded authentication',
						)
					}
					const link = unguardedCourseBuilderAdapter.linkAccount?.bind(
						unguardedCourseBuilderAdapter,
					)
					if (!link) throw new Error('Auth account linker unavailable')
					return link(input)
				},
			}
		: {}),
	getUserByEmail: requestedLookup,
	createVerificationToken: guardRequestedVerificationToken(async (email) => {
		if (await requestedPermission(email)) return true
		const target = await requestedLookup(email)
		if (!keyConfigured() && !target) return true
		return target ? requestedPermission(target.email) : false
	}, createToken),
}
