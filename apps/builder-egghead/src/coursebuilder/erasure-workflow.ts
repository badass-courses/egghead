import { refuseUnconfiguredUserCreation } from '@egghead/core/erasure-suppression'
import {
	ErasureIdentityRefusal,
	erasureIdentityRefusalReason,
	isErasureIdentityRefusal,
} from '@egghead/core/erasure-identity'
import { NonRetriableError } from 'inngest'

/** Mark the actual SDK step non-retryable, before its replay boundary. */
export function terminalIdentityOperation<Args extends unknown[], Result>(
	operation: (...args: Args) => Result | Promise<Result>,
) {
	return async (...args: Args) => {
		try {
			return await operation(...args)
		} catch (error) {
			const reason = erasureIdentityRefusalReason(error)
			if (!reason) throw error
			console.warn('erasure_suppression: identity_operation_refused count=1')
			throw new NonRetriableError(new ErasureIdentityRefusal(reason).message, {
				cause: error,
			})
		}
	}
}

/** Installed checkout/invoice creation workflows acknowledge configuration
 * refusal once. No exception/retry loop, provider call or identity write. */
export function guardMissingKeyCreation<Args extends unknown[], Result>(
	operation: (...args: Args) => Result | Promise<Result>,
) {
	return async (...args: Args) => {
		const skipped = refuseUnconfiguredUserCreation(
			process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'],
		)
		if (skipped) return skipped
		try {
			return await operation(...args)
		} catch (error) {
			if (!isErasureIdentityRefusal(error)) throw error
			console.warn(
				'erasure_suppression: user_creation_workflow_skipped count=1',
			)
			return { status: 'skipped', reason: 'erasure_suppression' } as const
		}
	}
}
