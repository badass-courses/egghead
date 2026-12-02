import { isSignInSuppressed } from '@/coursebuilder/erasure-suppression'
import { env } from '@/env.mjs'
import { requestedSignInAdapter } from '@/db'
import EmailProvider from 'next-auth/providers/nodemailer'
import { normalizeSuppressionEmail } from '@egghead/core/erasure-suppression'

const smtpProvider = EmailProvider({
	normalizeIdentifier: (value) => {
		const email = normalizeSuppressionEmail(value)
		if (
			!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ||
			/[,;<>()"\p{Cc}]/u.test(email)
		)
			throw new Error('Invalid email address')
		return email
	},
	from: env.NEXT_PUBLIC_SUPPORT_EMAIL,
	server: {
		host: env.EMAIL_SERVER_HOST,
		port: Number(env.EMAIL_SERVER_PORT),
		auth: {
			user: env.POSTMARK_KEY,
			pass: env.POSTMARK_KEY,
		},
	},
})

export const emailProvider = {
	...smtpProvider,
	async sendVerificationRequest(
		params: Parameters<typeof smtpProvider.sendVerificationRequest>[0],
	) {
		if (await isSignInSuppressed(params.identifier)) return
		const target = await requestedSignInAdapter.getUserByEmail(
			params.identifier,
		)
		if (!process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'] && !target) return
		if (target && (await isSignInSuppressed(target.email))) return
		return smtpProvider.sendVerificationRequest(params)
	},
}
