import { requestedSignInAdapter } from '@/db'
import type { NextAuthConfig } from 'next-auth'

type SignIn = NonNullable<NonNullable<NextAuthConfig['callbacks']>['signIn']>

export function authorizeBuilderSignIn(oauth: SignIn): SignIn {
	return async (params) => {
		if (params.account?.type === 'email')
			return authorizeRequestedEmail(params.user.email)
		if (!process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY']) {
			console.warn('erasure_suppression: missing_key_oauth_refused count=1')
			return false
		}
		return oauth(params)
	}
}

/** Standard builder requested email only. No new email provider is installed. */
export async function authorizeRequestedEmail(
	email: string | null | undefined,
) {
	if (!email) return false
	const existing = await requestedSignInAdapter.getUserByEmail(email)
	if (!existing && !process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY']) {
		console.warn(
			'erasure_suppression: requested_link_existing_user_required count=1',
		)
		return false
	}
	return true
}
