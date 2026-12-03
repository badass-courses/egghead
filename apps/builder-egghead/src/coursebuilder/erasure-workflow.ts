import { type SuppressionCheck } from '@egghead/core/erasure-suppression'
import {
	ERASURE_PAID_ORDER_PARKED,
	ErasureSentinelRefusal,
	erasureSentinelSupportFault,
	isErasureSentinelUser,
	type ErasureSentinelSupportFault,
} from '@egghead/core/erasure-sentinel'
import {
	ErasureIdentityRefusal,
	erasureIdentityRefusalReason,
} from '@egghead/core/erasure-identity'
import type {
	CoreInngestContext,
	CoreInngestFunctionInput,
} from '@coursebuilder/server/create-inngest-middleware'
import { NEW_PURCHASE_CREATED_EVENT } from '@coursebuilder/core/events/commerce'
import { NonRetriableError, StepError } from 'inngest'
import { z } from 'zod'

export const PARKED_PAID_ORDER = ERASURE_PAID_ORDER_PARKED

// Reviewed non-paid stock inventory from server/commerce 0.2.3. New SDK ids
// are unknown, never inferred to be safe from an arbitrary suffix.
export const knownNonPaidWorkflowIds = [
	'transcript-ready-event',
	'add-srt-mux-asset',
	'order-transcript',
	'remove-video-after-completed',
	'mux-video-asset-error',
	'mux-video-asset-ready',
	'video-uploaded',
	'auto-generate-post-seo-description',
	'stripe-customer-subscription-created',
	'stripe-customer-subscription-updated',
	'send-post-purchase-slack',
	'resource-chat',
	'update-purchase-status',
] as const

export function matchesErasureWorkflowId(
	actual: string,
	expected: string,
	appId: string,
) {
	return actual === expected || actual === `${appId}-${expected}`
}

export function parkUnprovedWorkflow(scope: PaidOrderScope): never {
	console.error(
		JSON.stringify({
			event: 'support_fault',
			code: 'erasure_unproved_workflow',
			inngestRunId: scope.runId,
			inngestEventId: scope.event.id ?? null,
		}),
	)
	throw new NonRetriableError('erasure_unproved_workflow')
}

/** Assert the published inventory before filtering or wrapping it. A renamed
 * SDK workflow must alarm at registration, not silently lose its boundary.
 */
export function assertErasureWorkflowIds(
	functions: readonly { config: { id: string } }[],
	appId: string,
) {
	const mismatches = [
		'stripe-checkout-session-completed',
		'stripe-invoice-payment-succeeded',
		'send-post-purchase-email',
	].filter(
		(id) =>
			functions.filter((entry) =>
				matchesErasureWorkflowId(entry.config.id, id, appId),
			).length !== 1,
	)
	if (mismatches.length > 0) {
		// Registration must stay live even after SDK identifier changes. Alarm
		// without throwing at module load or silently dropping a workflow.
		console.error(
			JSON.stringify({
				event: 'support_fault',
				code: 'erasure_workflow_registry_mismatch',
				count: mismatches.length,
			}),
		)
		return false
	}
	return true
}

const eventReference = z.object({
	stripeEventId: z
		.string()
		.regex(/^evt_[A-Za-z0-9_]+$/)
		.optional(),
	stripeEvent: z
		.object({ id: z.string().regex(/^evt_[A-Za-z0-9_]+$/) })
		.optional(),
	checkoutSessionId: z
		.string()
		.regex(/^cs_[A-Za-z0-9_]+$/)
		.nullable()
		.optional(),
	invoiceId: z
		.string()
		.regex(/^in_[A-Za-z0-9_]+$/)
		.optional(),
})
export type PaidOrderScope = {
	event: { id?: string; data: unknown }
	runId: string
}

