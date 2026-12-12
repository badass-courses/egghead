# Keeping subscription sales open during the Rails move

A signed-in buyer can choose monthly or annual billing and buy 1–100 seats. After payment the buyer gets one seat. A five-seat purchase leaves four for the owner to assign on `/team`. The payment return page waits for access. Returning from Stripe alone cannot grant a lesson.

**Local only.** Beta and production still block new membership writes. No switch in this change authorizes live charges, changes a Stripe customer’s owner, creates a price or promotion code, or moves a domain.

## What changed

The app already offered hosted checkout, reservations, an ownership timeline and a store that updates seats under a subscription lock. The published webhook logged subscription creation without granting access. Paid invoices could miss reconciliation, a team could start with no buyer seat, and fulfillment could choose an account by email.

- `/pricing` checks the sales switch on each request. The server action checks it again. Existing native subscribers and users with current imported access, including assigned team members, cannot buy again. Erased accounts go to Support.
- The generic CourseBuilder checkout redirects membership buyers to `/pricing` before creating a customer or a payment session. Its Stripe adapter refuses subscription mode even for a recurring price on a mislabeled product. One-time purchases keep their existing path.
- Before sending a buyer to Stripe, checkout verifies the offer, recurring price, merchant mapping, Egghead catalogue and product site. A new Stripe customer starts with `cb@0` and site `egghead.io`. Reuse requires CourseBuilder ownership through any scheduled change and an explicit Egghead site so the daily Rails billing job agrees. An unverified site or a legacy `client_id` goes to Support before payment. Checkout saves the buyer and organization on the Stripe session and subscription and reuses a reservation on retry.
- Stripe signs deliveries to `/api/coursebuilder/webhook/stripe`. In the allowed runtime the app checks the catalogue and site metadata before forwarding subscription events to CourseBuilder. The customer timeline determines who owns each event at its creation time. Other properties and Rails-owned subscriptions get no native grant. One-time workshop purchases keep their own handling.
- A completed paid or no-payment-required subscription must match a fresh Stripe read and the existing account, customer, personal organization, membership and offer. Delivery rechecks erasure suppression. It never matches by email or silently replaces a missing buyer. The app locks the customer, stores the session and subscription, and saves the initial seat with the subscription. Existing rosters stay intact.
- The subscription starts as incomplete. The app reads Stripe again once the row is visible, so a cancellation that arrived before the row cannot leave the buyer with stale access. A hold for conflicting identities blocks grants and still allows cancellation and nonpayment to revoke seats.
- The first reconciliation writes `stripe_subscription` access. A separate writer handles imported `rails_account_subscription` grants. The app checks the buyer’s seat even when an invoice granted it first. An activation receipt lets the same worker resume a pending announcement. A different run retries when the 15-minute claim expires and checks the seat and sent receipt again. The announcement uses a stable event ID and gets its own receipt after Inngest accepts it. Closing new sales leaves both in-flight checkout and renewal handling running.
- Subscription creation, updates, final cancellation and paid invoice events prompt a current Stripe read. A missing row can retry for up to 15 minutes from the creation of a known checkout subscription. Older and duplicate observations leave the stored access alone. A past-due subscriber keeps access through the paid period. Final cancellation closes access.

## A payment without access

A confirmed buyer waiting for access sees an automatic refresh, a reminder to avoid paying twice and an email link to `support@egghead.io`. The link carries a 12-character reference derived from the session. The app sends no support email itself.

An unverified buyer, mismatched offer, identity collision, missing seat or exhausted delivery can leave one `access-alarm` receipt per session in `MerchantEvents`. The `paid-checkout-without-access` log and the receipt use the same short reference. A slow delivery may still be pending with no alarm. A historical alarm may already be resolved.

From `migrate-egghead`, with `SUBSCRIPTION_MYSQL_URL` set to an isolated loopback database ending in `_test`, run the following read-only commands.

```sh
bun tools/me.ts subscriptions checkout-holds --json
bun tools/me.ts subscriptions checkout-holds --reference "$CHECKOUT_REFERENCE" --json
```

The report contains the reference, reason and time. A reference only locates a receipt. Support must verify the person, payment, ownership and current access independently before a repair. Keep erased accounts on hold for individual review. Do not restore email consent or reassign a subscription based on a matching address. Production lookup and repairs require separate authorization.

## Local proof

Run `pnpm check` and `pnpm subscription:mysql-test` from the app repository. The second command requires a disposable UTC MySQL database in `SUBSCRIPTION_MYSQL_URL`, applies the local schema and uses the existing erasure suppression fixture. It exercises signed deliveries, the published CourseBuilder transport, the app’s handlers and the lesson access query. Stripe network calls and Inngest delivery use fixtures. See [subscription behaviors](../../tests/behaviors/subscriptions.md) for database requirements.

## Before taking a real sale

1. Rehearse [hosted Stripe test checkout](../../../../README.md#stripe-subscriptions) with a running Inngest server, signed delivery and the existing test offer mappings. Check one individual and one team, a duplicate, a renewal and a final cancellation. Verify paid lessons from the buyer’s account and check the Support path.
2. Confirm the existing Egghead products, monthly and annual prices, database indexes, suppression data, approved runtime credentials and Inngest registration. Verify the native endpoint and its event list in `pnpm --filter @egghead/web dev:stripe`. Keep the imported-grant endpoint and the Rails endpoints for their existing subscriptions.
3. With Joel’s approval, enable the Rails guard (`EGGHEAD_CB_CHECKOUT_GUARD=1`) on web and worker processes before any native sale. Verify both Rails webhook routes skip the new customer and that the daily job leaves its invoice alone. Test an existing Rails subscriber through the old path as a control.
4. Review and enable the native production writer before accepting the first payment. Verify it can finish a session and renew access on an address that will keep receiving Stripe events through the domain move. Keep the old sales path available until the new one works. Opening sales and moving the domain each need their own go.

To pause **new** checkout, unset `EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED`. Keep the Rails guard, native endpoint, signing keys, worker and access writer running for open sessions and existing subscribers, even on a domain rollback. Do not flip imported customer markers as a rollback step.
