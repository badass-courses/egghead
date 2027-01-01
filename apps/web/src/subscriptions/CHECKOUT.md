# Keeping subscription sales open during the Rails move

Production offers one Pro seat to a signed-in member with a confirmed address and no access, whether or not they had an account on the old site, at `/pricing?checkout=individual`. Prices match the main site at $25 monthly, $70 every three months and $150 yearly. An existing or canceled Egghead subscription, current imported grant, ambiguous billing history or suppressed identity stops checkout. An expired incomplete attempt never became a plan. The return page waits for a verified seat. Returning from Stripe cannot grant a lesson.

**Team sales and team changes have been on in production since 2026-12-22.** Every switch defaults to closed: production refuses team changes without `EGGHEAD_TEAM_WRITES_ENABLED=1` alongside the constrained membership writer. Beta keeps them closed. Local Docker can rehearse teams and seat assignment.

## What changed

The app already offered hosted checkout, reservations, an ownership timeline and a store that updates seats under a subscription lock. The published webhook logged subscription creation without granting access. Paid invoices could miss reconciliation, a team could start with no buyer seat, and fulfillment could choose an account by email.

- `/pricing` checks the sales switch on each request. The server action checks it again. Existing native subscribers and users with current imported access, including assigned team members, cannot buy again. Neither can the payer of a plan the old site still bills, with or without access. Erased accounts go to Support.
- The generic CourseBuilder checkout redirects membership buyers to `/pricing` before creating a customer or a payment session. Its Stripe adapter refuses subscription mode even for a recurring price on a mislabeled product. One-time purchases keep their existing path.
- Before sending a buyer to Stripe, checkout verifies the offer, recurring price, merchant mapping, Egghead catalogue and product site. A new Stripe customer starts with `cb@0` and site `egghead.io`. Reuse requires CourseBuilder ownership through any scheduled change and an explicit Egghead site so the daily Rails billing job agrees. An unverified site or a legacy `client_id` goes to Support before payment. Checkout saves the buyer and organization on the Stripe session and subscription and reuses a reservation on retry.
- Production membership events use `/api/stripe/subscriptions`. The separate local and generic path uses `/api/coursebuilder/webhook/stripe`. The app checks the catalogue, customer and site metadata. The customer timeline determines who owns each event at its creation time. Other properties and Rails-owned subscriptions get no native grant. One-time workshop purchases keep their own handling.
- A completed paid or no-payment-required subscription must match a fresh Stripe read and the existing account, customer, personal organization, membership and offer. Delivery rechecks erasure suppression, the exact Stripe price and product, matching account and organization stamps, and other Egghead billing that appeared while the buyer was on Stripe. Only the purchased subscription on its original customer is excluded from the second billing check. It never matches by email or silently replaces a missing buyer. The app locks the customer, stores the session and subscription, and saves the initial seat with the subscription. Existing rosters stay intact.
- The subscription starts as incomplete. The app reads Stripe again once the row is visible, so a cancellation that arrived before the row cannot leave the buyer with stale access. A hold for conflicting identities blocks grants and still allows cancellation and nonpayment to revoke seats.
- The first reconciliation writes `stripe_subscription` access. A separate writer handles imported `rails_account_subscription` grants. The app checks the buyer’s seat even when an invoice granted it first. An activation receipt lets the same worker resume a pending announcement. A different run retries when the 15-minute claim expires and checks the seat and sent receipt again. The announcement uses a stable event ID and gets its own receipt after Inngest accepts it. Closing new sales leaves both in-flight checkout and renewal handling running.
- Subscription creation, updates, final cancellation and paid invoice events prompt a current Stripe read. For a known checkout subscription a missing row retries at any age, so a payment late in a long session still finds its row. When Inngest's retries run out (about 4 to 10 minutes), `alert=not-ready-retries-exhausted` names the subscription. A held checkout's own events log `receipt=held-checkout` instead, for 7 days from the hold ("What a held signup raises"). Older and duplicate observations leave the stored access alone. A past-due subscriber keeps access through the paid period. Final cancellation closes access.

## A payment without access

A confirmed buyer waiting for access sees an automatic refresh, a reminder to avoid paying twice and an email link to `support@egghead.io`. The link carries a 12-character reference derived from the session. The app sends no support email itself.

An unverified buyer, mismatched offer, identity collision, missing seat or exhausted delivery can leave one `access-alarm` receipt per session in `MerchantEvents`. The `paid-checkout-without-access` log and the receipt use the same short reference. A slow delivery may still be pending with no alarm. A historical alarm may already be resolved.

From `migrate-egghead`, with `SUBSCRIPTION_MYSQL_URL` set to an isolated loopback database ending in `_test`, run the following read-only commands.

```sh
bun tools/me.ts subscriptions checkout-holds --json
bun tools/me.ts subscriptions checkout-holds --reference "$CHECKOUT_REFERENCE" --json
```

The report contains the reference, reason and time. A reference only locates a receipt. Support must verify the person, payment, ownership and current access independently before a repair. Keep erased accounts on hold for individual review. Do not restore email consent or reassign a subscription based on a matching address. Production lookup and repairs require separate authorization.

## A payment the bank took back

When a dispute's money is withdrawn, every running egghead plan of that customer
ends at once: no refund, no credit, no final invoice, no email. Plans of other
sites run on.

This goes for customers Rails still bills, too. Rails ends their plans itself as long as
it hears about disputes, so both act on the same one. Whoever comes second finds the plan
over, and nothing happens twice. In our log `owner` says `rails` for them.

Web finds the plans. Builder ends them, one signed request for each, after it has
checked the dispute in Stripe itself. Its answers, its log line and the Stripe
rights it needs are in `apps/builder-egghead/docs/membership-dispute-cancel.md`.
Pausing sales doesn't stop this.

Each plan gets five tries within 4 to 10 minutes, whatever the reason for the refusal,
and also when another plan fails. Then the run is over, the alert comes, and nothing
asks builder again until a person does.

- `receipt=dispute-cancel`: the plan ended, or was over already.
- **`alert=dispute-money-returned`:** the dispute was won, so the plan runs on.
  There is nothing to cancel. Have a look at the dispute.
- **`alert=retries-exhausted` with "A plan wasn't ended after a dispute":** act now.
  Builder refused or didn't answer, or Stripe couldn't be read, several times. Follow
  the steps by hand below. If builder's log says `newer-plan`, that plan was bought after
  the bank took the money.
  The alert names the disputed plan. `warning=dispute-plan-not-ended` names each plan
  an attempt failed for, also one that ended on a later try, so look at its status
  now. `warning=dispute-plan-unread` and `-status-unread` say why Stripe couldn't be
  read. It can also come for a payment to another site, if Stripe no longer has the plan it
  was for. Builder refuses then (`not-egghead`), and there is nothing to end.
- **`alert=dispute-cancel-writes-blocked`:** the dispute came while membership changes
  were off. It counts as handled, so nothing tries again, and nobody has looked at whose
  payment it was. Follow the steps by hand below, for a customer Rails still bills as
  well (`owner` says which, if we knew). A plan that Rails has ended by then needs nothing
  more.
- `receipt=unmatched-refund-or-dispute` with `owner: rails`: the disputed payment wasn't for
  a plan, so we ended nothing. Many of these are payments to our other sites. Rails decides
  about them for as long as it runs.
- `alert=dispute-cancel-disputed-unresolved`, `-siblings-skipped` or
  `-siblings-unlisted`: we couldn't tell whose plan it is, or list the others.
  Check the customer's plans in Stripe.

**By hand,** after either alert:

1. First check that the disputed payment was for an egghead plan. If it wasn't, cancel
   nothing: our Stripe account takes payments for other sites too.
2. Look up the event's dispute in Stripe. If the money is back, cancel nothing.
3. If the money is still gone, cancel all the customer's running egghead plans: at once,
   no credit, no final invoice. Leave plans of other sites alone, and ask before you
   cancel a plan bought after the bank took the money.

That's enough.

**Starting the job again** is for `retries-exhausted` only. Handle blocked disputes by
hand. It's worth it only when many plans are waiting on one cause. Check these first, for
each dispute:

1. In Stripe, the money is still gone.
2. Nobody has settled it with the member. If they keep their plan, don't start the job:
   it would end that plan.
3. The cause is fixed. Builder's `[dispute] No plan ended` line has the reason. After
   `newer-plan` the job refuses again, so a person decides about that plan.

