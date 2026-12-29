import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DISPUTE_REFUSAL } from '../../src/server/membership/dispute-cancel'
import { customerId, fixture, live } from './membership-fixtures'

// The bank took a payment back and web asks to end a plan. The builder proves the
// dispute, its money, the customer and the plan from Stripe before it ends anything.
const request = {
	action: 'dispute-cancel',
	disputeId: 'dp_synthetic',
	customerId,
	subscriptionId: 'sub_disputed',
}
const other = { ...request, subscriptionId: 'sub_sibling' }
const egghead = { price: { id: 'price_rails', product: 'prod_BTdt78mcsaExze' } }
const foreign = { price: { id: 'price_other', product: 'prod_other' } }
const plan = {
	id: 'sub_disputed',
	livemode: true,
	customer: customerId,
	status: 'active',
	metadata: {},
	items: { data: [egghead] },
}
const sibling = { ...plan, id: 'sub_sibling' }
const invoice = {
	id: 'in_synthetic',
	subscription: 'sub_disputed',
	lines: { has_more: false, data: [egghead] },
}
const charge = { id: 'ch_synthetic', customer: customerId, invoice }
const dispute = {
	id: 'dp_synthetic',
	livemode: true,
	status: 'needs_response',
	charge,
	balance_transactions: [{ amount: -2500 }],
}
class StripeLikeError extends Error {
	constructor(
		readonly code: string,
		readonly statusCode: number,
		readonly type = 'StripeInvalidRequestError'
	) {
		super('synthetic')
	}
}
const missing = () => new StripeLikeError('resource_missing', 404)

/** Stripe with these plans: a cancel ends one, and a second cancel of it fails. */
async function disputed(plans: readonly { id: string; status: string }[] = [plan, sibling]) {
	const f = fixture()
	const stripe = await f.provider()
	const rows = new Map(plans.map((row) => [row.id, row]))
	const readDispute = vi.fn().mockResolvedValue(dispute)
	const cancel = vi.fn(async (id: string) => {
		const row = rows.get(id)
		if (!row || row.status === 'canceled') throw missing()
		const ended = Object.assign({}, row, { status: 'canceled' })
		rows.set(id, ended)
		return ended
	})
	f.readPlan.mockImplementation(async (id: string) => {
		const row = rows.get(id)
		if (!row) throw missing()
		return row
	})
	Object.assign(stripe, { disputes: { retrieve: readDispute } })
	Object.assign(stripe.subscriptions, { cancel })
	return { ...f, rows, readDispute, cancel }
}

let warn = vi.spyOn(console, 'warn')
beforeEach(() => {
	warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
	warn.mockRestore()
})

it('ends the disputed plan at once, with no credit and no invoice, with sales paused', async () => {
	const f = await disputed()
	const result = await f.send(request, { ...live, EGGHEAD_MEMBERSHIP_SALES: undefined })
	expect(result.status).toBe(200)
	expect(await result.json()).toEqual({ status: 'cancelled' })
	expect(f.cancel.mock.calls).toEqual([['sub_disputed', { prorate: false, invoice_now: false }]])
	expect(f.readDispute).toHaveBeenCalledWith('dp_synthetic', { expand: ['charge.invoice'] })
	expect(warn).not.toHaveBeenCalled()
})

it('still needs the membership switch', async () => {
	const f = await disputed()
	const result = await f.send(request, { ...live, EGGHEAD_MEMBERSHIP_ADAPTER: undefined })
	expect(result.ok).toBe(false)
	expect(f.cancel).not.toHaveBeenCalled()
})

it("ends another egghead plan of the same customer, and leaves the rest alone", async () => {
	const f = await disputed()
	expect(await (await f.send(other)).json()).toEqual({ status: 'cancelled' })
	expect(f.cancel.mock.calls.map(([id]) => id)).toEqual(['sub_sibling'])
})

it("ends the customer's other egghead plan when Stripe no longer has the disputed one", async () => {
	const f = await disputed([sibling])
	expect(await (await f.send(request)).json()).toEqual({ status: 'missing' })
	expect(await (await f.send(other)).json()).toEqual({ status: 'cancelled' })
	expect(f.cancel.mock.calls.map(([id]) => id)).toEqual(['sub_sibling'])
})

it.each([
	["paid for another site's plan", { data: [foreign] }],
	['paid for more than egghead', { data: [egghead, foreign] }],
	['named no price', { data: [{ price: null }] }],
	['has more lines than Stripe sent', { has_more: true }],
])("with the disputed plan gone, ends nothing when its invoice %s", async (_, lines) => {
	const f = await disputed([sibling])
	f.readDispute.mockResolvedValue({
		...dispute,
		charge: { ...charge, invoice: { ...invoice, lines: { ...invoice.lines, ...lines } } },
	})
	expect((await f.send(other)).status).toBe(503)
	expect(f.cancel).not.toHaveBeenCalled()
})

it('says "already ended" when asked twice', async () => {
	const f = await disputed()
	await f.send(request)
	expect(await (await f.send(request)).json()).toEqual({ status: 'already-canceled' })
	expect(f.cancel).toHaveBeenCalledOnce()
})

it('ends the plan once when two requests come at the same moment', async () => {
	const f = await disputed()
	const answers = await Promise.all(
		[f.send(request), f.send(request)].map(async (sent) => (await sent).json())
	)
	expect(f.cancel).toHaveBeenCalledTimes(2)
	expect(answers).toEqual(
		expect.arrayContaining([{ status: 'cancelled' }, { status: 'already-canceled' }])
	)
})

