import { afterEach, expect, it, vi } from 'vitest'
import { Inngest, NonRetriableError, StepError, serializeError } from 'inngest'
import { suppressionHmac } from '@egghead/core/erasure-suppression'
import { userSchema } from '@coursebuilder/core/schemas/user-schema'
import { checkoutSessionCompletedEvent } from '@coursebuilder/core/schemas/stripe/checkout-session-completed'
import { courseBuilderCoreFunctions } from '@coursebuilder/server'
import {
	assertErasureWorkflowIds,
	matchesErasureWorkflowId,
} from '@/coursebuilder/erasure-workflow'
import { readFileSync } from 'node:fs'

const registered = vi.hoisted(() => ({
	erased: false,
	digest: '',
	functions: new Map<
		string,
		{
			config: { id: string; idempotency?: string }
			trigger: unknown
			handler: unknown
		}
	>(),
	dummy: (id: string) => ({ id: () => id }),
}))
vi.mock('@/inngest/inngest.server', () => ({
	inngest: {
		id: 'synthetic-registry',
		createFunction: (
			config: { id: string; idempotency?: string },
			trigger: unknown,
			handler: unknown,
		) => {
			if (registered.functions.has(config.id))
				throw new Error(`Duplicate actual registry id: ${config.id}`)
			registered.functions.set(config.id, { config, trigger, handler })
			return { id: () => config.id }
		},
	},
}))
vi.mock('@/db', () => ({
	db: {
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () =>
						registered.erased
							? [{ hmac: registered.digest, liftedAt: null }]
							: [],
				}),
			}),
		}),
	},
}))
afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})
vi.mock('@/inngest/functions/cloudinary/image-resource-created', () => ({
	imageResourceCreated: registered.dummy('image'),
}))
vi.mock('@/inngest/functions/calendar-sync', () => ({
	calendarSync: registered.dummy('calendar'),
}))
vi.mock('@/inngest/functions/instructor-invite-completed', () => ({
	instructorInviteCompleted: registered.dummy('invite-completed'),
}))
vi.mock('@/inngest/functions/instructor-invite-created', () => ({
	instructorInviteCreated: registered.dummy('invite-created'),
}))
vi.mock('@/inngest/functions/notify-slack-for-post', () => ({
	notifySlack: registered.dummy('slack'),
}))
vi.mock('@/inngest/functions/post-event-purchase', () => ({
	postEventPurchase: registered.dummy('event-purchase'),
}))
vi.mock('@/inngest/functions/sync-post-to-egghead', () => ({
	syncPostToEgghead: registered.dummy('sync-post'),
}))
vi.mock('@/inngest/functions/sync-posts-to-egghead-lessons', () => ({
	syncPostsToEggheadLessons: registered.dummy('sync-posts'),
}))
vi.mock('@/inngest/functions/video-resource-attached', () => ({
	videoResourceAttached: registered.dummy('video-attached'),
	videoResourceDetached: registered.dummy('video-detached'),
}))
vi.mock('@/inngest/functions/video-resource-created', () => ({
	syncVideoResourceData: registered.dummy('sync-video'),
}))

