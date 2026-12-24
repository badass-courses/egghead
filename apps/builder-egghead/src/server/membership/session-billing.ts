import { isSessionSettled, readSessionBilling } from '@egghead/core/session-billing'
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
export async function assertSettled(stripe: Client, session: Session, flow: Flow) {
	const billing = await readBilling(stripe, session, flow)
	if (isSessionSettled(billing)) return
	// The one sign that an old invoice may still be payable.
	console.error(`${BILLING_ALERTS[flow].payable} ${JSON.stringify(billing)}`)
	throw new Error('Expired checkout may still be payable')
}
