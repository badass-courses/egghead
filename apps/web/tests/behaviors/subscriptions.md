# Subscription lifecycle seam

Local Docker uses test-mode Stripe. Beta and previews have no production membership writer.
The production writer is opt-in on egghead-web only. It needs an independent, constrained
database connection, dedicated signed Stripe deliveries, erasure suppression, the
membership reader and namespaced Inngest events. Team mutations remain local.
The app checks a verified, signed-in account, the current grant and billing history,
one seat and the exact offer before starting an individual checkout.

New sales are separately gated on web and builder. Pausing them must preserve delivery,
renewals, the billing portal and the buyer’s access. The first session makes disabling
the writer unsafe. See the [checkout runbook](../../src/subscriptions/CHECKOUT.md) for
production checks, the individual pilot, rollback and support. No imported customer
changes ownership at checkout.

## Ownership

- Stripe owns billing status, quantity, and the period end. Its adapter decodes one recurring
  subscription item, supports both period-field generations, and preserves the original
  checkout kind from `subscription_data.metadata.bulk` when available. An item without a
  quantity is recorded as `seatsReported: false`: an individual subscription reads it as one
  seat, a team raises `unsupported-stripe-shape` instead of being cut to one seat.
- A one-seat purchase whose paid quantity rises above one becomes a team and the owner keeps
  their seat. Teams never turn back into individuals.
- `Subscription.fields.membershipState` owns membership kind, owner, current assignments,
  an optional owner-selected reduction, the billing observation, and its event cursor.
  The roster is bounded to 100 unique users. Billing suspension does not remove assignments.
- Entitlements are the access projection. The store locks the subscription, loads its current
  roster, and atomically updates that projection and the authoritative state. Both prior grant
  identity schemes are retired in favor of one subscription/beneficiary ID.
- Inngest retries transient failures. A subscription event or paid invoice arriving before
  the first checkout row retries at any age for a known checkout subscription, until Inngest's
  retries run out, unless the checkout function held it: a held checkout's `held` receipt, written
  after its alert is logged, makes each of its retrying events log `receipt=held-checkout`
  instead, for 7 days from the hold. A later renewal or cancel alerts, since a renewal on an old
  hold charged the buyer again with no access.
  Other missing rows leave a receipt. Duplicate or older observations leave the
  locked state untouched. Final cancellation cannot reactivate the same subscription.
- Billing ownership is read separately from access eligibility, so an unpaid or canceled owner
  can still open billing. Team beneficiaries do not receive another person's billing portal.
- A `past_due` member can always cancel. Stripe's portal hides cancel on a `past_due`
  subscription while it can still take the outstanding invoice, and no portal configuration
  changes that. The profile shows a Cancel Membership button for a `past_due` plan with no
  cancel scheduled. It opens Stripe's `subscription_cancel` deep link on the cancel-only portal
  profile, which cancels immediately so Stripe stops collecting the failed renewal, and the
  session's profile and flow are read back before redirect. An active or trialing plan gets no
  cancel flow, a cancel profile that would cancel at period end or offer anything else is
  refused (including one with any unknown feature on), and a missing cancel profile refuses only
  the cancel flow. With the production writer every portal session names a pinned profile and
  none uses the account default; without the writer, Manage opens on the account default and
  cancel is refused.
- The team invitation page, the page an emailed join link opens and the invitation email say what
  the team's owner can see, before the button or link. The profile says it to everybody with a seat
  on somebody else's team. Both sentences are in `team-owner-sees.ts`. An owner isn't told about
  themselves (render tests: `team-invite-signin`, `profile-past-due`).
- The owner of an adopted Rails team opens billing through the builder's `adopted-portal`
  action. Web requires an `adopted` handover record and the renewal resolver naming this user
  as the one owner, and refuses a banned user. The builder requires CourseBuilder to own the
  Stripe customer now and finally, no CB membership tag, an egghead plan on that customer in
  `active`, `past_due` or `trialing`, and no tag naming anyone else. It writes no metadata.
- The owner of a plan bought on the old site, which Rails still bills, opens billing through the
  builder's `rails-portal` action. Web goes from the member's owner memberships and direct grants
  to their Stripe plans, and each running plan must name that same member as its one owner. An
  ended or closed grant still counts, because a member whose payment failed needs billing most.
  Several plans open together on one Stripe customer. Live plans on several customers, any plan
  that fails a check, or a banned or erased owner get "We couldn't load your billing" and
  Support's address. So does a Stripe customer with another member's plan on it, even an ended
  one, by our records or by the member the plan names in Stripe. A teammate never gets a button
  for the team's plan. A plan of their own shows below the team, with its buttons.
- A failed read, or a plan the lookup refuses, never shows as "no plan", and never opens the page
  of a plan that ended.
