import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { serializeTimeline } from '@egghead/core/owner-timeline'
import { PAST_DUE_PROFILE_ALERT } from '../../src/server/membership/portal'
import {
	apex,
	apexLive,
	apexProfile,
	cancelProfile,
	customerId,
	fixture,
	guest,
	id,
	intentId,
	live,
	portal,
	profile,
	signupFixture,
	userId,
} from './membership-fixtures'

// Stripe's own Cancel on a past-due plan leaves the failed invoice open, and Stripe
// goes on charging the card. So Manage opens without it for such a plan.
const pastDueProfile = {
	...profile,
	id: 'bpc_pastdue',
	metadata: { egghead_portal: 'egghead-individual-past-due-v1' },
	features: {
		...profile.features,
		// Stripe keeps a mode here even with cancel off.
		subscription_cancel: { enabled: false, mode: 'at_period_end', proration_behavior: 'none' },
	},
}
const apexPastDueProfile = {
	...pastDueProfile,
	default_return_url: apex + '/profile',
	metadata: { egghead_portal: 'egghead-individual-apex-past-due-v1' },
	features: { ...pastDueProfile.features, invoice_history: { enabled: true } },
}
const env = { ...live, SUBSCRIPTION_STRIPE_PAST_DUE_PORTAL_CONFIGURATION: pastDueProfile.id }

const railsPlan = {
	id: 'sub_old',
	livemode: true,
	customer: customerId,
	metadata: {},
	items: { data: [{ price: { id: 'price_rails', product: 'prod_BTdt78mcsaExze' } }] },
}
const oldCustomer = { id: customerId, email: 'owner@example.invalid', livemode: true, metadata: {} }
const cbOwned = {
	egghead_owner: 'cb',
	egghead_owner_timeline: serializeTimeline([
		{ owner: 'rails', since: 0 },
		{ owner: 'cb', since: 1_700_000_000 },
	]),
	egghead_owner_generation: '2',
}
type State = { status: string; cancel_at_period_end: boolean }
type Fixture = ReturnType<typeof fixture>
const kinds: [string, string, (f: Fixture, state: State) => object][] = [
	[
		'a plan bought here',
		'pro',
		(f, state) => {
			f.plans.mockResolvedValue({ has_more: false, data: [{ ...f.plan, ...state }] })
			return portal
		},
	],
	[
		'a plan bought here while signed out',
		'guest',
		(f, state) => {
			const metadata = signupFixture().params.subscription_data.metadata
			const plan = { livemode: true, id: 'sub_guest', customer: guest.id, metadata, ...state }
			f.readCustomer.mockResolvedValue(guest)
			f.plans.mockResolvedValue({ has_more: false, data: [plan] })
			return {
				action: 'guest-portal',
				userId,
				customerId: guest.id,
				subscriptionId: plan.id,
				signupIntentId: intentId,
			}
		},
	],
	[
		'a team moved over from the old site',
		'adopted',
		(f, state) => {
			f.readCustomer.mockResolvedValue({ ...oldCustomer, metadata: cbOwned })
			f.readPlan.mockResolvedValue({ ...railsPlan, ...state })
			return { action: 'adopted-portal', userId, customerId, subscriptionId: railsPlan.id }
		},
	],
	[
		'a plan the old site bills',
		'rails',
		(f, state) => {
			f.readCustomer.mockResolvedValue(oldCustomer)
			f.readPlan.mockResolvedValue({ ...railsPlan, ...state })
			return { action: 'rails-portal', userId, customerId, subscriptionId: railsPlan.id }
		},
	],
]

/** Stripe answers with the page and the profile it was asked for. */
function pages(pastDue: object = pastDueProfile, manage: object = profile) {
	const f = fixture()
	f.getProfile.mockImplementation(async (asked: string) => {
		if (asked === pastDueProfile.id) return pastDue
		return asked === cancelProfile.id ? cancelProfile : manage
	})
	f.openPortal.mockImplementation(
		async (asked: { configuration: string; customer: string; flow_data?: object }) => ({
			configuration: asked.configuration,
			customer: asked.customer,
			livemode: true,
			url: 'https://billing.stripe.com/p/session/synthetic',
			flow: asked.flow_data ?? null,
		})
	)
	return f
}
const failed = { status: 'past_due', cancel_at_period_end: false }
let alert = vi.spyOn(console, 'error')
beforeEach(() => {
	alert = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
	alert.mockRestore()
})

