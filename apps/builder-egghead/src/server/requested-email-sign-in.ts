import { requestedSignInAdapter } from '@/db'
import { isSignInSuppressed } from '@/coursebuilder/erasure-suppression'
import { existingLinkedOAuth } from '@egghead/core/erasure-identity'
import type { NextAuthConfig } from 'next-auth'

type SignIn = NonNullable<NonNullable<NextAuthConfig['callbacks']>['signIn']>

export function authorizeBuilderSignIn(oauth: SignIn): SignIn {
	return async (params) => {
		if (params.account?.type === 'email')
			return authorizeRequestedEmail(
				params.user.email,
				params.email?.verificationRequest === true,
			)
		if (!process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY']) {
			const linked = await existingLinkedOAuth({
				account: params.account,
				userId: params.user.id,
				getLinked: async (account) =>
					requestedSignInAdapter.getUserByAccount?.(account),
			})
			if (!linked)
				console.warn(
					'erasure_suppression: missing_key_new_user_or_link_refused count=1',
				)
			return linked
		}
		return oauth(params)
	}
}

/** Standard builder requested email only. No new email provider is installed. */
export async function authorizeRequestedEmail(
	email: string | null | undefined,
	verificationRequest = false,
) {
	if (!email) return false
	// Quiet token/provider refusal preserves the public verify-request response.
	if (verificationRequest) return true
	if (
		process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'] &&
		(await isSignInSuppressed(email))
	)
		return false
	const existing = await requestedSignInAdapter.getUserByEmail(email)
	if (!existing && !process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY']) {
		console.warn(
			'erasure_suppression: requested_link_existing_user_required count=1',
		)
		return false
	}
	return true
}
