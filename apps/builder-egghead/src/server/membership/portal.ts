import type { MembershipDestination } from '@egghead/core/membership-offer'
import type { Client } from './requests'

type Profile = Awaited<
	ReturnType<Client['billingPortal']['configurations']['list']>
>['data'][number]
function refuse(): never {
	throw new Error('Membership portal unavailable')
}

export function checkProfile(row: Profile, id: string, destination: MembershipDestination) {
	const f = row.features
	if (
		row.id !== id ||
		!row.livemode ||
		!row.active ||
		row.is_default ||
		row.metadata?.['egghead_portal'] !== destination.portalLabel ||
		row.default_return_url !== destination.profile ||
		!f.payment_method_update.enabled ||
		!f.subscription_cancel.enabled ||
		f.subscription_cancel.mode !== 'at_period_end' ||
		f.subscription_cancel.proration_behavior !== 'none' ||
		f.customer_update.enabled ||
		f.invoice_history.enabled ||
		f.subscription_update.enabled
	)
		refuse()
	return row.id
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
					invoice_history: { enabled: false },
					// Stripe omits plan switching by default. Require it disabled on readback.
					payment_method_update: { enabled: true },
					subscription_cancel: { enabled: true, mode: 'at_period_end', proration_behavior: 'none' },
				},
			},
			{ idempotencyKey: 'egghead-portal-' + destination.portalLabel }
		))
	checkProfile(profile, profile.id, destination)
	return checkProfile(await api.retrieve(profile.id), profile.id, destination)
}

export type PortalFlow = 'cancel' | undefined

/** One portal session for one subscription the caller already verified.
 * A past_due subscription shows no cancel button in Stripe's portal while the
 * portal can still take a payment, and no configuration changes that (Stripe,
 * customer portal limitations). The `cancel` flow is Stripe's
 * subscription_cancel deep link, which always offers cancel, at period end as
 * configured. Read back the flow as well as the customer and profile.
 */
export async function openPortalSession(
	stripe: Client,
	input: { customerId: string; subscriptionId: string; flow?: PortalFlow },
	configuration: string,
	destination: MembershipDestination,
	idempotencyKey: string
) {
	const cancel = input.flow === 'cancel'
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
