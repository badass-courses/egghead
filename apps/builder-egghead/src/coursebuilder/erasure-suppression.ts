import {
	createSuppressionCheck,
	suppressionSnapshotContains,
} from '@egghead/core/erasure-suppression'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@/db'
import {
	erasureSuppression,
	suppressionLiftUtc,
} from '@/db/erasure-suppression'

function recipientCheck(purpose: 'send' | 'marketing' | 'import') {
	return createSuppressionCheck({
		purpose,
		key: () => process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'],
		contains: async (hmac, sourceCreatedAt) => {
			const rows = await db
				.select({
					hmac: erasureSuppression.hmac,
					liftedAt: suppressionLiftUtc,
				})
				.from(erasureSuppression)
				.where(
					purpose === 'send'
						? and(
								eq(erasureSuppression.hmac, hmac),
								isNull(erasureSuppression.liftedAt),
							)
						: eq(erasureSuppression.hmac, hmac),
				)
				.limit(1)
			if (purpose === 'import')
				return suppressionSnapshotContains(rows)(hmac, sourceCreatedAt)
			return rows.length > 0
		},
	})
}

/** Marketing, lifecycle, invitations and external identify never inherit a lift. */
export const isSuppressedRecipient = recipientCheck('marketing')

/** Paid identity writes also refuse pre-lift/unproved historical replays,
 * regardless of the optional general registration block. The boundary supplies
 * original Stripe record creation, never processing/publication time.
 */
export const isSuppressedPaidIdentity = recipientCheck('import')

/** Requested sign-in links and transactional purchase mail honor account lifts.
 * Generic marketing/lifecycle senders above still refuse all tombstones. */
export const isSignInSuppressed = recipientCheck('send')
export const isPurchaseEmailSuppressed = recipientCheck('send')