const sentinelIdentity = z.object({
	id: z.string().nullable().optional(),
	email: z.string().nullable().optional(),
	userId: z.string().nullable().optional(),
	user: z
		.object({
			id: z.string().nullable().optional(),
			email: z.string().nullable().optional(),
		})
		.nullable()
		.optional(),
})
const customerIdentifier = z.string().regex(/^cus_[A-Za-z0-9_]+$/)
const sentinelCustomer = z.union([
	z
		.object({ identifier: customerIdentifier })
		.transform((value) => value.identifier),
	z.object({ id: customerIdentifier }).transform((value) => value.id),
])
const eventCustomer = z.object({
	stripeEvent: z.object({
		data: z.object({
			object: z.object({
				customer: z.union([
					customerIdentifier,
					z.object({ id: customerIdentifier }).transform((value) => value.id),
				]),
			}),
		}),
	}),
})

/** Stored customer/user markers are not buyers, even when their placeholder
 * address has no email tombstone. Never log the raw marker or customer id. */
export async function assertPaidOrderNotSentinel(
	scope: PaidOrderScope,
	value: unknown,
): Promise<void> {
	const parsed = sentinelIdentity.safeParse(value)
	const refused =
		typeof value === 'string'
			? isErasureSentinelUser(value)
			: parsed.success &&
				(isErasureSentinelUser(parsed.data.id) ||
					isErasureSentinelUser(parsed.data.email) ||
					isErasureSentinelUser(parsed.data.userId) ||
					isErasureSentinelUser(parsed.data.user?.id) ||
					isErasureSentinelUser(parsed.data.user?.email))
	if (!refused) return
	assertPaidOrderConfiguration(scope)
	const direct = sentinelCustomer.safeParse(value)
	const fromEvent = eventCustomer.safeParse(scope.event.data)
	const customerId = direct.success
		? direct.data
		: fromEvent.success
			? fromEvent.data.stripeEvent.data.object.customer
			: undefined
	// Child purchase envelopes need not expose a customer id. Their real Stripe
	// event/run references remain sufficient; do not invent a customer reference.
	const fault = customerId
		? await erasureSentinelSupportFault({
				customerId,
				key: process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'],
			})
		: undefined
	parkPaidOrder(scope, 'erasure_sentinel_user', fault)
}

function retryPaidOrderConfiguration(scope: PaidOrderScope): never {
	const parsed = eventReference.safeParse(scope.event.data)
	console.error(
		JSON.stringify({
			name: 'erasure_paid_order_configuration_missing',
			stripeEventId: parsed.success
				? (parsed.data.stripeEvent?.id ?? parsed.data.stripeEventId ?? null)
				: null,
			checkoutSessionId: parsed.success
				? (parsed.data.checkoutSessionId ?? null)
				: null,
			invoiceId: parsed.success ? (parsed.data.invoiceId ?? null) : null,
			inngestRunId: scope.runId,
			inngestEventId: scope.event.id ?? null,
			reason: 'suppression_key_missing',
		}),
	)
	throw new Error('erasure_paid_order_configuration_missing')
}

