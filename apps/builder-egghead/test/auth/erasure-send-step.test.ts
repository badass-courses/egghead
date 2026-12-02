import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { NonRetriableError, StepError, serializeError } from 'inngest'
import {
	guardEmailOperation,
	ErasureIdentityRefusal,
} from '@egghead/core/erasure-identity'
import type {
	CoreInngestContext,
	CoreInngestFunctionInput,
} from '@coursebuilder/server/create-inngest-middleware'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import type { SQL } from 'drizzle-orm'
import { suppressionHmac } from '@egghead/core/erasure-suppression'
import {
	ERASURE_SENTINEL_USER_ID,
	ERASURE_SENTINEL_EMAIL,
	ErasureSentinelRefusal,
} from '@egghead/core/erasure-sentinel'
import { userSchema } from '@coursebuilder/core/schemas/user-schema'
import { merchantCustomerSchema } from '@coursebuilder/core/schemas/merchant-customer-schema'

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
	createPurchaseEmailVerificationToken: vi.fn(),
	db: {
		select: () => ({
			from: () => ({
				where: (predicate: SQL) => ({
					limit: async () => {
						const query = new MySqlDialect().sqlToQuery(predicate)
						return boundary.present &&
							query.params.includes(boundary.digest) &&
							!(boundary.lifted && query.sql.includes('is null'))
							? [
									{
										hmac: boundary.digest,
										liftedAt: boundary.lifted
											? new Date('2026-11-01T00:00:00Z')
											: null,
									},
								]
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
	vi.spyOn(console, 'error').mockImplementation(() => {})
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
it.each(['active', 'active-non-stripe', 'missing-key'])(
	'actual post-purchase caller fails rather than completing as skipped: %s',
	async (mode) => {
		await import('@/inngest/functions/post-purchase-email')
		boundary.lifted = false
		if (mode === 'missing-key')
			vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
		const ctx = {
			runId: 'synthetic-mail-run',
			event: {
				data: {
					purchaseId: 'synthetic-purchase',
					...(mode === 'active-non-stripe'
						? {}
						: { stripeEventId: 'evt_synthetic01' }),
				},
			},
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
		await expect(invoke('send-post-purchase-email', ctx)).rejects.toThrow(
			mode === 'missing-key'
				? 'erasure_paid_order_configuration_missing'
				: 'erasure_parked_paid_order',
		)
		if (mode !== 'missing-key') {
			expect(boundary.steps).toContain('send customer email')
			expect(console.error).toHaveBeenCalledWith(
				JSON.stringify({
					event: 'support_fault',
					code: 'erasure_parked_paid_order',
					retryable: false,
					name: 'erasure_parked_paid_order',
					stripeEventId:
						mode === 'active-non-stripe' ? null : 'evt_synthetic01',
					inngestRunId: 'synthetic-mail-run',
					reason: 'mail_tombstone',
				}),
			)
		} else {
			expect(boundary.steps).toEqual([])
		}
		expect(boundary.sdk).not.toHaveBeenCalled()
	},
)
it.each(['stripe', 'coupon', 'team', 'postEventPurchase', 'lifted'])(
	'actual post-purchase caller sends normally for %s without demanding a Stripe-only origin',
	async (origin) => {
		await import('@/inngest/functions/post-purchase-email')
		boundary.present = origin === 'lifted'
		await expect(
			invoke('send-post-purchase-email', {
				runId: 'synthetic-clean-run',
				event: {
					data: {
						purchaseId: 'synthetic-purchase',
						...(origin === 'stripe'
							? { stripeEventId: 'evt_synthetic03' }
							: {}),
					},
				},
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
	},
)
it('actual installed OAuth-only config does not gain a purchase email provider', async () => {
	await import('@/inngest/functions/post-purchase-email')
	boundary.present = false
	await expect(
		invoke('send-post-purchase-email', {
			runId: 'synthetic-unconfigured-run',
			event: {
				data: {
					purchaseId: 'synthetic-purchase',
					stripeEventId: 'evt_synthetic04',
				},
			},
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
	).resolves.toEqual({ status: 'skipped', reason: 'email_provider_missing' })
	expect(console.info).toHaveBeenCalledWith(
		'purchase_email_skipped reason=email_provider_missing',
	)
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
function paidContext() {
	return {
		event: {
			data: {
				stripeEvent: {
					id: 'evt_synthetic02',
					data: {
						object: { created: Date.parse('2026-11-02T00:00:00Z') / 1000 },
					},
				},
			},
		},
		runId: 'synthetic-paid-run',
		db: {
			findOrCreateUser: vi.fn<CoreInngestContext['db']['findOrCreateUser']>(),
			getUserById: vi.fn<CoreInngestContext['db']['getUserById']>(),
		},
	}
}
it('configured privacy refusal is parked after SDK error serialization, never acknowledged', async () => {
	const { terminalIdentityOperation, guardPaidOrder } =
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
		guardPaidOrder(
			async () => {
				throw replay
			},
			async () => false,
		)(paidContext()),
	).rejects.toThrow('erasure_parked_paid_order')
	expect(console.error).toHaveBeenCalledWith(
		JSON.stringify({
			event: 'support_fault',
			code: 'erasure_parked_paid_order',
			retryable: false,
			name: 'erasure_parked_paid_order',
			stripeEventId: 'evt_synthetic02',
			inngestRunId: 'synthetic-paid-run',
			reason: 'erased_identity',
		}),
	)
})
it('a partial write then refused identity is a failed parked order, not fulfilled', async () => {
	const { guardPaidOrder } = await import('@/coursebuilder/erasure-workflow')
	const context = paidContext()
	context.db.findOrCreateUser.mockRejectedValue(
		new ErasureIdentityRefusal('suppressed'),
	)
	const order = { partial: false, fulfilled: false }
	const handler = guardPaidOrder(
		async (ctx: typeof context) => {
			order.partial = true
			await ctx.db.findOrCreateUser(EMAIL)
			order.fulfilled = true
			return { fulfilled: true }
		},
		async () => false,
	)
	await expect(handler(context)).rejects.toBeInstanceOf(NonRetriableError)
	expect(order).toEqual({ partial: true, fulfilled: false })
	expect(console.error).toHaveBeenCalledWith(
		JSON.stringify({
			event: 'support_fault',
			code: 'erasure_parked_paid_order',
			retryable: false,
			name: 'erasure_parked_paid_order',
			stripeEventId: 'evt_synthetic02',
			inngestRunId: 'synthetic-paid-run',
			reason: 'erased_identity',
		}),
	)
})
it('unrelated provider faults retain their original retry behavior', async () => {
	const { terminalIdentityOperation, guardPaidOrder } =
		await import('@/coursebuilder/erasure-workflow')
	for (const message of [
		'Synthetic provider fault',
		'erasure_suppression: identity operation refused: provider detail',
	]) {
		const failure = new Error(message)
		await expect(
			guardPaidOrder(
				terminalIdentityOperation(async () => {
					throw failure
				}),
				async () => false,
			)(paidContext()),
		).rejects.toBe(failure)
	}
})
it('missing key fails retryably before writes; the same paid work completes after restoration', async () => {
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
	const { guardPaidOrder } = await import('@/coursebuilder/erasure-workflow')
	const handler = vi.fn(async () => ({ fulfilled: true }))
	const guarded = guardPaidOrder(handler, async () => false)
	const error = await guarded(paidContext()).catch((error: unknown) => error)
	expect(error).toBeInstanceOf(Error)
	expect(error).not.toBeInstanceOf(NonRetriableError)
	expect(error).toMatchObject({
		message: 'erasure_paid_order_configuration_missing',
	})
	expect(handler).not.toHaveBeenCalled()
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', KEY)
	await expect(guarded(paidContext())).resolves.toEqual({ fulfilled: true })
	expect(handler).toHaveBeenCalledOnce()
})
it('an active paid identity parks before the underlying write even with general registration blocking off', async () => {
	vi.stubEnv('EGGHEAD_ERASURE_BLOCK_REGISTRATION', 'false')
	const { guardPaidOrder } = await import('@/coursebuilder/erasure-workflow')
	const context = paidContext()
	const handler = guardPaidOrder(
		async (ctx: typeof context) => {
			await ctx.db.findOrCreateUser(EMAIL)
			return { fulfilled: true }
		},
		async () => true,
	)
	await expect(handler(context)).rejects.toThrow('erasure_parked_paid_order')
	expect(context.db.findOrCreateUser).not.toHaveBeenCalled()
	expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
		EMAIL,
	)
})
it('paid checkout/invoice envelope preserves SDK step id and payload while adding verified Stripe provenance', async () => {
	const { guardPaidOrder } = await import('@/coursebuilder/erasure-workflow')
	const sendEvent = vi
		.fn<CoreInngestFunctionInput['step']['sendEvent']>()
		.mockResolvedValue({ ids: ['synthetic-child'] })
	const context = { ...paidContext(), step: { sendEvent } }
	const original = {
		name: 'commerce/new-purchase-created' as const,
		data: {
			purchaseId: 'synthetic-purchase',
			productType: 'self-paced' as const,
			checkoutSessionId: 'cs_synthetic01',
		},
	}
	const handler = guardPaidOrder(
		async (ctx: typeof context) =>
			ctx.step.sendEvent('original-sdk-step-id', original),
		async () => false,
	)
	await expect(handler(context)).resolves.toEqual({ ids: ['synthetic-child'] })
	expect(sendEvent).toHaveBeenCalledWith('original-sdk-step-id', {
		...original,
		data: { ...original.data, stripeEventId: 'evt_synthetic02' },
	})
	expect(original.data).not.toHaveProperty('stripeEventId')
})
it.each([{ checkoutSessionId: 'cs_legacy01' }, { invoiceId: 'in_legacy01' }])(
	'a purchase-mail child with legacy references follows the ordinary provider-unavailable path: %j',
	async (reference) => {
		await import('@/inngest/functions/post-purchase-email')
		boundary.present = false
		const getUserById = vi.fn(async () => ({
			id: 'synthetic-user',
			email: EMAIL,
		}))
		const outcome = await invoke('send-post-purchase-email', {
			event: {
				id: 'synthetic-legacy-event',
				data: { purchaseId: 'synthetic-purchase', ...reference },
			},
			runId: 'synthetic-legacy-run',
			step,
			db: {
				getPurchase: async () => ({ userId: 'synthetic-user', fields: {} }),
				getUserById,
			},
			siteRootUrl: 'https://example.test',
			getAuthConfig: () => ({ providers: [] }),
		})
		expect(outcome).toEqual({
			status: 'skipped',
			reason: 'email_provider_missing',
		})
		expect(getUserById).toHaveBeenCalledWith('synthetic-user')
		expect(boundary.sdk).not.toHaveBeenCalled()
		expect(console.error).not.toHaveBeenCalled()
	},
)
it('paid work without a real run reference parks as missing origin before its handler', async () => {
	const { guardPaidOrder } = await import('@/coursebuilder/erasure-workflow')
	const handler = vi.fn(async () => ({ fulfilled: true }))
	await expect(
		guardPaidOrder(handler, async () => false)({ ...paidContext(), runId: '' }),
	).rejects.toMatchObject({
		name: 'NonRetriableError',
		message: 'erasure_paid_order_origin_missing',
	})
	expect(handler).not.toHaveBeenCalled()
})

it('a missing key on non-paid identity work has its own retryable error code', async () => {
	const { terminalIdentityOperation } =
		await import('@/coursebuilder/erasure-workflow')
	const operation = terminalIdentityOperation(async () => {
		throw new ErasureIdentityRefusal('configuration')
	})
	const failure = await operation().catch((error: unknown) => error)
	expect(failure).toBeInstanceOf(Error)
	expect(failure).not.toBeInstanceOf(NonRetriableError)
	expect(failure).toMatchObject({
		message: 'erasure_identity_configuration_missing',
	})
})

it('a sentinel metadata owner parks before any identity lookup or fulfillment', async () => {
	const { guardPaidOrder } = await import('@/coursebuilder/erasure-workflow')
	const context = paidContext()
	let fulfilled = false
	const handler = guardPaidOrder(
		async (ctx: typeof context) => {
			await ctx.db.getUserById(ERASURE_SENTINEL_USER_ID)
			fulfilled = true
		},
		async () => false,
	)
	await expect(handler(context)).rejects.toMatchObject({
		name: 'NonRetriableError',
		message: 'erasure_parked_paid_order',
	})
	expect(context.db.getUserById).not.toHaveBeenCalled()
	expect(fulfilled).toBe(false)
})

it('a stored reserved email parks even when its returned user id is not the sentinel', async () => {
	const { guardPaidOrder } = await import('@/coursebuilder/erasure-workflow')
	const context = paidContext()
	context.db.getUserById.mockResolvedValue(
		userSchema.parse({
			id: 'synthetic-other-id',
			email: ERASURE_SENTINEL_EMAIL,
		}),
	)
	let fulfilled = false
	await expect(
		guardPaidOrder(
			async (ctx: typeof context) => {
				await ctx.db.getUserById('synthetic-other-id')
				fulfilled = true
			},
			async () => false,
		)(context),
	).rejects.toBeInstanceOf(NonRetriableError)
	expect(fulfilled).toBe(false)
})

it('an existing Stripe customer mapped to the sentinel parks at the merchant-customer step with only an opaque reference', async () => {
	const { guardPaidOrder } = await import('@/coursebuilder/erasure-workflow')
	const base = paidContext()
	const user = userSchema.parse({
		id: 'synthetic-clean-paid-user',
		email: 'clean-paid@example.test',
	})
	const customer = merchantCustomerSchema.parse({
		id: 'synthetic-merchant-customer',
		userId: ERASURE_SENTINEL_USER_ID,
		merchantAccountId: 'synthetic-merchant',
		identifier: 'cus_synthetic_sentinel',
		createdAt: new Date('2026-11-02T00:00:00Z'),
	})
	const lookup = vi
		.fn<CoreInngestContext['db']['findOrCreateMerchantCustomer']>()
		.mockResolvedValue(customer)
	const context = {
		...base,
		db: { ...base.db, findOrCreateMerchantCustomer: lookup },
	}
	let fulfilled = false
	const handler = guardPaidOrder(
		async (ctx: typeof context) => {
			await ctx.db.findOrCreateMerchantCustomer({
				user,
				identifier: customer.identifier,
				merchantAccountId: customer.merchantAccountId,
			})
			fulfilled = true
		},
		async () => false,
	)
	await expect(handler(context)).rejects.toBeInstanceOf(NonRetriableError)
	expect(lookup).toHaveBeenCalledOnce()
	expect(fulfilled).toBe(false)
	expect(base.db.getUserById).not.toHaveBeenCalled()
	const alarm: unknown = JSON.parse(
		String(vi.mocked(console.error).mock.calls.at(-1)?.[0]),
	)
	expect(alarm).toMatchObject({
		event: 'support_fault',
		code: 'erasure_parked_paid_order',
		reason: 'erasure_sentinel_user',
		retryable: false,
		stripeEventId: 'evt_synthetic02',
		inngestRunId: 'synthetic-paid-run',
	})
	const ref: unknown =
		typeof alarm === 'object' && alarm !== null
			? Reflect.get(alarm, 'customerRef')
			: undefined
	expect(ref).toMatch(/^[a-f0-9]{24}$/)
	expect(JSON.stringify(alarm)).not.toContain(customer.identifier)
	expect(JSON.stringify(alarm)).not.toContain(user.id)
	expect(JSON.stringify(alarm)).not.toContain(user.email)
})

it('the real purchase-mail caller never looks up or sends to the reserved sentinel', async () => {
	await import('@/inngest/functions/post-purchase-email')
	const getUserById = vi.fn()
	await expect(
		invoke('send-post-purchase-email', {
			runId: 'synthetic-sentinel-mail',
			event: {
				data: {
					purchaseId: 'synthetic-purchase',
					stripeEventId: 'evt_synthetic_sentinel',
				},
			},
			step,
			db: {
				getPurchase: async () => ({
					id: 'synthetic-purchase',
					userId: ERASURE_SENTINEL_USER_ID,
					fields: {},
				}),
				getUserById,
			},
		}),
	).rejects.toThrow('erasure_parked_paid_order')
	expect(getUserById).not.toHaveBeenCalled()
	expect(boundary.sdk).not.toHaveBeenCalled()
	expect(boundary.provider).not.toHaveBeenCalled()
})

it('typed sentinel refusal and a serialized parked step both remain non-retryable', async () => {
	const { guardPaidOrder } = await import('@/coursebuilder/erasure-workflow')
	for (const failure of [
		new ErasureSentinelRefusal(),
		new StepError(
			'sentinel-step',
			serializeError(new NonRetriableError('erasure_parked_paid_order')),
		),
	]) {
		const result = await guardPaidOrder(
			async () => {
				throw failure
			},
			async () => false,
		)(paidContext()).catch((error: unknown) => error)
		expect(result).toBeInstanceOf(NonRetriableError)
		expect(result).toMatchObject({ message: 'erasure_parked_paid_order' })
	}
})

it.each([
	{
		label: 'before',
		created: Date.parse('2026-10-31T23:59:59Z') / 1000,
		parked: true,
	},
	{
		label: 'equal',
		created: Date.parse('2026-11-01T00:00:00Z') / 1000,
		parked: true,
	},
	{
		label: 'after',
		created: Date.parse('2026-11-01T00:00:01Z') / 1000,
		parked: false,
	},
	{ label: 'missing', created: undefined, parked: true },
])(
	'native paid work uses signed object creation, never later event/processing time: $label',
	async ({ created, parked }) => {
		const { guardPaidOrder } = await import('@/coursebuilder/erasure-workflow')
		const { isSuppressedPaidIdentity } =
			await import('@/coursebuilder/erasure-suppression')
		const base = paidContext()
		base.db.getUserById.mockResolvedValue(
			userSchema.parse({ id: 'synthetic-paid-owner', email: EMAIL }),
		)
		const context = {
			...base,
			event: {
				data: {
					stripeEvent: {
						id: 'evt_synthetic_created',
						created: Date.parse('2030-01-01T00:00:00Z') / 1000,
						data: { object: created === undefined ? {} : { created } },
					},
				},
			},
		}
		let fulfilled = false
		const handler = guardPaidOrder(async (ctx: typeof context) => {
			await ctx.db.getUserById('synthetic-paid-owner')
			fulfilled = true
			return { fulfilled: true }
		}, isSuppressedPaidIdentity)
		if (parked)
			await expect(handler(context)).rejects.toBeInstanceOf(NonRetriableError)
		else await expect(handler(context)).resolves.toEqual({ fulfilled: true })
		expect(fulfilled).toBe(!parked)
		if (created === undefined)
			expect(base.db.getUserById).not.toHaveBeenCalled()
		expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
			EMAIL,
		)
	},
)
