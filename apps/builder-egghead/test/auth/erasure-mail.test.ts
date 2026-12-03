import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import type { SQL } from 'drizzle-orm'
import { suppressionHmac } from '@egghead/core/erasure-suppression'

it('published SDK log ingress preserves events without raw email, bodies or link credentials', async () => {
	const captured: unknown[][] = []
	vi.spyOn(console, 'debug').mockImplementation((...values: unknown[]) => {
		captured.push(values)
	})
	vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => {
		captured.push(values)
	})
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', 'synthetic-log-key')
	await import('@/coursebuilder/privacy-logger')
	const { logger } = await import('@coursebuilder/utils/logger')
	const email = 'sdk-private@example.test'
	logger.info('adapter.user.created', { email })
	logger.info('auth.verification.send-attempt', {
		email,
		url: `https://example.test/callback?token=private-token&email=${email}`,
	})
	logger.error(new Error(`invalid ${email}`), { event: 'user.deleted', email })
	await expect.poll(() => captured.length).toBe(3)
	const text = JSON.stringify(captured)
	expect(text).not.toContain(email)
	expect(text).not.toContain('private-token')
	expect(text).toContain(await suppressionHmac(email, 'synthetic-log-key'))
	expect(text).toContain('adapter.user.created')
	expect(text).toContain('auth.verification.send-attempt')
	expect(text).toContain('user.deleted')
})

const boundary = vi.hoisted(() => ({
	ledger: new Map<string, { liftedAt: Date | null }>(),
	smtp: vi.fn(async () => undefined),
	generic: vi.fn(async () => ({ status: 'sent' })),
	outage: false,
}))
vi.mock('@/db', () => ({
	requestedSignInAdapter: {
		getUserByEmail: async (email: string) =>
			email === 'returning@example.test'
				? { id: 'synthetic-existing', email }
				: null,
	},
	db: {
		select: () => ({
			from: () => ({
				where: (predicate: SQL) => ({
					limit: async () => {
						if (boundary.outage) throw new Error('Synthetic ledger unavailable')
						const query = new MySqlDialect().sqlToQuery(predicate)
						const hmac = query.params[0]
						if (typeof hmac !== 'string')
							throw new Error('Expected keyed predicate')
						const row = boundary.ledger.get(hmac)
						return row &&
							(!query.sql.includes('is null') || row.liftedAt === null)
							? [{ hmac }]
							: []
					},
				}),
			}),
		}),
	},
}))
vi.mock('@/env.mjs', () => ({
	env: {
		NEXT_PUBLIC_SUPPORT_EMAIL: 'support@example.test',
		EMAIL_SERVER_HOST: 'smtp.example.test',
		EMAIL_SERVER_PORT: '587',
		POSTMARK_KEY: 'synthetic',
	},
}))
vi.mock('next-auth/providers/nodemailer', () => ({
	default: () => ({ sendVerificationRequest: boundary.smtp }),
}))
vi.mock('@coursebuilder/utils/send-an-email', () => ({
	sendAnEmail: boundary.generic,
}))
import {
	isSuppressedRecipient,
	isSignInSuppressed,
} from '@/coursebuilder/erasure-suppression'
import { sendAnEmail } from '@/coursebuilder/send-email'
import { emailProvider } from '@/coursebuilder/email-provider'
const EMAIL = 'returning@example.test',
	KEY = 'synthetic-builder-key'

beforeEach(() => {
	boundary.ledger.clear()
	boundary.outage = false
	vi.clearAllMocks()
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', KEY)
})
afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})
const genericRequest = {
	To: EMAIL,
	Subject: 'synthetic',
	type: 'broadcast',
	Component: () => createElement('p', null, 'synthetic'),
	componentProps: {},
} satisfies Parameters<typeof sendAnEmail>[0]
const request: Parameters<typeof emailProvider.sendVerificationRequest>[0] = {
	identifier: EMAIL,
	url: 'https://example.test/synthetic',
	expires: new Date('2030-01-01'),
	token: 'synthetic',
	provider: {
		id: 'email',
		type: 'email',
		name: 'email',
		server: 'synthetic',
		from: 'support@example.test',
		maxAge: 60,
		options: {},
		sendVerificationRequest: async () => {},
	},
	theme: {},
	request: new Request('https://example.test/synthetic'),
}
it.each([null, new Date('2026-11-01')])(
	'builder lifecycle/invitation utility refuses every tombstone, lift %s',
	async (liftedAt) => {
		boundary.ledger.set(await suppressionHmac(EMAIL, KEY), { liftedAt })
		expect(await isSuppressedRecipient(EMAIL)).toBe(true)
		expect(await sendAnEmail(genericRequest)).toEqual({ status: 'erased' })
		expect(boundary.generic).not.toHaveBeenCalled()
	},
)
it('requested SMTP sign-in link accepts a lifted identity without granting generic mail', async () => {
	boundary.ledger.set(await suppressionHmac(EMAIL, KEY), {
		liftedAt: new Date('2026-11-01'),
	})
	expect(await isSignInSuppressed(EMAIL)).toBe(false)
	await emailProvider.sendVerificationRequest(request)
	expect(boundary.smtp).toHaveBeenCalledOnce()
	expect(await isSuppressedRecipient(EMAIL)).toBe(true)
})
it('requested SMTP link refuses an unlifted tombstone', async () => {
	boundary.ledger.set(await suppressionHmac(EMAIL, KEY), { liftedAt: null })
	await emailProvider.sendVerificationRequest(request)
	expect(boundary.smtp).not.toHaveBeenCalled()
})
it('builder generic mail fails closed with a counted address-free warning when key is absent', async () => {
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
	expect(await sendAnEmail(genericRequest)).toEqual({ status: 'erased' })
	expect(boundary.generic).not.toHaveBeenCalled()
	expect(warn).toHaveBeenCalledWith(
		'erasure_suppression_key_missing: non_transactional_refused count=1',
	)
})
it('SMTP requested links alone retain the missing-key compatibility policy', async () => {
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
	vi.spyOn(console, 'warn').mockImplementation(() => {})
	await emailProvider.sendVerificationRequest(request)
	expect(boundary.smtp).toHaveBeenCalledOnce()
})
it('a ledger outage never sends generic or requested SMTP mail', async () => {
	boundary.outage = true
	await expect(emailProvider.sendVerificationRequest(request)).rejects.toThrow(
		'Synthetic ledger unavailable',
	)
	await expect(sendAnEmail(genericRequest)).rejects.toThrow(
		'Synthetic ledger unavailable',
	)
	expect(boundary.smtp).not.toHaveBeenCalled()
	expect(boundary.generic).not.toHaveBeenCalled()
})
