import { setTimeout as pause } from 'node:timers/promises'
import { isSessionSettled, readSessionBilling, type SessionBilling } from '@egghead/core/session-billing'
import type { Client } from './requests'

/** Fixed lines. `payable`: a closed checkout may still take money, so someone
 * should look at it. `forbidden`: this app's Stripe key lacks read access to
 * Invoices, so no session with a tried card can be closed.
 */
export const BILLING_ALERTS = {
	signup: {
		payable: '[signup] Expired signup checkout may still be payable alert=signup-expired-still-payable',
		forbidden: '[signup] Stripe key cannot read invoices alert=signup-invoices-forbidden',
	},
	team: {
		payable: '[team] Expired team checkout may still be payable alert=team-expired-still-payable',
		forbidden: '[team] Stripe key cannot read invoices alert=team-invoices-forbidden',
	},
} as const
type Flow = keyof typeof BILLING_ALERTS
type Session = Parameters<typeof readSessionBilling>[1]

export const readBilling = (stripe: Client, session: Session, flow: Flow) =>
	readSessionBilling(stripe, session, (error) => {
		if (error instanceof Error && 'type' in error && error.type === 'StripePermissionError')
			console.error(BILLING_ALERTS[flow].forbidden)
	})

/** An `expired` session counts only once nothing of it can be paid: its
 * subscription has ended and every invoice is void. Anything else is refused,
 * so this click opens no second checkout. That includes a session Stripe expired
 * itself that left its subscription `incomplete`.
 */
export const assertSettled = (stripe: Client, session: Session, flow: Flow) =>
	awaitSettled(stripe, session, flow, SETTLE_READS)

async function awaitSettled(stripe: Client, session: Session, flow: Flow, reads: number): Promise<void> {
	const billing = await readBilling(stripe, session, flow)
	if (isSessionSettled(billing)) return
	if (reads > 1 && isSettling(billing)) {
		await pause(SETTLE_GAP_MS)
		return awaitSettled(stripe, session, flow, reads - 1)
	}
	// The one sign that an old invoice may still be payable. Logged once, after
	// the last read.
	console.error(`${BILLING_ALERTS[flow].payable} ${JSON.stringify(billing)}`)
	throw new Error('Expired checkout may still be payable')
}

/** Stripe ends a closed session's declined plan and voids its invoice inside
 * the expire call: 20 of 20 test-mode closes, individual and team, read settled
 * on the first read. Stripe doesn't promise that, so an expired session that
 * is only part way there is read again, up to three more times, 500 ms apart.
 * That adds at most about 2.5 s to a close; web gives the whole builder call
 * 15 s.
 */
export const SETTLE_READS = 4
export const SETTLE_GAP_MS = 500

/** Still on the way to settled: the plan is `incomplete` or has ended, and
 * every invoice is `open` or `void`. A paid, draft or uncollectible invoice, or
 * any other plan state, is refused at once, as is a failed read.
 */
const isSettling = (billing: SessionBilling | null) =>
	billing !== null &&
	['incomplete', 'incomplete_expired', 'canceled'].includes(billing.subscription) &&
	billing.invoices.every((status) => status === 'open' || status === 'void')