export function assertPaidOrderConfiguration(scope: PaidOrderScope): void {
	if (!process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'])
		retryPaidOrderConfiguration(scope)
}

export function requirePaidOrderOrigin(scope: PaidOrderScope): string {
	const parsed = eventReference.safeParse(scope.event.data)
	const id = parsed.success
		? (parsed.data.stripeEvent?.id ?? parsed.data.stripeEventId)
		: undefined
	if (id && z.string().trim().min(1).safeParse(scope.runId).success) return id
	console.error(
		JSON.stringify({
			name: 'erasure_paid_order_origin_missing',
			inngestRunId: scope.runId,
			inngestEventId: scope.event.id ?? null,
			checkoutSessionId: parsed.success
				? (parsed.data.checkoutSessionId ?? null)
				: null,
			invoiceId: parsed.success ? (parsed.data.invoiceId ?? null) : null,
			reason: 'stripe_event_or_run_provenance_missing',
		}),
	)
	// An automatic retry cannot repair a legacy/manual event envelope. The
	// desk resolves these Stripe references and explicitly replays the event.
	throw new NonRetriableError('erasure_paid_order_origin_missing')
}

const outgoingEvent = z.looseObject({
	name: z.string(),
	data: z.looseObject({}),
})

/** SDK type boundary: this is a shape-preserving envelope augmentation, not
 * a new event or step. Keep every original field, tuple position and id. The
 * published SDK's child payload lacks provenance; its static schema cannot
 * express the application's additional stripeEventId field.
 */
function purchaseEventWithOrigin<Payload>(
	payload: Payload,
	stripeEventId: string,
): Payload {
	const enrich = (value: unknown): unknown => {
		const parsed = outgoingEvent.safeParse(value)
		if (!parsed.success || parsed.data.name !== NEW_PURCHASE_CREATED_EVENT)
			return value
		return {
			...parsed.data,
			data: { ...parsed.data.data, stripeEventId },
		}
	}
	const enriched: unknown = Array.isArray(payload)
		? payload.map(enrich)
		: enrich(payload)
	return enriched as Payload
}

/** No address, buyer id, error text or event body leaves this boundary.
 * Parked means FAILED, never a successful return. The original Stripe event
 * and shadow store, not the Inngest trace retention, are the durable source.
 */
export function parkPaidOrder(
	scope: PaidOrderScope,
	reason:
		| 'erased_identity'
		| 'mail_tombstone'
		| 'missing_identity'
		| 'erasure_sentinel_user'
		| 'source_creation_unproved',
	fault?: ErasureSentinelSupportFault,
): never {
	// Native Stripe handlers require provenance before executing. The shared
	// purchase-mail boundary also accepts non-Stripe envelopes; an actual
	// privacy refusal must not be mislabelled as missing paid origin.
	const reference = eventReference.safeParse(scope.event.data)
	const stripeEventId = reference.success
		? (reference.data.stripeEvent?.id ?? reference.data.stripeEventId ?? null)
		: null
	console.error(
		JSON.stringify({
			...fault,
			event: 'support_fault',
			code: PARKED_PAID_ORDER,
			retryable: false,
			name: PARKED_PAID_ORDER,
			stripeEventId,
			inngestRunId: scope.runId,
			reason,
		}),
	)
	throw new NonRetriableError(PARKED_PAID_ORDER)
}

/** Configuration failures must remain retryable even inside a real SDK step.
 * Other identity callers retain the explicit privacy-refusal exception.
 */
export function terminalIdentityOperation<Args extends unknown[], Result>(
	operation: (...args: Args) => Result | Promise<Result>,
) {
	return async (...args: Args) => {
		try {
			return await operation(...args)
		} catch (error) {
			const reason = erasureIdentityRefusalReason(error)
			if (!reason) throw error
			if (reason === 'configuration')
				throw new Error('erasure_identity_configuration_missing', {
					cause: error,
				})
			throw new NonRetriableError(new ErasureIdentityRefusal(reason).message, {
				cause: error,
			})
		}
	}
}

const paidSourceCreation = z.object({
	stripeEvent: z.object({
		data: z.object({
			object: z.object({ created: z.number().int().nonnegative() }),
		}),
	}),
})
function paidRecordCreatedAt(scope: PaidOrderScope): Date | undefined {
	const parsed = paidSourceCreation.safeParse(scope.event.data)
	if (!parsed.success) return undefined
	const createdAt = new Date(parsed.data.stripeEvent.data.object.created * 1000)
	return Number.isFinite(createdAt.getTime()) ? createdAt : undefined
}

async function assertPaidIdentity(
	scope: PaidOrderScope,
	email: string | null | undefined,
	check: SuppressionCheck,
) {
	assertPaidOrderConfiguration(scope)
	if (!email) parkPaidOrder(scope, 'missing_identity')
	await assertPaidOrderNotSentinel(scope, email)
	const refused = await check(email, paidRecordCreatedAt(scope))
	assertPaidOrderConfiguration(scope)
	if (refused) parkPaidOrder(scope, 'erased_identity')
}

const identityResult = z.union([
	z.object({ email: z.string().nullable() }),
	z.object({ user: z.object({ email: z.string().nullable() }) }),
])

function paidIdentityOperation<Args extends unknown[], Result>(
	scope: PaidOrderScope,
	operation: (...args: Args) => Result | Promise<Result>,
	check?: SuppressionCheck,
) {
	return async (...args: Args) => {
		assertPaidOrderConfiguration(scope)
		for (const value of args) await assertPaidOrderNotSentinel(scope, value)
		if (check) {
			const email = args[0]
			if (typeof email !== 'string') parkPaidOrder(scope, 'missing_identity')
			await assertPaidIdentity(scope, email, check)
		}
		try {
			const result = await operation(...args)
			await assertPaidOrderNotSentinel(scope, result)
			// Preserve clean keyed SDK identity compatibility, but never grant
			// through a collation/NFC alias onto an erased stored identity.
			if (check && result != null) {
				const parsed = identityResult.safeParse(result)
				if (!parsed.success) parkPaidOrder(scope, 'missing_identity')
				await assertPaidIdentity(
					scope,
					'user' in parsed.data ? parsed.data.user.email : parsed.data.email,
					check,
				)
			}
			return result
		} catch (error) {
			if (error instanceof ErasureSentinelRefusal)
				parkPaidOrder(scope, 'erasure_sentinel_user')
			const priorPark = z
				.object({
					name: z.enum(['StepError', 'NonRetriableError']),
					message: z.literal(PARKED_PAID_ORDER),
				})
				.safeParse(error)
			// StepError restores the serialized underlying name (often Error), not
			// necessarily its own class name. Preserve the actual SDK instance too.
			if (
				priorPark.success ||
				(error instanceof StepError && error.message === PARKED_PAID_ORDER)
			)
				throw new NonRetriableError(PARKED_PAID_ORDER)
			const reason = erasureIdentityRefusalReason(error)
			if (!reason) throw error
			if (reason === 'configuration') retryPaidOrderConfiguration(scope)
			parkPaidOrder(scope, 'erased_identity')
		}
	}
}

const invoiceIdentity = z.object({
	subscription: z.unknown().optional(),
	status: z.string().nullable().optional(),
	amount_paid: z.number().optional(),
	customer: z
		.union([
			z.string(),
			z.object({
				id: z.string().optional(),
				email: z.string().nullable().optional(),
			}),
		])
		.nullable()
		.optional(),
	customer_email: z.string().nullable().optional(),
})

/** Check the SDK's existing Stripe refetch before it logs a buyer address or
 * writes anything. Do not infer identity/eligibility from the webhook snapshot.
 * Subscription/unpaid/zero invoices retain the SDK's separate routing skips.
 */
export function guardPaidInvoiceRead<Args extends unknown[], Result>(
	scope: PaidOrderScope,
	read: (...args: Args) => Result | Promise<Result>,
	check: SuppressionCheck,
) {
	return async (...args: Args) => {
		assertPaidOrderConfiguration(scope)
		const invoice = await read(...args)
		assertPaidOrderConfiguration(scope)
		const parsed = invoiceIdentity.safeParse(invoice)
		if (!parsed.success) throw new Error('erasure_paid_invoice_shape_invalid')
		if (
			!parsed.data.subscription &&
			parsed.data.status === 'paid' &&
			(parsed.data.amount_paid ?? 0) > 0
		) {
			const customer = parsed.data.customer
			await assertPaidOrderNotSentinel(scope, customer)
			const email =
				customer && typeof customer === 'object'
					? customer.email
					: parsed.data.customer_email
			await assertPaidIdentity(scope, email, check)
		}
		return invoice
	}
}

function paidPaymentProvider(
	scope: PaidOrderScope,
	provider: CoreInngestContext['paymentProvider'],
	check: SuppressionCheck,
) {
	if (!provider) return provider
	const original = provider.options.paymentsAdapter
	const getInvoice = guardPaidInvoiceRead(
		scope,
		original.getInvoice.bind(original),
		check,
	)
	// The published Stripe adapter is a class. A spread would silently lose
	// prototype methods; bind untouched methods to their original receiver.
	const paymentsAdapter = new Proxy(original, {
		get(target, property) {
			if (property === 'getInvoice') return getInvoice
			const value: unknown = Reflect.get(target, property, target)
			return typeof value === 'function' ? value.bind(target) : value
		},
	})
	return { ...provider, options: { ...provider.options, paymentsAdapter } }
}

type PaidContext = PaidOrderScope & {
	db: Pick<
		CoreInngestContext['db'],
		'findOrCreateUser' | 'getUserByEmail' | 'getUserById'
	> &
		Partial<Pick<CoreInngestContext['db'], 'findOrCreateMerchantCustomer'>>
	step?: Pick<CoreInngestFunctionInput['step'], 'sendEvent'>
	paymentProvider?: CoreInngestContext['paymentProvider']
}

/** State sketch:
 * waiting_for_key -> retryable failure -> running
 * running -> completed | parked (non-retriable FAILED, operator replay)
 * A partial SDK write is never translated into completion. Wrapping the db
 * ports binds the alarm to the actual step, not only its serialized replay.
 */
export function guardPaidOrder<Context extends PaidContext, Result>(
	operation: (context: Context) => Result | Promise<Result>,
	check: SuppressionCheck,
) {
	return async (context: Context) => {
		assertPaidOrderConfiguration(context)
		const stripeEventId = requirePaidOrderOrigin(context)
		if (!paidRecordCreatedAt(context))
			parkPaidOrder(context, 'source_creation_unproved')
		const existingLookup = context.db.getUserByEmail?.bind(context.db)
		const merchantLookup = context.db.findOrCreateMerchantCustomer?.bind(
			context.db,
		)
		const guardedUserById = async (id: string) => {
			assertPaidOrderConfiguration(context)
			await assertPaidOrderNotSentinel(context, id)
			const user = await context.db.getUserById(id)
			assertPaidOrderConfiguration(context)
			await assertPaidOrderNotSentinel(context, user)
			if (user) await assertPaidIdentity(context, user.email, check)
			return user
		}
		const currentStep = context.step
		const sendEvent: CoreInngestFunctionInput['step']['sendEvent'] | undefined =
			currentStep
				? (id, payload) =>
						currentStep.sendEvent(
							id,
							purchaseEventWithOrigin(payload, stripeEventId),
						)
				: undefined
		const guardedContext: Context = {
			...context,
			...(currentStep && sendEvent
				? { step: { ...currentStep, sendEvent } }
				: {}),
			...(context.paymentProvider
				? {
						paymentProvider: paidPaymentProvider(
							context,
							context.paymentProvider,
							check,
						),
					}
				: {}),
			db: {
				...context.db,
				getUserById: guardedUserById,
				...(merchantLookup
					? {
							findOrCreateMerchantCustomer: paidIdentityOperation(
								context,
								async (...args: Parameters<typeof merchantLookup>) => {
									const customer = await merchantLookup(...args)
									await assertPaidOrderNotSentinel(context, customer)
									if (
										customer?.userId &&
										!(await guardedUserById(customer.userId))
									)
										parkPaidOrder(context, 'missing_identity')
									return customer
								},
							),
						}
					: {}),
				findOrCreateUser: paidIdentityOperation(
					context,
					context.db.findOrCreateUser.bind(context.db),
					check,
				),
				...(existingLookup
					? {
							getUserByEmail: paidIdentityOperation(
								context,
								existingLookup,
								check,
							),
						}
					: {}),
			},
		}
		return paidIdentityOperation(context, operation)(guardedContext)
	}
}
