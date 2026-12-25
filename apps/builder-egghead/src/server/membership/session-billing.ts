import { createHash } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { isSessionSettled, readSessionBilling, type SessionBilling } from '@egghead/core/session-billing'
import type { Client } from './requests'

/** Fixed lines. `payable`: a closed checkout may still take money, so someone
 * should look at it. `forbidden`: this app's Stripe key lacks read access to
 * Invoices, so no session with a tried card can be closed. `unchecked`: this
 * request closed a session, or may have (its close failed and so did the read
 * after), or found it just closed, and that read failed, so nothing says
 * whether money can still come in. It carries only the session's support
 * reference.
 */
export const BILLING_ALERTS = {
	signup: {
		payable: '[signup] Expired signup checkout may still be payable alert=signup-expired-still-payable',
		forbidden: '[signup] Stripe key cannot read invoices alert=signup-invoices-forbidden',
		unchecked:
			'[signup] Closed, or may have closed, a signup checkout, but could not check it alert=signup-closed-unchecked',
	},
	team: {
		payable: '[team] Expired team checkout may still be payable alert=team-expired-still-payable',
		forbidden: '[team] Stripe key cannot read invoices alert=team-invoices-forbidden',
		unchecked:
			'[team] Closed, or may have closed, a team checkout, but could not check it alert=team-closed-unchecked',
	},
	individual: {
		payable:
			'[checkout] Expired individual checkout may still be payable alert=individual-expired-still-payable',
		forbidden: '[checkout] Stripe key cannot read invoices alert=individual-invoices-forbidden',
		unchecked:
			'[checkout] Closed, or may have closed, an individual checkout, but could not check it alert=individual-closed-unchecked',
	},
} as const
type Flow = keyof typeof BILLING_ALERTS
type Session = Parameters<typeof readSessionBilling>[1] & { id: string }

/** The reference web logs for a session (checkoutSupportReference): support
 * finds the checkout by it, and it names no buyer.
 */
export const supportReference = (sessionId: string) =>
	createHash('sha256').update(sessionId).digest('hex').slice(0, 12)

export const readBilling = (stripe: Client, session: Session, flow: Flow) =>
	readSessionBilling(stripe, session, (error) => {
		if (error instanceof Error && 'type' in error && error.type === 'StripePermissionError')
			console.error(BILLING_ALERTS[flow].forbidden)
	})

export function logUnchecked(flow: Flow, sessionId: string, closeError?: unknown) {
	const close = closeError === undefined ? '' : ' ' + closeFields(closeError)
	console.error(`${BILLING_ALERTS[flow].unchecked} reference=${supportReference(sessionId)}${close}`)
}

/** Stripe's fixed `type` and `code` of a failed close, and nothing about the
 * buyer: never its message, which can quote request values. */
function closeFields(error: unknown) {
	const field = (name: 'type' | 'code') =>
		typeof error === 'object' && error !== null && name in error && typeof Reflect.get(error, name) === 'string'
			? String(Reflect.get(error, name))
			: 'none'
	return `closeType=${field('type')} closeCode=${field('code')}`
}

/** After a close that threw, the session may have closed anyway: a read of it
 * that fails, or takes more than 3 s, raises `unchecked` with the close's error.
 */
export const readAfterFailedClose = <T>(read: Promise<T>, flow: Flow, sessionId: string, closeError: unknown) =>
	withinReadLimit(read).catch((error: unknown) => {
		logUnchecked(flow, sessionId, closeError)
		throw error
	})

/** An `expired` session counts only once nothing of it can be paid: its
 * subscription has ended and every invoice is void. Anything else is refused,
 * so this click opens no second checkout. That includes a session Stripe expired
 * itself that left its subscription `incomplete`.
 *
 * `justClosed`: this request has just closed the session, or re-read it because
 * it changed under us. Only then can Stripe still be finishing, so only then is
 * a session part way to settled read again (`SETTLE_READS`). One found already
 * expired is checked once.
 */