- A gift from the old site, or a plan it invoiced by hand, has an id Stripe never had. Stripe isn't
  asked for it, so it can't hide a plan they do pay for. Any other plan Stripe doesn't know is a
  failed read, never "no plan".
- An old team that gave up all its seats still renews, for nothing: the profile shows its date.
- The text about canceling an old plan goes by the people on the account, not by the seats paid
  for. If they can't be read, it says that canceling ends the plan for everyone on it.
- A running plan on each site: the new-site plan keeps its buttons, and the profile says they also
  pay for an older egghead plan, and to email Support about it. If that read failed, it says there
  may be one.
- Someone who pays but has no library access, such as a team's owner without a seat, reads that
  their own account doesn't have it, and whom to email if they need it.
- A team handed back to Rails opens only through the import. Until the import names it, the
  profile and the button leave it to Support.
- Both buttons repeat the lookup and read Stripe again. Cancel ends the one past-due plan. If the
  payment went through since the page was shown, it opens Manage instead. When one of several
  plans is past due there is no Cancel button, because the other plan would still charge. The
  notice says there is more than one plan, and to email Support to cancel.
- The profile shows a running new-site plan first, then an old-site one, then a plan that ended.
  An old-site plan shows its next invoice's total, labeled "Next invoice", because many carry a
  lifelong discount. With
  no total from Stripe, or several plans, it reads "Not available". A plan set to end reads "None", unless its last payment failed, because Stripe still tries that one. The plan and its buttons
  show for anyone who pays for a running plan, with or without library access.
- The Manage page shows past invoices at `https://egghead.io` and not at the pilot address. Web
  and builder both refuse the other setting. The cancel-only page never shows them.
- `scripts/old-site-billing-count.ts` is a read-only count of who gets the button and why the
  others don't. It asks the same lookup as the button. Every running plan on Stripe ends up in
  one of its numbers. An answer it can't read stops it.
- Someone who bought while signed out opens billing through the builder's `guest-portal`
  action, for an individual or a team plan, in both the normal and the cancel flow. Web
  requires the renewal resolver to name this user as the plan's one native owner, an active
  user who is not banned or erased, and an intent id stamped on the plan, which it sends on.
  It does not read the signup intent row: retention deletes fulfilled rows. The builder
  requires the
  guest customer for exactly that intent, the managed plan live, on that customer, stamped
  for the same intent with no user id and in `active`, `past_due` or `trialing`, and every
  other plan on the customer to be that guest's canceled or expired attempt. It writes no
  metadata. An older builder refuses the action, and web shows the billing unavailable notice.

## Capacity reductions

Owners save the target capacity and retained members on `/team` before changing billing.
Saving a plan leaves current access intact. A matching billing observation applies the selection
atomically; removed members do not return after capacity increases.

- A plan must lower capacity: `seats >= current seats` is refused, except when it resolves a
  capacity review (assignments above seats at the current quantity), which applies at once.
- A plan waits only for the next renewal. It records the period it was saved in; the first
  observation of a later period either applies it (matching quantity) or drops it.
- Members assigned after the plan was saved are kept: retained = the saved list plus later
  assignments. While a plan is pending, an assignment that would push that roster past the
  planned seats is refused as `full`.

An unplanned external reduction below the assigned roster (a portal or Support cut with no
matching plan) keeps everyone's access, as Rails does, until the owner chooses retained members.
Only the paid-through rule removes grants: over capacity and then lapsed, unpaid or cancelled
grants nobody (lifecycle tests, and a native test that lapses an over-capacity team). A saved plan
whose count matches the new quantity still applies exactly. Invites stay `paused` while over
capacity. Entering over capacity logs `alert=team-over-capacity` once, with the local
subscription id only; a later event while still over logs nothing; leaving it (the owner's pick or
a seat increase) logs `receipt=team-over-capacity-cleared`, so a later cut alerts again. Both are
written after commit, so a lock retry never doubles them (native test: cut, cut again, pick,
re-cut, lapse). While over capacity, `/pricing` shows the owner an over-capacity panel linking to
`/team` instead of "Your membership is active" (native test: over capacity after the cut, current
once the owner chooses). `/team` and that panel say the team still has access only while the
same paid-through rule grants it (`overCapacityFlags`); a lapsed, unpaid or paused over-capacity
team is only asked to choose who keeps a seat (render test: `team-over-capacity-copy`). Checkout still refuses them as `existing`. A team stays a team at one seat. The owner does not receive an implicit
team seat. `subscriptionAvailableSeats` is the one availability rule: the seat writer and the
invite pages (`getTeamInviteDetails`, `getOwnedTeamSubscription`) both use it, so an invite never
shows a free seat that accepting would refuse. A legacy row without lifecycle state goes through
`rowAvailableSeats`, which runs the same legacy adoption the store runs under its lock (over every
grant, removed ones included, up to the adoption read limit); a row adoption cannot decode offers
no seats. Both `getTeamInviteDetails` and the owner's `/team` page (`getOwnedTeamSubscription`)
read every grant for this; the owner page lists only live grants as members. A legacy team with
no grants has no known period, so it shows 0, as the writer decides. Native test: a legacy row
whose member grant was soft-deleted during a suspension shows 0 seats and the writer answers
`full`; reading only live grants fails it.

