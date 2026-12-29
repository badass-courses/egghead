import { NextRequest } from 'next/server'
import { expect, vi } from 'vitest'
import {
	BUILDER_HOST,
	MEMBER_PATH,
	SETUP_PATH,
	signMembershipRequest,
	openMembershipReply,
} from '@egghead/core/membership-request'
import {
	apex,
	apexLive,
	apexProfile,
	customer,
	expire,
	fixture,
	key,
	operator,
	portal,
	sale,
	setup,
	setupRequest,
	signup,
	signupFixture,
	teamFixture,
} from '../content/membership-fixtures'

type StripeFixture = Pick<ReturnType<typeof fixture>, 'provider' | 'open'>

let current: StripeFixture | undefined
function useStripe<T extends StripeFixture>(client: T) {
	current = client
	return client
}

const { price, session } = fixture()
vi.doMock('@/server/membership/provider', () => ({
	// Plain functions keep a concurrent payment independent of vi.resetAllMocks()
	// in the editor suites, including while a Stripe call is in flight.
	membershipStripe: async () =>
		current
			? current.provider()
			: {
					customers: { retrieve: async () => customer },
					subscriptions: { list: async () => ({ has_more: false, data: [] }) },
					billingPortal: { configurations: { retrieve: async () => apexProfile } },
					prices: { retrieve: async () => price },
					checkout: { sessions: { create: async () => session } },
				},
}))

export function enablePayments() {
	delete process.env.SUBSCRIPTION_PORTAL_SETUP_KEY
	delete process.env.EGGHEAD_MEMBERSHIP_PORTAL_SETUP
	Object.assign(process.env, apexLive, { EGGHEAD_TEAM_CHECKOUT_ENABLED: '1' })
}

function stripeForCheckout() {
	const client = fixture()
	client.getProfile.mockResolvedValue(apexProfile)
	return client
}

async function dispatch(input: object, path: typeof MEMBER_PATH | typeof SETUP_PATH, valid = true) {
	const { proxy } = await import('@/proxy')
	const { POST } =
		path === MEMBER_PATH
			? await import('@/app/api/egghead/membership/route')
			: await import('@/app/api/egghead/membership-setup/route')
	const secret = path === MEMBER_PATH ? key : operator
	const body = JSON.stringify(input)
	const headers = signMembershipRequest(path, body, valid ? secret : 'c'.repeat(64))
	const request = new NextRequest(BUILDER_HOST + path, { method: 'POST', headers, body })
	const next = await proxy(request, {})
	expect(next?.headers.get('x-middleware-next')).toBe('1')
	expect(next?.headers.has('location')).toBe(false)
	expect(request.bodyUsed).toBe(false)
	const response = await POST(request)
	expect(response.headers.get('cache-control')).toContain('no-store')
	expect(response.status).toBe(valid ? 200 : 401)
	if (!valid) return
	const payload: unknown = await response.json()
	// Setup returns only the configuration ID. The payment path seals every reply.
	if (path === SETUP_PATH) return payload
	expect(typeof payload).toBe('string')
	return openMembershipReply(payload, key, request.headers)
}

export async function signedCheckout() {
	const result = await dispatch({ ...sale, apex: true }, MEMBER_PATH)
	expect(result).toMatchObject({ id: expire.sessionId })
}

// The setup and sales deployments are mutually exclusive. Only the simulated
// Stripe transport changes between buyers. Each request takes the real proxy
// and handler path with a fresh signature and no staff cookies.
export async function paymentMatrix() {
	try {
		await exercisePayments()
	} finally {
		current = undefined
		enablePayments()
	}
}

async function exercisePayments() {
	const individual = useStripe(stripeForCheckout())
	enablePayments()
	await signedCheckout()
	const returns = (client: StripeFixture, guest: boolean, team: boolean) => {
		expect(client.open).toHaveBeenCalledOnce()
		expect(client.open.mock.calls[0]?.[0]).toMatchObject({
			success_url:
				apex +
				(guest ? '/signup/thanks' : '/thanks/subscription') +
				'?session_id={CHECKOUT_SESSION_ID}',
			cancel_url:
				apex +
				'/pricing?checkout=' +
				(team ? 'team&interval=annual&quantity=5' : 'individual&plan=annual') +
				'&cancelled=1',
		})
	}
	returns(individual, false, false)
	expect(await dispatch(expire, MEMBER_PATH)).toEqual({ status: 'expired' })
	expect(individual.close).toHaveBeenCalledOnce()

	const guest = useStripe(signupFixture())
	expect(await dispatch({ ...signup, apex: true }, MEMBER_PATH)).toMatchObject({
		id: guest.signupSession.id,
	})
	returns(guest, true, false)
	for (const signedIn of [true, false]) {
		const team = useStripe(teamFixture(signedIn))
		team.getProfile.mockResolvedValue(apexProfile)
		expect(await dispatch({ ...team.input, apex: true }, MEMBER_PATH)).toMatchObject({
			id: team.session.id,
			orderKey: team.input.orderKey,
		})
		returns(team, !signedIn, true)
	}

	const billing = useStripe(stripeForCheckout())
	await dispatch(sale, MEMBER_PATH, false)
	expect(billing.provider).not.toHaveBeenCalled()
	delete process.env.EGGHEAD_MEMBERSHIP_SALES
	billing.plans.mockResolvedValue({ has_more: false, data: [billing.plan] })
	expect(await dispatch({ ...portal, apex: true }, MEMBER_PATH)).toHaveProperty('url')
	expect(billing.openPortal.mock.calls[0]?.[0]).toMatchObject({ return_url: apex + '/profile' })

	delete process.env.EGGHEAD_MEMBERSHIP_ADAPTER
	delete process.env.SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION
	Object.assign(process.env, setup)
	const provisioning = useStripe(stripeForCheckout())
	provisioning.createProfile.mockResolvedValue(apexProfile)
	await dispatch(setupRequest, SETUP_PATH, false)
	expect(provisioning.provider).not.toHaveBeenCalled()
	expect(await dispatch(setupRequest, SETUP_PATH)).toEqual({ id: apexProfile.id })
	expect(provisioning.createProfile.mock.calls[0]?.[0]).toMatchObject({
		default_return_url: apex + '/profile',
	})
}
