import { expect, it } from 'vitest'
import { z } from 'zod'
import { ERASURE_SENTINEL_EMAIL } from '@egghead/core/erasure-sentinel'
import { membershipCustomerMetadata, signupGuestCustomerMetadata } from '@egghead/core/membership-offer'
import {
	apex,
	apexLive,
	apexProfile,
	cancelProfile,
	fixture,
	guestEmail,
	guest,
	id,
	intentId,
	live,
	profile,
	signupFixture,
	signupLive,
	teamFixture,
	userId,
} from './membership-fixtures'

// Someone who bought while signed out: the customer and plan carry the intent.
const otherIntent = '7b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e'
const request = {
	action: 'guest-portal',
	userId,
	customerId: guest.id,
	subscriptionId: 'sub_guest',
	signupIntentId: intentId,
}
// What Stripe stores on the plan: the session's subscription_data.metadata.
const stamps = [
	['an individual signup', signupFixture().params.subscription_data.metadata],
	['a team signup', teamFixture(false).params.subscription_data.metadata],
] as const
const returnUrl = 'https://egghead-web.vercel.app/profile'
const portalSession = {
	configuration: profile.id,
	customer: guest.id,
	livemode: true,
	url: 'https://billing.stripe.com/p/session/synthetic',
	flow: null,
}

function guestFixture(metadata: Record<string, string>, status = 'active') {
	const f = fixture()
	const plan = {
		livemode: true,
		id: request.subscriptionId,
		customer: guest.id,
		metadata,
		status,
		cancel_at_period_end: false,
	}
	f.readCustomer.mockResolvedValue(guest)
	f.plans.mockResolvedValue({ has_more: false, data: [plan] })
	f.openPortal.mockResolvedValue(portalSession)
	return { ...f, plan }
}

it.each(stamps)('the owner of %s opens the portal, even with sales paused', async (_, stamp) => {
	const f = guestFixture(stamp)
	expect((await f.send(request, { ...live, EGGHEAD_MEMBERSHIP_SALES: undefined })).status).toBe(200)
	expect(f.openPortal).toHaveBeenCalledWith(
		{ configuration: profile.id, customer: guest.id, return_url: returnUrl },
		{ idempotencyKey: 'egghead-guest-portal-' + id }
	)
})

it.each(stamps)('the owner of %s opens the cancel flow only for a past_due plan', async (_, stamp) => {
	const f = guestFixture(stamp, 'past_due')
	f.openPortal.mockResolvedValue({
		...portalSession,
		configuration: cancelProfile.id,
		flow: { type: 'subscription_cancel', subscription_cancel: { subscription: request.subscriptionId } },
	})
	expect((await f.send({ ...request, flow: 'cancel' })).status).toBe(200)
	expect(f.openPortal).toHaveBeenCalledOnce()
	for (const patch of [{ status: 'active' }, { status: 'past_due', cancel_at_period_end: true }]) {
		f.plans.mockResolvedValueOnce({ has_more: false, data: [{ ...f.plan, ...patch }] })
		expect((await f.send({ ...request, flow: 'cancel' })).status).toBe(503)
	}
	expect(f.openPortal).toHaveBeenCalledOnce()
})

it.each(stamps)("the owner of %s may have the same guest's ended attempts beside the plan", async (_, stamp) => {
	const f = guestFixture(stamp)
	f.plans.mockResolvedValue({
		has_more: false,
		data: [
			f.plan,
			{ ...f.plan, id: 'sub_declined', status: 'incomplete_expired' },
			{ ...f.plan, id: 'sub_old', status: 'canceled' },
		],
	})
	expect((await f.send(request)).status).toBe(200)
})

