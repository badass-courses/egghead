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
