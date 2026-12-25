import { expect, it } from 'vitest'
import { cancelProfile, customerId, fixture, portal, profile, sale, teamFixture } from './membership-fixtures'

// What a native team plan and a native team signup plan carry, as Stripe copies
// them from the session onto the subscription.
const teamOrder = teamFixture(true).params.metadata
const teamSignup = teamFixture(false).params.metadata
const shapes = [
	['a signed-in team order', teamOrder],
	['a team signup', teamSignup],
] as const
const portalSession = {
	configuration: profile.id,
	customer: customerId,
	livemode: true,
	url: 'https://billing.stripe.com/p/session/synthetic',
	flow: null,
}

it.each(shapes)(
	'individual checkout skips an expired incomplete attempt from %s, and refuses it while still incomplete',
	async (_, metadata) => {
		const f = fixture()
		const attempt = { ...f.plan, id: 'sub_declined', metadata, status: 'incomplete_expired' }
		f.plans.mockResolvedValueOnce({ has_more: false, data: [attempt] })
		expect((await f.send(sale)).status).toBe(200)
		expect(f.open).toHaveBeenCalledOnce()
		for (const patch of [{ status: 'incomplete' }, { livemode: false }, { customer: 'cus_other' }]) {
			f.plans.mockResolvedValueOnce({ has_more: false, data: [{ ...attempt, ...patch }] })
			expect((await f.send(sale)).status).toBe(503)
		}
		expect(f.open).toHaveBeenCalledOnce()
	}
)

it.each(['active', 'past_due', 'canceled'])(
	'individual checkout still refuses a %s team plan',
	async (status) => {
		const f = fixture()
		f.plans.mockResolvedValueOnce({
			has_more: false,
			data: [{ ...f.plan, id: 'sub_team', metadata: teamOrder, status }],
		})
		expect((await f.send(sale)).status).toBe(503)
		expect(f.open).not.toHaveBeenCalled()
	}
)

it('a native team owner opens the portal, and its cancel flow for a past_due plan', async () => {
	const f = fixture()
	const plan = { ...f.plan, metadata: teamOrder, cancel_at_period_end: false }
	f.plans.mockResolvedValue({ has_more: false, data: [plan] })
	f.openPortal.mockResolvedValue(portalSession)
	expect((await f.send(portal)).status).toBe(200)
	f.plans.mockResolvedValue({ has_more: false, data: [{ ...plan, status: 'past_due' }] })
	f.openPortal.mockResolvedValue({
		...portalSession,
		configuration: cancelProfile.id,
		flow: { type: 'subscription_cancel', subscription_cancel: { subscription: plan.id } },
	})
	expect((await f.send({ ...portal, flow: 'cancel' })).status).toBe(200)
	expect(f.openPortal).toHaveBeenCalledTimes(2)
})

it("the portal still refuses another user's team plan", async () => {
	const f = fixture()
	f.plans.mockResolvedValue({
		has_more: false,
		data: [{ ...f.plan, metadata: { ...teamOrder, userId: 'someone_else' } }],
	})
	expect((await f.send(portal)).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
})

it('a member with their own ended team plan beside the managed plan opens the portal', async () => {
	const f = fixture()
	const ended = { ...f.plan, id: 'sub_old_team', metadata: teamOrder, status: 'canceled' }
	f.plans.mockResolvedValue({ has_more: false, data: [f.plan, ended] })
	f.openPortal.mockResolvedValue(portalSession)
	expect((await f.send(portal)).status).toBe(200)
	// Another user's ended team plan on the same customer still refuses.
	f.plans.mockResolvedValue({
		has_more: false,
		data: [f.plan, { ...ended, metadata: { ...teamOrder, userId: 'someone_else' } }],
	})
	expect((await f.send(portal)).status).toBe(503)
	// And checkout still refuses an ended team plan.
	f.plans.mockResolvedValueOnce({ has_more: false, data: [ended] })
	expect((await f.send(sale)).status).toBe(503)
	expect(f.openPortal).toHaveBeenCalledOnce()
})
it('an individual member with an old expired team attempt opens the portal', async () => {
	const f = fixture()
	f.plans.mockResolvedValue({
		has_more: false,
		data: [f.plan, { ...f.plan, id: 'sub_declined', metadata: teamOrder, status: 'incomplete_expired' }],
	})
	f.openPortal.mockResolvedValue(portalSession)
	expect((await f.send(portal)).status).toBe(200)
})