it('the installed SDK ids exist exactly once and the actual registry installs only the owned purchase sender', async () => {
	assertErasureWorkflowIds(courseBuilderCoreFunctions, 'synthetic-registry')
	const { inngestConfig } = await import('@/inngest/inngest.config')
	for (const id of [
		'stripe-checkout-session-completed',
		'stripe-invoice-payment-succeeded',
		'send-post-purchase-email',
	]) {
		expect(
			courseBuilderCoreFunctions.filter((fn) => fn.config.id === id),
		).toHaveLength(1)
		expect(inngestConfig.functions.filter((fn) => fn.id() === id)).toHaveLength(
			1,
		)
		const sdk = courseBuilderCoreFunctions.find((fn) => fn.config.id === id)
		const installed = registered.functions.get(id)
		if (!sdk || !installed)
			throw new Error('Missing required installed workflow')
		expect(installed.handler).not.toBe(sdk.handler)
		expect(installed.config).toMatchObject(sdk.config)
		expect(installed.trigger).toEqual(sdk.trigger)
	}
})
it('owned purchase sender preserves the installed SDK step ids, trigger and idempotency', () => {
	const sdk = courseBuilderCoreFunctions.find(
		(fn) => fn.config.id === 'send-post-purchase-email',
	)
	const owned = registered.functions.get('send-post-purchase-email')
	if (!sdk || !owned || typeof owned.handler !== 'function')
		throw new Error('Purchase sender was not registered')
	const steps = (source: string) =>
		Array.from(
			source.matchAll(/\.run\(\s*['"]([^'"]+)['"]/g),
			(match) => match[1],
		)
	expect(steps(sdk.handler.toString())).toEqual([
		'Load Purchase',
		'Load User',
		'send customer email',
	])
	expect(steps(owned.handler.toString())).toEqual(steps(sdk.handler.toString()))
	expect(owned.config.idempotency).toBe('event.data.purchaseId')
})
it.each(['checkout', 'invoice'])(
	'the actual installed %s handler fails parked after an emulated user write, including step serialization',
	async (mode) => {
		const email = 'sdk-partial@example.test'
		const key = 'synthetic-registry-partial-key'
		vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', key)
		registered.erased = false
		registered.digest = await suppressionHmac(email, key)
		const alarm = vi.spyOn(console, 'error').mockImplementation(() => {})
		await import('@/inngest/inngest.config')
		const id =
			mode === 'checkout'
				? 'stripe-checkout-session-completed'
				: 'stripe-invoice-payment-succeeded'
		const handler = registered.functions.get(id)?.handler
		if (typeof handler !== 'function')
			throw new Error('Missing actual installed guarded handler')
		const created = Date.parse('2026-11-02T00:00:00Z') / 1000
		const checkout = checkoutSessionCompletedEvent.parse({
			id: 'evt_synthetic_registry_checkout',
			created,
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_synthetic_registry',
					object: 'checkout.session',
					mode: 'payment',
					amount_subtotal: 100,
					amount_total: 100,
					created,
					currency: 'usd',
					custom_fields: [],
					customer: 'cus_synthetic_registry',
					customer_details: { address: null, email, name: null },
					livemode: false,
					metadata: {},
					payment_method_collection: 'always',
					payment_status: 'paid',
					phone_number_collection: { enabled: false },
					status: 'complete',
					success_url: 'https://example.test/success',
					total_details: {
						amount_discount: 0,
						amount_shipping: 0,
						amount_tax: 0,
					},
					payment_intent: 'pi_synthetic_registry',
					subscription: null,
				},
			},
		})
		const invoice = {
			id: 'in_synthetic_registry',
			created,
			subscription: null,
			status: 'paid',
			amount_paid: 100,
			charge: 'ch_synthetic_registry',
			customer: 'cus_synthetic_registry',
			customer_email: email,
			metadata: {},
			lines: {
				data: [
					{
						id: 'il_synthetic_registry',
						quantity: 1,
						price: { product: 'prod_synthetic_registry' },
					},
				],
			},
		}
		const user = userSchema.parse({ id: 'synthetic-registry-user', email })
		const persisted = new Map<string, typeof user>()
		const downstream = vi.fn(async () => {
			throw new Error('Financial fulfillment must not run after refusal')
		})
		const emitted = vi.fn()
		const steps: string[] = []
		const context = {
			runId: 'synthetic-registry-run',
			event: {
				id: 'synthetic-registry-event',
				data: {
					txnId: 'synthetic-registry-transaction',
					stripeEvent:
						mode === 'checkout'
							? checkout
							: {
									id: 'evt_synthetic_registry_invoice',
									created,
									type: 'invoice.payment_succeeded',
									data: { object: invoice },
								},
				},
			},
			paymentProvider: {
				options: {
					paymentsAdapter: {
						getCheckoutSession: async () => checkout.data.object,
						getInvoice: async () => invoice,
					},
				},
			},
			db: {
				getMerchantAccount: async () => ({ id: 'synthetic-registry-merchant' }),
				findOrCreateUser: async () => {
					persisted.set(user.id, user)
					registered.erased = true
					return { user, isNewUser: true }
				},
				getMerchantProduct: downstream,
				createPurchase: downstream,
			},
			step: {
				sendEvent: emitted,
				run: async (name: string, work: unknown) => {
					steps.push(name)
					// Model a prior memoized parse step; SDK ownership/write order is real.
					if (name === 'parse checkout session')
						return { email, productIdentifier: 'prod_synthetic_registry' }
					if (typeof work !== 'function')
						throw new Error('Missing actual SDK step callback')
					try {
						const result: unknown = await Reflect.apply(work, undefined, [])
						return result
					} catch (error) {
						throw new StepError(name, serializeError(error))
					}
				},
			},
		}
		const failure: unknown = await (async () => {
			const result: unknown = await Reflect.apply(handler, undefined, [context])
			return result
		})().catch((error: unknown) => error)
		expect(failure).toBeInstanceOf(NonRetriableError)
		expect(failure).toMatchObject({ message: 'erasure_parked_paid_order' })
		expect(persisted.size).toBe(1)
		expect(steps).toContain('load the user')
		expect(downstream).not.toHaveBeenCalled()
		expect(emitted).not.toHaveBeenCalled()
		expect(JSON.stringify(alarm.mock.calls)).toContain('synthetic-registry-run')
		expect(JSON.stringify(alarm.mock.calls)).not.toContain(email)
	},
)