Invites follow `subscriptionInviteState`: `open` exactly when seats are available (checked at
every step of the generated history), `paused` for a team waiting on billing (unpaid, paused,
incomplete, a lapsed period) or on the owner's capacity review, `full` for a full active team, and
`closed` for an ended team. The invite page and `acceptTeamInvite` say "This team is paused"
instead of "claimed" for a paused or suspended team (native test through capacity review,
unpaid, recovery and cancellation). `inviteTeamMember` refuses paused and closed teams as
unavailable. Owners of several teams can invite to any team they own: the action checks the
owner of the submitted subscription, not the newest team.

An invitation carries the key its team had when it was made (`fields.teamInviteKey`; a team
without one goes with an invitation without one). The team gets a new key in the same write that
takes somebody off the roster, and when the owner presses "Make a new link". A change of the
team's administrator, its undo, and a second handover after a handback make one too. Every earlier link
and emailed invitation then stops working: the invite page says it's no longer available, no
sign-in link is mailed for it, and the seat writer refuses it under the subscription lock.
Somebody who already has a seat keeps it, whatever invitation they open. A new member, a renewal
or a change of seats alone leaves the key as it is (native tests in `subscription-mysql` and
`team-invite-signin.mysql`, render tests in `team-invite-signin` and `team-over-capacity-copy`).

One membership row per user per organization. Under the subscription lock, the store locks the
user's existing rows in the organization (`FOR UPDATE`) and reuses the oldest (personal,
checkout or legacy); only when none exists does it insert one org-keyed row
(`lifecycleMembershipId(organizationId, userId)`), shared by every subscription there. A member
who leaves the roster loses that row only if the lifecycle created it and no other live grant
still uses it (a `FOR SHARE` read, since a plain read would see the pre-lock snapshot). Rows the
lifecycle did not create, including legacy random-UUID rows, are never removed; they confer no
access without a grant (see "Read paths").

Schema facts (CourseBuilder `adapter-drizzle` 3.1.3): `OrganizationMembership`'s only unique
index is `personalOrganizationUserId`, which lifecycle rows leave null; there is no unique
`(organizationId, userId)`, and `Entitlement.organizationMembershipId` has no foreign key. The
production PlanetScale schema is not verified here. A second row per user would still have
confused `findFirst` readers such as `ensurePersonalOrganization`, which is why rows are reused.
Native MySQL tests: two teams in one organization share one row per user, a row another team
still uses survives a departure, and an individual plus a team in one personal organization stay
independent.

The former grant-backed local data is adopted lazily under the same lock. Adoption reads at most
201 historical grant rows and refuses anything above 200 instead of silently truncating. It
recognizes explicit non-granting billing statuses for previously suspended grants. This is a local
compatibility adapter, not a production backfill or a reconstruction of ambiguous Rails history.

## Checks and remaining provider evidence

`pnpm subscription:behaviors` is part of `pnpm check`. It covers lifecycle histories, 4,000 generated
assignment/billing commands against an independent model, plus 7,200 generated commands covering
plans, capacity reviews, seat changes, period rollover and final cancellation against a reference
model that also checks page/writer availability agreement at every step (planting `>=` for the
plan's period rollover, or retaining every member, fails it), signed final-cancellation dispatch, transport failures,
blocked checkout, malformed billing, and Drizzle transaction/batching receipts. Boundary checks
reject caller-selected grant identity, caller-supplied seat billing facts, and Stripe/SQL checkout
orchestration in the Next pricing action.

The Drizzle receipt suite replaces only mysql2 I/O. A populated reconciliation with missing
memberships issues 10 statements for either 1 or 100 beneficiaries: begin, lookup, locked
subscription read, merchant/owner read, membership batch read, membership batch insert,
projection revocation, grant batch upsert, state update, commit. Local adoption adds one bounded
legacy read. Replays issue no mutations. Failed projection work rolls back and can retry.

The subscription primary key anchors serialization; merchant/customer primary keys anchor owner
reads, the entitlement `source_idx` anchors projection work, and the locked membership read uses
`organizationId_idx`. The lookup through `Subscription.merchantSubscriptionId` needs native plan
verification and may require a supporting index before scaling. No index or EXPLAIN result is
claimed without evidence.

Both a billing-suspension violation and per-member membership inserts were planted: the lifecycle
and statement-budget tests failed, respectively, and passed after restoring the implementations.

## Ownership seam

`subscriptions/ownership-seam.ts` wires the lifecycle to the ownership machine from #47
(`@egghead/core/owner-timeline`, `subscriptions/ownership/routing.ts`; ADR
`docs/adr/0001-subscription-ownership-handover.md`). The marker lives on the Stripe customer
(`egghead_owner_timeline`), so the decision is a Stripe read and happens before any row lock.

- Events are routed once (ADR §3). `decideEventOwnership` reads the customer marker and runs
  `routeStripeEvent` at the event's `created` time. Deletions are routed at receipt and the
  decision travels in the Inngest payload (`data.routing`); updates and checkout route in a
  memoized `route event ownership` step, so a retry never re-decides. A customer without a marker
  routes to Rails. Events the marker gives to Rails are acknowledged (`not-owner`, 2xx) before any
  billing read or database work.
- Reconciliation takes the routed decision (`{ owner, stripeCustomerId }`). Under the row lock the
  store checks the locked row's Stripe customer against the routed one; a mismatch (re-keyed during
  the lock wait) raises `customer-mismatch` and writes nothing.
