import { createHash } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { isSessionSettled, readSessionBilling, type SessionBilling } from '@egghead/core/session-billing'
import type { Client } from './requests'

/** Fixed lines. `payable`: a closed checkout may still take money, so someone
 * should look at it. `forbidden`: this app's Stripe key is refused or lacks read
 * access to Invoices, so no session with a tried card can be closed, and nobody
 * whose plan has ended can buy again. `unchecked`: this
 * request closed a session, or may have (its close failed and so did the read
 * after), or found it just closed, and that read failed, so nothing says
 * whether money can still come in. Or its close may still land (Stripe's
 * answer was lost, a 500, or took more than 5 s) while the read after it found
 * the session `open`. It carries only the session's support reference.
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

const KEY_FAULTS = new Set<unknown>(['StripePermissionError', 'StripeAuthenticationError'])
/** Trying again can't help until a person fixes the key. Anything else passes. */
export function reportForbidden(flow: Flow, error: unknown) {
	if (error instanceof Error && 'type' in error && KEY_FAULTS.has(error.type))
		console.error(BILLING_ALERTS[flow].forbidden)
}

export const readBilling = (stripe: Client, session: Session, flow: Flow) =>
	readSessionBilling(stripe, session, (error) => reportForbidden(flow, error))

export function logUnchecked(flow: Flow, sessionId: string, closeError?: unknown) {
	const close = closeError === undefined ? '' : ' ' + closeFields(closeError)
	console.error(`${BILLING_ALERTS[flow].unchecked} reference=${supportReference(sessionId)}${close}`)
}

/** Stripe's fixed `type` or `code` of an error, and nothing about the buyer:
 * never its message, which can quote request values. */
export const errorField = (error: unknown, name: 'type' | 'code') =>
	typeof error === 'object' && error !== null && name in error && typeof Reflect.get(error, name) === 'string'
		? String(Reflect.get(error, name))
		: 'none'
const closeFields = (error: unknown) =>
	`closeType=${errorField(error, 'type')} closeCode=${errorField(error, 'code')}`

/** After a close that threw, the session may have closed anyway: a read of it
 * that fails, or takes more than 3 s, raises `unchecked` with the close's error.
 * So does a read that still finds it `open` after a close that may yet land: one
 * we gave up on, or one whose connection failed. Stripe can finish it after the
 * read, and nothing else in this click would look again.
 */
export const readAfterFailedClose = <T extends { readonly status: string | null }>(
	read: Promise<T>,
	flow: Flow,
	sessionId: string,
	closeError: unknown
) =>
	withinReadLimit(read).then(
		(session) => {
			if (session.status === 'open' && mayStillLand(closeError)) logUnchecked(flow, sessionId, closeError)
			return session
		},
		(error: unknown) => {
			logUnchecked(flow, sessionId, closeError)
			throw error
		}
	)

/** Stripe's answer was lost, or was a 500, which Stripe says doesn't tell
 * whether the request took effect, or we gave up on it. */
const mayStillLand = (error: unknown) =>
	error instanceof CloseLimitError ||
	(error instanceof Error &&
		'type' in error &&
		(error.type === 'StripeConnectionError' || error.type === 'StripeAPIError'))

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
export const withinReadLimit = <T>(read: Promise<T>) =>
	withinLimit(read, SETTLE_READ_TIMEOUT_MS, () => new ReadLimitError())

/** Our own limit on a read, kept apart from Stripe's errors by its `type`. */
class ReadLimitError extends Error {
	readonly type = 'ReadLimit'
	constructor() {
		super('Stripe read took too long')
	}
}

async function withinLimit<T>(work: Promise<T>, ms: number, late: () => Error): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const limit = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(late()), ms)
	})
	try {
		return await Promise.race([work, limit])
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
 * nothing would alert. Test-mode closes took up to 2.4 s.
 *
 * - `CLOSE_REQUEST` asks the client for 5 s and no retry. Node's client counts
 *   that 5 s as idle time once connected, and retries once when a connection
 *   drops, so it is about 5 s, not a promise.
 * - `closeWithinLimit` gives up on the close after 5 s whatever the client does.
 *   Stripe may still finish it, so it is read again like any failed close, and
 *   `unchecked` is raised if it still reads `open` (readAfterFailedClose).
 * - `assertTimeToClose`: no close starts more than 9 s after the reads before
 *   it began, however slow they were. After it starts: 5 s for the close, 3 s
 *   for the read after a failed one, then the settle reads (3 s, then up to
 *   5.5 s more). That is at most about 25.5 s, so a close is always checked, or
 *   alerted, inside the 30 s route. Nothing before these reads waits for
 *   Stripe. A tighter limit would refuse every click for as long as Stripe's
 *   reads stay slow, where a close that starts lets a later click move on.
 *
 * No idempotency key: see the callers.
 */
export const CLOSE_TIMEOUT_MS = 5000
export const CLOSE_REQUEST = { timeout: CLOSE_TIMEOUT_MS, maxNetworkRetries: 0 }
export const CLOSE_START_LIMIT_MS = 9000

/** Our own limit on a close, kept apart from Stripe's errors. Its `type` is
 * what the unchecked alert's `closeType` shows. */
class CloseLimitError extends Error {
	readonly type = 'CloseLimit'
	constructor() {
		super('Stripe close took too long')
	}
}

export const closeWithinLimit = <T>(close: Promise<T>) =>
	withinLimit(close, CLOSE_TIMEOUT_MS, () => new CloseLimitError())

/** Refuse to start a close when too little of the route is left to check it.
 * Nothing is closed yet, so the click just fails and the next one tries again. */
export function assertTimeToClose(startedAt: number) {
	if (performance.now() - startedAt > CLOSE_START_LIMIT_MS) throw new Error('No time left to close the checkout')
}

/** Still on the way to settled: the plan is `incomplete` or has ended, and
 * every invoice is `open` or `void`. A paid, draft or uncollectible invoice, or
 * any other plan state, is refused at once.
 */
const isSettling = (billing: SessionBilling | null) =>
	billing !== null &&
	['incomplete', 'incomplete_expired', 'canceled'].includes(billing.subscription) &&
	billing.invoices.every((status) => status === 'open' || status === 'void')
