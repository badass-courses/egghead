import type { MembershipDestination } from '@egghead/core/membership-offer'
import type { Client } from './requests'
import { errorField, withinReadLimit } from './session-billing'

type Profile = Awaited<
	ReturnType<Client['billingPortal']['configurations']['list']>
>['data'][number]
function refuse(): never {
	throw new Error('Membership portal unavailable')
}

export type PortalFlow = 'cancel' | undefined
/** What a profile is for. Undefined is the regular Manage page. */
type ProfileKind = 'cancel' | 'past-due' | undefined

/** A payment failed and no cancel is scheduled. Stripe's page may show its own
 * Cancel for such a plan, which ends it only at the end of the period: the failed
 * invoice stays open and Stripe goes on charging the card for it. Or it shows none.
 * So Manage opens without it, and our own cancel flow ends the plan at once.
 * With a cancel already scheduled the regular page opens, which can undo it.
 */
export const paymentFailed = (plan: { status: string; cancel_at_period_end: boolean }) =>
	plan.status === 'past_due' && !plan.cancel_at_period_end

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
/** A portal configuration read back and checked for exactly one kind of page.
 * Only `checkProfile` can make one, so a session never opens on an unchecked or
 * account-default configuration, or on a Manage profile for a cancel.
 */
export class PinnedProfile {
	constructor(
		token: typeof minted,
		readonly id: string,
		readonly kind: ProfileKind
	) {
		if (token !== minted) refuse()
	}
}

/** Manage: card updates, cancel at period end. Past due: the same page without any
 * cancel. Cancel (past_due only): cancel immediately, which turns off collection of
 * the failed renewal (Stripe, subscription statuses: canceled), and nothing else.
 * Both Manage pages also show past invoices where the destination says so, and only
 * there. Plan and quantity changes, and every other feature, must be off on all.
 */
export function checkProfile(
	row: Profile,
	id: string,
	destination: MembershipDestination,
	kind?: ProfileKind
) {
	const f = row.features
	const cancel = kind === 'cancel'
	const label =
		kind === 'cancel'
			? destination.cancelPortalLabel
			: kind === 'past-due'
				? destination.pastDuePortalLabel
				: destination.portalLabel
	if (
		row.id !== id ||
		!row.livemode ||
		!row.active ||
		row.is_default ||
		row.metadata?.['egghead_portal'] !== label ||
		row.default_return_url !== destination.profile ||
		f.payment_method_update.enabled === cancel ||
		f.subscription_cancel.enabled === (kind === 'past-due') ||
		// Stripe keeps a mode and a proration on a profile whose cancel is off.
		(f.subscription_cancel.enabled &&
			(f.subscription_cancel.mode !== (cancel ? 'immediately' : 'at_period_end') ||
				f.subscription_cancel.proration_behavior !== 'none')) ||
		// Stripe needs reason options on every profile; the cancel one must not ask.
		(cancel && f.subscription_cancel.cancellation_reason.enabled) ||
		f.customer_update.enabled ||
		f.invoice_history.enabled !== (destination.portalInvoices && !cancel) ||
		f.subscription_update.enabled ||
		unknownFeatureOn(f)
	)
		refuse()
	return new PinnedProfile(minted, row.id, kind)
}

export const PAST_DUE_PROFILE_ALERT =
	'[billing] Past-due billing page not usable, opened the regular one alert=past-due-portal-unusable'

/** The page for the plan as Stripe has it at this click. `pinned` is the profile
 * already checked for the flow asked for. Without a past-due profile everyone gets
 * the regular page. One that can't be used does the same and says so: a member who
 * wants to pay must get to a page. A slow read of it counts too: Stripe's client
 * waits up to 80 s and tries again, and web gives the whole call 15 s.
 */
export async function profileFor(
	stripe: Client,
	pastDueId: string | undefined,
	destination: MembershipDestination,
	pinned: PinnedProfile,
	plan: Parameters<typeof paymentFailed>[0]
) {
	if (!pastDueId || pinned.kind !== undefined || !paymentFailed(plan)) return pinned
	try {
		if (!/^bpc_[a-zA-Z0-9]+$/.test(pastDueId)) refuse()
		const row = await withinReadLimit(stripe.billingPortal.configurations.retrieve(pastDueId))
		return checkProfile(row, pastDueId, destination, 'past-due')
	} catch (error) {
		// Both are `none` when the setting or the profile is wrong. `ReadLimit` is our
		// own limit, and anything else is Stripe's.
		console.error(
			`${PAST_DUE_PROFILE_ALERT} type=${errorField(error, 'type')} code=${errorField(error, 'code')}`
		)
		return pinned
	}
}
export type ChooseProfile = (plan: Parameters<typeof paymentFailed>[0]) => Promise<PinnedProfile>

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

/** One portal session for one subscription the caller already verified. The
 * `cancel` flow is Stripe's subscription_cancel deep link, which always offers
 * cancel, also for a past_due plan (paymentFailed). It opens only on the cancel
 * profile, which cancels immediately. Read back the flow as well as the customer
 * and profile.
 */
export async function openPortalSession(
	stripe: Client,
	input: { customerId: string; subscriptionId: string; flow?: PortalFlow },
	profile: PinnedProfile,
	destination: MembershipDestination,
	idempotencyKey: string
) {
	const cancel = input.flow === 'cancel'
	if (!(profile instanceof PinnedProfile) || (profile.kind === 'cancel') !== cancel) refuse()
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
		// One key per kind of page: Stripe refuses a key used again with another profile.
		{ idempotencyKey: profile.kind ? idempotencyKey + '-' + profile.kind : idempotencyKey }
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