- Seat commands and `inviteTeamMember` read the row's Stripe identity outside the transaction and
  ask `createCommandOwnership`, which applies #47's checkout rule: CourseBuilder owns the customer
  now and after every scheduled flip. Then the store locks the row and verifies the identity is
  unchanged; otherwise the command reads `not-found`. No row lock is held during the Stripe read
  (native test: a `FOR UPDATE NOWAIT` probe inside the seam succeeds).
- The checkout function routes before it creates any merchant, customer or subscription rows.
- The live read is tested against the real Stripe client the provider builds, with only the
  network methods (`customers`, `events`, `subscriptions` `.retrieve`) replaced on the SDK's
  resource prototypes. A marker read failure at the deletion seam answers 503 and logs
  `alert=deletion-dispatch-failed`, so Stripe redelivers.
- CourseBuilder `commerce` 0.2.3 publishes updates as `customerSubscriptionUpdatedEvent.parse`,
  and core 3.1.2's subscription schema requires `customer`, so updates reach the router with
  their customer and need no Stripe read for it (tested). It drops `created`, which the route step
  reads from Stripe.

Checkout (ADR §11.1–11.2): `getCheckoutCustomer` creates customers with
`cbBornCustomerMetadata()` (`cb@0`) and runs every customer, created or reused, through
`checkoutCustomerDecision`. A Rails customer, one with a flip scheduled either way, or an
unrecognized marker raises `CheckoutCustomerRefusedError`; checkout returns
`refused: billing-elsewhere` and the pricing page says billing is managed elsewhere
(`scripts/checkout-customer-smoke.ts` covers each reason). The refusal releases its sessionless
checkout reservation, so a retry with another plan is refused the same way instead of reading as
another checkout still open. The session and subscription metadata
carry `cbPaymentIntentFlag()`. ADR §11.2 says `payment_intent_data.metadata`, but
subscription-mode Checkout does not accept `payment_intent_data`; subscription charges carry the
customer, so they route by the customer marker anyway.

Lapsed Rails payers (`checkoutBilling`, `billingOverlap`, `lapsedReturnerCleared`). Only
an individual fresh-customer checkout, signed-in or guest, can take an ended Rails history, at
its start and again at fulfilment. Its Stripe history must hold no egghead subscription except
`incomplete_expired` attempts and ended ones: `canceled` with `ended_at` set, on a customer other
than the buyer's CB customer, with no `open`, `uncollectible` or `draft` invoice and a balance of
zero or less. A subscription whose items are cut short or empty refuses whatever its status. Active
(including `cancel_at_period_end`), trialing, past_due, unpaid, paused and incomplete plans, owed
money, unreadable balances and incomplete reads all refuse `billing-elsewhere`, as before.

An ended-only history then runs routing's identity check, at the start and again at fulfilment,
since Rails can come back alive in between. Any suppression row (lifted or not), a live Rails
subscription in the legacy index, or a stale or ambiguous index refuses. Routing's answer clears
only by an explicit list: a guest when the address routes to CB as new or linked (an existing CB
account signs in instead), and a signed-in buyer only when the exact stored address is their own
account. The purchase lands on a fresh CB customer, and nothing writes to the old Rails customer.
A fulfilment that no longer clears refuses (signed in) or parks (guest), with no grant.