Then rerun the failed run from the start in Inngest. It reads the dispute and the
customer's plans again, so a plan that's over already does no harm. Don't resend the
event from Stripe: for 24 hours that starts nothing, though it answers 200 ("Resend a
delivery"). It worked when `receipt=dispute-cancel` comes for each plan and Stripe shows
them ended. If no new run starts, cancel by hand.

The same person can't buy again on their own after a dispute ("Buying again after
a plan bought here has ended").

### The daily try

`egghead-dispute-path-check` runs at 8:15 in the morning, Los Angeles time. It asks builder
to end a plan that ended long ago, exactly as after a real dispute, because a broken key
would otherwise go unnoticed until the next one. It first reads the plan in Stripe itself and
asks nothing unless the plan is over, so it can't end one that runs.

`EGGHEAD_DISPUTE_PATH_CHECK` names what it asks about: `dp_…,cus_…,sub_…`, a dispute the
bank decided for the member (`lost` in Stripe), its customer and the plan. Without it the job
does nothing and logs nothing. If that person's account is deleted, name another one. The
deletion itself never reads this setting.

- **`receipt=dispute-path-check`:** builder answered that the plan is over. Both sides have
  the same signing key, and builder's Stripe key can read the dispute, its invoice and the
  plan.
- **`alert=dispute-path-check`:** until it's fixed, assume that a real dispute ends no plan.
  Then the steps by hand above apply to every dispute. `reason` says where it stopped:
  - `builder-refused`: four tries, no usable answer. Look at builder's `[dispute] No plan
ended` line. If its reason is `dispute`, `money`, `charge`, `plan` or `not-egghead`, the
    ids in the setting may simply be wrong, and the way itself fine. Without a line, look at
    `SUBSCRIPTION_BUILDER_HMAC_KEY` on both sides and at `EGGHEAD_MEMBERSHIP_ADAPTER` on
    builder. It can also be web's identity token from Vercel, or the network.
  - `writes-blocked`: membership changes are off on web (`EGGHEAD_SUBSCRIPTION_WRITER_ENABLED`),
    so nobody asked builder, and a real dispute ends no plan either. During a planned pause
    this comes every morning, and it's true then too.
  - `plan-unread`: web couldn't read the plan in Stripe, or the id is wrong.
  - `web-not-ready`: web's own membership settings are incomplete.
  - `setting-malformed`, `plan-not-over` or `money-returned`: the setting names the wrong
    thing, and the way itself may be fine. Put in other ids.
  - `cancelled`: builder ended a plan. That must never happen. Look at that plan first.
  - `unknown`: the run failed in some other way. Look at it in Inngest.
- **Neither line in a day is a fault too:** the setting is gone, or Inngest doesn't start the
  job. The job can't report that itself, so something outside it has to watch for the receipt.

**It doesn't prove that a real dispute arrives.** Neither Stripe's message nor web's own
search through the customer's plans is tried.

**It doesn't prove that builder may end a plan.** Nothing is cancelled, so a key without that
right passes. Nor does it read customers or products while the plan's product is in our
catalogue. Look up those three rights in Stripe's dashboard: Subscriptions write, Customers
and Products read.

## Local proof

Run `pnpm check` and `pnpm subscription:mysql-test` from the app repository. The second command requires a disposable UTC MySQL database in `SUBSCRIPTION_MYSQL_URL`, applies the local schema and uses the existing erasure suppression fixture. It exercises signed deliveries, the published CourseBuilder transport, the app’s handlers and the lesson access query. Stripe network calls and Inngest delivery use fixtures. See [subscription behaviors](../../tests/behaviors/subscriptions.md) for database requirements.

## Apex activation

Keep sales paused during the approved domain move. Drain open pilot sessions
and keep the pilot reachable for outstanding Stripe returns and email links.
Existing sessions retain their original URLs. Keep fulfillment running.

1. Rebuild web with `EGGHEAD_RUNTIME=production` and
   `NEXT_PUBLIC_APP_URL=https://egghead.io`. The apex keeps existing-account
   email login, scoped storage and suppression with `EGGHEAD_LOGIN_ONLY_CANARY`
   unset. Verify sign-in, blocked registration and an earlier welcome link.
2. Before the move, make the three `egghead.io/profile` profiles in the table
   below. The protected setup procedure can make the Manage one; the billing
   operator makes the other two. Read each one back against its row. Then change
   these in one step and deploy builder before web:

   | Setting                                             | Web | Builder |
   | --------------------------------------------------- | --- | ------- |
   | `EGGHEAD_MEMBERSHIP_ORIGIN=https://egghead.io`      |     | yes     |
   | `SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION`          | yes | yes     |
   | `SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION`   | yes | yes     |
   | `SUBSCRIPTION_STRIPE_PAST_DUE_PORTAL_CONFIGURATION` |     | yes     |

   A profile for the other address is refused, so a missed one closes that page,
   or for the past-due one opens the regular page. Keep the profiles for
   `egghead-web.vercel.app` for rollback. The signed request and Builder
   configuration must agree before opening a session.

3. Verify paused pricing, billing access and delivery before enabling the
   existing sales switches. Native signup still requires its own opt-in.
   Check all three plans from `/pricing`, sign-in, cancellation, thanks and
   paid lesson access. Classic links offer sign-in and support without
   restarting guest signup.

### Plans from the old site, before the move

Run `scripts/old-site-billing-count.ts` (its header says how) from the version of
web that will serve `egghead.io`. The last run comes after the old checkout is
closed, the last import is done and the map between plans and grants is filled.

- `no_map_row`, `no_owner` and `unknownToStripe` are 0. Those payers would see
  Subscribe, or no button.
- `invoicedWithoutPayer` is 0, or each one is explained.
- Every other plan without a button, and every id in `importedButNotRunning` and
  `ownersNotPaying`, is explained by id.

If it stops with `plan_started_during_count`, run it again.

### The Stripe billing page profiles

A profile is a Stripe billing portal configuration. Every one is live, active and
not the account default. The label is its `egghead_portal` metadata. Plan and
quantity changes are off on all of them, and so is anything Stripe adds later.

| Label                                 | Returns to                       | New card | Past invoices | Customer details   | Cancel        | Setting                                             |
| ------------------------------------- | -------------------------------- | -------- | ------------- | ------------------ | ------------- | --------------------------------------------------- |
| `egghead-individual-v1`               | `egghead-web.vercel.app/profile` | on       | off           | off                | end of period | `SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION`          |
| `egghead-individual-past-due-v1`      | `egghead-web.vercel.app/profile` | on       | off           | off                | **off**       | `SUBSCRIPTION_STRIPE_PAST_DUE_PORTAL_CONFIGURATION` |
| `egghead-individual-cancel-v1`        | `egghead-web.vercel.app/profile` | off      | off           | off                | **at once**   | `SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION`   |
| `egghead-individual-apex-v1`          | `egghead.io/profile`             | on       | **on**        | off                | end of period | `SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION`          |
| `egghead-individual-apex-past-due-v1` | `egghead.io/profile`             | on       | **on**        | off                | **off**       | `SUBSCRIPTION_STRIPE_PAST_DUE_PORTAL_CONFIGURATION` |
| `egghead-individual-apex-cancel-v1`   | `egghead.io/profile`             | off      | off           | off                | **at once**   | `SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION`   |
| `egghead-next-past-due-v1`            | `egghead.io/user/membership`     | on       | on            | address and tax ID | **off**       | `STRIPE_PORTAL_MANAGE_PAST_DUE_ID` in egghead-next  |

Every cancel that is on has no proration. The two cancel-only profiles ask for no
reason. egghead-next, the site on `egghead.io` until the move, also uses
`egghead-individual-cancel-v1`, as `STRIPE_PORTAL_CANCEL_NOW_ID`. It names its own
return address on each visit. Everyone else there gets the account default.

The portal cancel flow, the adopted team owner's portal, the guest owner's
portal and the portal for plans bought on the old site add request fields
(`flow`, `adopted-portal`, `guest-portal`, `rails-portal`). Deploy
builder before web: builder's strict request schema answers an unknown field
with 400, which web shows as the billing unavailable notice. Pausing sales never
closes a portal.

Someone who bought while signed out, individual or team, has a Stripe customer
and plan stamped with the signup intent, never a user id, and nothing re-tags
them. The regular portal needs `userId` on both, so web sends a plan stamped
`signup: native` with no `userId` to `guest-portal`. Web proves the owner from
our subscription and customer rows (the renewal resolver), then sends the
intent id stamped on the plan; builder proves the customer and every plan carry
that one intent. Web never reads the signup intent row: retention deletes
fulfilled rows a week after they expire. It never writes Stripe metadata.

If a team's owner is ever changed by hand, change both the subscription row and
the customer row. If only one changes, the guest owner's portal refuses both
the old and the new owner.

A plan bought on the old site stays with Rails. Web takes the member from the
session, proves they are the imported owner, and sends `rails-portal`. It reads
the plans from Stripe on every click, and chooses Manage or Cancel from that. Web
is the only one that proves the owner: builder checks only that no Stripe tag
names someone else. A customer with another member's plan on it, even an ended one,
gets no page, because Stripe shows every plan, card and invoice on the customer.
A member with a running plan on each site manages the new one here, and Support
changes or cancels the old one.

Builder opens the same pages only while Rails owns the Stripe customer and no
handover is scheduled, and writes nothing to Stripe. Each event still goes to
whoever owned the customer when it happened.

The Manage page for `https://egghead.io` must show past invoices, and the one
for `https://egghead-web.vercel.app` must not. **Turn invoice history on in the
apex Manage profile before the domain moves.** Until it reads back on, builder
opens no Manage page there. The past-due profile follows the same rule. The
cancel-only profile keeps it off at both.
A builder from before this rule refuses a profile that has it on. So if you roll
builder back past it, turn invoice history off in the apex profile again.

The guest owner's, adopted team owner's and old-site portals accept only an `active`,
`past_due` or `trialing` plan, not `unpaid` or `paused`. They rely on Stripe
being set to cancel a plan after its last failed retry, never to mark it unpaid.

A plan is past due when its last payment failed and Stripe still tries the card, or
when the bank wants the member to confirm the payment. Then Stripe doesn't try again,
and saving a new card doesn't pay the invoice: the member chooses **Confirm payment**.
What Stripe's own page offers then depends on its version of the page. Either it
shows no cancel, or one that ends the plan only at the end of the period. After
that one the failed invoice stays open and Stripe goes on charging the card for
it. So for a `past_due` plan with no cancel scheduled:

- **Manage opens on the past-due profile,** which has no cancel. Builder reads the
  plan at every click and picks the profile; web never asks for one. Only builder
  needs `SUBSCRIPTION_STRIPE_PAST_DUE_PORTAL_CONFIGURATION`. Until it is set,
  everyone gets the regular Manage page. A profile that is set but fails its
  check does the same and logs `alert=past-due-portal-unusable` in the builder
  project. With `type=none` the setting or the profile is wrong. `type=ReadLimit`
  means Stripe took more than 3 seconds to answer. Anything else is Stripe's error; `code=resource_missing` is an id it doesn't know.
- **Our own Cancel** ends the plan at once, as below.
- **With several plans** on one customer the page hides cancel for all of them.
  The profile sends those members to Support.

A `past_due` plan that is already set to end opens the regular page, which can
undo that. The profile shows no date for it, because the period Stripe names is
the unpaid one.

The cancel flow is only for a `past_due` plan. It opens on a separate cancel-only
portal profile pinned by
`SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION` on both production projects.
That profile cancels **immediately** with no proration, asks no reason and
offers nothing else (no card, plan, quantity, customer or invoice changes).
An immediate cancel turns off automatic collection of the failed renewal
([Stripe: subscription statuses](https://docs.stripe.com/billing/subscriptions/overview),
`canceled`). A cancel at period end would leave it open and retrying. The
builder reads the profile back on every session it opens, and web reads it back
too on the member path (on the adopted team path only the builder opens the
session, so only the builder reads it). Either refuses it unless it is live,
active, not the account default, labelled `egghead-individual-cancel-v1`
(`-apex-cancel-v1` on the apex), returns to the same URL as the Manage profile,
cancels immediately and has every other feature off, including any feature
Stripe adds later. With the production writer, every portal session names its
pinned profile and none falls back to the account default, which allows plan
and quantity changes. Without the writer (local, test and preview), Manage
still opens through the payments adapter on the account default; cancel is
refused there. Until the cancel
profile is set and reads back, only the cancel flow refuses (billing
unavailable); Manage keeps its own profile. Outside the production writer the
cancel flow is refused.

After an immediate cancel the failed renewal invoice stays `open` and owed but
is never collected automatically, even after a card update (test-clock proof,
PR 222 r2). Nothing voids it automatically. Support voids it by hand on request.

One race needs support's eye: the member opens Cancel while the plan is
`past_due`, and a Smart Retry or a card update pays the renewal before they
confirm in the still-open Stripe page. They then cancel a just-paid period at
once, with no proration or credit. If a member reports paying and then losing
access on cancel, refund that renewal by hand.

For rollback pause sales and put the settings of step 2 back together: remove the
origin in Builder, restore the pilot Manage and cancel IDs in both projects and
the pilot past-due ID in Builder. Re-enable the login-only flag on web. Builder
defaults to `https://egghead-web.vercel.app` when its origin is unset. Pilot
pricing still requires `?checkout=individual`.

## Buying again after a plan bought here has ended

A member whose plan has ended buys again from `/pricing`, signed in, like anyone
else. The second plan is always an individual one: a team is sold only to someone with
no earlier plan. The plan that ended may have been either. The second goes on the Stripe
customer the member already has, and only when:

- every other plan on that customer was theirs and is over: `canceled`, with
  Stripe's date for the end. An attempt that expired unpaid doesn't count;
- nothing is owed: no open, uncollectible or draft invoice and no debit balance;
- no charge on the customer was ever disputed, whoever won. More than 100 charges
  count as disputed.

Refunds don't matter. Web's checkout checks all of it before it sells. Builder
checks all but the disputes again right before it opens Stripe's page. Web's
delivery checks all of it once more when the payment is in. If the order fails a check
then, web holds it for someone to review ("Why a paid order is held").

Checkout refuses with `owes` or `disputed` in the log. Support settles both by
hand.

A credit on their customer pays for the new plan first, in part or whole. Stripe still
reports the full price as paid, so delivery needs nothing special. An invoice item
still pending on that customer isn't added to the new order. Stripe adds it to the first
renewal, so remove one they shouldn't pay.

**Two payment pages at once.** Before checkout opens another page for a signed-in
buyer, it closes the one before. If it can't, it opens none. A page also closes by
itself after 35 minutes. So nobody should be able to pay one, see that plan end, and
then pay the other. If it happens anyway, because we lost track of a page, delivery
decides by the rules above:

- the first plan is over, with nothing owed or disputed: the second is delivered.
  Before, it was held for a person;
- the first plan still runs, or money is owed, or a payment was disputed: the second
  is held, as before.

Two Stripe keys need a right for this. Without it, first-time buyers notice nothing:

- `SUBSCRIPTION_STRIPE_READ_KEY` on web reads **charges**. A failed read is never "no
  dispute": checkout asks the buyer to try again, and delivery tries again. The same goes
  for the invoices, the customer and our own rows. If the key lacks the right, trying
  again doesn't help. See `alert=charges-unreadable` under "Why a buyer was refused". An
  order that was paid by then ends as
  `paid-checkout-without-access` with `retries-exhausted`: give the key the right, then
  replay the failed run.
- Builder's Stripe key reads **invoices**. Without it, builder refuses the checkout.

A customer from a signed-out purchase has no user id, only that purchase's intent,
and nothing adds one later. The second plan names the user; the customer still
doesn't. So web proves the owner from its own subscription and customer rows and
sends builder the intent (`buyerPlanOwner`). Builder then accepts only the customer with
exactly that intent, and on it only ended plans that carry the intent or name this user.
Without that proof, the ended plan counts as someone else's and checkout refuses it as
`unmatched-plan`. Delivery goes by our customer row, which it locks.

**Two running plans on such a customer have no Manage page.** Our checkout shouldn't
cause that, but two paid pages can. Once the extra plan is canceled, Manage works again.
A plan made by hand without our stamps still blocks it after it is canceled: bring that
case to Piston.

## Before taking a real sale

**Deploy with sales, the writer, setup and the payment adapter off.** A release
alone must leave both pricing URLs closed. Keep the existing egghead.io site
selling, including teams, people without an account and anyone with prior
billing. This pilot does not transfer existing customers, start a campaign,
change DNS, grant team seats or replace imported subscription grants.

1. Rebuild egghead-web with `NEXT_PUBLIC_APP_URL=https://egghead-web.vercel.app`
   and keep the pilot out of search results. Check the built origin at
   `/.well-known/coursebuilder-app`. Run the [existing-account sign-in proof](../../LOGIN-ONLY-CANARY.md)
   on this deployment. Start at `/login?callbackUrl=%2Fpricing%3Fcheckout%3Dindividual`.
   Confirm a verified email persists, the session works, the buyer returns
   to the opt-in page and paid lesson checks pass. Record the serving
   deployment for each check and repeat affected checks after a rebuild.
   Prove rollback before changing billing settings. Retain sign-in for
   members once a checkout exists. No cold registration.
2. Confirm a separate review of the enabled Rails guard. Check outstanding
   Stripe receipts, queued jobs and retries before setting
   `EGGHEAD_CB_CHECKOUT_GUARD=1` on all five Rails services. Verify settled
   versions, healthy old checkout, Stripe deliveries and queues. Legacy
   subscribers stay with Rails. Confirm the imported grant writer and
   suppression checks are healthy independently.
3. On the primary database, confirm the session identifier index and a single
   active Stripe merchant account. Register the existing Pro product and three
   prices once. Read back one Product, one MerchantProduct, three Prices and
   three MerchantPrices. Do not change an existing row or a Stripe price.
   The local fixture documents the shape. In production use live identifiers
   and live mode, with the generic per-unit resolver disabled. Check the
   active, licensed USD volume prices and all seven tiers against Stripe.
   Pin the same Stripe references in both production projects using
   `EGGHEAD_PRO_PRODUCT`, `EGGHEAD_PRO_MONTHLY_PRICE`,
   `EGGHEAD_PRO_QUARTERLY_PRICE` and `EGGHEAD_PRO_ANNUAL_PRICE`. Leave these
   in place on a pause so a paid, in-flight checkout can still finish.
   Check the existing native customers and sessions before enabling writes.
   The two subscription tables use a different collation from Customer and
   Entitlement. Run the mixed-collation MySQL suite before release. The
   production joins compare exact IDs without a table conversion.
4. Use a separate PlanetScale writer with strict TLS on this same database.
   Set `SUBSCRIPTION_WRITER_DATABASE_URL` and `SUBSCRIPTION_WRITER_USERNAME`
   on egghead-web production only. The app limits this pool to the reviewed
   Drizzle statements. Its database role itself has broader access. Verify the
   executed statements under that identity in Insights. The auth, content,
   renewal and imported grant identities stay separate. No migrations run.
5. Set the dedicated Stripe reader in `SUBSCRIPTION_STRIPE_READ_KEY` on
   egghead-web. It supports the required GETs on 2024-06-20 and also has
   coupon write permission that this integration does not use. Do not set a
   generic Stripe write credential on web. Set `INNGEST_SIGNING_KEY` and
   `INNGEST_EVENT_KEY` for Egghead's production environment. Check that no
   existing handler subscribes to the new `egghead-web/` event names.
   Wait to sync until the writer is active.
6. Confirm the dedicated route refuses unsigned input. Register
   `https://egghead-web.vercel.app/api/stripe/subscriptions` in live mode,
   API 2024-06-20. Include only `checkout.session.completed`,
   `customer.subscription.updated`, `customer.subscription.deleted`,
   `customer.deleted` and all events in [billing-signals.ts](billing-signals.ts).
   Leave out `invoice.upcoming`: it has no event ID, so the route answers 400.
   Store its unique secret as `SUBSCRIPTION_STRIPE_WEBHOOK_SECRET`. Without
   the secret the route returns 503. With it, a bad signature returns 400.
   Keep the generic commerce route and `/api/stripe/subscription-grants`
   independent. Verify a legitimate delivery and its disposition. Never
   send an invented payment to a live endpoint.
7. With sales still closed, set `EGGHEAD_SUBSCRIPTION_WRITER_ENABLED=1` only
   on egghead-web production. Verify the deployed project, runtime, origin,
   reader, erasure suppression key and constrained writer. Retain the same
   deployment for the next step.
8. **Sync Inngest after enabling the writer.** Check for pending imported
   grant recoveries first. Sync also registers the hourly grant recovery
   and daily renewal jobs. Only egghead-web production can send renewal notices.
   Keep `EGGHEAD_RENEWAL_SEND_ENABLED` off until [separate approval](renewal/README.md#operator-activation-separately-approved).
   Stripe’s own upcoming-renewal email stays on when these notices start.
   Enabling them leaves checkout open.
   Sync app `egghead-web` at `/api/inngest` and verify both
   `stripe-subscription-checkout-session-completed` and
   `egghead-stripe-customer-subscription-updated` on this exact deployment.
   Confirm their scoped triggers and delivery to each consumer. Verify
   a signed delivery reaches the expected handler and check the resulting
   receipt. An acknowledged legacy event alone cannot prove a new purchase.
   Recheck the webhook destination, function registration and deployed
   revision after each rebuild, including when enabling sales.

### Payment service and cancellation

The Stripe write credential stays in the existing CourseBuilder builder
project. Keep Vercel protection enabled. Page actions require an editor.

After verifying sign-in and the staff access rules, allow the
egghead-web production project to call the builder production project.
Verify the rule scope, including rejection of preview sources. The rule
spans the project. The staff area must keep its editor check. Removing
this rule disconnects the payment service, including the member portal.
Leave it in place when pausing sales. If it must be removed for an incident,
direct cancellation requests to Support until the portal is working again.
Keep legacy newsletter opt-outs unchanged. Retire the builder's unsigned
`/unsubscribed?userId=…` separately. Web never sends requests there.

The payment handler accepts only fresh signed POSTs. It accepts no caller
redirects, arbitrary Stripe calls, amounts, quantities, plan switches or
changes to existing customers. Stripe creation keys are stable across retries.
The service encrypts each reply using AES-256-GCM and a per-request HKDF key.
The method, path, request ID and signature bind it to the caller. A repeat
request within the clock tolerance can return only encrypted data. The caller
refuses plaintext, mismatched replies and failed decryption. It never tries
a second payment route. Keep server headers and replies out of logs.

1. With the regular adapter and sales disabled and no profile configured,
   the billing operator can temporarily set `EGGHEAD_MEMBERSHIP_PORTAL_SETUP=1`
   and a separate builder-only `SUBSCRIPTION_PORTAL_SETUP_KEY`. Keep both
   out of web, previews and local files. Use [the request signer](../../../../packages/core/src/membership-request.ts)
   with the setup path and only `{"action":"create-membership-portal"}`
   through authorized operator access. Do not log headers or response IDs.
   The create-only operation requires an existing live default, reuses the
   tagged profile on retry and refuses duplicates. Verify the default stayed
   unchanged. The individual profile allows payment-method changes and
   cancellation at period end without proration. It disables plan switching
   and buyer changes, and shows past invoices only at the apex.
   The separate cancel-only profile is created by the billing
   operator, not by this route (see the cancel flow above).
2. Remove the setup flag and key. Deploy again and verify a fresh POST to
   `/api/egghead/membership-setup` returns 404 at the handler. Set
   `SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION` to the verified non-default
   profile and `SUBSCRIPTION_BUILDER_HMAC_KEY` to a new independent random
   32-byte key in lower-case hex on both production projects. Use sensitive
   server-only settings and verify names and targets without printing values.
   `/api/content-refresh` on web uses a key derived from this one, so a new key
   has to reach both projects at the same time. Until then every save in the
   builder logs `builder_web_refresh_failed` and egghead.io shows it up to an
   hour later.
   A new key also makes every link to a profile that members have shared stop
   working. Members find a new link on their own profile page.
3. Confirm the same product and prices on both projects. Set
   `EGGHEAD_MEMBERSHIP_ADAPTER=1` only on builder.
   Verify a signed request while sales are closed refuses to create a session.
   If builder cannot create the independent portal or the remaining operations
   lack permission, keep sales closed. Never substitute a key from another site.
4. After those checks, enable `EGGHEAD_MEMBERSHIP_SALES=1` on builder.
   On web use `EGGHEAD_SUBSCRIPTION_PRODUCT_ID=egghead-pro`, the verified
   login-only configuration, the exact origin `https://egghead-web.vercel.app`
   and finally `EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED=1`. Verify the deployed
   origin, prices and the opt-in URL. Open only that URL for individual sales.
   The root pricing URL must stay closed in the pilot. No live test charges.

### Monitor and pause

Take a baseline before activation. Keep the Egghead desk and billing
operator available for the first real buyer. Check every few minutes while
a pilot checkout is open and every minute after payment until the receipt,
seat and paid lesson agree. Do this for the first ten real payments.
From the migration repository, have the operator run
`bun tools/me.ts subscriptions checkout-health --since "$PILOT_START_UTC" --json`.
Use a UTC start time before the first session opened. A report covers at
most seven days of session creation. For a longer pilot, overlap windows
so each outstanding session remains covered from creation through payment
or expiry. A payment after the window still counts. This reads Stripe
independently of webhook delivery, counts matching current seats and checks
Rails logs. The operator can report a short reference and counts. The
`no-paid-sample` result gives no proof that a buyer has access. Use Vercel
for web runtime logs because the legacy Axiom drain lacks the new app.

Match Stripe's paid sessions to `checkout-opened`, `checkout-delivered` and
`checkout-seat-verified` using the first 12 hex digits of SHA-256 of the session
ID. Check the actual paid seat and lesson access independently. Inspect
Stripe delivery failures, long-running work, access alarms, Rails skips and
holds, and any duplicate provisioning or invoice. Reconcile the first ten
even when the log counts match. A quiet log window cannot prove the checkout works.
The billing operator confirms delivery and the desk verifies access. If a
payment lacks access, pause new sessions immediately and escalate for an
approved repair or refund within the hour. A refund also needs the subscription
canceled first. Never wait for another sale.

The web app locks the buyer's personal organization to reserve a checkout.
Retries of a selection reuse its Stripe idempotency key. A different plan
must wait for the open checkout to expire or be confirmed expired. That
lock does not cover the old site. Check `repeat_purchase` and
`duplicate_buyer_seat` even when two purchases have different session IDs.

For a missing paid seat, second charge, unexpected hold or delivery failure,
unset `EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED` on web first and
`EGGHEAD_MEMBERSHIP_SALES` on builder. Verify both pricing URLs close and
no new session can start. Keep the default domain selling as before.

**Keep the Stripe webhook endpoint, its signing secret, both Inngest
consumers and the membership writer running throughout a pause.** Disabling
the writer can acknowledge unmarked renewal or refund events without
processing them. Keep sign-in, the profile, the adapter, the portal and
the Rails guard available for open sessions and existing members. Keep
the same `EGGHEAD_PRO_*` product and price IDs on both projects. Fulfillment
compares them with the paid order. Changing a price while a checkout is
open can leave the buyer without access.

After closing sales, verify signed webhook deliveries, both consumers,
writer receipts and access alarms. Continue checking while sessions are
open or any pilot subscription is active. Follow each open session in
Stripe until expiry or fulfillment. Keep ownership unchanged. Send the
redacted reference to Support, confirm current access and payment, and
never ask a paid buyer to purchase again. A domain move is separate.

The builder sales switch also closes the app's session-expiry operation.
Keep it closed. For a routine pause, follow every outstanding checkout
through Stripe's recorded expiry or successful payment. If a wrong offer
or duplicate risk requires earlier closure, the billing operator can use
Stripe's session-expiry operation with separate approval. Immediately before
acting, read the live session and its line items again. Require an open,
unpaid, single-seat subscription with no payment intent or subscription yet.
Match the customer, buyer reference, organization, membership-v1 order ID
and configured Pro price against the original reservation. Leave unmatched
or processing sessions for review. Confirm expiry in Stripe. If payment won
the race, verify fulfillment and access instead. Never disable delivery or
turn new sales back on to clean up an existing checkout.

A `checkout-billing-overlap` alarm means a second plan or imported access
appeared before fulfillment. Check for concurrent purchases on Rails even
when the alarm is absent, since either payment can arrive last. The Egghead
desk owns the case until resolved. Verify identity, both payments, any
cancellations and current lesson access. The billing operator (Lockjaw)
performs the approved access repair, or cancels and refunds the extra
subscription as in "Cancel and refund an extra subscription", after the desk
identifies the duplicate or unfulfilled purchase. Confirm exactly one intended
plan, one source of ongoing billing and working access. The front desk records
the outcome. Do not automatically issue a refund or contact the customer.
The same alarm on a session stamped `egghead_lapsed_returner=1` means a
lapsed Rails payer's purchase that routing no longer clears at fulfilment
(Rails alive again, a suppression row nobody lifted, or the legacy index
unavailable).
Check the legacy index and Rails before any repair.

#### Why a paid order is held

For an individual order paid by someone with an account, the log has
`warning=checkout-held` beside that alarm, with the same `sessionSuffix`. Its `cause`
says which check it was:

| `cause`              | What it means                                                                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stripe-history`     | Another plan that isn't over: their first plan here still running, say, so they are paying twice. Or a past old-site plan that routing doesn't clear, which includes an identity index it can't use. |
| `unmatched-plan`     | Every other plan is over, but one on their customer here doesn't name them. Find out whose it was before you release the order.                                                                      |
| `owes`               | Their other plans are over, but one of the customers has an open, draft or uncollectible invoice or a debit balance, or was deleted in Stripe.                                                       |
| `disputed`           | Their earlier plan here is over, but a payment on that customer was disputed once, or there are more than 100 payments, too many to check. Don't release it as a mere unpaid invoice.                |
| `ended-since-start`  | An old-site plan showed up as ended after they started, so nobody had checked it.                                                                                                                    |
| `payer-address`      | They paid with another address, and there is a plan under that one, or more customers than we check.                                                                                                 |
| `too-many-customers` | Their own address has more Stripe customers than we check.                                                                                                                                           |
| `old-site-unread`    | The old-site check failed. Look it up by hand.                                                                                                                                                       |
| `imported-access`    | They have old-site access already.                                                                                                                                                                   |

**How Support hears of it.** The alarm is `alert=paid-checkout-without-access`. It is
logged on the first delivery that holds the order. If the delivery keeps failing
instead, it is logged after the last try, 4 to 10 minutes later. A watch reads every
`alert=` line and mails Support and the engineers, usually within 7 minutes. If the
watch can't read the logs, that is reported too, and the lines it missed are mailed
once it can. Every held order gets a line, and a second one is mailed as well.

The mail names the alert, not the person. Find the `checkout-held` line at that time,
and with its `sessionSuffix` the payment in Stripe.

**What the member sees meanwhile.** The page after the payment thanks them and says
we're activating their membership. After 30 seconds it says that this is taking longer
than usual, that they don't need to pay again, and shows Support's link with the
reference that matches the alarm. They get no email from us about it, so write to them
first. Pricing sells them nothing more until it is settled.

Deploy builder before web for any change that adds a field to a builder
membership request (`lapsedReturner` on `checkout`, for one). The builder
parses requests strictly, so web on the new request against an older
builder refuses that checkout until builder catches up. It refuses only:
nothing is charged and nothing is granted.

Roll back the other way round: web first, then builder. With `returnTo` on
`signup-checkout`, wait 35 minutes in between, until every page that was opened with a
lesson has expired. Someone whose answer got lost asks for their page again, and an older
builder can't repeat a request with a lesson in it, so they wouldn't get to it. The same
goes for an order with a coupon or regional price in its cancel address, for as long.

### The minutes after a plan's date

A plan's stored date is the end of the period Stripe last told us about. Stripe's
message about the next period comes shortly after that moment. In between, the access
read would refuse a member whose plan has just renewed. So for a plan whose date passed
less than 15 minutes ago, [renewal-bridge.ts](../access/renewal-bridge.ts) asks Stripe
about that one plan, with `SUBSCRIPTION_STRIPE_READ_KEY`.

- Access stays open only if the plan is `active`, isn't paused, has no cancellation
  scheduled, and the stored date is where one of Stripe's periods meets the next. A date
  set by hand on a running plan therefore still counts.
- It only reads. The stored date changes when the message arrives.
- No answer within a second is a no. An answer is kept for 20 seconds, then Stripe is asked
  again. If Stripe doesn't answer that time, the last answer counts.
- Each server instance keeps its own answers. So while Stripe is slow, a page can open and
  its video be refused. And an instance that gets no answer can still keep an earlier yes
  after another one has heard a no, at most until the 15 minutes are over.
- Nobody else leads to a question: not a visitor, a member with access, a gift, or
  access given by hand.
- `receipt=renewal-bridge` says what the answer was, without naming the plan.
  `warning=renewal-bridge-unread` means that Stripe or the database didn't answer.
  `alert=renewal-bridge-unread` means that the key is missing or Stripe refused it.
- To switch it off, set `EGGHEAD_RENEWAL_BRIDGE=off` on egghead-web and redeploy.

## Native signup for signed-out buyers (default off)

`EGGHEAD_NATIVE_SIGNUP_ENABLED=1` on egghead-web lets a signed-out buyer start
an individual Pro purchase from `/pricing?checkout=individual` with only an
email address. Nobody gets an account until Stripe confirms payment. Every
start gets the same "check your email" page. The one email chosen depends on
the address:

- a checkout link (`/signup/checkout`, single use, 24 hours) for a new or
  linkable buyer;
- a sign-in link (`/signin/link`) for an existing CourseBuilder account;
- a link to the existing site for anyone Rails still owns, including live
  Rails subscribers.

**An address a member was moved off isn't sent to the existing site**, because
their membership is here. It gets a sign-in link if someone has an account with it
now. Otherwise it gets a short email that says we couldn't open checkout and gives
Support's address. A team start still gets the Support link. Four checks come first,
and while the existing site sells they still send the link to it: the sign-up flag
is off, the index is stale, two Rails people share the address, or Rails has a live
subscription for it.

**Once this site is egghead.io, nobody is sent to the existing site.** A held
address gets a sign-in link if it has an account here. Otherwise it gets that
same email. If the cause is ours (a stale index, the flag off, an old plan we
couldn't read), the email says to try again later. An erased address gets nothing, unless its owner [may lift that](../../../../docs/runbooks/erasure-suppression.md#somebody-whose-address-is-still-blocked). If its suppression was lifted, it
gets the sign-in link when it has an account here, and nothing when it doesn't.

Each address gets at most one of these emails every 5 minutes. The log line is
`warning=signup-held` with the reason, never an address.

`warning=signup-account-unread` means that we couldn't read the account of
someone who has paid. They got the payment-received note anyway. It has the
database's error code, or `other`. If it keeps coming, fix the cause: anyone who
hasn't paid gets no email at all while the read fails.

On either site, someone with a held paid order gets the payment-received note
below, never a link to pay again.

Neither link carries the address, and the existing-site link is the public
pricing page with only the plan. Opening a link shows one button; only the
button press uses the link. The Stripe return page (`/signup/thanks`) never
signs anyone in or promises an email: it keeps the pilot's payment-without-access
wording, says not to pay again, and shows the Support reference.

An address whose paid intent is parked with Support gets no link: a plain
"we received your payment, Support is setting up your access" note naming
support@egghead.io. So does a team order recorded as paid but not delivered yet.
Both are checked before any link to the existing site or to Support. If that
check can't be read, nothing is sent and `[signup] Native signup start failed`
is logged. It reads our own record, not Stripe, so it can't see a payment that
hasn't reached us, or one held without a park (see "What a held signup raises").
An address with an account here still gets its sign-in link: signed-in checkout
checks for a payment already made before it opens another.

A sign-in link belongs to the CourseBuilder user it was minted for, not the
mailbox it went to. It works once within 24 hours, and the click re-reads
that user, so an erased or suppressed user is refused. An outstanding link
therefore survives a bare change of the user's address. Change an address only
with `pnpm member:email-change` (`docs/runbooks/member-email-change.md`),
which also ends every session and unused link.

Change who runs a team only with `pnpm team:administrator-change`
(`docs/runbooks/team-administrator-change.md`). It moves our records and Stripe
together. The original checkout's event is refused if it is sent again after
that, which changes nothing but raises `paid-checkout-without-access`.

### Before turning it on

1. Apply `apps/web/src/signup/migrations/0002-native-signup-intent.sql`
   (reviewed DDL). With the table missing and the flag on, every start goes to
   the existing site. Once it holds rows, keep the table and the retention job
   for good, even with the flag off.
2. Set `EGGHEAD_NATIVE_SIGNUP_ENABLED=1` on builder first, then on web.
   Builder refuses to open a signup checkout session without it, so a web-only
   flag sends links whose button cannot open checkout.
3. Load the legacy identity index under the production key, and keep it fresh.
   If the index is unavailable, individual starts fall back to the existing
   site. Check `cause` on `alert=signup-index-unavailable`:
   - `no_run`: confirm the loader completed a run on the web database.
   - `stale`: check why the last completed load is over 72 hours old and refresh it.
   - `future`: check loader and web clocks (more than 5 minutes ahead).
   - `key_mismatch`: verify web and the latest load use the same key version.
   - `key_refused`: check the web key is set, valid and distinct from the suppression key.
   - `run_read_failed`: check database connectivity and read access to the runs table.
   - `lookup_failed`: check index table access and schema. Never log keys or query values.
     Once Rails is off, seal the index instead of refreshing it: see "The index without
     Rails" below.
4. Keep the individual pilot open (see above). The flag adds guest buyers to
   that pilot. It does not open sales by itself.
5. Turn on constrained auth (the login-only canary) first. The start stores
   every token and sends every email through the auth facade. Without it,
   the flag does nothing: the pricing page keeps today's sign-in handoff.
   If constrained auth is switched off after payments, the paid sessions
   still fulfil, but each welcome is skipped with
   `[signup] Native signup welcome skipped`. Those buyers sign in from
   `/login` once auth is back.

### The index without Rails

Without Rails nothing can load the legacy identity index again, and 72 hours later nobody
new could buy. `EGGHEAD_LEGACY_IDENTITY_SEALED_RUN` on web names the one completed load that
counts with no age limit. How to choose it, set it and check it every day is in
"Sealing the index" in `docs/runbooks/erasure-cb-pass.md`.

It seals only when the database has that load, completed, under web's key. Otherwise the 72
hours count as before, so a typo stops no sale while the daily load runs, and
`alert=signup-index-seal-unknown` is logged:

- `no_completed_run`: the setting is misspelled, or that load never finished.
- `key_mismatch`: that load was made under another key than web has.

Fix the setting at once: with no daily load, sales stop when the newest load is 72 hours old.
To unseal, remove the setting and deploy.

**A released address starts fresh.** No load comes any more to take a member off an address
they left. So once an operator has released it (`docs/runbooks/member-email-change.md`),
their row there no longer counts, and neither does its mark: whoever signs up is new. It
counts again if the member moves back. If that can't be read, sign-up is held like for any
unread index (`signup-index-unavailable`, `lookup_failed`). The same happens at such an
address if the account of the member who left was deleted by hand: the pass removes the row
and the record of the move with the account, and by hand they stay. Never delete an account
by hand. If it has happened, remove the deleted member's index row first, then the record of
the move. Never only the record: the row would count again, and whoever has the address now
would be taken for the old member.

**The mark "still paying on the old site" becomes a question.** The mark never changes again
after the last load, so for a marked address we ask each time:

1. Does the account with this Rails id still have access from the import?
2. Does that account pay for an old plan, whatever address Stripe has for it?
3. Does Stripe have a plan under this address that isn't over and wasn't sold here?

One yes is `live_rails_subscription`, as before. More customers or plans than we read count
as a yes. Three times no, and they can buy like anyone else.

If one of them can't be read, the answer is "try again", never no:

- The sign-up form and a team invite send the email that says to try again later. The log
  has `warning=signup-held` with `old_plan_unread`.
- Checkout asks them to try again (`checkout-retry`), a team checkout too.
- An order that is already paid isn't parked. Its delivery fails, and the event is sent again.

`old-plan-unreadable` is logged each time. As a `warning=`, Stripe or the database didn't
answer: nothing to do for one line. As an `alert=`, our own Stripe setup is wrong and nobody
with a mark can buy: see `plans-unreadable` under "Why a buyer was refused".

**`alert=old-plan-missing`** is no failed read: our import names a plan or a customer that
Stripe says it doesn't have. Trying again would never help, so it counts as a yes. The buyer
is refused, and an order that is already paid goes to Support. A signed-in checkout asks the
same about the buyer's own account, with the seal or without it, and sends them to Support
(`old-plan-missing`).

Look at once whether somebody has paid, then find out why the import names it. If it comes
for many people, Stripe's key is for the wrong account.

### What fulfilment does

Fulfilment is the strict guest branch of the existing checkout worker. Turning
the flag or sales off does not stop it, so a paid session always finishes. It
verifies the paid amount, price, card-only payment, one seat, CourseBuilder
ownership and the intent shared by the session, customer and subscription. It
re-routes the address with the same reads as the start, all before creating
anyone. Then, under the intent row lock, it:

- creates the user (with an explicit `createdAt`), or links them to their one
  Rails id, or attaches an existing CourseBuilder account that has no
  membership, including one created for that address mid-checkout;
- creates the personal organization, the Stripe customer row and the same
  subscription rows as a signed-in buyer;
- clears the address from the intent.

The announcement then sends one welcome sign-in link. It leads to the lesson or course
they came from, if there was one, and home otherwise. Our database doesn't keep that lesson.
It is in the two addresses Stripe's page leads back to, and delivery reads it from there.
After that it is also in the job's saved result and in the mail's link. Without an address it
can read, the link leads home and the mail still goes out.

**Deploy builder first** for this, too: `returnTo` on `signup-checkout` is a new field, and a
builder that doesn't know it refuses those buyers' checkouts. To roll back, revert web first,
and builder 35 minutes later.

If a lesson is gone by the time someone uses that link, they are signed in and get "Page not
found", with a way to the search and home. Nothing looks the lesson up before that.

If someone clicks again from another lesson while their page is still opening, they get the
page they already have, and it leads back to the first lesson. If that page has to be
replaced, because it has expired, is about to, or is for another price, the new one leads back
to the new lesson.

No Auth.js `Account` row is written: email sign-in never creates one, and
`egghead_Account` has no `createdAt`. An Account and its creation time arrive
with the separate nullable-column brief, when an OAuth link first creates one
(Piston, Sol r2 pay p7).

Before any park, fulfilment checks that the paid address started the intent
Stripe's metadata names. A missing or mismatched intent holds the buyer
(`checkout-buyer-unverified`) and changes no intent.

A redelivery of the session that fulfilled the intent is recognised first, so
the membership that session made never parks it. It returns the same rows with
no park, alert or receipt (Sol r3 pay p4).

A paid guest who cannot be fulfilled is parked. Nothing is created, the intent
is marked `parked`, and the usual `access-alarm` receipt and
`paid-checkout-without-access` path runs with a `signup-parked` alert. The
hold codes are:

- `signup-park-overlap`: this address already got a seat from another
  session. Usually a second tab. Cancel the new subscription and refund it.
- `signup-park-rails`: Rails owns this buyer now (for example, a live Rails
  subscription appeared), or the address was erasure-suppressed. Suppression
  found inside the fulfilment transaction also parks here (reason
  `suppressed`). Reason `former_address` means an operator moved a member off
  this address (`egghead_MemberEmailChange`), so ask which account they meant
  to pay for. If the same change stops the Rails access import, follow "On
  import day" in `docs/runbooks/member-email-change.md`. Cancel the new
  subscription and refund it, or move the buyer by hand with approval.
- `signup-park-existing-billing`: an existing account, or one created for
  this address mid-checkout, already has a membership. Cancel the new
  subscription and refund it.

Follow the hold steps above: Support verifies the person and payment, and
Lockjaw does the approved cancel and refund, as below. Nothing cancels, refunds
or emails the buyer automatically. A redelivered park keeps the first park's
30-day window.

#### Cancel and refund an extra subscription

**A refund alone leaves the subscription running, so it renews and charges the
buyer again.** Once the desk approves, Lockjaw does this in order:

1. **Choose the one to keep:** the subscription that already gives the buyer
   access. For a team, keep the one its members are in. Anyone invited only to the
   other team loses their seat. If both teams have members other than the buyer,
   stop and ask Piston before canceling either.
   After `signup-park-rails`, or a payment on an expired session, there may be none
   to keep.
2. **Cancel the extra one immediately,** not at the end of the period, with no
   proration and no final invoice. That can't end the seats of the one they keep.
3. **Refund every payment it took, in full:** its first invoice and every
   renewal since. List all of its invoices, following every page, and do this
   for each `paid` one. Its `succeeded` refunds must add up to the amount paid.
   `pending` and `requires_action` ones aren't done yet: read them again. If one
   ends `failed` or `canceled`, refund only what is still missing: the amount
   paid, less every refund that succeeded or is still under way.
4. **Read both again.** The extra one must be `canceled`, with nothing left to pay.
   Void any of its invoices that is still `open`, so nothing can collect it later.
   For a `draft` one, leave it alone and page Piston and Yolk at once, as for an
   expired session: Stripe can finalize and charge a draft. Then list its
   invoices once more. If any has become `paid` since step 3, refund it the same
   way. Do this again once a `draft` one is settled. If there is one to keep, the
   buyer must still have access through it.
5. **Close the order, if nothing is left to keep.** Our record still says they
   paid, so the buyer can't start again until
   [Close a refunded order](../../../../docs/runbooks/close-refunded-order.md) reports
   `closed`. The refund isn't finished before that. If they keep another
   subscription, leave the record alone: it ages out, or tell Piston if it's a team
   order.

#### What a held signup raises

A held payment has paid and has no row here on purpose. When the checkout
function holds it (any hold code: a `signup-park-*` park, an unverified buyer,
a mismatched offer, an identity collision), it claims the session's
`access-alarm` receipt, logs `paid-checkout-without-access` (plus
`signup-parked` for a park), and only then writes a `held` receipt for the
subscription, with the time. So a `held` receipt means the alert was logged. A
crash before it leaves the billing events loud, and the retry logs the alert
again. Two deliveries at once can each log it once.

For 7 days from the hold, each of the held subscription's own Stripe events
finds the receipt and logs a plain `receipt=held-checkout` line naming the
subscription, with no alert. A redelivered park keeps the first time, so the 7
days never restart. An event that arrives before the park retries, and goes
quiet on the retry after it. If the park lands only after that event's retries
ran out (about 4 to 10 minutes), the event still alerts
`not-ready-retries-exhausted`. If reading the `held` receipt itself keeps
failing, the event ends in the general `retries-exhausted` alert instead, naming
the subscription.

From 7 days on, the hold no longer quiets anything. The shortest plan is
monthly, so every renewal alerts. **A renewal on an old hold means the buyer has
been charged again with no access.** Cancel the subscription and refund every
payment it took, not only the first, as in
[Cancel and refund an extra subscription](#cancel-and-refund-an-extra-subscription).
That wins over the hold's own steps: don't also finish the hold and give access.

| When                        | Event                                                  | Logs                                      |
| --------------------------- | ------------------------------------------------------ | ----------------------------------------- |
| Payment, before anyone acts | `customer.subscription.created`                        | `receipt=held-checkout` \*                |
| Payment                     | `invoice.paid`                                         | `receipt=held-checkout`                   |
| Payment                     | `invoice.payment_succeeded`                            | `receipt=held-checkout`                   |
| Payment                     | `customer.subscription.updated` (incomplete to active) | `receipt=held-checkout` \*                |
| Step 2, the cancel          | `customer.subscription.deleted`                        | `receipt=held-checkout` †                 |
| Step 3, the refund          | `charge.refunded`                                      | alert `unmatched-billing-signal`, at once |
| A renewal, 7 days on        | `invoice.paid`                                         | `not-ready-retries-exhausted`             |

\* Each event reads the subscription from Stripe on its first attempt, and its
retries reuse that read. A created or update event whose read says
`incomplete` (not paid yet) leaves the quiet `never-paid-subscription` receipt
instead.

† Within 7 days of the hold. A cancel after that alerts
`not-ready-retries-exhausted`. Expect it when it names the subscription you
just canceled.

The refund still alerts. A refund can't race a checkout, so it never looks for
the hold. Expect it when it names the subscription just canceled; if it names
any other, treat it as a new alarm.

**So `not-ready-retries-exhausted` on a checkout subscription always needs a
look.** Something paid that nothing held within the last 7 days: a payment on an
expired session, which nothing parks, a delivery that never ran or failed, a row
that arrived late, or a renewal on an old hold. Each names the subscription,
about 4 to 10 minutes after its event.

**First, is it held?** A held team order's intent says `paid_pending`. For an
individual, only a park marks the intent `parked`, so an unverified buyer, a
mismatched offer or an identity collision is held while the intent still looks
open.

- **A `receipt=held-checkout` line or a `held` receipt settles it:** it's held.
  The `held` receipt's reason is the hold code.
- **Otherwise, read the latest `paid-checkout-without-access` line** for its
  session, not the first. The `checkout-holds` report in
  [A payment without access](#a-payment-without-access) shows only the first
  reason, so `retries-exhausted` there can hide a hold from a later delivery,
  such as a resend after 24 hours.

Then:

- **The reason is a hold code:** it's held, whatever the intent says. Follow
  the code, below. If this alert is a renewal more than 7 days after the hold,
  the buyer was charged again: cancel and refund every payment, as above.
- **The reason is `retries-exhausted`:** the delivery arrived and its run
  failed. Fix what failed it, then rerun the run, as in
  [Resend a delivery](#resend-a-delivery) ("It reached Inngest and the run
  failed"). A resend from Stripe within 24 hours of the first delivery does
  nothing.
- **Neither:** go on to the Checkout session, below.

Where each hold code goes:

| Hold code                                              | Go to                                                                         |
| ------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `signup-park-overlap`                                  | [What fulfilment does](#what-fulfilment-does)                                 |
| `signup-park-rails`                                    | [What fulfilment does](#what-fulfilment-does)                                 |
| `signup-park-existing-billing`                         | [What fulfilment does](#what-fulfilment-does)                                 |
| `checkout-billing-overlap`                             | [Monitor and pause](#monitor-and-pause), the `checkout-billing-overlap` alarm |
| `checkout-buyer-unverified`, `checkout-offer-mismatch` | No written steps yet: tell Piston                                             |
| `subscription-identity-collision`                      | No written steps yet: tell Piston                                             |
| Any other code                                         | No written steps yet: tell Piston                                             |

**If it isn't held,** find the subscription's Checkout session in Stripe.

- **`expired`:** cancel and refund it, as in
  [Cancel and refund an extra subscription](#cancel-and-refund-an-extra-subscription).
- **`complete`, and the buyer has a seat from this subscription** (the one the
  alert names): the row arrived late. Nothing to do.
- **`complete`, no seat from this subscription, and the intent is `parked`:**
  it's held. Follow its hold code in
  [What fulfilment does](#what-fulfilment-does).
- **`complete`, no seat from this subscription, and not parked:** the delivery
  was missed. Resend it,
  as in [A buyer stuck at already paid](#a-buyer-stuck-at-already-paid) (step 1
  of "What to do").

A seat from another subscription doesn't count. This may be a second payment.

A signup session closes 35 minutes after it is created, at full price or
discounted. Stripe's minimum is 30, counted when the create reaches Stripe, so
five minutes cover a slow builder and a web clock behind Stripe's. An open
session accepts one card after another, so a long one invites card testing. A
buyer whose session expired starts again from pricing and gets a new one. This
never moves a discount's own end date.

Before every create, web reserves that expiry on the attempt, and a replay
sends the same one. If a create's reply is lost, a click in the next five
minutes replays it and gets its session at once. After that Stripe would refuse
the expiry as too near, so a click looks up the attempt's session and reuses
it. If there is none, a click in the sixth minute is told to try again shortly,
and one after that opens a new attempt. A full-price attempt pinned before this
shipped has no reserved expiry: a click replays it under its own key as it was
first sent, so it can still get one 24-hour session.

That recovery is safe only if the session really has the reserved expiry, so
web compares them. On a difference it alerts `signup-session-expiry-mismatch`,
closes the session, records nothing and refuses the click. An alert here means
the builder is not sending `expires_at`: check its deployed version. **Builder
must be live first.** A builder from before this change accepts the field and
drops it, so new web in front of it refuses every new full-price signup
checkout. Discounted ones still work. To roll back, revert web first, then
builder. The older web replays a full-price attempt left in `opening` without
its expiry, under the same key, and Stripe refuses the changed request. That
buyer sees a checkout error on each click for up to a day. They are never
charged twice.

When a create fails and Stripe's own clock shows its expiry was under 30 minutes
away, the buyer is asked to try again in a few minutes. The attempt stays as it
was, because the create may have landed: the next click replays it or looks it
up before any new one. Any other failed create stays `signup-checkout-failed`.
The alerts:

- `signup-session-expiry-too-near`: one slow trip or late replay. A few in a day
  need nothing.
- **`signup-web-clock-behind`: act now.** Web's clock is at least a minute behind
  Stripe's. Past five minutes every new signup is refused, and none can open
  until the clock is right. Each server repeats it at most every five minutes, so
  the count does not show how many buyers were refused.
- `signup-stripe-clock-unreadable`: Stripe's reply had no usable `Date` header, so
  web can't tell any of this and the buyer sees the general checkout error. Also
  at most every five minutes from each server.

`signup-sessions-paid-twice` means one intent has two paid sessions, so a buyer
was charged twice. It names the intent and the sessions. The daily run raises it
for an intent still in `opening`, so neither payment has been delivered. Resend
both deliveries, as in [Resend a delivery](#resend-a-delivery): the first gives
access, and the second parks as `signup-park-overlap`. Cancel and refund that
one.

**That alert does not cover every double payment:**

- For a `session_open` intent the daily run reads only the recorded session. A
  second paid session shows up only when its own delivery parks, so list every
  session before resending one ("Find every session of an intent" below).
- An `opening` intent from before reserved expiries has no session expiry, so the
  daily run never reads it. If it was paid, once or twice, and no delivery
  arrived, nothing alerts.

A checkout link reuses an open session only if it was created with the same
plan and the same Stripe Price. After a price change, the next click closes
the old session and opens one at the current Price. If the buyer pays while
that close is in flight, the click reports already paid, never a second
session. A click always asks Stripe about a recorded
session, even after its recorded expiry, so one paid just before it expired is
already paid.

The same click can arrive more than once: a browser resends it by itself when the
connection drops before the answer comes, up to twice, and people click twice. For
two minutes after a link is spent, the same link posted again leads to the payment
page its first click opened (`repeatedSignupCheckout`). That only reads. The session
must be this intent's and open, at the total on the button, with ten minutes left when
the link was spent. The repeat also makes the first click's own checks again, so it
only leads to a page whose offer and price hold at that moment. If the buyer's address
no longer leads to a new membership, they get the check-email page. If the price no
longer holds, they are refused as before. And the session must sell exactly the plan and Stripe Price those
checks return. The offer they check is the session's own, because the click took the
link's off the row. If that offer no longer holds, the repeat waits before it says so:
the first click may be opening a page under a sale that was extended. While the first
click is still opening or replacing one, or a read fails, the repeat looks again. It
keeps looking for eight seconds, and gives the session two and the price and product
four. Then it says "Another checkout is still open or being processed", with a link back to pricing: a
new link from there finishes a checkout whose first click failed halfway. If that
answer follows a failed read, there is one line `warning=signup-repeat-unread` with
the error's type and code. A single one is a slow moment at Stripe; many mean the key
or the network needs a look. A paid session answers already paid. In every other case, and for any
other link, the buyer sees "This link has expired" as before. The mark is a `used:`
row under the link's own identifier in `egghead_VerificationToken`. It can't be spent
as a link, and a newer link, an erasure or the retention run removes it.

A guest's team link works the same way (`repeatedTeamCheckout`). For two minutes, the
same click sent again for the same seats leads to the page the first one opened, after
the first click's own checks. It opens and closes nothing. While the first click is
still opening the page, or closing one for other seats, the repeat looks again for up to
eight seconds. Our database gets no longer than that either. Then it says "We couldn’t start checkout just now", and the team page
asks for their email again: a new link leads to the same page. If that follows a failed
read, there is one line `warning=team-repeat-unread` with the error's type and code, to
be read like `signup-repeat-unread`. If a check had refused them and only Stripe's last
word about a payment was missing, one line `warning=checkout-refused` names that check,
with the reason `checkout-retry`. If the page has closed, they review their team plan
again. In every other case the link is a used one, as before.

A guest whose team order is paid sees the thanks page, which says no payment is needed.
That goes for a first click and a repeated one, for the same seats or others, whether
the order is delivered yet or not. Before the delivery it takes Stripe's own word: the
page is this order's, `complete` and `paid`. A completed page without a paid payment
leads to Support, with `team-previous-session` in the log. Nobody has to report a
delivery that never comes: `native-signup.team-sessions.paid-undelivered` (below) reads
Stripe every day. One that came and was refused raises `paid-checkout-without-access`.
If such a payment is refunded before its delivery, they go on seeing that no payment is
needed until [the order is closed](../../../../docs/runbooks/close-refunded-order.md).

A link is spent by its click, so it does not send a buyer to a session with under
ten minutes left, except in two cases:

- a card has already been tried on that session (below);
- another click has just recorded that session. This click uses it and never
  closes it.

Otherwise the click closes that session and opens a new one with a full 35
minutes. If the buyer had it open in another tab, that tab stops working. If
the close fails, no second session is made: the click alerts
`signup-checkout-failed`, and the buyer sees the general checkout error and needs
a new link. That alert can also follow a close whose first check failed: look for
`signup-closed-unchecked` (below) in builder's logs at the same time.

Once a card has been tried on a session, it is never closed for being short,
because a payment may still be in progress. A declined card leaves a
`subscription` on the session. The buyer gets the same page back with the time it
has left, and can try another card.

A plan or price change does close such a session, if its subscription is still
`incomplete`. A declined card or an unanswered bank prompt leaves it that way.
Closing it makes Stripe end the subscription and void its invoice. Builder reads
both back before it reports the session closed, and web then opens a new one. If
the buyer paid meanwhile, the click reports already paid. Otherwise builder
refuses, and the buyer sees the general checkout error.

Three of those refusals alert, in the builder project's logs. Each has a signup,
a team and an individual line: `signup-`, `team-` or `individual-` before the
same name.

- `signup-invoices-forbidden`: builder's Stripe key can't read invoices. Give it
  read access to Invoices. Until then no session with a tried card can be closed
  for a plan or price change. `individual-invoices-forbidden` also comes when
  someone whose plan has ended tries to buy again: they are refused before
  Stripe's page opens, so nobody has paid.
- **`signup-expired-still-payable`: act now.** The session is closed, but its
  subscription has not ended or an invoice is not void, so the buyer may still be
  able to pay it. The next click opens a new checkout without this check, so the
  buyer could pay twice.

  Look up the line's `stripeSubscriptionId` in Stripe and read that
  subscription's invoices fresh. The buyer's other invoices are not part of
  this. If some are open and some paid, do both steps:
  - **`open` or `uncollectible`:** ask Lockjaw to void it. If the void fails
    because it is now `paid`, do the next step.
  - **`paid`:** an expired session never delivers, so this payment can't give
    access. Always cancel this subscription and refund it, as in "Cancel and
    refund an extra subscription". Then search every Stripe customer with the
    buyer's address for a newer paid checkout, because each attempt can make a new
    customer. If there is one, confirm it gave them access. If there is none, Yolk
    writes to them with an apology, when to expect the refund, and the link to buy
    again.
  - **Anything else, such as `draft`:** leave that invoice alone and page Piston and
    Yolk at once. Stripe can finalize and charge a draft about an hour after creating
    it. Wait for their answer before the last step.
  - **Last, read the subscription again,** even if every invoice was already
    `void`. `incomplete_expired` or `canceled` is done. `active` or `past_due`:
    ask Lockjaw to cancel it. `incomplete`: Stripe refuses to cancel it, so whoever
    took the alert sets a timer and checks again about 23 hours after it was
    created. If it is still `incomplete` then, or in any other status, ask Piston or
    Yolk.

  How builder decides: Stripe normally ends the plan and voids the invoice inside
  the close. When builder has just closed the session, or another click closed it
  between builder's reads, and the plan is `incomplete` or ended with every
  invoice `open` or `void`, builder reads again up to three more times, 500 ms
  apart. It starts no new read after 2 s, and gives each read 3 s. Only then
  does it alert, so a short delay at Stripe doesn't. Anything else alerts at
  once. If one of those re-reads fails or takes too long, it alerts with what
  the read before it saw. A session found already expired is read once.
  Overlapping clicks can log the same subscription more than once.

- **`signup-closed-unchecked`: act now.** Builder closed the session, or may
  have: its close failed and so did the read after it. Or it found the session
  just closed by another click. Either way the read failed or took more than
  3 s, so nothing says whether money can still come in. It also alerts when the
  close lost its connection, got a 500 from Stripe, or took more than 5 s
  (builder then gives up on it), and the read after it still found the session
  `open`: Stripe may finish that close later. The line carries only `reference`, the session's support
  reference (the first 12 characters of the SHA-256 of its id), and never the
  buyer. When the close failed and the read after it failed or found it
  `open`, the line also carries `closeType` and `closeCode` for the close:
  Stripe's, `CloseLimit` when builder gave up after 5 s, and `none` when there
  was none. A later billing read that fails leaves them out, so their absence
  doesn't mean the close worked.
  Web logs only the failed request, never the session:
  - a signup click alerts `signup-checkout-failed`;
  - a team click logs `[team] Kept a refused checkout attempt`;
  - a signed-in individual checkout logs its kept-reservation line with
    `reason: "close-error"`.

  Find the session on the buyer's `NativeSignupIntent` row (its `sessionId`), on
  their organization's checkout reservation, or as the newest Checkout Session on
  their Stripe customer, and check that its reference matches. Look the session
  up first. If it is still `open`, the close did not land: there is nothing to
  repair, and the buyer's next click will try again. While Stripe is failing,
  each click can raise this line again: repeats with the same `reference` are
  one case. If it is `complete`, the buyer paid: cancel and void nothing. Otherwise read its subscription and invoices fresh, and follow the
  `still-payable` steps above.

Rotate the Pro prices only with native signup off (unset
`EGGHEAD_NATIVE_SIGNUP_ENABLED` on web, then builder), no intent mid-open, and
no recorded session still payable at the old Price:

- An attempt interrupted mid-open replays its create under the same
  idempotency key with its pinned Price. Builder refuses that once the Price
  is gone, and Stripe would refuse a different Price under that key anyway
  (Piston, Sol r4 pay p1).
- A recorded session stays payable at Stripe for up to 35 minutes. Fulfilment
  checks the paid Price against the configured one, so a buyer who pays an
  old-Price session after the rotation is held for Support (Piston, Sol r5
  pay p3).

Before rotating, with the flag off, both counts must be 0:

```sql
SELECT
  COALESCE(SUM(state = 'opening'), 0) AS opening,
  COALESCE(SUM(state = 'session_open' AND sessionExpiresAt > NOW(3)), 0) AS payable_sessions
FROM egghead_NativeSignupIntent;
```

An attempt sits in `opening` only for the seconds between a click and its
recorded session, so recheck after a minute if `opening` isn't 0. If
`payable_sessions` isn't 0, wait for those sessions to expire. Sessions opened
before the 35-minute expiry shipped last 24 hours, so trust the count, not the
clock. Turn the flag back on after both projects carry the new price IDs.

### Pause and roll back

Unset `EGGHEAD_NATIVE_SIGNUP_ENABLED` on web. New starts fall back to the
signed-in pilot, outstanding checkout links stop opening sessions, and
already-paid sessions still fulfil and get their welcome. Unset it on builder
after web, so a click already past web's check is not refused mid-way. Keep
the worker, writer, webhook and retention job running exactly as for a sales
pause.

### Shared buyer lock

Team checkout uses this lock in production. The `team-attempt-store.ts` writer uses
the existing 0002 table. Its versioned order fits the 512-byte ASCII column.
The lock itself needs no new table. Manual recovery requires a separate
operator deploy request for `../signup/migrations/0003-payment-resolution.sql`.
Verify the six columns, primary key and attempt index before accepting a
review decision. The writer appends the outcome, opaque staff and reason
codes, attempt UUID, decision UUID and timestamp in the same transaction
as the state change. Erasure removes the buyer link and retains the audit
entry. Keep manual recovery closed if the table is absent or differs.

Team checkout is the only live producer. Before enabling another, deploy compatible
readers and retention first, reconcile old individual reservations and switch
all entry points together. The individual checkout paths still use their existing
writers. A missing or unrecognised binding requires review.

An individual checkout leaves its reservation on the personal organization after
expiry and after payment. Before reserving a signed-in team purchase,
`settleIndividualReservation` settles a v2 individual reservation from Stripe,
never from its age alone. Stripe is read outside any transaction. The reservation
is cleared under the organization lock, and only if it still holds the same
token and session.

| Reservation                                                                                                            | Result                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session `expired`, no subscription, or one `canceled` or `incomplete_expired` whose latest invoice is `paid` or `void` | Cleared, team checkout continues                                                                                                                                                                   |
| Session `open`                                                                                                         | Closed through builder (`closeIndividualCheckout`, the individual flow's own close and checks), then cleared once it reads back `expired`                                                          |
| Session `complete`, subscription ended as above                                                                        | Cleared. The buyer then meets the other-billing check, which still counts an ended plan, so a past member goes to support with nothing stuck                                                       |
| Session `complete` and still running, or anything still payable                                                        | Kept, support                                                                                                                                                                                      |
| No session, inside its two minutes                                                                                     | Kept, the team pricing page with `error=checkout-pending`                                                                                                                                          |
| No session, past its two minutes                                                                                       | The saved customer's sessions are listed for this token, in case the create's reply was lost. A match is settled as above. With no match, or no saved customer (a create needs one), it is cleared |
| A list with more pages, a list or read that fails, a session for another reservation, a token that changed meanwhile   | Kept, support                                                                                                                                                                                      |
| A team mirror, an older reservation shape, anything unrecognised                                                       | Left alone; team checkout decides as before                                                                                                                                                        |

The settle step runs before the team refusals are checked. So a buyer whose
open individual session was just closed can still be refused, for example at
other billing, and has lost that session. They start the individual checkout
again if they want it.

Web logs `[team] Cleared an old individual checkout reservation` with the
outcome. `[team] Kept an old individual checkout reservation` carries `reason`
and a reference that names no one: `reference` (the session's support
reference, as on `checkout-opened`) when there is a session, otherwise
`reservationFingerprint` (as individual checkout's own failure log). The reason
says who acts:

- `plan-running`: a running or just-paid plan. Normal; the buyer is a member.
- `unpaid-invoice`: Stripe can still take a payment. Support chases it.
- `not-this-reservation` or `unknown-state`: a bug. Tell the engineers.
- `declined-open`: a card was tried on the open session and the close failed,
  so its plan may still take money. Builder may have refused it: look for
  `individual-expired-still-payable` or `individual-closed-unchecked` at the
  same time and follow it. That line may be missing, because a network failure
  gets this label too. Then read the session in Stripe. A retry settles it only
  once Stripe has ended the plan and voided its invoice. If the close did land,
  the retry finds the session `expired` and logs `unpaid-invoice` while the
  plan is still `incomplete`.
- `no-merchant-account`: the Pro product has no merchant account, so a lost
  session can't be looked up. A configuration fault: tell the engineers.
- `unreadable-history` (more than one page of sessions, or two for one token),
  `changed` (a newer reservation arrived), and `stripe-error` or `close-error`
  for whichever step failed. A retry may settle it.
- `unexpected-error`: anything else, a database read or write or a bug. A retry
  may settle a passing database fault; if it repeats, tell the engineers.

The other way round, a team attempt mirrors itself onto the personal
organization, and that mirror never expires on its own. In a signed-in
individual checkout, after the buyer, seat, product and price refusals and
before the billing check, `settleTeamMirror` settles the buyer's own team
attempt when the mirror's token is that attempt's pin. It reads the personal
organization by id and never creates it. It runs before the billing check
because a card declined on the team session leaves an `incomplete` plan on the
buyer's own customer, which that check refuses. The billing check still runs
afterwards, so a team session paid during the close stops the purchase:

| Team attempt                                                                                                          | Result                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pay_opening`, no session and no pinned expiry                                                                        | Released (`releaseUnpinnedAttempt`); the individual checkout continues. A team request still between its reserve and its pin then can't pin, so it opens nothing                                                                                                                                                 |
| `pay_open` with a session, and the buyer has a saved customer                                                         | Closed through builder as a seat change would, then `pay_expired`. Builder answers only once a declined plan on that session has ended and its invoice is void (it reads again for up to 2 s). `expireBuilderTeamCheckout` then reads the session and its billing again with web's own key and requires the same |
| That close refused, and the session completed or shows a paid invoice                                                 | Left alone. The billing check then refuses a second payment (`billing-elsewhere`)                                                                                                                                                                                                                                |
| That close refused for any other reason: a plan still ending, or a session web cannot read                            | `checkout-pending`. The attempt stays `pay_open`, so a retry reads the closed session once and settles it then. Not `billing-elsewhere`: the half-ended plan is this team order's own                                                                                                                            |
| A close builder answers `complete`                                                                                    | Left alone, as a paid session above                                                                                                                                                                                                                                                                              |
| Paid (`paid_pending`), parked or fulfilled                                                                            | Left alone. The billing check normally refuses (`billing-elsewhere`); if it doesn't, the mirror answers `checkout-pending`                                                                                                                                                                                       |
| Pinned with no session, `pay_open` with no saved customer, another buyer's or attempt's, or an error before the close | Left alone: `checkout-pending`, as before. See the waiting buyers below                                                                                                                                                                                                                                          |

Web logs `[individual] Cleared an abandoned team checkout` with `outcome`, or
`[individual] Kept a team checkout attempt` with `reason`, and nothing else.
`close-refused` is builder or web's own check refusing the close;
`close-failed` is a close that went through while recording its expiry failed.
Both carry only the error's fixed fields.

Signed-in buyers who still wait, with no automatic way out (none is new: before
this change they waited too):

- **A team create pinned with no session** (`pay_opening`): 5 minutes after
  its pinned session expiry, or 23 hours after the attempt began if it has no
  pinned expiry, `native-signup.team-create.stuck` counts it daily. Once
  Stripe's complete session list shows no session for that exact attempt,
  Lockjaw records `no_session_created` through the audited manual resolution
  (below).
- **No saved customer** for a `pay_open` attempt,
- **an email changed since the team attempt** (the identity lookup finds no
  row for the new address), and
- **a close builder always refuses**, such as a saved customer that differs
  from the session's: Support passes the buyer's account and the time of the
  attempt to the engineers, who settle the attempt by hand.

A signed-out buyer's team attempt sits on the same identity row as their
individual signup. Before, issue still sent an individual link for a
`pay_open` or `pay_expired` row, but the claim refused it, so every link read
"This link has expired" until the row was cleared, about seven days after
expiry for `pay_expired` and never for `pay_open`. Now the click settles that
team attempt before the claim, through `settleGuestTeamAttempt`. Only the
holder of a valid, unused link gets that far (`guestTeamAttemptForLink`, which
reads the link under the intent lock and never spends it). An address typed
into a form closes nothing. The second read, under the identity lock, must find
the same intent, attempt and session as the first, or the click waits.

| The row, at the click                                                                                     | Result                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pay_open` with a session                                                                                 | Closed through builder as a team seat change would, then `pay_expired`, and the offer is given back (below). The claim starts a fresh individual attempt                                                                                                                                                                                                                                                                         |
| That close refused, for a plan still ending or any other reason                                           | `checkout-pending`. The link isn't spent, so the same link works on a retry                                                                                                                                                                                                                                                                                                                                                      |
| That session completed, or shows a paid invoice                                                           | `already-paid`: the thanks page says no payment is needed, with Support. No second checkout                                                                                                                                                                                                                                                                                                                                      |
| `pay_expired`, its team session still on record: closed by another click, the team page or a refund close | After a refund close of this attempt, the offer is given back and the claim let through. Otherwise read fresh. Only once its plan has ended and every invoice is void is the offer given back and the claim let through. A plan still ending (`incomplete`, or `canceled` with an invoice still open) is `checkout-pending`, and the link isn't spent. Completed or paid is `already-paid`, and raises `guest-team-expired-paid` |
| `pay_opening` (the team create may still reach Stripe)                                                    | `checkout-pending`                                                                                                                                                                                                                                                                                                                                                                                                               |
| `paid_pending` or `pay_parked` (a team payment arrived)                                                   | `already-paid`, as above. Issue already sends no new link for these                                                                                                                                                                                                                                                                                                                                                              |
| `pay_expired` with no session (a released attempt)                                                        | The claim starts a fresh individual attempt: attempt + 1, the team session cleared. Issue stores the individual offer there, including a discount quote, and the claim reads a leftover team pin from an older link as no order                                                                                                                                                                                                  |
| `pay_fulfilled`                                                                                           | Issue sends no link (`fulfilled`), so confirming the address again sends a sign-in link. A link from before the order is refused, once                                                                                                                                                                                                                                                                                           |
| A signed-in buyer's row                                                                                   | Left alone: `settleTeamMirror` settles it in their own checkout                                                                                                                                                                                                                                                                                                                                                                  |

Recording a team expiry clears the row's email and ends it. Giving the offer
back (`reopenGuestOffer`) happens in one transaction under the intent lock, and
only when this link is still the identity's unspent link and no unlifted
erasure suppression stands. A newer link, which replaced this one, is never
touched. The row then lives as long as the link does, never less than it
already has. When the row's email was cleared, the address comes from the team
session's Stripe customer, and only if it hashes to this row's identity: builder
made that customer with the buyer's own email. An address erased during the
close never comes back; that link then reads as expired.

Two clicks at once both ask builder to close the same session, which is
idempotent. Only one claim spends the link, so at most one checkout opens. The
other click reads the link as used.

Nothing writes `pay_expired` on a team row while its session could still be
paid. A close records it only after web's own read finds the plan ended and
every invoice void, and the team page records only open sessions. No webhook
records a team expiry, and Stripe expiring a session itself changes nothing
here: the next click closes it. The only other writers are operator ones:
the `no_session_created` review, which has no session, and a refund close,
either the `refunded_and_cancelled` review or `pnpm signup:close-refunded`
(`docs/runbooks/close-refunded-order.md`). A refund close keeps the session,
which stays complete in Stripe. Both write an `egghead_PaymentResolution`
audit row keyed by the attempt's payment pin. The click reads that row under
the same identity lock and lets the link through without asking Stripe again,
because the close already proved every payment was returned. An audit row for
any other attempt doesn't count. So a `plan-ending` answer on a recorded close
should end by itself within a day. If it doesn't, that's a bug: Support passes
the account and the time of the team attempt to the engineers.

**Engineers: a `pay_expired` row found paid with no audit row.** The click
answers `already-paid` and alerts `guest-team-expired-paid`, every time, so the
buyer can't buy again. Repair it by hand only once all of this is true:

1. In Stripe, every payment on the team session's subscription was refunded in
   full, and each refund shows `succeeded`, not `pending`. The subscription has
   ended (`canceled` or `incomplete_expired`). No invoice on it is `draft`,
   `open` or `uncollectible`, because a canceled subscription can keep an open
   invoice that someone can still pay. Void an `open` or `uncollectible` one.
   Stripe can't void a draft, and can't delete one that belongs to a
   subscription: finalize it with `auto_advance` off, so Stripe doesn't try to
   collect it, then void it.
2. In one transaction, lock the buyer's `egghead_NativeSignupIntent` row
   (`SELECT ... FOR UPDATE`). Check it is still `pay_expired`, with the same
   identity, attempt and `sessionId` as the session you checked. If anything
   differs, stop: another click or tool moved it.
3. Still in that transaction, clear `sessionId` and `sessionExpiresAt`, and
   commit. The row is now a released attempt, so the next link starts a fresh
   individual attempt.
4. Issue a new link: the buyer confirms their email again on the pricing page.
   Yolk tells them, with the refund already on its way.

Web logs `[signup] Cleared an abandoned team checkout` with `outcome` and
`reopened`, or `[signup] Kept a team checkout attempt` with `reason` and, for a
refused or failed close, only the error's fixed fields.

For Support:

- **A discounted link sent while a guest's team checkout is still open** can't
  store its discount: the team attempt holds the row. Its page shows the
  current offer for the link's discount instead. The click checks that offer
  again first: if it changed (a coupon withdrawn or expired, another country, a
  new amount), the buyer goes to pricing with `error=offer-changed` and the team
  checkout is left alone. Otherwise the click closes the team checkout, as any
  link's click does, and emails a new link with the discount stored, sent during
  the click. The buyer sees the check-email page only once that email went. If
  it couldn't be sent, they see `error=checkout-retry`; the team checkout is
  closed by then, so a new start from pricing stores the discount and works.
  After three emails in 15 minutes neither sends another one until that time is up.
  A new link that couldn't be made or sent also alerts `signup-new-link-failed`.
  Two clicks at once send one email; the other sees `checkout-pending`. If the
  same click arrives again after that, the buyer sees "This link has expired". The
  new email has the right link.
- **A guest team create that never answered** (`pay_opening`) answers
  `checkout-pending` on every click. From the same point
  `native-signup.team-create.stuck` counts it daily, and Lockjaw resolves it
  as above.
- **`alert=guest-team-expired-paid`** with `reference` is a bug. A signed-out
  buyer's link found their team session complete or paid, on a row recorded as
  closed with no refund close for that attempt. They were sent to the thanks
  page, told they don't need to pay again, and nothing was sold. `reference`
  matches the thanks page and any `paid-checkout-without-access` line for that
  session. Pass it to the engineers.

Reserve under the normalized identity lock, then check the buyer and personal
organization. Commit before calling the provider. A retry of the same order
can replay its pinned parameters and original keys for less than 23 hours,
but that only helps if Stripe made the session: Stripe makes no new one with
under 30 minutes left before the pinned expiry, so a create that never
reached Stripe can be retried for about 5 minutes. After that, reconcile the
original attempt. Never release it on a timeout.

A refusal after reserving gives the attempt back, as long as it never reached
Stripe. Examples are an address that now routes elsewhere or has an account, a
changed price, other billing, or an error before the builder pins the session.
`builderTeamCheckout` pins the session expiry before its only create, and the
builder takes no team create without it. So a `pay_opening` attempt with no
session and no pinned expiry has no Stripe session. `releaseUnpinnedAttempt`
moves exactly that attempt to `pay_expired` under the identity lock and clears
the organization's pending reservation. The buyer can then start again with
any seats, at any time; a guest needs a new link. Web logs `[team] Released a
checkout attempt that never reached Stripe` with only the refusal reason. A
pinned attempt is never released: its create may have reached Stripe. That
decline is silent, as is `already-released` (another tab on the same order
released it first). Any other decline logs `[team] Kept a refused checkout
attempt` with the refusal reason and `kept`: `not-current` (the row is now
another attempt) or `mirror-mismatch` (the organization no longer holds this
attempt's mirror). Look at that buyer: they may still be blocked.
Read an open session back before resuming. A new order needs confirmed
unpaid expiry of the previous session. A completion freezes starts until
fulfillment or review. The organization holds only a pending reservation
with an opaque reference, so older signed-in readers also wait.

A declined card, or an unanswered bank prompt, leaves an `incomplete`
subscription on the open team session. The buyer gets the same page back and can
try another card. If they change seats or plan, builder closes the session under
the same rules as a signup one: only if every invoice is `open`, and then it
reads both back. After that, or once the session has timed out, the buyer reviews
the order and starts again.

An expired session where a card was tried counts as expired only once its
subscription has ended and every invoice is `void`. Builder and web each check
that in Stripe. Until then the buyer gets the Support page, and the attempt
recovers by itself once Stripe ends the subscription. Builder has a team version
of each signup alert: `team-expired-still-payable` and `team-closed-unchecked`
(both act now), and `team-invoices-forbidden`. The steps are the same as for the
signup ones, with two differences:

- **Voiding stops a double payment, but doesn't let the buyer continue.** They
  wait until the subscription has ended too, about 23 hours after it was created.
  Don't free the attempt by hand.
- **After a payment on an expired session is canceled and refunded, the buyer is
  still locked out of team checkout** until you
  [close the order](../../../../docs/runbooks/close-refunded-order.md). Read its
  `buyAgain` before you send them the link: an ended egghead plan still sends a team
  buyer to Support. Also check whether they already have a plan elsewhere.

`team-web-invoices-forbidden` is in web's logs, not builder's. Give web's Stripe key
read access to Invoices. The line names no buyer. Until it is fixed, a buyer whose
card was declined can go back to the same page, but gets the Support page once that
session has closed.

A team session closes 35 minutes after web pins its expiry, like a signup one. Both
apps refuse one longer than 35 minutes plus 15 seconds.

- **Web may pin up to 35 minutes** (`CHECKOUT_SESSION_SECONDS`), **never more.** The
  other 15 seconds are for web's clock running ahead, not for web to use.
- **Any increase, up to 35, takes two merges:** raise the limit first, then what web
  pins, once the new limit is live on both apps. A merge deploys the two apps minutes
  apart, in either order, and a builder with the old limit refuses every new team
  checkout.
- **To roll back, roll web back first,** to 31 minutes, and keep the limit where it
  is. Once web has pinned 35, don't take either app back to before PR 250, which
  raised the limit. Waiting for open sessions to close doesn't make that safe: both
  apps check a session's whole length even after it closes. A buyer who left a
  35-minute session unpaid couldn't start again, however long ago they left it. Paid
  sessions are still delivered: `verifyTeamPurchase` in `team-fulfillment.ts` never
  looks at the length.
- **If an app has to go back that far anyway,** first pause new team sales, as in
  "Pause new team sales first" under "Paid team delivery and production team writes".
  That doesn't help buyers who already have an unpaid attempt, so also list every
  attempt still `pay_opening` or `pay_open` before rolling back. Piston uses the
  list to get those buyers unstuck afterwards.

A signed-in individual session closes 35 minutes after its reservation, too. Web
pins the time when it reserves the attempt (`checkoutExpiresAt`) and sends that
same value on every create of the attempt, because Stripe's create key depends
only on the attempt. A reservation made before this has no pin and never gets
one: its create replays exactly as it was first sent, and that session lasts 24
hours. Builder refuses a session that would close at any other time.

- **Builder had to be live first.** It parses requests strictly, and one from
  before the pin refuses the field, so every signed-in individual checkout fails.
- **To roll back, roll web back first,** then builder if needed. An older web
  replays an attempt still inside its two pending minutes without the pin, under
  the same key, and Stripe refuses the changed request: that buyer sees a
  checkout error until the two minutes pass. Nobody is charged twice.

**Back on Stripe's page leads to pricing with the chosen plan** (`plan` in the
address). Builder's older releases left it out. If web asks again for a page one of
those opened, Stripe refuses the new request under that key, and builder then sends
the old one, exactly as it was (`openCheckout`). Both use one key, so there is never a
second page. An older builder can't do this the other way: after a rollback, a buyer
whose page was opened by the newer one, but whose answer got lost, sees a checkout
error until that attempt is over. Nobody is charged twice.

For versioned payments, routine cleanup clears expired email and deletes only
resolved attempts (`pay_expired` and `pay_fulfilled`) after the grace period.
Opening, open, paid-pending and parked attempts keep their lock. Erasure
still removes identity rows and clears personal organization fields.
The retention schedule below describes legacy guest intents.

### A held team payment

When the checkout function holds a paid team order, for any hold code, it raises
the same alert and receipts as any other hold. Then a last step marks the order
`paid_pending`:

- **It reads the session from Stripe again** and needs it `complete` and `paid`.
  A `complete` session that nobody has paid for never counts.
- **The buyer's record must name that session.** Only an order still in `pay_open`
  changes. One that a delivery has already finished stays finished.
- **From then on the buyer can't pay again.** A sign-up tells them their payment
  arrived, with no link. Signed in, both the individual and the team checkout send
  them to Support, and their organization keeps its reservation.
- **The same is true before the hold is recorded.** While an order's checkout is
  open, a sign-up, a sign-in link and a signed-in checkout each ask Stripe about
  that session first. If it's complete and paid, or complete with nothing to pay,
  the buyer has paid. If it's open or expired, they haven't. For anything else,
  nothing is sent or sold. See
  ["When we can't tell if a buyer has paid"](#when-we-cant-tell-if-a-buyer-has-paid).
- **A later delivery still finishes it.** Fix the cause, then rerun the run, or
  resend `checkout.session.completed` more than 24 hours after its first delivery.
  Inngest ignores an earlier resend. Nothing needs changing by hand.

`alert=team-hold-unrecorded` means that last step didn't happen, and the order
still says `pay_open`. The hold and its own alert stand. `reference` matches the
one on the `paid-checkout-without-access` line.

First, whatever the reason, tell the buyer not to pay again. Then:

- **`failed`**: Stripe or the database didn't answer, team writes are closed, or
  the step ran out of retries. Reopen team writes if they're closed. Then rerun or
  resend, as above: the next hold records it, or the order finishes.
- **`unpaid`**: Stripe no longer showed the session as complete and paid. Read the
  session in Stripe. If it's paid by now, rerun or resend. If it isn't, there is
  nothing to refund and no access to give, but **the buyer can't buy again while
  the order says `pay_open`**. Follow `earlier-payment-unpaid` below.
- **`unmatched`**: the paid session isn't the one on the buyer's record, or we
  found no record. For example, the session names no buyer, or their email has
  changed since checkout. Take the subscription from the
  `paid-checkout-without-access` line with the same `reference`, and find its
  payment in Stripe. Send Piston the session and the account it belongs to.

Nothing reruns it for you: the run has ended as `skipped`, so a person has to
rerun it or resend the event.

After a refund, [close the order](../../../../docs/runbooks/close-refunded-order.md)
before you tell the buyer they can buy again. A refund doesn't change the order, and
its session stays `complete` and `paid` in Stripe. So checkout keeps refusing the
buyer until it's closed, whichever state it is in: `pay_open` and `session_open` as
much as `paid_pending`.

### Why a buyer was refused

`warning=checkout-refused` is logged once each time the account or billing checks
turn a buyer away. It has the `reason`, which decides what they see, and the `cause`,
which rule it was. It never has an address or an id. Signed out, an individual
checkout logs only `stripe-history` and `owes`; a team checkout logs the `team-*`
causes or routing's reason.

A team checkout asks sign-up routing about every buyer's address, signed out too.
If routing refuses, its own reason is the `cause`: `suppressed` or one of the routing
rows below. There, ignore "The account has no Rails id": the address is checked
whether or not there is an account or a Rails id.

An account whose address was on the erasure list once is asked about by address as well,
with a Rails id or without: the import left it out, so it knows nothing of its old plan.

Not logged here: a team buyer sent to sign in because their address has an account,
one sent back because their individual checkout is still pending
(`error=checkout-pending`), and a signed-out one stopped because sign-up is off.

| `cause`                                                                                                    | What it means                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `missing-email`                                                                                            | The account has no usable address.                                                                                                                                                                                |
| `suppressed`                                                                                               | The address is on the erasure list, and it wasn't lifted or has no account here.                                                                                                                                  |
| `unverified`                                                                                               | They never confirmed the address. Signing in with an email link does; GitHub doesn't.                                                                                                                             |
| `address-changed`                                                                                          | The account's address isn't the session's any more.                                                                                                                                                               |
| `held-payment`                                                                                             | They have paid and their access isn't finished.                                                                                                                                                                   |
| `current-plan`, `library-access`                                                                           | They have a plan or access already.                                                                                                                                                                               |
| `old-site-plan`                                                                                            | The import ties a running old-site plan to the account.                                                                                                                                                           |
| `live_rails_subscription`                                                                                  | The account has no Rails id, and the identity index shows a running old-site plan under its address.                                                                                                              |
| `ambiguous_index`, `rails_id_already_linked`, `former_address`, `account_not_found`, `address_unsupported` | The account has no Rails id, and its address points to more than one person, someone else, or no account.                                                                                                         |
| `index_unavailable`                                                                                        | The account has no Rails id and the index can't be trusted now. See `alert=signup-index-unavailable`.                                                                                                             |
| `old-site-unread`                                                                                          | The old-site check failed. They are asked to try again. See also `old-plan-unreadable`.                                                                                                                           |
| `old-plan-missing`                                                                                         | The import names a plan or a customer for this account that Stripe doesn't have. Trying again won't help, so they are sent to Support. See `alert=old-plan-missing`.                                              |
| `stripe-history`                                                                                           | Stripe shows a plan under the address that isn't over. Or routing didn't clear a past old-site plan. Or the address has too many customers to read, so there may be no such plan.                                 |
| `unmatched-plan`                                                                                           | Every plan under the address is over, but one on their own customer here doesn't name them: it was someone else's, or it has no name on it. If it was theirs, we refused them by mistake. Support looks.          |
| `owes`                                                                                                     | Every plan under the address is over, but a Stripe customer still has an open, draft or uncollectible invoice or a balance. A deleted customer counts too, so there may be nothing to settle. Support looks.      |
| `disputed`                                                                                                 | Their plans here are over, but a payment on their customer was disputed once, or there are too many payments to check. Support decides.                                                                           |
| `charges-unread`                                                                                           | Their plans here are over, but Stripe didn't answer whether a payment was disputed. They are asked to try again. See `charges-unreadable`.                                                                        |
| `invoices-unread`                                                                                          | Every plan under the address is over, but Stripe didn't answer whether money is owed. They are asked to try again. See `invoices-unreadable`.                                                                     |
| `owner-unread`                                                                                             | We couldn't read whose plans are on their customer. They are asked to try again. See `plan-owner-unreadable`.                                                                                                     |
| `plans-unread`                                                                                             | Stripe didn't answer which plans a customer has, so we don't know if anything is running. They are asked to try again. See `plans-unreadable`.                                                                    |
| `customer-missing`                                                                                         | We asked for a customer that Stripe doesn't have. Trying again won't help, so they are sent to Support. See `alert=plan-customer-missing`.                                                                        |
| `team-earlier-plan`                                                                                        | A team checkout by someone whose plans are all over. We don't sell that online yet: Support sets the team up. This check reads no invoices, so look for unpaid ones first.                                        |
| `team-attempt-blocked`                                                                                     | A team checkout couldn't start: an earlier order of theirs isn't settled, they once signed up here signed out, the email link was used already, was replaced by a newer one or ran out, or the address can't buy. |
| `team-other-billing`                                                                                       | A team checkout by someone with a plan that isn't over, or a past plan on their own customer here that we can't tie to them. Or the address has too many customers to read.                                       |
| `team-owner`                                                                                               | They own a team already, or manage one. Or they belong to too many accounts to check.                                                                                                                             |
| `team-identity`                                                                                            | A signed-in team buyer whose address no longer leads to an account here.                                                                                                                                          |
| `team-earlier-checkout`                                                                                    | A team checkout by someone whose own individual checkout can't be settled first: it was paid, or it still could be.                                                                                               |
| `team-previous-session`                                                                                    | Their earlier team checkout couldn't be closed, most likely because it was just paid. Look for that payment before they pay again.                                                                                |
| `team-not-opened`                                                                                          | Stripe opened the page, but the order had changed meanwhile, or team sales had just been switched off. Check for a payment before they pay again.                                                                 |

An account made by a purchase here or a team invite has no Rails id, so the import
knows nothing about it. That's why it is also checked by address, with the reads
sign-up routing uses.

Each of `charges-unread`, `invoices-unread`, `owner-unread` and `plans-unread` comes with
a line of its own: `charges-unreadable`, `invoices-unreadable`, `plan-owner-unreadable` or
`plans-unreadable`. Delivery logs all but `plan-owner-unreadable` too, a signed-out
checkout `invoices-unreadable` and `plans-unreadable`, a team checkout `plans-unreadable`,
and `signup:close-refunded` all four:

- **`alert=`**: Stripe refused the key in `SUBSCRIPTION_STRIPE_READ_KEY`. Trying again
  doesn't help the buyer. Give the key read access to charges, to invoices, or to
  customers and subscriptions, or replace it if `type` is `StripeAuthenticationError`.
  Until then these can't buy:
  - `charges-unreadable`: anyone whose plan here has ended;
  - `invoices-unreadable`: anyone with an ended plan, here or on the old site;
  - `plan-owner-unreadable`: anyone signed in who has a customer saved here, even
    someone who only opened a checkout once and never paid;
  - `plans-unreadable`: anyone with a customer at Stripe, saved here or under their
    address.
- **`warning=`**: Stripe didn't answer, or for `plan-owner-unreadable` maybe our
  database. Nothing to do for one line: the buyer can try again.

**`alert=plan-customer-missing`** is different: Stripe answered that it has no such
customer. `read` says what we were asking for. A signed-in individual checkout sends the
buyer to Support as `customer-missing`; team and signed-out checkouts stop with an error.
Trying again doesn't help the buyer.

1. **Look at once whether somebody has paid.** Delivery can log this line too, and it
   doesn't say which one did. Look for a failed or retrying
   `stripe-subscription-checkout-session-completed` run at that time. Don't wait for the
   buyer to write. If the retries run out, `paid-checkout-without-access` follows with
   `retries-exhausted`, about 4 to 10 minutes after the first try.
2. **If several buyers hit it, check the key first.** `SUBSCRIPTION_STRIPE_READ_KEY` has to
   be for the right Stripe account and in live mode. With any other key, Stripe has none
   of our customers.
3. **If it's one buyer,** the id on our customer row can be from another Stripe account or
   from test mode, for example. The line doesn't name it: find the row by the buyer's
   account and bring it to Piston.

### When we can't tell if a buyer has paid

A sign-up, a sign-in link and a signed-in checkout stop if an earlier order's
payment can't be read. The buyer sees the usual error, or gets no email, and we
never say that we have their payment. `reference` is the order's session, as on
the other alerts.

- **`warning=earlier-payment-unreadable`**: Stripe or the database didn't answer.
  `source` says which one, with the error's name, type and code. Nothing to do for
  one line: the buyer can try again. If they keep coming, fix the cause.
- **`alert=earlier-payment-unreadable`**: our own Stripe setup is wrong, so every
  buyer with an open order is refused until it's fixed. `type` says why: the key
  is bad (`StripeAuthenticationError`), it lacks a permission
  (`StripePermissionError`), or payments aren't set up (`not-configured`).
- **`alert=earlier-payment-no-session`**: an order is open with no session on
  record, which shouldn't happen. That buyer is stuck too. Send Piston the time
  and the `state`: the order is the one in that state with no session.
- **`alert=earlier-payment-missing`**: Stripe has no such session, or it's in the
  other mode. Trying again never helps, so **this buyer is stuck until a person
  acts**. Check that the Stripe key is for the right account and mode. If it is,
  send Piston the `reference`.
- **`alert=earlier-payment-unpaid`**: the checkout is complete and Stripe doesn't
  show a payment. Membership checkouts only take cards, so this shouldn't happen.
  Read the session in Stripe and wait for its payment to settle. If the line says
  `"status":null`, Stripe gave no status, so go by what the session says there,
  whatever `payment` is.
  - If it's paid by now, the delivery finishes the order as usual.
  - If the payment has failed for good, cancel the subscription, check that every
    invoice on it is `void`, then send Piston the `reference` to release the order.
    Don't tell the buyer they can buy again until Piston says it's released.
    [Close a refunded order](../../../../docs/runbooks/close-refunded-order.md)
    refuses this one, because nothing was paid or refunded.

### Paid team delivery and production team writes

Production team mutations, seat assignments/removals, team access confirmation,
team fulfillment, and payment recovery are gated behind an explicit,
default-off opt-in: `EGGHEAD_TEAM_WRITES_ENABLED=1` on `egghead-web`
production. It requires `EGGHEAD_SUBSCRIPTION_WRITER_ENABLED=1` and the full
constrained membership writer prerequisites (`subscriptionWriterOptions()`). Beta
and preview environments remain blocked even when `EGGHEAD_TEAM_WRITES_ENABLED=1`
is set.

`EGGHEAD_TEAM_WRITES_ENABLED` is intentionally separate from the new-sales
switch (`EGGHEAD_TEAM_CHECKOUT_ENABLED=1`):

- **Default off:** with `EGGHEAD_TEAM_WRITES_ENABLED` unset (or any value other
  than `"1"`), production team writes fail closed with
  `FixedMessageError("Team changes are closed")`, `teamWritesAllowed()` returns
  `false`, and `teamEntryReady()` (`apps/web/src/subscriptions/team-review.ts`)
  returns `false`.
- **Pause new team sales first (normal rollback order):** to pause new team
  sales, unset `EGGHEAD_TEAM_CHECKOUT_ENABLED` (or set
  `EGGHEAD_TEAM_CHECKOUT_ENABLED=0`) on `egghead-web` first, then builder.
  `teamEntryReady()` becomes `false` and new team checkouts are refused. **Keep
  `EGGHEAD_TEAM_WRITES_ENABLED=1` alive** throughout the pause so active teams
  can still manage their rosters, in-flight paid team deliveries finish, and
  audited manual recoveries (`advancePaymentAttempt` writing
  `egghead_PaymentResolution`) remain available. Only unset
  `EGGHEAD_TEAM_WRITES_ENABLED` if an incident specifically requires closing
  all production team mutations.
- **If `EGGHEAD_TEAM_WRITES_ENABLED` is unset while a paid team order is in
  flight:**
  - `assertTeamWritesAllowed()` (`apps/web/src/subscriptions/write-policy.ts`)
    stops fulfillment at the start of `fulfillTeamCheckout()`
    (`apps/web/src/subscriptions/team-checkout-store.ts`) with
    `FixedMessageError("Team changes are closed")` before any database
    transaction or attempt mutation runs. The `egghead_NativeSignupIntent` row
    stays in `pay_open` or `paid_pending` (never mutated into a broken or
    terminal state).
  - Because `FixedMessageError` is not a `SubscriptionDataError`,
    `handleCheckoutSessionCompleted()`
    (`apps/web/src/inngest/stripe-subscription.ts`) rethrows it and Inngest
    retries until retries exhaust.
  - On exhaustion, `alertOnCheckoutRetriesExhausted` calls
    `alertOnRetriesExhausted` (`apps/web/src/inngest/subscription-billing.ts`),
    emitting `[egghead-subscriptions] alert=retries-exhausted` for
    `egghead-web-stripe-subscription-checkout-session-completed` (event
    `egghead-web/stripe/checkout-session-completed`) with fixed message
    `"Team changes are closed"` (preserved across Inngest serialization via
    `KNOWN_FIXED_ERROR_MESSAGES` / `safeFixedErrorMessage` in
    `apps/web/src/subscriptions/alerts.ts`), and writes one `access-alarm`
    receipt in `MerchantEvents` plus `alert=paid-checkout-without-access`
    (`reason="retries-exhausted"`) if no announcement receipt or seat exists.
  - **No seats are lost and no buyer is double-charged:** existing teams keep
    their current seats untouched, the buyer's attempt lock stays intact while
    `teamEntryReady()` is `false`, and the return page shows the Support
    reference and reminds the buyer not to pay again.
- **Post-incident recovery once `EGGHEAD_TEAM_WRITES_ENABLED=1` is restored:**
  keep new team sales paused (`EGGHEAD_TEAM_CHECKOUT_ENABLED` unset/off;
  `teamEntryReady()` stays `false` while `teamWritesAllowed()` is `true`).
  Support / Yolk independently verifies the paid Stripe Checkout session,
  customer ownership, and current access via the 12-character reference
  (`checkout-holds` / Stripe readback). Once confirmed, the billing operator
  (**Lockjaw**) restores `EGGHEAD_TEAM_WRITES_ENABLED=1` on `egghead-web`
  production and runs the matching recovery path:
  - **Paid order in `pay_open` or `paid_pending`, failed on
    `"Team changes are closed"`:** Lockjaw replays the failed Inngest
    `egghead-web-stripe-subscription-checkout-session-completed`
    (`checkout.session.completed`) run. `fulfillTeamCheckout()` completes under
    the preserved buyer lock, reconciles the subscription, grants the owner
    seat, and sends the announcement/welcome idempotently.
  - **Parked paid order (`pay_parked`, which a held delivery never sets) or lost
    create (`pay_opening`, counted by `native-signup.team-create.stuck`):** Lockjaw executes the audited manual resolution via
    `advancePaymentAttempt(db, attempt, { kind: "review", proof }, now)`
    (`apps/web/src/subscriptions/team-attempt-store.ts`, validated by
    `reviewedPaymentState()` in `apps/web/src/subscriptions/team-attempt.ts`),
    appending an `egghead_PaymentResolution` audit row in the same transaction:
    use `outcome: "resume_fulfillment"` to move a verified `pay_parked` attempt
    back to `paid_pending` and then replay
    `egghead-web-stripe-subscription-checkout-session-completed` so
    `fulfillTeamCheckout()` delivers the seat; use `outcome: "no_session_created"`
    (only once Stripe's complete session list shows no session for that exact
    attempt, taken 5 minutes or more after the pinned session expiry, or 23
    hours after the attempt began if none was pinned; see "A lost create" under
    the manual resolution steps) to transition the attempt to `pay_expired` and clear any
    signed-in organization reservation mirror. For a refunded order, never write
    `refunded_and_cancelled` yourself:
    [the script](../../../../docs/runbooks/close-refunded-order.md) checks Stripe and does it.

Run `pnpm subscription:team-proof:mysql-test` with `TZ=UTC` and
`SUBSCRIPTION_MYSQL_URL` set to an empty loopback MySQL 8.0.37 database
ending in `_test`. This runs the signup fulfillment suite to prepare the
schema and catalog, then exercises signed Builder requests, Stripe SDK
calls over a fake HTTP transport, signed webhook delivery, the checkout
worker, roster readback, and the constrained-writer allowlist proof across
team roster mutations and payment recovery. Passing it does not authorize
changing production flags.

The signed delivery consumer expects both session
and subscription metadata to carry `egghead_team=team-volume-v1`,
`bulk=true`, decimal `quantity`, `orderKey`, `stripePriceId` and the existing
membership, offer and actor stamps. Guests use the intent UUID for the
checkout ID and client reference. Signed-in buyers use the reservation UUID
and their user ID respectively. No discount fields are accepted.

The worker verifies the original session line and paid invoice against
the locked order and recorded session. It stores the quote and a digest of
the original references in `Subscription.fields.teamCheckout`. After intent
retention, replay still requires that receipt and the same merchant rows.
Only fresh billing can grant access or change capacity. Before announcing,
the worker checks the owner seat and compares the roster with every grant.
An ambiguous payment stays on hold. Never ask the buyer to pay again.

### Retention

The `native-signup-retention` Inngest function runs it daily on egghead-web,
whatever the traffic and whether or not native signup is on. It works in
batches of 100 until none are left:

- an unpaid intent loses its address at link or session expiry;
- it is deleted 7 days after that, whether `started`, `opening` or
  `session_open`;
- an intent the release step below finds paid but undelivered has its expiry
  moved to 30 days after its session's, because fulfilment needs the row. It is
  deleted 7 days after that, 37 days after its session expired;
- an intent whose address is erasure-suppressed is deleted at once;
- a parked intent keeps its address for 30 days after parking, so Support can
  find the case, then follows the same two rules;
- a fulfilled intent (its address already cleared) is deleted 7 days after its
  link expiry, well past Stripe's three-day redelivery window.

It also deletes the markers that limit how many emails an address gets, and those
that keep a request the browser sent twice from sending two
(`coursebuilder/send-window.ts`), a day after they expire. They hold a hash of the
address, and anyone can type any address into the form. This step runs last and logs a
`send-marker-sweep` receipt. `alert=send-marker-sweep.incomplete` means it stopped with
rows left; they go the next day. If it comes every day, look for expired rows that start
like a marker but don't have 64 lowercase hex characters after the colon: they are never
deleted, and 100 of them stop the sweep for that kind.

A new start at the address of a fulfilled intent begins a new intent. It keeps
no link to the old account, so erasing that account later leaves the new
guest's checkout alone.

The same run then reads Stripe for each `session_open` or `opening` intent more
than five minutes past its session expiry. An `opening` one never recorded a
session, so the run looks for it the way a returning click does. If the session
expired, or none was made, the intent goes back to `started`, so an abandoned
checkout can stay in either state for up to a day. This is a read because the
live endpoint does not subscribe to `checkout.session.expired`. A full-price
attempt left in `opening` from before reserved expiries has no expiry here, so
this run never sees it. Everything else is only counted. These alerts carry
counts alone:

- `native-signup.sessions.paid-undelivered`: Stripe says paid, and no delivery
  arrived. A buyer paid and has no access. List every session of the intent, as
  below, and resend the delivery of each paid one: the count covers one session
  per intent. That works until the row is deleted, 37 days after the
  session expired, even if the address here is already cleared: delivery reads
  it from Stripe. After that a delivery is held for buyer review. The alert
  repeats daily until the delivery lands or the row goes, even if the payment
  was refunded. Until then a new signup at that address is told it is already
  paid. See "A buyer stuck at already paid" below.
- `native-signup.sessions.mismatch`: a session is still open past the expiry we
  recorded (`open`), or the recorded id is another session or the other Stripe
  mode (`mismatched`).
- `native-signup.sessions.missing`: Stripe has no such session.
- `native-signup.sessions.unread`: Stripe could not be read.
- `native-signup.sessions.unchecked`: an `opening` intent already lost the
  address the lookup needs, so it may be paid and is not held. Search Stripe
  customers by the intent's `signup_intent_id` metadata within the week.
- `native-signup.sessions.release-failed`: a database write failed.
- `native-signup.sessions.capped`: the run stopped at 500 rows.
- `native-signup.sessions.no-stripe`: writes are on but Stripe is not
  configured, so nothing was read.

The next run looks at each unsettled row again, so it alerts daily until
retention deletes it: a week after the intent expires, or 37 days after the
session did for a paid one. Each run reads rows in the order retention would
delete them, so paid rows already held come last and never hide others. A capped
run that released rows is a backlog the next one continues. One that released
none has 500 rows it can't settle, and newer ones behind them could be deleted
unseen, unless its `paid` count shows most are held. Fix the rest within the week.
Each run logs every count, and `capped`, in a `native-signup-session-release`
receipt.

The release step runs only after the retention sweep succeeds. If the sweep
exhausts its retries, that day's release is skipped too, under the sweep's own
`native-signup-retention-retries-exhausted` alert. A failed release never undoes
a sweep.

Then the run counts team creates, guest or signed-in, still `pay_opening` 5
minutes after their pinned session expiry, 23 hours after the attempt began,
or with no start time. By then no create can make a session, every click
answers `checkout-pending`, and nothing moves the attempt on. The manual
resolution accepts a row from the same point, by the same rule. `native-signup.team-create.stuck` carries only the `guest` and
`signedIn` counts. Retention keeps these rows, so it alerts daily until each
one is resolved. Find them as `pay_opening` rows on `NativeSignupIntent` whose
`sessionExpiresAt` is more than 5 minutes past, or whose `attemptStartedAt` is
more than 23 hours old or null; a row with a `userId` is a signed-in buyer's.
A row with no start time can't be resolved that way: pass it to the
engineers. Resolve each through the audited manual resolution under
"Paid team delivery and production team writes" (a lost create). The count is
a read only, and runs only after the release step succeeds.

Last, the run reads Stripe for team checkouts, guest or signed-in, still
`pay_open` though their session expired between 5 minutes and 7 days ago:
newest first, at most 100 a run. Nothing else reads these rows, and nothing
here writes. Each read has an 8-second limit and no retry, ten run at once,
and a read that fails never stops the rest. No new ten start once 40 seconds
of the step have gone, so it ends well inside the route's 300 seconds; their
rows count as unread. These alerts carry counts alone:

- `native-signup.team-sessions.paid-undelivered`: Stripe says the team
  session is `complete`, and no delivery moved the row on. A buyer paid for a
  team and has no seats. Find the `pay_open` rows whose `sessionExpiresAt` is
  in that window, read each session, and for a `complete` one replay its
  delivery as under "Paid team delivery and production team writes". It
  repeats daily until the delivery lands, for up to a week after the session
  expired, while the row stays among the newest 100 (see `capped`). Act on the
  first one: a later run may not read the row again.
- `native-signup.team-sessions.mismatch`: a session still open past its
  expiry (`open`), one Stripe doesn't have (`missing`), or another session or
  the other Stripe mode (`mismatched`). Pass it to the engineers.
- `native-signup.team-sessions.unread`: a read failed or took more than 8
  seconds, or its page never started (`notStarted`) because the step ran out
  of time. Those rows are read again the next day, so it is not a sign that
  they are fine.
- `native-signup.team-sessions.capped`: more than 100 rows fell in the week,
  and the oldest were not read. Each day they slip further back, and after
  the week no run reads them. Read the rest of the week by hand: every
  `pay_open` row whose `sessionExpiresAt` is in the window, past the newest
  100, each session read in Stripe, and a `complete` one handled as above.
- `native-signup.team-sessions.no-stripe`: writes are on but Stripe is not
  configured, so nothing was read.

Each run logs every count, `notStarted` and `capped` in a
`native-signup-team-session-check` receipt. The check runs only after the
steps before it succeed, and a failure in it never undoes them.

Starts and fulfilments never run it: a range sweep inside a buyer's
transaction deadlocks with a fulfilment moving its own row. The cost is lag:
an address or row can outlive its retention point by up to a day, until the
next run. That is accepted (Piston, Sol r1): a deadlock on the paid fulfilment
path is worse than a day of retention lag. An erasure pass still removes a
subject's rows at once.

It skips, touching nothing, where membership writes are blocked or the intent
table is absent. Watch for `native-signup.retention.incomplete` (a run stopped
at 1,000 batches with work left; the run fails so Inngest retries it) and
`native-signup-retention-retries-exhausted` (the run failed three times; rerun
it from the Inngest dashboard once the cause is fixed). Each completed run logs
a `native-signup-retention` receipt with its batch count.

#### A buyer stuck at already paid

The buyer paid, no delivery arrived, and each click says they already paid.

##### Find every session of an intent

Finding one payment proves nothing about the others. Each attempt can have its
own Stripe customer, so one intent's sessions can sit under several.

1. List every Stripe customer with the buyer's exact address. Use the customer
   list, not Stripe's search, which can lag.
2. List every Checkout Session of each of those customers.
3. Keep each session whose `metadata.signup_intent_id` is the intent's id.

Follow every page to the end. This is the walk `findSignupSession` does.

##### What to do

1. **A payment stands.** Resend the `checkout.session.completed` delivery of every
   paid session that is not refunded. The first gives access, or a
   `signup-park-*` hold says why not. Any other parks as `signup-park-overlap`:
   cancel and refund it. How: "Resend a delivery" below.
2. **The delivery parked.** The intent is then `parked`, not open, so clicks stop
   saying this. Follow its hold code in
   [What a held signup raises](#what-a-held-signup-raises).
3. **It was refunded.** Free the address, as below. Left alone, an individual's
   frees itself 37 days after the session expired, and a team's never does.

##### Resend a delivery

Lockjaw does this, with a write-capable key from custody, because it is a live
Stripe action. Piston or Yolk names the session. Work on one session at a time.

**Find the event.** List Stripe events of type `checkout.session.completed`
created around the session's completion time, and keep the one whose
`data.object.id` is the session. Stripe returns only events from the last 30
days.

**See what our endpoint said.** In Workbench, select the live membership
endpoint (`/api/stripe/subscriptions`, above), then **Event deliveries**. Each
event shows `Delivered`, `Pending` or `Failed`, and each attempt shows the HTTP
status we returned:

- **200 with a `receipt=checkout-delivered` line** for the session's support
  reference: the delivery reached Inngest. Go to "It reached Inngest" below.
- **200 with no such line:** the endpoint read the session as not ours (not a
  subscription, or without our checkout metadata) and dropped it. A resend gets
  the same answer. Bring it to Piston.
- **503:** the membership writer is off, its configuration is missing, or
  handing the event to Inngest failed. Stripe keeps retrying. Fix the cause
  first; until then a resend gets 503 too.
- **400:** the signature, the mode (live or test) or the body didn't check out,
  which usually means the wrong endpoint or signing secret. Fix that first.

**It never reached Inngest: resend it from Stripe.** Stripe's limits, from
[its webhook docs](https://docs.stripe.com/webhooks#manual-retries):

> In the Stripe Dashboard, click **Resend** when looking at a specific event.
> This works for up to 15 days after the event creation.
>
> With the Stripe CLI, run the
> `stripe events resend <event_id> --webhook-endpoint=<endpoint_id>` command.
> This works for up to 30 days after the event creation.

Use the CLI: it covers the longer window, and its command and output are the
receipt. Keep the Dashboard button as the fallback. For a live event, add
`--live`, and name the live membership endpoint by its id, read from Workbench
at the time, never from this doc or another endpoint. Stripe also says a manual
resend "doesn't cancel Stripe's automatic retry behavior, even if it results in
a `2xx` status code", so the same event can arrive again. That is safe (below).

**It reached Inngest and the run failed: rerun the run.** For 24 hours a resend
does nothing. The webhook sends the event to Inngest under the Stripe event's
id, and
[Inngest ignores](https://www.inngest.com/docs/guides/handling-idempotency) a
repeated id for 24 hours: the duplicate "will be visible in your event history,
but it will _not_ trigger any functions". The checkout function
(`stripe-subscription-checkout-session-completed`) also allows one run per
session in that window. So within that day the resend answers 200 and logs
`checkout-delivered`, and nothing runs. Fix what failed the run, then rerun it
from the Inngest dashboard. Nobody has yet tested whether a rerun gets past the
per-session limit, so if no new run starts, wait until 24 hours after the first
delivery and resend from Stripe. After 24 hours a resend starts a new run.

**How to tell it worked.** Within minutes the buyer has access, or a
`paid-checkout-without-access` alert names a hold code: a `signup-park-*` park
also marks the intent `parked`. A resend that answers 200 and changes neither did
nothing: check the 24-hour case above.

**Resending twice is safe, and so is resending one that already landed.**
Fulfilment knows the session that fulfilled an intent:

- a redelivery of it returns the same rows, with no new park, alarm or receipt;
- duplicate deliveries, one after another or at the same time, write the rows
  once;
- a redelivered park keeps the first park's 30-day expiry;
- the welcome is announced once per session.

So if the first delivery did arrive, a resend changes nothing: the buyer keeps
access, or the hold stays as it was. Within 24 hours of the first, it
doesn't run at all.

**When Stripe can no longer resend it.** After 30 days neither the Dashboard nor
the CLI can resend the event, and the event list no longer returns it. If the
event reached Inngest, its run may still be there to rerun. Otherwise nothing
here replays a session: bring it to Piston. Don't write rows by hand, and don't
create a new Checkout Session for the buyer. An individual's intent is deleted
37 days after the session expired, and a delivery after that is held for buyer
review.

##### Free a refunded buyer's address

Run [Close a refunded order](../../../../docs/runbooks/close-refunded-order.md). It takes
one order at a time, in any held state: `parked`, `opening`, `session_open`,
`paid_pending`, `pay_parked` or a paid `pay_open`. If a payment stands, use step 1
instead.

It reads our record, then Stripe, and closes the order only if all of this is true:

- **Every session of the order** is `expired`, or `complete` and paid. A double
  payment has two `complete` sessions, and both must pass.
- **At least one of those sessions led to a payment,** by the invoice or subscription
  id Stripe has on it. Another purchase's refund never counts. An `expired` session
  can have one, because its invoice can be paid after it expires.
- **Every subscription of every customer this buyer has** is
  `incomplete_expired` or `canceled`. Sessions are not enough: one can be `expired`
  while its invoice can still be paid, and a customer can have a subscription or
  invoice that no session points to.
- **Every invoice of those customers,** not only the latest, is `void` or `paid`.
  `draft`, `open` and `uncollectible` all fail: Stripe still lets an uncollectible
  invoice be paid.
- **Every `paid` invoice from this order is refunded in full.** Its `succeeded`
  refunds add up to the amount paid. `pending` and `requires_action` ones don't
  count yet, because they can still fail. Every invoice paid since our record was made
  counts as this order's, whatever checkout or older plan it is for. One paid before
  that, for something else, doesn't need a refund, and the approver sees each of those.
- **None of the buyer's sessions is still open,** for this order or any other.
- **No other session of the buyer's shows a payment that we can't match to an
  invoice,** unless it expired before our record was made. This relies on checkout
  taking cards only, where the money is taken before the session expires. If we ever
  add a payment method that settles later, look at this check again first.
- **The time the session was due to expire is more than five minutes ago,** even for a
  `complete` one, so no other can appear.

It finds the buyer's customers by their address, by the address each session recorded,
by this order's stamps and by the customers we saved, because an address can be changed
in Stripe after a payment.

You check that no `checkout.session.completed` delivery for any of its sessions is
still retrying in Stripe. A second person, Piston or Yolk, approves the exact plan.

This is safe because none of the order's sessions, and none of the buyer's
subscriptions or invoices, can be paid any more, and a new session needs a new
`attempt`. A delivery that arrives first changes `state`, so the close refuses. One
that arrives after gives no access and doesn't lock the address again.

Never edit or delete the row by hand, and never set it back to `started`: the next
lookup can find the old payment again.

**Tell the buyer** once it reports `closed`. Send the link to buy only if the
`buyAgain` printed with that says they can, never from a dry run.

### Proof

Run `pnpm signup:index:test`, `pnpm signup:mysql-test` and
`pnpm signup:fulfillment:mysql-test`, plus the canary auth suite
(`vitest --config vitest.auth.config.ts`).

## Discounted individual checkout

This option starts off. It covers the signed-in individual pilot and native
Individual Pro signup. Guest discounts also require `EGGHEAD_NATIVE_SIGNUP_ENABLED=1`
on both web and Builder. Keep the existing sales, writer, webhook, adapter and
identity checks in place. Team prices stay separate.

Web saves the selected offer, interval, total and a digest of the exact terms
in the existing signup intent. The email link carries a one-use token, the plan
and the public coupon or PPP selection. The stored quote determines the guest
offer. The review page and payment button check the current catalog
and Vercel country again. If the offer changed or expired, the buyer must
review pricing and confirm their email again. Reconfirming a different offer
closes the earlier unpaid session before opening another. If payment wins
the race, the original order still fulfils.

Before sending any signup create, web reserves the Stripe expiry on the
attempt. Builder sends that expiry and stamps the attempt number on the
session. If the response is lost and the offer changes, web checks the
intent’s guest customers for that attempt and retrieves its current status.
An unsent attempt can be replaced immediately. If a create may still be in
flight and Stripe has no visible session, a retry waits until the session
appears or Stripe would refuse the create, six minutes after it was sent.

Builder reads the guest customer from Stripe before creating Checkout, even
when Stripe replays an earlier customer creation. A positive balance sends
the buyer to support before payment. Zero and credit balances can proceed.

Delivery verifies the original paid invoice against the accepted offer even
after sales close. A Stripe credit can cover part or all of that invoice.
A positive starting or ending balance raises `alert=signup-debit-balance`.
Check the invoice and the paid-access hold before retrying delivery.

Set `EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED=1` on both web and builder to start
discounted orders. Web reads the coupon tables and includes the accepted offer
in its signed payment request. Builder checks the plan, country, expiry, price,
offer key and Stripe coupon without opening a database connection. Deploy both
apps before enabling discounts. A version mismatch refuses a new discounted
checkout and leaves paid orders on their existing fulfillment path.

An offer is two active (`status = 1`) rows:

- `egghead_MerchantCoupon` holds the Stripe coupon ID in `identifier`, and
  either `percentageDiscount` (0.20 is 20%) or `amountDiscount` in cents.
- `egghead_Coupon` points at it with `merchantCouponId` and has
  `restrictedToProductId = 'egghead-pro'`. `code` is the public code,
  `default = 1` makes it the automatic sale, and a merchant coupon with
  `type = 'ppp'` makes it regional. `expires` closes new sessions.

`egghead_Coupon.fields` holds what the columns can't. For example, $9.99 off
only the first monthly payment uses `amountDiscount = 999` and these fields:

```json
{ "plans": ["monthly"], "duration": { "kind": "once" } }
```

- `plans` lists `monthly`, `quarterly` or `annual`, and defaults to all three.
  Percentages are whole numbers from 1 to 99. Leave at least $0.50 to charge on
  the first invoice so Stripe can collect the USD card payment.
- `/pricing?checkout=individual&coupon=SAVE` selects the code
  `SAVE`, matching case.
  `&ppp=1` selects `ppp` at the CourseBuilder rate for the Vercel country.
  Map each supported percentage to its own forever coupon. The pricing page
  offers that price in those countries, for one seat. A `forever` sale at the
  same price or lower replaces the offer. A `once` or `repeating` sale doesn't:
  the page shows the sale with the regional price as a box to tick, because the
  sale renews at the regular price. The regional price is never offered beside a
  coupon. With neither parameter, `sale` applies automatically when configured
  for the plan.
  Explicit choices replace the sale. Unknown or conflicting choices stop checkout.
  After an error, on the way through sign-in and behind an emailed link, the address
  keeps the choice (`keptDiscount`). It does so only while the choice holds for that
  plan. Once it doesn't, the buyer sees the usual price. If the coupon tables can't be
  read, the choice stays and pricing sells nothing until it can check it.
  The address behind Stripe's back arrow has the choice too. Builder takes it from the
  order's discount, and pricing checks it when the buyer comes back.
- Duration is `once`, `forever` or `{"kind":"repeating","months":3}`,
  defaults to `once`, and must match the Stripe coupon. Regional needs `forever`.
- Two active offers for the same code or sale on one plan stop checkout.
- A coupon with an `eligibilityCondition` or a `maxUses` limit is ignored and
  logged as `Pro coupon ignored`. Checkout can't enforce either. Limit
  redemptions on the Stripe coupon instead.
  Keep the coupon valid for accepted orders. Use only coupons approved for
  direct redemption on Pro. Promotion-code restrictions are not evaluated.
- Before enabling, verify the web database user can `SELECT` from the two coupon
  tables, the builder can read the mapped Stripe coupons and the web
  membership reader can retrieve the original invoice with expanded discounts.
  Rehearse each offer with test-mode Stripe, verify a paid lesson, and update
  the external checkout monitor and main site routing for discounts.
- Payment receipts have a [separate rollout](receipt/README.md). If enabled,
  verify the Pro product or prices are in the receipt catalogue and
  `egghead-subscription-payment-receipt` receives `invoice.payment_succeeded`.
  Check the receipt shows the amount paid after the discount and a replay
  sends no second email. The receipt job uses the renewal database user for the
  claim table. The membership writer needs no new grants.
- To pause, turn off the discount switch in both apps. Leave fulfillment
  running. The original terms travel on the session and subscription.
  Fulfillment checks regional pricing against those accepted terms even
  if the country rate changes. A mismatch with the paid invoice raises
  the existing paid-access alarm.

Run `pnpm discounts:test` for offline catalog and invoice examples.

### Manual payment recovery

Apply the reviewed 0003 payment resolution migration before using the staff
operation. A retry cannot clear an unresolved attempt. Manual recovery requires
`EGGHEAD_TEAM_WRITES_ENABLED=1` and continues to work while new team sales are
paused (`EGGHEAD_TEAM_CHECKOUT_ENABLED` unset/off). After Support / Yolk
verifies the Stripe session and ownership, Lockjaw supplies opaque staff and
case codes with the review evidence in `advancePaymentAttempt`.

- **A lost create:** reconcile a known Stripe session by readback. Only attest
  `no_session_created` once Stripe's complete session list shows no session
  for this exact attempt and no request is outstanding, and set `verifiedAt` to
  when you took that list. It must be 5 minutes or more after the row's
  pinned `sessionExpiresAt`, or 23 hours after `attemptStartedAt` if none is
  pinned; the resolution refuses anything earlier. Complete means every
  Checkout Session created since 10 minutes before `attemptStartedAt`, read
  through the last page: Stripe stores `created` in whole seconds, and the
  clocks can differ. The match below drops the extra sessions. A match has `egghead_checkout_id` equal to the attempt's pin id (a
  guest's: its intent id) and the attempt's `orderKey`. Stripe can't search
  sessions by metadata, so read the list, never a search. Uncertainty keeps
  the lock.
- For a parked session, use `resume_fulfillment` to retry the original paid
  order under the same lock. After a refund, release it for a new purchase with
  [Close a refunded order](../../../../docs/runbooks/close-refunded-order.md), which
  writes `refunded_and_cancelled`.

The audit insert, state change and signed-in reservation update commit together.

### Team seat changes on local Docker with Stripe test mode

The action on `/team` is off by default. Use an isolated local database, a
valid Stripe test key and the local Inngest consumer. Set
`EGGHEAD_LOCAL_MEMBERSHIP=true` and `EGGHEAD_SUBSCRIPTION_PRODUCT_ID=egghead-pro`.
Forward Stripe test events to `/api/stripe/subscriptions` on the local web
origin and set `STRIPE_WEBHOOK_SECRET` to the listener’s signing secret.
The generic CourseBuilder listener publishes a different event name.
Keep the checkout and delivery switches independent. This feature
does not enable team sales. Production, beta and preview cannot open this
portal. A live rollout would need separate authorization, writer and builder
review, and a live configuration. No live configuration is provisioned here.

Use an activated, signed-in native team purchase in test mode. Its original
receipt must match the server stamp and the single licensed Pro volume price,
including every tier. The owner may be seatless. Guest purchases, adopted
teams, promoted individual memberships, shared customer histories (even ended
plans), scheduled changes, manual invoices and Connect subscriptions are
excluded. Stripe requires payment method updates to be enabled for
subscription updates. That permission affects the customer, so the deep link
alone is insufficient isolation. See [Stripe portal limitations](https://docs.stripe.com/customer-management)
and [deep links](https://docs.stripe.com/customer-management/portal-deep-links).

#### Provision and activate one test price

Use the Stripe CLI authenticated to the same sandbox as web. Set
`TEAM_PRICE` to the test price pinned in the original team order and
`NEXT_PUBLIC_APP_URL` to the local web origin. The following creates a
separate configuration with immediate prorated invoicing and a quantity range
of 2 through 100. Run once per configuration. Keep Stripe's default and all
profile, guest and imported configurations unchanged.

```bash
set -eu
case "$NEXT_PUBLIC_APP_URL" in
  http://localhost:*|http://127.0.0.1:*) ;;
  *) exit 1 ;;
esac
back="${NEXT_PUBLIC_APP_URL%/}/team?billing=return"
product=$(stripe prices retrieve "$TEAM_PRICE" | jq -er '
  select(.livemode == false and .active and .billing_scheme == "tiered"
    and .tiers_mode == "volume" and .recurring.usage_type == "licensed")
  | .product')
profile=$(stripe post /v1/billing_portal/configurations --stripe-version 2024-06-20 \
  -d "default_return_url=$back" \
  -d 'metadata[egghead_portal]=team-quantity-v1' \
  -d 'business_profile[headline]=Manage team seats' \
  -d 'features[payment_method_update][enabled]=true' \
  -d 'features[subscription_update][enabled]=true' \
  -d 'features[subscription_update][default_allowed_updates][]=quantity' \
  -d 'features[subscription_update][proration_behavior]=always_invoice' \
  -d "features[subscription_update][products][0][product]=$product" \
  -d "features[subscription_update][products][0][prices][]=$TEAM_PRICE" \
  -d 'features[subscription_update][products][0][adjustable_quantity][enabled]=true' \
  -d 'features[subscription_update][products][0][adjustable_quantity][minimum]=2' \
  -d 'features[subscription_update][products][0][adjustable_quantity][maximum]=100' |
  jq -er 'select(.active and .livemode == false and .is_default == false) | .id')
export EGGHEAD_TEAM_PORTAL_CONFIGURATION="$profile"
```

Restart local web with that variable. The server reads back the expanded
configuration before showing the action and again before opening Stripe. A
different price, origin, feature, limit or account fails closed. Only the
configured price is offered. The session targets the owned subscription and
returns to `/team?billing=return`. The query carries no billing facts.

#### Verify and roll back

With eight assigned, reduce to five. Check that the return reads Stripe,
pauses invites, preserves paid-through access and requires confirmation.
Repeat without returning. The subscription update consumer independently
reads Stripe and saves the same state. Watch `team-over-capacity` and
`team-over-capacity-cleared`. Confirming rechecks billing and compares the
roster and capacity under lock. An increase to fit the roster clears review
automatically. Six assigned with eight paid needs no review. Older advance
selections have no effect and are discarded on the next applied billing read.

To stop new sessions, unset `EGGHEAD_TEAM_PORTAL_CONFIGURATION`, restart web,
and deactivate only the dedicated test configuration in the Stripe sandbox.
Keep webhook delivery, the worker and roster confirmation running for changes
already made. Do not roll back to code that executes old advance selections.

#### Seven-day seat review (local Stripe test mode)

Apply [the team seat history migration](./migrations/0001-team-seat-history.sql)
to the isolated local Docker database before setting
`EGGHEAD_TEAM_GRACE_ENABLED=1` on web. Restart web and confirm Inngest has
registered `team-seat-grace`. Use disposable test data only. The erasure
inventory blocks a database containing this table until both the member and
removing owner have an erasure policy. This opt-in covers activated, signed test teams
only. Production, imported teams, guest orders and individual subscriptions
stay outside this worker. The existing read-only capacity alert is independent.

The first paid over-capacity write starts a seven-day window. The worker
also picks up an existing over-capacity team by verifying it with Stripe.
Further cuts and renewals preserve the deadline. Fitting the roster, by
confirmation or a seat increase, clears it. No window extends paid access.
The cutoff is 11:59 PM Pacific on the date seven calendar days after the
first over-capacity observation, using `America/Los_Angeles` for daylight saving.
Inngest checks every five minutes and at minute 59 for the cutoff. On days 0, 3 and 6 it
prepares an owner reminder, skipping superseded reminders after downtime.
Local delivery is suppressed unless both `EGGHEAD_TEAM_GRACE_MAIL=1` and
`SEND_EMAILS=true` are set with Postmark configured. Keep both off for demos.
Delivery uses the normal suppression checks. A crash after sending but before
recording the reminder can repeat that reminder.

On the first successful run at or after the deadline the worker verifies
Stripe again. Under the subscription lock it checks the same billing revision,
paid period and capacity. It preserves a seated owner, then keeps the most
recent lesson completers until the paid seats are filled. Only completions
since joining the current roster count. No completions rank last. Ties favor
earlier join dates, then ascending user ID. A failed billing or progress
read leaves assignments unchanged for retry.

History starts at activation, with no inference from old deleted grants.
Each departure records the membership interval, reason and removing owner
(or a null actor for automatic expiry) in the same transaction. Restore checks
the latest departure, current user, owner and paid capacity. It starts a new
membership interval without deleting learning progress or prior history.

To pause, unset `EGGHEAD_TEAM_GRACE_ENABLED` and restart web. Keep webhook
delivery running. Preserve the table for reactivation. Deadlines already
stored can be overdue on restart. Review outstanding teams before resuming.