it('says "missing" when the plan goes away between the read and the cancel', async () => {
	const f = await disputed()
	f.cancel.mockImplementation(async (id) => {
		f.rows.delete(id)
		throw missing()
	})
	expect(await (await f.send(request)).json()).toEqual({ status: 'missing' })
})

it.each([
	['came back', { balance_transactions: [{ amount: -2500 }, { amount: 2500 }] }],
	['is coming back after a win', { status: 'won' }],
])('says so, and ends nothing, when the money %s', async (_, patch) => {
	const f = await disputed()
	f.readDispute.mockResolvedValue({ ...dispute, ...patch })
	const result = await f.send(request)
	expect(result.status).toBe(200)
	expect(await result.json()).toEqual({ status: 'money-returned' })
	expect(f.cancel).not.toHaveBeenCalled()
})

it('still ends the plan when only part of the money came back', async () => {
	const f = await disputed()
	f.readDispute.mockResolvedValue({
		...dispute,
		balance_transactions: [{ amount: -2500 }, { amount: 1000 }],
	})
	expect(await (await f.send(request)).json()).toEqual({ status: 'cancelled' })
})

it.each([
	['is another dispute', 'dispute', { id: 'dp_other' }],
	['is in test mode', 'dispute', { livemode: false }],
	['has withdrawn nothing', 'money', { balance_transactions: [] }],
	["is about another customer's charge", 'charge', { charge: { ...charge, customer: 'cus_other' } }],
	['is about a charge with no customer', 'charge', { charge: { ...charge, customer: null } }],
	['is about a charge Stripe left out', 'charge', { charge: 'ch_synthetic' }],
	['is about a charge with no invoice', 'charge', { charge: { ...charge, invoice: null } }],
	[
		'is about an invoice for no plan',
		'charge',
		{ charge: { ...charge, invoice: { ...invoice, subscription: null } } },
	],
])('refuses when the dispute %s', async (_, reason, patch) => {
	const f = await disputed()
	f.readDispute.mockResolvedValue({ ...dispute, ...patch })
	expect((await f.send(request)).status).toBe(503)
	expect(f.cancel).not.toHaveBeenCalled()
	expect(warn.mock.calls[0]).toEqual([DISPUTE_REFUSAL, { reason }])
})

it.each([
	['is on another customer', 'plan', { customer: 'cus_other' }],
	['is in test mode', 'plan', { livemode: false }],
	["is another site's by its price", 'not-egghead', { items: { data: [foreign] } }],
	["is another site's by its tag", 'not-egghead', { metadata: { site: 'other-site' } }],
])('refuses when the plan to end %s', async (_, reason, patch) => {
	const f = await disputed([plan, { ...sibling, ...patch }])
	expect((await f.send(other)).status).toBe(503)
	expect(f.cancel).not.toHaveBeenCalled()
	expect(warn.mock.calls[0]).toEqual([DISPUTE_REFUSAL, { reason }])
})

it("never ends an egghead plan over a dispute about another site's", async () => {
	const f = await disputed([{ ...plan, items: { data: [foreign] } }, sibling])
	expect((await f.send(other)).status).toBe(503)
	expect(f.cancel).not.toHaveBeenCalled()
})

it.each([
	['customer', 'readCustomer'],
	['product', 'readProduct'],
] as const)("refuses when the %s names another site", async (_, read) => {
	const f = await disputed()
	f[read].mockResolvedValue({ metadata: { site: 'other-site' } })
	expect((await f.send(request)).status).toBe(503)
	expect(f.cancel).not.toHaveBeenCalled()
})

it('refuses when Stripe answers with another plan', async () => {
	const f = await disputed()
	f.readPlan.mockResolvedValue(sibling)
	expect((await f.send(request)).status).toBe(503)
	expect(f.cancel).not.toHaveBeenCalled()
})

it.each([
	[
		'the key may not cancel',
		new StripeLikeError('more_permissions_required', 403, 'StripePermissionError'),
	],
	['Stripe is down', new StripeLikeError('api_error', 500, 'StripeAPIError')],
])('never says "done", and names Stripe\'s reason, when %s', async (_, error) => {
	const f = await disputed()
	f.cancel.mockRejectedValue(error)
	expect((await f.send(request)).status).toBe(503)
	const { type, code } = error
	expect(warn.mock.calls[0]).toEqual([DISPUTE_REFUSAL, { reason: 'stripe', type, code }])
})

it('never says "done" when Stripe took the cancel and the plan still runs', async () => {
	const f = await disputed()
	f.cancel.mockResolvedValue(plan)
	expect((await f.send(request)).status).toBe(503)
	expect(warn.mock.calls[0]).toEqual([DISPUTE_REFUSAL, { reason: 'still-running' }])
})

it.each([
	['no dispute', { disputeId: undefined }],
	['an id of something else', { disputeId: 'ch_synthetic' }],
	['no customer', { customerId: undefined }],
	['no plan', { subscriptionId: undefined }],
	['a field of its own', { prorate: true }],
])('turns down a request with %s before it asks Stripe', async (_, patch) => {
	const f = await disputed()
	expect((await f.send({ ...request, ...patch })).status).toBe(400)
	expect(f.readDispute).not.toHaveBeenCalled()
})