Signed-in fulfilment reads billing under both the account's stored address and the paying Stripe
customer's email when they differ in any way, case included (Stripe's list is case-sensitive). The
account's customers are listed once; that set feeds the account's routed check and is excluded from
the second read, with the buyer's own CB customer. Any egghead subscription on a customer only the
Stripe address reaches refuses, ended or not, since that history was never routed; a customer both
spellings reach is judged once, by the account's check. An incomplete listing on either side
refuses, and so do more than 10 distinct customers across both addresses, the buyer's own
included. Routing reads the stored address only, as the
start did, so a drifted Stripe email can't refuse a lapsed buyer. A routing read that fails at
fulfilment holds with `checkout-billing-overlap`; Stripe read errors still retry. A signed-in
start cleared this way stamps its Checkout session
(`egghead_lapsed_returner=1`, server-set and on the session only, so renewals never see it); its
fulfilment runs routing even if the old customers no longer show up and the history reads `none`,
and holds with `checkout-billing-overlap` when routing refuses or the index is unavailable.
Unstamped checkouts are unchanged. A guest needs no stamp: guest fulfilment routes every paid
address before it creates any account. A checkout that will create the buyer's customer counts
that customer against the 10-customer read ceiling at its start, so a start that clears can't
refuse after payment for the customer it added.

Team checkout, team fulfilment and every other caller keep `hasOverlappingBilling` strict: any
egghead subscription but an expired attempt, ended or not, conflicts, and no invoice is read.

A paid team order that fulfilment holds is marked `paid_pending`, in its own step after the hold's
alert. The step reads the session from Stripe again, needs it complete and paid, and changes only an
open order that names it. Its buyer is then told the payment arrived and gets no link, and a
signed-in buyer's organization keeps its reservation. A later delivery finishes the order once, and
a hold recorded after that changes nothing. If the step fails it logs `team-hold-unrecorded`; the
hold and its alert stand.

Deleted customers (ADR §14 L2). Deleting a Stripe customer cancels its subscriptions, so their
`customer.subscription.deleted` events arrive for a customer Stripe reports as deleted. The
deletion seam intercepts verified `customer.deleted` events and keeps the payload's marker keys
(`egghead_owner`, `egghead_owner_timeline`, `egghead_owner_generation`, nothing else) on that
customer's local subscription rows (`Subscription.fields.deletedStripeCustomerMarker`; no new
table), each row locked. A failed write answers 503 so Stripe retries. Routing for a deleted
customer then reads that record:

- recorded: route by its timeline at the event's `created` (basis `deleted_customer_record`);
- no local rows: Rails, since CB has nothing it could write for that customer;
- local rows but no record yet (Stripe does not order deliveries): pending. Once the event is
  older than Stripe's 3-day retry window, route to Rails and log
  `alert=deleted-customer-unrecorded`.

Pending is handled where the event is routed:

- At the webhook (deletions, dunning, refunds, disputes), it answers 503 and Stripe redelivers
  within its own 3-day window.
- In an Inngest step (updates and checkout), the step records `pending` instead of failing, so no
  retry is spent. The run then waits with `step.waitForEvent` for
  `egghead/stripe-customer-deletion-recorded` for that customer, an hour at a time, and routes
  again in a new step. The webhook sends that event after it records a `customer.deleted` that
  marked local rows. A lost send only delays the run to its next hourly check. A waiting run
  holds no concurrency slot (Inngest releases it while a run sleeps or waits), so other events
  for the subscription keep flowing. Once the window passes, the seam's Rails fallback ends the
  wait. A cap of 80 waits rethrows as a backstop.