it('Edge OpenGraph database imports exclude auth and workflow registration', () => {
	const files = [
		'src/app/api/og/[slug]/route.tsx',
		'src/app/(content)/[post]/opengraph-image.tsx',
		'src/app/(content)/posts/[slug]/opengraph-image.tsx',
	]
	for (const file of files)
		expect(readFileSync(file, 'utf8')).toContain("from '@/db/connection'")
	const connection = readFileSync('src/db/connection.ts', 'utf8')
	expect(connection).not.toMatch(
		/from ['"].*(?:inngest|erasure-workflow|auth|db\/index)/,
	)
})

it('real Inngest function ids, including app-prefixed ids, keep registration live', () => {
	const client = new Inngest({ id: 'synthetic-registry' })
	const functions = courseBuilderCoreFunctions.map((entry) =>
		client.createFunction(
			{ id: entry.config.id },
			{ event: 'synthetic/registry-id' },
			async () => null,
		),
	)
	for (const prefix of [undefined, 'synthetic-registry']) {
		expect(
			assertErasureWorkflowIds(
				functions.map((fn) => ({ config: { id: fn.id(prefix) } })),
				client.id,
			),
		).toBe(true)
	}
})

it('the live paid checker signs anew for every call instead of retaining mailbox digests', async () => {
	vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', 'synthetic-live-cache-key')
	const sign = vi.spyOn(crypto.subtle, 'sign')
	const { isSuppressedPaidIdentity } =
		await import('@/coursebuilder/erasure-suppression')
	await isSuppressedPaidIdentity('live-check@example.test', new Date())
	await isSuppressedPaidIdentity('live-check@example.test', new Date())
	expect(sign).toHaveBeenCalledTimes(2)
})

it('only the known app prefix matches; lookalike suffixes stay unknown', () => {
	const id = 'send-post-purchase-email'
	expect(matchesErasureWorkflowId(id, id, 'synthetic-registry')).toBe(true)
	expect(
		matchesErasureWorkflowId(
			`synthetic-registry-${id}`,
			id,
			'synthetic-registry',
		),
	).toBe(true)
	expect(
		matchesErasureWorkflowId(`wrong-app-${id}`, id, 'synthetic-registry'),
	).toBe(false)
	expect(
		matchesErasureWorkflowId(
			`lookalike-synthetic-registry-${id}`,
			id,
			'synthetic-registry',
		),
	).toBe(false)
})

it('registry alarms on missing or duplicate SDK ids without taking the route down', () => {
	const alarm = vi.spyOn(console, 'error').mockImplementation(() => {})
	expect(
		assertErasureWorkflowIds(
			courseBuilderCoreFunctions.filter(
				(fn) => fn.config.id !== 'stripe-invoice-payment-succeeded',
			),
			'synthetic-registry',
		),
	).toBe(false)
	expect(
		assertErasureWorkflowIds(
			[...courseBuilderCoreFunctions, ...courseBuilderCoreFunctions],
			'synthetic-registry',
		),
	).toBe(false)
	expect(alarm).toHaveBeenCalledTimes(2)
	expect(JSON.stringify(alarm.mock.calls)).toContain(
		'erasure_workflow_registry_mismatch',
	)
})

it.each(['prefixed', 'renamed'] as const)(
	'actual config never registers unguarded paid work for %s ids',
	async (mode) => {
		const fulfilled = vi.fn(async () => ({ fulfilled: true }))
		const nonPaid = vi.fn(async () => ({ status: 'non-paid-live' }))
		const paid = [
			'stripe-checkout-session-completed',
			'stripe-invoice-payment-succeeded',
		]
		const definitions = courseBuilderCoreFunctions.map((entry) =>
			paid.includes(entry.config.id)
				? {
						...entry,
						config: {
							...entry.config,
							id:
								mode === 'prefixed'
									? `synthetic-registry-${entry.config.id}`
									: `renamed-${entry.config.id.replace('stripe-', '')}`,
						},
						handler: fulfilled,
					}
				: entry.config.id === 'order-transcript'
					? { ...entry, handler: nonPaid }
					: entry,
		)
		const stockMail = courseBuilderCoreFunctions.find(
			(entry) => entry.config.id === 'send-post-purchase-email',
		)
		if (!stockMail) throw new Error('Missing installed stock mail')
		definitions.push({
			...stockMail,
			config: { ...stockMail.config, id: 'wrong-app-send-post-purchase-email' },
			handler: fulfilled,
		})
		vi.resetModules()
		registered.functions.clear()
		vi.doMock('@coursebuilder/server', () => ({
			courseBuilderCoreFunctions: definitions,
		}))
		const alarm = vi.spyOn(console, 'error').mockImplementation(() => {})
		vi.stubEnv('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY', undefined)
		try {
			await import('@/inngest/inngest.config')
			const live = registered.functions.get('order-transcript')?.handler
			expect(live).toBe(nonPaid)
			if (typeof live !== 'function')
				throw new Error('Known non-paid workflow missing')
			await expect(Reflect.apply(live, undefined, [{}])).resolves.toEqual({
				status: 'non-paid-live',
			})
			expect(nonPaid).toHaveBeenCalledOnce()
			for (const entry of definitions.filter(
				(entry) => entry.handler === fulfilled,
			)) {
				const fn = registered.functions.get(entry.config.id)?.handler
				if (typeof fn !== 'function')
					throw new Error('Paid definition did not register')
				const result: unknown = await (async () => {
					const value: unknown = await Reflect.apply(fn, undefined, [
						{
							runId: 'synthetic-registry-drift-run',
							event: { id: 'synthetic-drift-event', data: {} },
						},
					])
					return value
				})().catch((error: unknown) => error)
				expect(result).toMatchObject({
					message:
						mode === 'prefixed' &&
						entry.config.id !== 'wrong-app-send-post-purchase-email'
							? 'erasure_paid_order_configuration_missing'
							: 'erasure_unproved_workflow',
				})
			}
			expect(fulfilled).not.toHaveBeenCalled()
			if (mode === 'renamed')
				expect(JSON.stringify(alarm.mock.calls)).toContain(
					'erasure_workflow_registry_mismatch',
				)
		} finally {
			vi.doUnmock('@coursebuilder/server')
			vi.resetModules()
		}
	},
)
