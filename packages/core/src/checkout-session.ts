// Stripe refuses a new session with less than 30 minutes remaining.
export const MIN_STRIPE_SESSION_SECONDS = 30 * 60;
/** How long a new signup session stays payable, and the most a team one may.
 * Short, because an open session accepts one card after another (card testing,
 * 2026-12-23). The five minutes over Stripe's minimum cover a slow trip through
 * the builder and a web clock behind Stripe's. They are also how long a lost
 * create can be replayed.
 */
export const CHECKOUT_SESSION_SECONDS = MIN_STRIPE_SESSION_SECONDS + 5 * 60;
