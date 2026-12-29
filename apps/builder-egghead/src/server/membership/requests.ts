import { contentReturnPath } from '@egghead/core/content-return'
import { z } from 'zod'
import { MEMBERSHIP_APEX, MEMBERSHIP_ORIGIN, membershipDestination } from '@egghead/core/membership-offer'
import { paymentDiscount } from '@egghead/discounts/catalog'
import { isErasureSentinelUser } from '@egghead/core/erasure-sentinel'
import {
	MEMBER_PATH,
	SETUP_PATH,
	verifyMembershipRequest,
	sealMembershipReply,
	isMembershipKey,
} from '@egghead/core/membership-request'
import type { StripePaymentAdapter } from '@coursebuilder/commerce/stripe-provider'
import { checkedTeamQuote, type TeamQuoteV1 } from '@egghead/core/team-offer'
import { matchesTeamTerms } from '@egghead/core/team-session'
import { runPayment } from './stripe'
import { setupPortal } from './portal'

const userId = z
	.string()
	.min(1)
	.max(191)
	.regex(/^[a-zA-Z0-9._:-]+$/)
	.refine((id) => !isErasureSentinelUser(id))
const customerId = z.string().regex(/^cus_[a-zA-Z0-9]+$/)
const buyer = { userId, customerId }
const order = {
	...buyer,
	organizationId: z
		.string()
		.min(1)
		.max(191)
		.regex(/^[a-zA-Z0-9._:-]+$/),
	attempt: z.uuidv4(),
}
const sessionId = z.string().regex(/^cs_live_[a-zA-Z0-9]+$/)
const team = {
	quote: z.custom<TeamQuoteV1>((raw) => checkedTeamQuote(raw) !== null),
	quantity: z.int().min(2).max(100),
	orderKey: z.string().regex(/^[a-f0-9]{64}$/),
}
const teamStart = {
	apex: z.literal(true).optional(),
	...team,
	expiresAt: z.int().positive(),
	sessionId: sessionId.optional(),
}
/** Only the past is refused here. Stripe enforces its own 30 minutes to 24 hours
 * on a new session, and a second copy of either limit would refuse a real buyer:
 * - 24 hours: web asks for exactly that on a discounted checkout, by its own
 *   clock, so a builder a second behind would see too much.
 * - 30 minutes: Stripe answers a replay under the same idempotency key with the
 *   session it already made, however little time is left.
 */
const signupExpiresAt = z.int().refine((expiresAt) => expiresAt > Date.now() / 1000)
const payment = z.discriminatedUnion('action', [
	z.strictObject({ action: z.literal('team-checkout'), ...order, ...teamStart }),
	z.strictObject({
		action: z.literal('team-signup-checkout'),
		...teamStart,
		signupIntentId: z.uuidv4(),
		attempt: z.int().min(1).max(10_000),
		email: z.email().max(254).refine((email) =>
			email === email.toLowerCase() && !isErasureSentinelUser({ email })),
	}),
	z.strictObject({ action: z.literal('expire-team-checkout'), ...order, ...team, sessionId }),
	z.strictObject({
		action: z.literal('expire-team-signup-checkout'),
		...team,
		signupIntentId: z.uuidv4(),
		customerId,
		sessionId,
	}),
	z.strictObject({
		action: z.literal('customer'),
		userId,
		email: z
			.email()
			.max(254)
			.refine((email) => !isErasureSentinelUser({ email })),
	}),
	z.strictObject({
		action: z.literal('checkout'),
		returnTo: z.string().refine((path) => contentReturnPath(path) !== null).optional(),
		apex: z.literal(true).optional(),
		lapsedReturner: z.literal(true).optional(),
		expiresAt: signupExpiresAt.optional(),
		discount: paymentDiscount.optional(),
		signupIntentId: z.uuidv4().optional(),
		...order,
		priceId: z.enum(['egghead-pro-annual', 'egghead-pro-monthly', 'egghead-pro-quarterly']),
		stripePriceId: z.string().regex(/^price_[a-zA-Z0-9]+$/),
		country: z.string().regex(/^[A-Z]{2}$/),
	}),
	z.strictObject({
		action: z.literal('expire'),
		signupIntentId: z.uuidv4().optional(),
		...order,
		sessionId: z.string().regex(/^cs_live_[a-zA-Z0-9]+$/),
	}),
	z.strictObject({
		action: z.literal('signup-checkout'),
		// Only the way back depends on it, so a bad one never costs the sale.
		returnTo: z.string().refine((path) => contentReturnPath(path) !== null).optional().catch(undefined),
		expiresAt: signupExpiresAt.optional(),
		discount: paymentDiscount.optional(),
		apex: z.literal(true).optional(),
		signupIntentId: z.uuidv4(),
		attempt: z.number().int().min(1).max(10_000),
		email: z
			.email()
			.max(254)
			.refine((email) => !isErasureSentinelUser({ email })),
		priceId: z.enum(['egghead-pro-annual', 'egghead-pro-monthly', 'egghead-pro-quarterly']),
		stripePriceId: z.string().regex(/^price_[a-zA-Z0-9]+$/),
		country: z.string().regex(/^[A-Z]{2}$/),
	}),
	z.strictObject({
		action: z.literal('signup-expire'),
		signupIntentId: z.uuidv4(),
		sessionId: z.string().regex(/^cs_live_[a-zA-Z0-9]+$/),
	}),
	z.strictObject({
		action: z.literal('portal'),
		apex: z.literal(true).optional(),
		signupIntentId: z.uuidv4().optional(),
		...buyer,
		subscriptionId: z.string().regex(/^sub_[a-zA-Z0-9]+$/),
		flow: z.literal('cancel').optional(),
	}),
	z.strictObject({
		action: z.literal('adopted-portal'),
		apex: z.literal(true).optional(),
		...buyer,
		subscriptionId: z.string().regex(/^sub_[a-zA-Z0-9]+$/),
		flow: z.literal('cancel').optional(),
	}),
	z.strictObject({
		action: z.literal('rails-portal'),
		apex: z.literal(true).optional(),
		...buyer,
		subscriptionId: z.string().regex(/^sub_[a-zA-Z0-9]+$/),
		flow: z.literal('cancel').optional(),
	}),
	z.strictObject({
		action: z.literal('guest-portal'),
		apex: z.literal(true).optional(),
		...buyer,
		subscriptionId: z.string().regex(/^sub_[a-zA-Z0-9]+$/),
		signupIntentId: z.uuidv4(),
		flow: z.literal('cancel').optional(),
	}),
	z.strictObject({
		action: z.literal('dispute-cancel'),
		disputeId: z.string().regex(/^(dp|du)_[a-zA-Z0-9]+$/),
		customerId,
		subscriptionId: z.string().regex(/^sub_[a-zA-Z0-9]+$/),
	}),
])
const setup = z.strictObject({ action: z.literal('create-membership-portal') })
export type Client = StripePaymentAdapter['stripe']
export type Environment = Record<string, string | undefined>
type Path = typeof MEMBER_PATH | typeof SETUP_PATH
const noStore = { 'Cache-Control': 'private, no-store' }
const refuse = (status: number) => new Response(null, { status, headers: noStore })

