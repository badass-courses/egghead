# Keeping subscription sales open during the Rails move

The production pilot offers one Pro seat to an existing, verified, signed-in free member at `/pricing?checkout=individual`. Prices match the main site at $25 monthly, $70 every three months and $150 yearly. An existing plan, imported grant, ambiguous billing history or suppressed identity stops checkout. The return page waits for a verified seat. Returning from Stripe cannot grant a lesson.

The default is closed. Local Docker can rehearse teams and seat assignment. Production and beta keep team changes closed.

## What changed

The app already offered hosted checkout, reservations, an ownership timeline and a store that updates seats under a subscription lock. The published webhook logged subscription creation without granting access. Paid invoices could miss reconciliation, a team could start with no buyer seat, and fulfillment could choose an account by email.

- `/pricing` checks the sales switch on each request. The server action checks it again. Existing native subscribers and users with current imported access, including assigned team members, cannot buy again. Erased accounts go to Support.
- The generic CourseBuilder checkout redirects membership buyers to `/pricing` before creating a customer or a payment session. Its Stripe adapter refuses subscription mode even for a recurring price on a mislabeled product. One-time purchases keep their existing path.
- Before sending a buyer to Stripe, checkout verifies the offer, recurring price, merchant mapping, Egghead catalogue and product site. A new Stripe customer starts with `cb@0` and site `egghead.io`. Reuse requires CourseBuilder ownership through any scheduled change and an explicit Egghead site so the daily Rails billing job agrees. An unverified site or a legacy `client_id` goes to Support before payment. Checkout saves the buyer and organization on the Stripe session and subscription and reuses a reservation on retry.
- Production membership events use `/api/stripe/subscriptions`. The separate local and generic path uses `/api/coursebuilder/webhook/stripe`. The app checks the catalogue, customer and site metadata. The customer timeline determines who owns each event at its creation time. Other properties and Rails-owned subscriptions get no native grant. One-time workshop purchases keep their own handling.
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

**Deploy with sales, the writer, setup and the payment adapter off.** A release
alone must leave both pricing URLs closed. Keep the existing egghead.io site
selling, including teams, people without an account and anyone with prior
billing. This pilot does not transfer existing customers, start a campaign,
change DNS, grant team seats or replace imported subscription grants.

1. Verify the [existing-account sign-in proof](../../LOGIN-ONLY-CANARY.md)
   on egghead-web, including a persisted verified email, return to the opt-in
   page, a valid session and paid lesson checks. Prove rollback before taking
   sales. Retain sign-in for members once a session exists. No cold registration.
2. On the primary database, confirm the session identifier index and a single
   active Stripe merchant account. Register the existing Pro product and three
   prices once. Read back one Product, one MerchantProduct, three Prices and
   three MerchantPrices. Do not change an existing row or a Stripe price.
   The local fixture documents the shape. In production use live identifiers
   and live mode, with the generic per-unit resolver disabled. Check the
   active, licensed USD volume prices and all seven tiers against Stripe.
   Check the existing native customers and sessions before enabling writes.
3. Use a separate PlanetScale writer with strict TLS on this same database.
   Set `SUBSCRIPTION_WRITER_DATABASE_URL` and `SUBSCRIPTION_WRITER_USERNAME`
   on egghead-web production only. The app limits this pool to the reviewed
   Drizzle statements. Its database role itself has broader access. Verify the
   executed statements under that identity in Insights. The auth, content,
   renewal and imported grant identities stay separate. No migrations run.
4. Set the dedicated Stripe reader in `SUBSCRIPTION_STRIPE_READ_KEY` on
   egghead-web. It supports the required GETs on 2024-06-20 and also has
   coupon write permission that this integration does not use. Do not set a
   generic Stripe write credential on web. Use Egghead's Inngest keys with
   app ID `egghead-web` and the `egghead-web/` events. Confirm function
   registration and that no existing handler subscribes to the new names.
5. Confirm the dedicated route refuses unsigned input. Register
   `https://egghead-web.vercel.app/api/stripe/subscriptions` in live mode,
   API 2024-06-20. Include only `checkout.session.completed`,
   `customer.subscription.updated`, `customer.subscription.deleted`,
   `customer.deleted` and all events in [billing-signals.ts](billing-signals.ts).
   Store its unique secret as `SUBSCRIPTION_STRIPE_WEBHOOK_SECRET`. Without
   the secret the route returns 503. With it, a bad signature returns 400.
   Keep the generic commerce route and `/api/stripe/subscription-grants`
   independent. Verify a legitimate delivery and its disposition. Avoid
   sending an invented payment to a live endpoint.
