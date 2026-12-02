import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { NonRetriableError, StepError, serializeError } from 'inngest'
import { guardEmailOperation } from '@egghead/core/erasure-identity'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import type { SQL } from 'drizzle-orm'
import { suppressionHmac } from '@egghead/core/erasure-suppression'

const boundary = vi.hoisted(() => ({
	handlers: new Map<string, unknown>(),
	present: true,
	lifted: true,
	digest: '',
	sdk: vi.fn(async () => undefined),
	provider: vi.fn(async () => undefined),
	steps: new Array<string>(),
}))
vi.mock('@/inngest/inngest.server', () => ({
	inngest: {
		createFunction: (
			config: { id: string },
			_trigger: unknown,
			handler: unknown,
		) => {
			boundary.handlers.set(config.id, handler)
			return { id: config.id }
		},
	},
}))
vi.mock('@/db', () => ({
	db: {
		select: () => ({
			from: () => ({
				where: (predicate: SQL) => ({
					limit: async () => {
						const query = new MySqlDialect().sqlToQuery(predicate)
						return boundary.present &&
							query.params.includes(boundary.digest) &&
							!(boundary.lifted && query.sql.includes('is null'))
							? [{ hmac: boundary.digest }]
							: []
					},
				}),
			}),
		}),
		insert: () => ({
			values: async () => {
				boundary.present = true
				boundary.lifted = true
			},
		}),
	},
}))
vi.mock('@coursebuilder/email/send-server-email', () => ({
	sendServerEmail: boundary.sdk,
}))
vi.mock('@coursebuilder/utils/send-an-email', () => ({
	sendAnEmail: boundary.provider,
}))
vi.mock('@/emails/basic-email', () => ({ default: () => null }))
vi.mock('@/emails/instructor-invite-email', () => ({ default: () => null }))
const EMAIL = 'step-recipient@example.test'
const KEY = 'synthetic-send-step-key'
beforeEach(async () => {
	vi.stubEnv('NEXT_PUBLIC_APP_NAME', 'egghead')
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', KEY)
	boundary.digest = await suppressionHmac(EMAIL, KEY)
	boundary.present = true
	boundary.lifted = true
	boundary.steps.length = 0
	vi.clearAllMocks()
	vi.spyOn(console, 'info').mockImplementation(() => {})
	vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})