function configuredKey(path: Path, env: Environment): string | undefined {
	if (
		env['VERCEL_ENV'] !== 'production' ||
		env['VERCEL_PROJECT_ID'] !== 'prj_OtARiXifs2peRMefbLqjN0PxguRg' ||
		!/^[sr]k_live_\S+$/.test(env['STRIPE_SECRET_TOKEN'] ?? '')
	)
		return undefined
	const regular = env['SUBSCRIPTION_BUILDER_HMAC_KEY']
	const operator = env['SUBSCRIPTION_PORTAL_SETUP_KEY']
	if (path === SETUP_PATH) {
		if (
			env['EGGHEAD_MEMBERSHIP_PORTAL_SETUP'] !== '1' ||
			env['EGGHEAD_MEMBERSHIP_ADAPTER'] === '1' ||
			env['EGGHEAD_MEMBERSHIP_SALES'] === '1' ||
			operator === regular ||
			env['SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION']
		)
			return undefined
		return operator
	}
	if (
		env['EGGHEAD_MEMBERSHIP_ADAPTER'] !== '1' ||
		operator ||
		env['EGGHEAD_MEMBERSHIP_PORTAL_SETUP']
	)
		return undefined
	return regular
}

/** Load the existing Stripe integration only after authentication, scope and
 * environment checks. No database, generic fulfillment or mail from this route.
 */
export async function handleMembershipRequest(
	request: Request,
	path: Path,
	stripe: () => Promise<Client>,
	env: Environment = process.env
) {
	const key = configuredKey(path, env)
	if (!isMembershipKey(key)) return refuse(404)
	const signed = await verifyMembershipRequest(request, path, key).catch(() => null)
	if (!signed) return refuse(401)
	const { requestId, input } = signed
	try {
		const destination = membershipDestination(env['EGGHEAD_MEMBERSHIP_ORIGIN'] ?? MEMBERSHIP_ORIGIN)
		if (!destination) return refuse(503)
		if (path === SETUP_PATH) {
			if (!setup.safeParse(input).success) return refuse(400)
			const id = await setupPortal(await stripe(), destination)
			return Response.json({ id }, { headers: noStore })
		}
		const parsed = payment.safeParse(input)
		if (!parsed.success) return refuse(400)
		const operation = parsed.data
		// Only a fully bound team expiry may bypass the team sales switches.
		const cleanup = operation.action === 'expire-team-checkout' ||
			operation.action === 'expire-team-signup-checkout'
		const teamSale = operation.action === 'team-checkout' ||
			operation.action === 'team-signup-checkout'
		if ((teamSale || cleanup) && !matchesTeamTerms(operation)) return refuse(400)
		if (teamSale && env['EGGHEAD_TEAM_CHECKOUT_ENABLED'] !== '1') return refuse(503)
		// Pausing new sales keeps every existing member's portal open.
		const portal =
			operation.action === 'portal' ||
			operation.action === 'adopted-portal' ||
			operation.action === 'rails-portal' ||
			operation.action === 'guest-portal'
		// Nor does it leave a plan running whose payment the bank took back.
		const ending = operation.action === 'dispute-cancel'
		if (!cleanup && !portal && !ending && env['EGGHEAD_MEMBERSHIP_SALES'] !== '1') return refuse(503)
		if (
			(teamSale || operation.action === 'checkout' || operation.action === 'signup-checkout' || portal) &&
			(operation.apex === true) !== (destination.origin === MEMBERSHIP_APEX)
		) return refuse(503)
		if (
			(operation.action === 'checkout' || operation.action === 'signup-checkout') &&
			operation.discount &&
			env['EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED'] !== '1'
		)
			return refuse(503)
		// Native signup has its own default-off switch on both apps.
		if (
			(operation.action === 'signup-checkout' || operation.action === 'signup-expire' ||
				operation.action === 'team-signup-checkout') &&
			env['EGGHEAD_NATIVE_SIGNUP_ENABLED'] !== '1'
		)
			return refuse(503)
		const result = await runPayment(await stripe(), operation, requestId, env, destination)
		return Response.json(sealMembershipReply(result, key, request.headers), { headers: noStore })
	} catch {
		console.warn('Egghead membership request refused', {
			requestId,
			stage: path === SETUP_PATH ? 'setup' : 'payments',
		})
		return refuse(503)
	}
}
