import type { MembershipDestination } from '@egghead/core/membership-offer'
import type { Client } from './requests'

type Profile = Awaited<
	ReturnType<Client['billingPortal']['configurations']['list']>
>['data'][number]
function refuse(): never {
	throw new Error('Membership portal unavailable')
}

export type PortalFlow = 'cancel' | undefined

const KNOWN_FEATURES = new Set([
	'customer_update',
	'invoice_history',
	'payment_method_update',
	'subscription_cancel',
	'subscription_update',
])
/** A portal feature Stripe adds later must read back off: anything else on,
 * or not shaped as `{ enabled: false }`, refuses the profile. */
function unknownFeatureOn(features: object) {
	return Object.entries(features).some(
		([name, value]: [string, unknown]) =>
			!KNOWN_FEATURES.has(name) &&
			!(typeof value === 'object' && value !== null && Reflect.get(value, 'enabled') === false)
	)
}

const minted = Symbol('pinned portal profile')
/** A portal configuration read back and checked for exactly one flow. Only
 * `checkProfile` can make one, so a session never opens on an unchecked or
 * account-default configuration, or on the Manage profile for a cancel.
 */
export class PinnedProfile {
	constructor(
		token: typeof minted,
		readonly id: string,
		readonly flow: PortalFlow
	) {
		if (token !== minted) refuse()
	}
}

/** Manage: card updates, cancel at period end. Cancel (past_due only): cancel
 * immediately, which turns off collection of the failed renewal (Stripe,
 * subscription statuses: canceled), and nothing else. Manage also shows past
 * invoices where the destination says so, and only there. Plan and quantity
 * changes, and every other feature, must be off on both.
 */
export function checkProfile(
	row: Profile,
	id: string,
	destination: MembershipDestination,
	flow?: PortalFlow
) {
	const f = row.features
	const cancel = flow === 'cancel'
	if (
		row.id !== id ||
		!row.livemode ||
		!row.active ||
		row.is_default ||
		row.metadata?.['egghead_portal'] !==
			(cancel ? destination.cancelPortalLabel : destination.portalLabel) ||
		row.default_return_url !== destination.profile ||
		f.payment_method_update.enabled === cancel ||
		!f.subscription_cancel.enabled ||
		f.subscription_cancel.mode !== (cancel ? 'immediately' : 'at_period_end') ||
		f.subscription_cancel.proration_behavior !== 'none' ||
		// Stripe needs reason options on every profile; the cancel one must not ask.
		(cancel && f.subscription_cancel.cancellation_reason.enabled) ||
		f.customer_update.enabled ||
		f.invoice_history.enabled !== (destination.portalInvoices && !cancel) ||
		f.subscription_update.enabled ||
		unknownFeatureOn(f)
	)
		refuse()
	return new PinnedProfile(minted, row.id, flow)
}

/** One create-only operation on the separately signed setup route. Never set
 * a default. A mismatch, duplicate, missing default or incomplete list stops it.
 */
export async function setupPortal(stripe: Client, destination: MembershipDestination) {
	const api = stripe.billingPortal.configurations
	const existing = await api.list({ limit: 100 })
	if (existing.has_more || !existing.data.some((p) => p.is_default && p.active && p.livemode))
		refuse()
	const tagged = existing.data.filter((p) => p.metadata?.['egghead_portal'] === destination.portalLabel)
	if (tagged.length > 1) refuse()
	const profile =
		tagged[0] ??
		(await api.create(
			{
				business_profile: { headline: 'Manage your egghead Pro membership' },
				default_return_url: destination.profile,
				metadata: { egghead_portal: destination.portalLabel },
				features: {
					customer_update: { enabled: false },
					invoice_history: { enabled: destination.portalInvoices },
					// Stripe omits plan switching by default. Require it disabled on readback.
					payment_method_update: { enabled: true },
					subscription_cancel: { enabled: true, mode: 'at_period_end', proration_behavior: 'none' },
				},
			},
			{ idempotencyKey: 'egghead-portal-' + destination.portalLabel }
		))
	checkProfile(profile, profile.id, destination)
	return checkProfile(await api.retrieve(profile.id), profile.id, destination).id
}

/** One portal session for one subscription the caller already verified.
 * A past_due subscription shows no cancel button in Stripe's portal while the
 * portal can still take a payment, and no configuration changes that (Stripe,
 * customer portal limitations). The `cancel` flow is Stripe's
 * subscription_cancel deep link, which always offers cancel. It opens only on
 * the cancel profile, which cancels immediately. Read back the flow as well as
 * the customer and profile.
 */
export async function openPortalSession(
	stripe: Client,
	input: { customerId: string; subscriptionId: string; flow?: PortalFlow },
	profile: PinnedProfile,
	destination: MembershipDestination,
	idempotencyKey: string
) {
	const cancel = input.flow === 'cancel'
	if (!(profile instanceof PinnedProfile) || profile.flow !== input.flow) refuse()
	const configuration = profile.id
	const session = await stripe.billingPortal.sessions.create(
		{
			customer: input.customerId,
			configuration,
			return_url: destination.profile,
			...(cancel
				? {
						flow_data: {
							type: 'subscription_cancel' as const,
							subscription_cancel: { subscription: input.subscriptionId },
							after_completion: {
								type: 'redirect' as const,
								redirect: { return_url: destination.profile },
							},
						},
					}
				: {}),
		},
		{ idempotencyKey: cancel ? idempotencyKey + '-cancel' : idempotencyKey }
	)
	if (
		!session.livemode ||
		session.customer !== input.customerId ||
		session.configuration !== configuration ||
		new URL(session.url).origin !== 'https://billing.stripe.com' ||
		(cancel
			? session.flow?.type !== 'subscription_cancel' ||
				session.flow.subscription_cancel?.subscription !== input.subscriptionId
			: session.flow != null)
	)
		refuse()
	return { url: session.url }
}