async function invoke(id: string, ctx: object) {
	const fn = boundary.handlers.get(id)
	if (typeof fn !== 'function')
		throw new Error('Missing real registered application handler')
	const result: unknown = await Reflect.apply(fn, undefined, [ctx])
	return result
}
const step = {
	run: async (name: string, work: () => Promise<unknown>) => {
		boundary.steps.push(name)
		return work()
	},
}
it.each(['lifted', 'missing-key'])(
	'actual post-purchase caller logs skipped before SDK and does not reject: %s',
	async (mode) => {
		await import('@/inngest/functions/post-purchase-email')
		if (mode === 'missing-key')
			vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
		const ctx = {
			event: { data: { purchaseId: 'synthetic-purchase' } },
			step,
			db: {
				getPurchase: async () => ({
					id: 'synthetic-purchase',
					userId: 'synthetic-user',
					fields: {},
				}),
				getUserById: async () => ({ id: 'synthetic-user', email: EMAIL }),
			},
			siteRootUrl: 'https://example.test',
			emailProvider: { id: 'synthetic' },
			getAuthConfig: () => ({}),
		}
		await expect(invoke('send-post-purchase-email', ctx)).resolves.toEqual({
			status: 'skipped',
			reason: 'erasure_suppression',
		})
		expect(boundary.steps).toContain('send customer email')
		expect(boundary.sdk).not.toHaveBeenCalled()
		expect(console.info).toHaveBeenCalledWith(
			'erasure_suppression: purchase_mail_skipped count=1',
		)
	},
)
it('actual post-purchase caller has a clean-recipient positive control', async () => {
	await import('@/inngest/functions/post-purchase-email')
	boundary.present = false
	await expect(
		invoke('send-post-purchase-email', {
			event: { data: { purchaseId: 'synthetic-purchase' } },
			step,
			db: {
				getPurchase: async () => ({
					id: 'synthetic-purchase',
					userId: 'synthetic-user',
					fields: {},
				}),
				getUserById: async () => ({ id: 'synthetic-user', email: EMAIL }),
			},
			siteRootUrl: 'https://example.test',
			getAuthConfig: () => ({
				providers: [
					{ id: 'synthetic', name: 'Synthetic test provider', type: 'email' },
				],
			}),
		}),
	).resolves.toEqual({ status: 'sent' })
	expect(boundary.sdk).toHaveBeenCalledOnce()
})
it('actual installed OAuth-only config does not gain a purchase email provider', async () => {
	await import('@/inngest/functions/post-purchase-email')
	boundary.present = false
	await expect(
		invoke('send-post-purchase-email', {
			event: { data: { purchaseId: 'synthetic-purchase' } },
			step,
			db: {
				getPurchase: async () => ({
					id: 'synthetic-purchase',
					userId: 'synthetic-user',
					fields: {},
				}),
				getUserById: async () => ({ email: EMAIL }),
			},
			siteRootUrl: 'https://example.test',
			getAuthConfig: () => ({ providers: [{ id: 'egghead', type: 'oauth' }] }),
		}),
	).resolves.toEqual({
		status: 'skipped',
		reason: 'email_provider_unavailable',
	})
	expect(boundary.sdk).not.toHaveBeenCalled()
})
it('real invitation send step rechecks a late lifted tombstone before the provider', async () => {
	await import('@/inngest/functions/instructor-invite-created')
	boundary.present = false
	await invoke('instructor invite created', {
		event: { data: { email: EMAIL, invitedById: 'synthetic-owner' } },
		step,
	})
	expect(boundary.steps).toContain('create invite')
	expect(boundary.steps).toContain('send the invite email')
	expect(boundary.provider).not.toHaveBeenCalled()
})
it('configured privacy refusal is non-retryable inside the SDK step and acknowledged after its real serialization/replay', async () => {
	const { terminalIdentityOperation, guardMissingKeyCreation } =
		await import('@/coursebuilder/erasure-workflow')
	const create = vi.fn(async () => ({ email: EMAIL }))
	const blocked = terminalIdentityOperation(
		guardEmailOperation(
			async () => true,
			create,
			() => true,
			() => true,
		),
	)
	const error = await blocked(EMAIL).then(
		() => undefined,
		(failure: unknown) => failure,
	)
	expect(error).toBeInstanceOf(NonRetriableError)
	expect(create).not.toHaveBeenCalled()
	const replay = new StepError('create-user', serializeError(error))
	await expect(
		guardMissingKeyCreation(async () => {
			throw replay
		})(),
	).resolves.toEqual({ status: 'skipped', reason: 'erasure_suppression' })
	expect(console.warn).toHaveBeenCalledWith(
		'erasure_suppression: user_creation_workflow_skipped count=1',
	)
})
it('unrelated provider faults still propagate and retain their retry behavior', async () => {
	const { terminalIdentityOperation, guardMissingKeyCreation } =
		await import('@/coursebuilder/erasure-workflow')
	for (const message of [
		'Synthetic provider fault',
		'erasure_suppression: identity operation refused: provider detail',
	]) {
		const failure = new Error(message)
		await expect(
			guardMissingKeyCreation(
				terminalIdentityOperation(async () => {
					throw failure
				}),
			)(),
		).rejects.toBe(failure)
	}
})
it('the registered checkout/invoice creation guard acknowledges missing key without invoking or throwing', async () => {
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
	const { guardMissingKeyCreation } =
		await import('@/coursebuilder/erasure-workflow')
	const handler = vi.fn(async () => {
		throw new Error('Must not create a user')
	})
	await expect(guardMissingKeyCreation(handler)()).resolves.toEqual({
		status: 'skipped',
		reason: 'erasure_key_missing',
	})
	expect(handler).not.toHaveBeenCalled()
	expect(console.warn).toHaveBeenCalledWith(
		'erasure_suppression: missing_key_user_creation_workflow_skipped count=1',
	)
})