it.each(kinds)('Manage for %s has no Stripe cancel once a payment failed', async (_, key, given) => {
	const f = pages()
	expect((await f.send(given(f, failed), env)).status).toBe(200)
	expect(f.openPortal).toHaveBeenCalledOnce()
	expect(f.openPortal.mock.calls[0]).toEqual([
		{
			configuration: pastDueProfile.id,
			customer: expect.any(String),
			return_url: 'https://egghead-web.vercel.app/profile',
		},
		{ idempotencyKey: `egghead-${key}-portal-${id}-past-due` },
	])
	expect(alert).not.toHaveBeenCalled()
})

it.each(
	kinds.flatMap(([name, , given]) =>
		[
			{ status: 'active', cancel_at_period_end: false },
			{ status: 'active', cancel_at_period_end: true },
			{ status: 'trialing', cancel_at_period_end: false },
			// The regular page can undo this one.
			{ status: 'past_due', cancel_at_period_end: true },
		].map((state) => ({ name, state, given }))
	)
)('Manage for $name in state $state is the regular page', async ({ state, given }) => {
	const f = pages()
	expect((await f.send(given(f, state), env)).status).toBe(200)
	expect(f.openPortal.mock.calls.map(([asked]) => asked.configuration)).toEqual([profile.id])
	expect(f.getProfile).not.toHaveBeenCalledWith(pastDueProfile.id)
})

it.each(kinds)('our own cancel of %s stays on the cancel page', async (_, key, given) => {
	const f = pages()
	expect((await f.send({ ...given(f, failed), flow: 'cancel' }, env)).status).toBe(200)
	expect(f.openPortal.mock.calls.map(([asked]) => asked.configuration)).toEqual([cancelProfile.id])
	expect(f.openPortal.mock.calls[0]?.[1]).toEqual({
		idempotencyKey: `egghead-${key}-portal-${id}-cancel`,
	})
	expect(f.getProfile).not.toHaveBeenCalledWith(pastDueProfile.id)
})

it('without a past-due profile everyone gets the regular page, and nothing is logged', async () => {
	const f = pages()
	const [, , given] = kinds[0] ?? []
	expect(given && (await f.send(given(f, failed), live)).status).toBe(200)
	expect(f.openPortal.mock.calls.map(([asked]) => asked.configuration)).toEqual([profile.id])
	expect(alert).not.toHaveBeenCalled()
})

const features = (patch: object) => ({ features: { ...pastDueProfile.features, ...patch } })
const on = { enabled: true }
it.each<[string, object]>([
	['is another one', { id: 'bpc_other' }],
	['is the account default', { is_default: true }],
	['is in test mode', { livemode: false }],
	['is switched off', { active: false }],
	['returns to another address', { default_return_url: 'https://example.invalid/profile' }],
	['has the regular label', { metadata: profile.metadata }],
	['has the cancel label', { metadata: cancelProfile.metadata }],
	['has the label of the other address', { metadata: apexPastDueProfile.metadata }],
	['offers a cancel', features({ subscription_cancel: profile.features.subscription_cancel })],
	['offers a cancel at once', features({ subscription_cancel: cancelProfile.features.subscription_cancel })],
	['takes no new card', features({ payment_method_update: { enabled: false } })],
	['changes plans', features({ subscription_update: on })],
	['changes the address on the account', features({ customer_update: on })],
	['shows invoices where they stay hidden', features({ invoice_history: on })],
	['has something Stripe added later', features({ subscription_pause: on })],
])('a past-due profile that %s is not used: the regular page opens, with an alert', async (_, patch) => {
	const f = pages({ ...pastDueProfile, ...patch })
	const [, , given] = kinds[3] ?? []
	expect(given && (await f.send(given(f, failed), env)).status).toBe(200)
	expect(f.openPortal.mock.calls.map(([asked]) => asked.configuration)).toEqual([profile.id])
	expect(f.openPortal.mock.calls[0]?.[1]).toEqual({ idempotencyKey: 'egghead-rails-portal-' + id })
	expect(alert.mock.calls).toEqual([[PAST_DUE_PROFILE_ALERT + ' type=none code=none']])
})