export async function assertSettled(stripe: Client, session: Session, flow: Flow, justClosed: boolean) {
	// The first read has the same 3 s as each re-read. After a close, a failure
	// here is the one sign left that the session may still take money.
	const billing = await withinReadLimit(readBilling(stripe, session, flow)).catch((error: unknown) => {
		if (justClosed) logUnchecked(flow, session.id)
		throw error
	})
	if (isSessionSettled(billing)) return
	if (!justClosed || !isSettling(billing)) payable(flow, billing)
	return readAgain(stripe, session, flow, billing, SETTLE_READS - 1, performance.now())
}

async function readAgain(
	stripe: Client,
	session: Session,
	flow: Flow,
	last: SessionBilling | null,
	left: number,
	since: number
): Promise<void> {
	await pause(SETTLE_GAP_MS)
	// No new read once the limit has passed, however slow Stripe was.
	if (performance.now() - since >= SETTLE_LIMIT_MS) payable(flow, last)
	// A read that fails or hangs now still reports what the last one saw.
	const billing = await withinReadLimit(readBilling(stripe, session, flow)).catch((error: unknown) => {
		logPayable(flow, last)
		throw error
	})
	if (isSessionSettled(billing)) return
	if (left <= 1 || !isSettling(billing)) payable(flow, billing)
	return readAgain(stripe, session, flow, billing, left - 1, since)
}

/** Stripe's own client timeout is 80 s, longer than the function may run, so a
 * stuck read would be killed with no alert. Each settle read gets 3 s. Uses the
 * global timer, not `pause`.
 */
async function withinReadLimit<T>(read: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const limit = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('Stripe read took too long')), SETTLE_READ_TIMEOUT_MS)
	})
	try {
		return await Promise.race([read, limit])
	} finally {
		clearTimeout(timer)
	}
}

/** The one sign that an old invoice may still be payable. Logged once per
 * close, after the last read.
 */
const logPayable = (flow: Flow, billing: SessionBilling | null) =>
	console.error(`${BILLING_ALERTS[flow].payable} ${JSON.stringify(billing)}`)

function payable(flow: Flow, billing: SessionBilling | null): never {
	logPayable(flow, billing)
	throw new Error('Expired checkout may still be payable')
}

/** Stripe ends a closed session's declined plan and voids its invoice inside
 * the expire call: 20 of 20 test-mode closes, individual and team, read settled
 * on the first read. Stripe doesn't promise that, so a session just closed that
 * is only part way there is read again: up to three more times, 500 ms apart,
 * and no new read once 2 s have passed since the first. Each re-read may take
 * at most 3 s. That is 1.5 s of pauses plus up to 6 Stripe calls, and at most
 * about 5.5 s past the first unsettled read: a re-read that starts just before
 * 2 s, its 3 s, then one more pause before the cap refuses. Web gives the whole
 * builder call 15 s, and the membership route allows 30 (`maxDuration`).
 */
export const SETTLE_READS = 4
export const SETTLE_GAP_MS = 500
export const SETTLE_LIMIT_MS = 2000
export const SETTLE_READ_TIMEOUT_MS = 3000

/** Stripe's client gives each request 80 s and one retry, and a retry may wait
 * as long as Stripe's Retry-After asks, up to 60 s. A close that hung that long
 * would outlive the 30 s route, which is killed before the read after it, so
 * nothing would alert. Each close gets 5 s and no retry: test-mode closes took
 * up to 2.4 s. The client still retries once when the connection drops, so a
 * close takes at most 2 x 5 s plus a 0.5 s pause. A close that times out is read
 * again like any failed close (readAfterFailedClose); one that landed reads
 * `expired` and is settled. No idempotency key: see the callers.
 */
export const CLOSE_TIMEOUT_MS = 5000
export const CLOSE_REQUEST = { timeout: CLOSE_TIMEOUT_MS, maxNetworkRetries: 0 }

/** Still on the way to settled: the plan is `incomplete` or has ended, and
 * every invoice is `open` or `void`. A paid, draft or uncollectible invoice, or
 * any other plan state, is refused at once.
 */
const isSettling = (billing: SessionBilling | null) =>
	billing !== null &&
	['incomplete', 'incomplete_expired', 'canceled'].includes(billing.subscription) &&
	billing.invoices.every((status) => status === 'open' || status === 'void')