it.each(stamps)('refuses %s whose Stripe facts do not match', async (_, stamp) => {
	const f = guestFixture(stamp)
	const customers = [
		// A signed-in customer sent down the guest path.
		{ ...guest, id: guest.id, metadata: membershipCustomerMetadata(userId) },
		{ ...guest, metadata: signupGuestCustomerMetadata(otherIntent) },
		{ ...guest, metadata: { ...guest.metadata, userId } },
		{ ...guest, email: ERASURE_SENTINEL_EMAIL },
		{ ...guest, livemode: false },
		{ ...guest, deleted: true },
		{ ...guest, id: 'cus_other' },
	]
	for (const customer of customers) {
		f.readCustomer.mockResolvedValueOnce(customer)
		expect((await f.send(request)).status).toBe(503)
	}
	const plans = [
		// The plan is stamped for another intent, or names a user.
		[{ ...f.plan, metadata: { ...stamp, signup_intent_id: otherIntent } }],
		[{ ...f.plan, metadata: { ...stamp, egghead_checkout_id: otherIntent } }],
		[{ ...f.plan, metadata: { ...stamp, userId } }],
		[{ ...f.plan, livemode: false }],
		[{ ...f.plan, customer: 'cus_other' }],
		// Not current.
		[{ ...f.plan, status: 'canceled' }],
		[{ ...f.plan, status: 'incomplete' }],
		// Another live or chargeable plan beside it, or another order's ended plan.
		[f.plan, { ...f.plan, id: 'sub_second' }],
		[f.plan, { ...f.plan, id: 'sub_second', status: 'incomplete' }],
		[f.plan, { ...f.plan, id: 'sub_second', status: 'unpaid' }],
		[f.plan, { ...f.plan, id: 'sub_second', status: 'paused' }],
		[f.plan, { ...f.plan, id: 'sub_old', status: 'canceled', metadata: { ...stamp, signup_intent_id: otherIntent } }],
		[f.plan, { ...f.plan, id: 'sub_old', status: 'incomplete_expired', metadata: { ...stamp, signup_intent_id: otherIntent } }],
		[f.plan, { ...f.plan, id: 'sub_old', status: 'canceled', metadata: membershipCustomerMetadata(userId) }],
		// The plan is not on this customer at all.
		[{ ...f.plan, id: 'sub_other' }],
	]
	for (const data of plans) {
		f.plans.mockResolvedValueOnce({ has_more: false, data })
		expect((await f.send(request)).status).toBe(503)
	}
	f.plans.mockResolvedValueOnce({ has_more: true, data: [f.plan] })
	expect((await f.send(request)).status).toBe(503)
	// The request's intent must be the customer's and the plan's.
	expect((await f.send({ ...request, signupIntentId: otherIntent })).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
})

it('takes only the bound guest-portal shape', async () => {
	const f = guestFixture(signupFixture().params.subscription_data.metadata)
	const { signupIntentId: _dropped, ...withoutIntent } = request
	for (const input of [
		withoutIntent,
		{ ...request, signupIntentId: 'not-a-uuid' },
		{ ...request, flow: 'pause' },
		{ ...request, email: guest.email },
	])
		expect((await f.send(input)).status).toBe(400)
	expect(f.provider).not.toHaveBeenCalled()
})

it.each(stamps)('the owner of %s opens the portal for a trialing plan', async (_, stamp) => {
	const f = guestFixture(stamp, 'trialing')
	expect((await f.send(request)).status).toBe(200)
	expect(f.openPortal).toHaveBeenCalledOnce()
})

it('needs the apex flag exactly when the destination is the apex', async () => {
	const f = guestFixture(signupFixture().params.subscription_data.metadata)
	f.getProfile.mockResolvedValue(apexProfile)
	f.openPortal.mockResolvedValue({ ...portalSession, url: portalSession.url })
	expect((await f.send(request, apexLive)).status).toBe(503)
	expect((await f.send({ ...request, apex: true }, live)).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
	expect((await f.send({ ...request, apex: true }, apexLive)).status).toBe(200)
	expect(f.openPortal.mock.calls[0]?.[0]).toMatchObject({ return_url: apex + '/profile' })
})

it('the customer the team signup checkout creates is the guest portal customer', async () => {
	const checkout = teamFixture(false)
	expect((await checkout.send(checkout.input, { ...signupLive, EGGHEAD_TEAM_CHECKOUT_ENABLED: '1' })).status).toBe(200)
	// The one create call a team signup makes: the same guest shape as an individual signup.
	expect(checkout.createCustomer).toHaveBeenCalledOnce()
	expect(checkout.createCustomer.mock.calls[0]?.[0]).toEqual({
		email: guestEmail,
		metadata: signupGuestCustomerMetadata(intentId),
	})
	// The plan carries what that checkout actually asked Stripe to stamp.
	const sent: unknown = checkout.open.mock.calls[0]?.[0]
	const stamped = z
		.object({ subscription_data: z.object({ metadata: z.record(z.string(), z.string()) }) })
		.parse(sent).subscription_data.metadata
	expect(stamped).toMatchObject({ bulk: 'true', egghead_team: 'team-volume-v1', signup_intent_id: intentId })
	const f = guestFixture(stamped)
	f.readCustomer.mockResolvedValue({ ...guest, email: guestEmail, metadata: signupGuestCustomerMetadata(intentId) })
	expect((await f.send(request)).status).toBe(200)
})

const [, individualStamp] = stamps[0]
const [, teamStamp] = stamps[1]
const { egghead_team: _team, ...teamWithoutTag } = teamStamp
const { priceId: _price, ...individualWithoutPrice } = individualStamp
const { bulk: _individualBulk, ...individualWithoutBulk } = individualStamp
const { bulk: _teamBulk, ...teamWithoutBulk } = teamStamp
const badStamps = [
	['a client_id', { ...individualStamp, client_id: 'egghead-rails' }],
	['another site', { ...individualStamp, site: 'beta.egghead.io' }],
	['another checkout', { ...individualStamp, egghead_checkout: 'membership-v0' }],
	['another owner', { ...individualStamp, egghead_owner: 'rails' }],
	['another product', { ...individualStamp, productId: 'other-product' }],
	['no price', individualWithoutPrice],
	['an individual stamp with the team tag', { ...individualStamp, egghead_team: 'team-volume-v1' }],
	['a team stamp without the team tag', teamWithoutTag],
	['a team stamp with a wrong team tag', { ...teamStamp, egghead_team: 'team-volume-v0' }],
	['an empty bulk flag', { ...individualStamp, bulk: '' }],
	['the team tag with an empty bulk flag', { ...teamStamp, bulk: '' }],
	['no bulk flag', individualWithoutBulk],
	['the team tag with no bulk flag', teamWithoutBulk],
] as const

it('both real stamps carry a bulk flag, so dropping it changes something', () => {
	expect(individualStamp).toMatchObject({ bulk: 'false' })
	expect(teamStamp).toMatchObject({ bulk: 'true', egghead_team: 'team-volume-v1' })
})

it.each(badStamps)('refuses a managed plan stamped with %s', async (_, metadata) => {
	const f = guestFixture(metadata)
	expect((await f.send(request)).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
})

it.each(stamps)('refuses %s whose managed plan is unpaid or paused', async (_, stamp) => {
	for (const status of ['unpaid', 'paused']) {
		const f = guestFixture(stamp, status)
		expect((await f.send(request)).status).toBe(503)
		expect(f.openPortal).not.toHaveBeenCalled()
	}
})