6. Set `EGGHEAD_SUBSCRIPTION_WRITER_ENABLED=1` only on egghead-web production.
   Confirm the writer can reconcile a signed delivery while pricing stays
   closed. The production project, runtime, site, read credential, erasure
   suppression key, Inngest and constrained writer are all checked together.
   The sales switch does not gate webhook delivery or portal access.

### Payment service and cancellation

The Stripe write credential stays in the existing CourseBuilder builder
project. Keep Vercel protection enabled. After review of independent builder
authentication, allow only the egghead-web production project to call the
builder production project through Trusted Sources. Verify the rule scope,
including rejection of preview sources. The rule spans the project. The
staff area must keep its editor check. Invitees use their own same-origin
JSON route with a valid invitation. A legacy unsubscribe URL requires the
matching signed-in account. The membership handler also requires a fresh
signed POST. It accepts no caller-provided redirects, arbitrary Stripe calls,
amounts, quantities, plan switches or modifications to existing customers.

1. With the regular adapter and sales disabled and no profile configured,
   the billing operator can temporarily set `EGGHEAD_MEMBERSHIP_PORTAL_SETUP=1`
   and a separate builder-only `SUBSCRIPTION_PORTAL_SETUP_KEY`. Keep both
   out of web, previews and local files. Use [the request signer](../../../../packages/core/src/membership-request.ts)
   with the setup path and only `{"action":"create-membership-portal"}`
   through authorized operator access. Do not log headers or response IDs.
   The create-only operation requires an existing live default, reuses the
   tagged profile on retry and refuses duplicates. Verify the default stayed
   unchanged. The individual profile allows payment-method changes and
   cancellation at period end without proration. It disables plan switching,
   buyer changes and invoice history. The member's latest invoice is on
   `/profile`.
2. Remove the setup flag and key. Deploy again and verify a fresh POST to
   `/api/egghead/membership-setup` returns 404 at the handler. Set
   `SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION` to the verified non-default
   profile and `SUBSCRIPTION_BUILDER_HMAC_KEY` to a new independent random
   32-byte key in lower-case hex on both production projects. Use sensitive
   server-only settings and verify names and targets without printing values.
3. Pin the existing Stripe references on builder in `EGGHEAD_PRO_PRODUCT`,
   `EGGHEAD_PRO_ANNUAL_PRICE`, `EGGHEAD_PRO_QUARTERLY_PRICE` and
   `EGGHEAD_PRO_MONTHLY_PRICE`. Set `EGGHEAD_MEMBERSHIP_ADAPTER=1`.
   Verify a signed request while sales are closed refuses to create a session.
   If builder cannot create the independent portal or the remaining operations
   lack permission, keep sales closed. Never substitute a key from another site.
4. Confirm a separate review of the enabled Rails guard. Set
   `EGGHEAD_CB_CHECKOUT_GUARD=1` on all five Rails services. Read back the
   settled versions and healthy old checkout, Stripe deliveries and queues.
   Legacy subscribers remain with Rails. Confirm the native grant writer and
   suppression checks are healthy independently.
5. After those checks, enable `EGGHEAD_MEMBERSHIP_SALES=1` on builder.
   On web use `EGGHEAD_SUBSCRIPTION_PRODUCT_ID=egghead-pro`, the verified
   login-only configuration, the exact origin `https://egghead-web.vercel.app`
   and finally `EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED=1`. Verify the deployed
   origin, prices and the opt-in URL. Open only that URL for individual sales.
   The root pricing URL must stay closed in the pilot. No live test charges.

### Monitor and pause

From before activation, check the first ten real payments once a minute.
Match Stripe's paid sessions to `checkout-opened`, `checkout-delivered` and
`checkout-seat-verified` using the first 12 hex digits of SHA-256 of the session
ID. Check the actual paid seat and lesson access independently. Inspect
Stripe delivery failures, long-running work, access alarms, Rails skips and
holds, and any duplicate provisioning or invoice. Reconcile the first ten
even when the log counts match. A quiet log window cannot prove the checkout works.

For a missing paid seat, second charge, unexpected hold or delivery failure,
unset `EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED` on web first and
`EGGHEAD_MEMBERSHIP_SALES` on builder. Verify both pricing URLs close and
no new session can start. Keep the default domain selling as before. Preserve
sign-in, the profile, the adapter, webhook, Inngest, writer and Rails guard for
open sessions and members. No customer ownership changes on rollback. Check
already-open sessions in Stripe until expired or fulfilled. Send the redacted
reference to Support, confirm current access and payment, and never ask a
paid buyer to purchase again. A domain move is separate.
