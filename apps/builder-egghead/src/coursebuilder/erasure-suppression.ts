import {
	createSuppressionCheck,
	suppressionSnapshotContains,
} from '@egghead/core/erasure-suppression'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@/db'
import { erasureSuppression } from '@/db/erasure-suppression'

function recipientCheck(purpose: 'send' | 'marketing' | 'import') {
	return createSuppressionCheck({
		purpose,
		key: () => process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'],
		contains: async (hmac, sourceCreatedAt) => {
			const rows = await db
				.select({
					hmac: erasureSuppression.hmac,
					liftedAt: erasureSuppression.liftedAt,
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

/** Only the SMTP requested-sign-in-link provider uses account-lift permission. */
export const isSignInSuppressed = recipientCheck('send')