it.each(['bpc_x;y', 'cus_other'])('a setting that reads %s is never sent to Stripe', async (setting) => {
	const f = pages()
	const [, , given] = kinds[3] ?? []
	const wrong = { ...env, SUBSCRIPTION_STRIPE_PAST_DUE_PORTAL_CONFIGURATION: setting }
	expect(given && (await f.send(given(f, failed), wrong)).status).toBe(200)
	expect(f.getProfile.mock.calls).toEqual([[profile.id]])
	expect(alert.mock.calls).toEqual([[PAST_DUE_PROFILE_ALERT + ' type=none code=none']])
})

it("says why when Stripe doesn't know the profile, and nothing else", async () => {
	const f = pages()
	const gone = Object.assign(new Error('No such configuration: synthetic'), {
		type: 'StripeInvalidRequestError',
		code: 'resource_missing',
	})
	f.getProfile.mockResolvedValueOnce(profile).mockRejectedValueOnce(gone)
	const [, , given] = kinds[3] ?? []
	expect(given && (await f.send(given(f, failed), env)).status).toBe(200)
	expect(f.openPortal.mock.calls.map(([asked]) => asked.configuration)).toEqual([profile.id])
	expect(alert.mock.calls).toEqual([
		[PAST_DUE_PROFILE_ALERT + ' type=StripeInvalidRequestError code=resource_missing'],
	])
})

it('a profile Stripe is slow to send is not waited for: the regular page opens within 3 seconds', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	try {
		const f = pages()
		f.getProfile.mockResolvedValueOnce(profile).mockReturnValueOnce(new Promise<never>(() => {}))
		const [, , given] = kinds[3] ?? []
		const sent = given && f.send(given(f, failed), env)
		// Real ticks: `vi.waitFor` would move the fake clock.
		await new Promise<void>((done) => {
			const look = () => {
				if (f.getProfile.mock.calls.length === 2) done()
				else setImmediate(look)
			}
			look()
		})
		await vi.advanceTimersByTimeAsync(2_999)
		expect(f.openPortal).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1)
		expect((await sent)?.status).toBe(200)
		expect(f.openPortal.mock.calls.map(([asked]) => asked.configuration)).toEqual([profile.id])
		expect(alert.mock.calls).toEqual([[PAST_DUE_PROFILE_ALERT + ' type=ReadLimit code=none']])
	} finally {
		vi.useRealTimers()
	}
})

it('a regular page that is wrong still refuses, past due or not', async () => {
	const f = pages(pastDueProfile, { ...profile, is_default: true })
	const [, , given] = kinds[3] ?? []
	expect(given && (await f.send(given(f, failed), env)).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
})

it('egghead.io has a past-due page of its own, with past invoices', async () => {
	const at = { ...apexLive, SUBSCRIPTION_STRIPE_PAST_DUE_PORTAL_CONFIGURATION: pastDueProfile.id }
	const [, , given] = kinds[3] ?? []
	const opened = await Promise.all(
		[
			apexPastDueProfile,
			pastDueProfile,
			{ ...apexPastDueProfile, features: pastDueProfile.features },
		].map(async (row) => {
			const f = pages(row, apexProfile)
			expect(given && (await f.send({ ...given(f, failed), apex: true }, at)).status).toBe(200)
			return f.openPortal.mock.calls.map(([asked]) => asked)
		})
	)
	const page = { customer: customerId, return_url: apex + '/profile' }
	expect(opened).toEqual([
		[{ ...page, configuration: pastDueProfile.id }],
		[{ ...page, configuration: profile.id }],
		[{ ...page, configuration: profile.id }],
	])
})