Where writes are blocked, `customer.deleted` is forwarded to CourseBuilder and the marker is not
kept (no customer can be CB's then). Every Stripe
endpoint CB receives on must subscribe to `customer.deleted`. Native test: a CB customer deleted in
Stripe refuses to route before its record, routes to CB after it, and its cancellation revokes
every grant.

Flip guards (ADR §14 L3, in `ownership/machine.ts`): no flip in either direction while the
customer has draft or open invoices, pending invoice items, a not-started or active subscription
schedule, an open dispute or a pending refund, or while any of those Stripe lists came back
truncated. Charges are paged with `starting_after` until `has_more` is false, up to 20 pages
(2,000 charges), so a long-tenured subscriber's old disputes and refunds are still seen; past the
cap the facts stay incomplete. `ownership/billing-in-flight.ts` gathers the facts (tested with a
fake client, including a 250-charge customer with a dispute on an old charge); the
effect runner that calls it is not built. A further handover guard, `cb_writes_blocked`, refuses
any flip to CB while CB's membership writes are blocked (the cutover rule).

Dunning, refunds and disputes (ADR §14 L4). CourseBuilder's published handler acts on some of
these: `@coursebuilder/commerce` 0.2.3 records every event as a `MerchantEvent`, marks a fully
refunded purchase `Refunded` on `charge.refunded` and a purchase `Disputed` on
`charge.dispute.created`, workshops included. Where membership writes are allowed, the app
first verifies that subscription events belong to Egghead. Workshop and one-time payments
keep their existing transport. A failed CourseBuilder forward stops handling. A transient
failure after forwarding returns 503 so Stripe can retry. Where membership writes are
blocked, the app skips native handling. The app resolves the subscription from the signed
payload or the related charge and invoice and routes the event by ownership.

- Rails-owned: acknowledged, nothing published. Two exceptions: the receipt for a paid
  invoice, once it's ours (`src/subscriptions/receipt/README.md`), and a dispute whose money
  is withdrawn. That one is published like a CB-owned signal, and the billing function ends
  the customer's egghead plans. It writes no local row; access ends with each plan's own
  `customer.subscription.deleted`. If the disputed payment wasn't for a plan, a receipt says so
  and nothing is published.
- CB-owned with a subscription: published as `egghead/stripe-billing-signal`, shaped like a
  subscription event, so the billing function re-reads that subscription's live Stripe state and
  reconciles it under the same per-subscription concurrency key. Dunning reaches access through
  the status and paid-through boundary: `past_due` keeps access while `current_period_end` is
  strictly future, then suspends at that boundary; `unpaid` suspends immediately. The Rails
  access delta uses the same rule. Refunds and disputes log `receipt=billing-signal-receipt` at info
  with Stripe ids only, for support.
- An unmatched refund, dispute or failed payment with no local subscription row leaves a
  receipt. It never creates access.
- Unknown dependency failures return 503. Recognized permanent data errors receive a 2xx
  acknowledgment and a reason.

A refund does not itself revoke access. A dispute does once its money is withdrawn: the
customer's egghead plans end at once (`src/subscriptions/CHECKOUT.md`, "A payment the bank took
back"). Every CB Stripe endpoint must subscribe to these event types.

Open, with sizes (agent hours; each can run in parallel unless noted):

- L1 (guard re-check before a flip): the flip writer is not in this slice; the store's
  under-lock customer check is the lifecycle half. Belongs to the flip lane.

## Never retry what cannot succeed

- Writes blocked (beta and production today): the deletion seam answers 2xx
  `{ received: true, skipped: "writes-blocked" }` and both Inngest functions return
  `skipped: writes-blocked` before any Stripe read. Stripe never sees a 5xx for a no-op.
- Data errors (`SubscriptionDataError`): a multi-item or otherwise unsupported Stripe
  subscription, a Rails status outside the lifecycle enum, non-object grant metadata, a stored
  state that no longer decodes, a row without an organization, Stripe subscription or owner, a
  locked row that belongs to another Stripe subscription, and either roster budget overrun. The
  step completes with `skipped: <code>`. A seat command reads them as `not-found`.
- If one Stripe subscription ID matches more than one local row, the lookup reconciles the oldest
  (`ORDER BY createdAt, id`) and logs `alert=duplicate-stripe-subscription`.
- Checkout failures (including the pricing action's catch) log `safeErrorSummary`: the error's
  name and Stripe `type`, `code` and `decline_code`. The message is logged only for a
  `FixedMessageError`, the class our own code throws with fixed strings. A plain `Error` proves
  nothing: mysql2 raises server errors that way ("Duplicate entry '<email>' ..."), so Stripe,
  database and every other error logs no message.
- A local row that stays missing (`SubscriptionNotReadyError`) retries; when Inngest gives up, the
  failure handler logs `alert=not-ready-retries-exhausted` (any other exhausted failure logs
  `alert=retries-exhausted`), with the event ID, the subscription ID when the event's object
  is a subscription, and the error name, plus `message` only for an exact
  match in the closed `KNOWN_FIXED_ERROR_MESSAGES` catalog (enforced on both in-process
  `FixedMessageError` instances and post-serialization payloads), never arbitrary error messages.
- Every skip logs one `[egghead-subscriptions] skipped reason=...` line; data errors add
  `alert=true` and log at error level.

## Webhook seam

The app handles verified `customer.subscription.deleted` events directly and forwards
accepted subscription checkouts, updates and billing signals to CourseBuilder.
Missing configuration or a missing or invalid signature falls through to CourseBuilder,
which verifies again. The app finds Stripe verification by shape (`webhookSecret` plus
`stripe.webhooks.constructEvent`), not by `instanceof`, so a second bundled copy of
`@coursebuilder/commerce` cannot silently disable it. The writer guard reads the same
`STRIPE_SECRET_TOKEN` key, through `getEnv`, as the CourseBuilder Stripe provider. The workshop relay, the seam and the CourseBuilder provider all read the same
`STRIPE_WEBHOOK_SECRET`. The relay reads `request.clone()`, so the seam and CourseBuilder still see
an unread body. `scripts/subscription-route.test.ts` drives the real route `POST` on beta and
production (deletion → 2xx, nothing sent; checkout, update and workshop events reach CourseBuilder
with their body) and in local development (deletion still reaches the writer through the relay).

## Read paths

`getCurrentSubscriptionForUser` checks Stripe-customer ownership, then a current team the user
owns in one of their organizations, then live seat grants. Organization membership alone makes
nobody a beneficiary: main treated every member of an org holding a non-team subscription as its
beneficiary, so a teammate in a buyer's personal org read as subscribed through the buyer's
individual plan, even while their team was paused or suspended. Native tests cover the teammate
through an active, paused and suspended team, and an org member without a grant. This narrows
what `/pricing`, the thanks page and checkout's `existing` refusal see; content access comes from
grants (`access/evaluate.ts`) and is unchanged. Beta users who read as subscribed only through
main's membership rule now read as unsubscribed on those pages. Rows the lifecycle writes carry
an explicit team classification (`membershipKind`), so a one-seat team stays a team; only
unmarked legacy rows use main's seat-count rule. A NULL
`expiresAt` means no expiry only for `egghead_all_access_subscription` grants. Callers:
`app/pricing/page.tsx`, `app/thanks/subscription/page.tsx` and `subscriptions/checkout.ts`.
`getBillingSubscriptionForUser` prefers a current row (active, past_due, trialing) over a newer
non-current one. `getTeamMembershipForUser` uses the same NULL-expiry rule.

The pricing page and checkout action also check current imported access through the lesson
reader. An assigned imported seat or a direct grant blocks repurchase. Beta and production show a
closed state.

Expired, deleted and unassigned grants give no access, but their plan can still bill: a failed
payment, or a team's owner without a seat. So the checkout action, for one seat and for a team,
also asks the import which old-site plans this member pays for and reads those from Stripe. A
running one refuses with `billing-elsewhere`, whatever address its Stripe customer has, and the
page points to the profile and Support. A plan the import gives to somebody else doesn't count. A
failed read refuses with `checkout-retry` and says to try again. A signed-out buyer with an account
is sent to sign in first, so they meet the same check. Stripe is only asked about members with an
old plan.

Grant metadata readers: `access/evaluate.ts` reads `status`, `sellableId`, `sellableType` and
`restrictedToCountry`; `persist` writes `status`, `productId` and `stripeSubscriptionId`. Nothing in
the repo reads `teamSeat`, `stripeEventCreatedAt`, `stripeEventKind` or `stripe_ent_` IDs; the
support readback's `teamSeat` is a computed field keyed on `rails_account_subscription`.

## Native MySQL receipts

`pnpm subscription:mysql-test` runs the real store against a disposable local MySQL 8 database.
It is opt-in and not part of `pnpm check`, because CI has no MySQL; the mocked store suite's
`for update` assertion is the standing guard. Run it before changing the store, the lifecycle or
the read paths:

```sh
# an existing, disposable database whose name ends in _test, on a UTC server
SUBSCRIPTION_MYSQL_URL=mysql://root:root@127.0.0.1:3307/coursebuilder_subscription_test \
  pnpm subscription:mysql-test
```

The URL must pass the local Docker guard. The plan test toggles `general_log`, which needs
`SYSTEM_VARIABLES_ADMIN` or `SUPER`; run it as the fixture's root user. It applies the schema with a non-forced `drizzle-kit push`, writes run-unique rows
next to 2,000 unrelated filler subscriptions, and deletes nothing. On MySQL 8.4.11 it proves:

- A monthly purchase and an annual five-seat purchase reach the lesson reader after signed
  delivery, even when new sales close mid-checkout. Concurrent deliveries produce a single
  buyer seat. Renewal extends access and a late event cannot undo final cancellation.
- Suppression after payment, a missing or mismatched buyer and a missing seat leave a redacted
  Support receipt. The handler never reassigns access to an account with a reused email.
- The generic CourseBuilder checkout identifies membership products even with sales paused.
  It sends buyers to `/pricing` before the SDK can open a session.
- 12 concurrent claims on a five-seat team with one assigned seat: exactly 4 `assigned` and 8
  `full`, and the roster, grants and memberships match.
- A transaction holding the subscription row `FOR UPDATE` blocks both a removal and a renewal for
  400 ms. After it commits, both apply, and the renewal keeps the removal.
- A server-side failure (a trigger raising `SQLSTATE 45000` on the grant insert, after the
  membership insert and grant revocation already ran) rolls back state, grants and memberships.
  The same command then succeeds.
- Stale and duplicate observations leave the committed row byte-identical. Final cancellation
  revokes every grant and a later update cannot restore it. Planned reductions apply on the
  matching quantity and stay applied after regrowth. Unplanned reductions pause access until the
  owner selects a roster.
- A Stripe-shaped subscription object decodes through `normalizeStripeBillingSnapshot` and
  lands as the expected grant ID, status and UTC period end.
- Commands ask the ownership seam with the row's Stripe identity before taking the row lock
  (a `FOR UPDATE NOWAIT` probe inside the seam succeeds), and a refusing seam writes nothing.
- Read paths: a NULL-expiry seat counts, a live subscription wins over a newer canceled one for
  billing, and organization membership alone grants nothing (only an owned team or a live
  seat grant does).
- A Stripe customer re-keyed while the store waits for the row lock: reconciliation raises
  `customer-mismatch` and a seat removal reads `not-found`; neither writes.
- Two teams in one organization, and an individual plus a team in one personal organization,
  keep each other's memberships and grants through removals and renewals.
- Concurrent writers of different subscriptions in one organization can deadlock on the
  grant upsert (MySQL 1213, next-key locks). MySQL rolls the loser back whole, and the store
  reruns the transaction on 1213 or 1205 (lock-wait timeout), up to three attempts with
  jittered backoff, for reconcile and every seat command. Four teams racing reconciles,
  assignments, removals and renewals all apply; with one attempt the same test fails in most
  runs. Past three attempts the error surfaces (Inngest retries a reconcile).
- A one-seat team stays a team: a member removed by a planned reduction loses the membership row
  and the current subscription, and another org member is not treated as its owner.

Planted fault: removing `FOR UPDATE` from the locked read fails both concurrency tests.

Query plans (EXPLAIN of the statements captured from the general log during one reconciliation):

| Statement                                          | Access                                                                                |
| -------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Lookup by Stripe subscription ID (before the lock) | `Subscription` **ALL** (full scan, 2,040 rows), `MerchantSubscription` eq_ref PRIMARY |
| Locked subscription read                           | const PRIMARY                                                                         |
| Merchant and owner read                            | const PRIMARY on both                                                                 |
| Membership batch read (locked)                     | ref `organizationId_idx`                                                              |
| Grant revocation                                   | range `source_idx`                                                                    |
| Subscription state update                          | range PRIMARY                                                                         |

The locked path is index-anchored. The published CourseBuilder schema has no index on
`Subscription.merchantSubscriptionId`, `MerchantSubscription.merchantCustomerId` or
`MerchantSubscription.identifier`, so without the lifecycle indexes the pre-lock webhook lookup
scans `Subscription` once per webhook (the checkout function reads the same columns), and two
page read paths scan on every view: `getCurrentSubscriptionForUser`'s customer branch and
`getBillingSubscriptionForUser`. With only a `Subscription.merchantSubscriptionId` index the scan
moves to `MerchantSubscription`; it needs `merchantCustomerId` too. The seat grant branch
(`userId_idx`), `getOwnedTeamSubscription` and `getTeamInviteDetails` were already
index-anchored.

Shipping: `apps/web/src/db/lifecycle-indexes.ts` wraps the table factory passed to
`getCourseBuilderSchema` (the adapter has an override hook only for users), so
`apps/web/src/db/schema.ts` declares all three indexes and `drizzle-kit push` creates them. A
renamed upstream column fails the build instead of skipping its index. The native test asserts
the three indexes exist after the suite's push and that the four read paths do no full scan of
either table; with the two read-path indexes dropped, the scans come back.

drizzle-kit 0.28.1 push against MySQL also drops and re-adds the primary key on every table that
names one, on every run, even with no schema change (seen on the disposable database: 28
`DROP PRIMARY KEY` / `ADD PRIMARY KEY` pairs on a no-op push). On a populated PlanetScale branch
that is a rebuild of most tables, so apply these indexes there as the three statements below
(or a deploy request carrying them), after checking `SHOW INDEX` for existing equivalents:

```sql
CREATE INDEX `merchantSubscriptionId_idx` ON `egghead_Subscription` (`merchantSubscriptionId`);
CREATE INDEX `merchantCustomerId_idx` ON `egghead_MerchantSubscription` (`merchantCustomerId`);
CREATE INDEX `identifier_idx` ON `egghead_MerchantSubscription` (`identifier`);
```

Time zones: Drizzle writes `timestamp` values as UTC wall-clock text. On a server whose session
time zone is not UTC, raw `mysql2` reads shift by the offset while Drizzle reads round-trip.
Docker MySQL and PlanetScale default to UTC; run local fixtures in UTC.

## Still unproven before production

- Delivery through a running Inngest server and real Stripe test-mode events or test clocks.
  The repo has no Stripe test keys, so these remain contract tests: signed deletion dispatch,
  seam fall-through, and Stripe-shaped decoding into native MySQL.
- Lock behavior on PlanetScale (Vitess) rather than single-node MySQL 8.4.
- Plans and lookup cost at production row counts, and the production schema's actual indexes.
- Adoption of real Rails-era subscription rows; adoption here is a local compatibility adapter.
