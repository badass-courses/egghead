# Payment receipts

For the invoices CourseBuilder owns and, from an agreed moment on, for the plans Rails
still bills.

Default off. This packet applies no DDL, changes no environment variables and sends no mail.

## Rails contract

Sources in egghead-rails:

- `app/workers/record_transaction_worker.rb`: after a paid invoice's transaction is
  recorded for the first time, `send_notifications` mails
  `StripeMailer.stripe_customer_receipt` to the account owner. Rails skips CB-owned events.
- `app/mailers/stripe_mailer.rb`: from `egghead.io <support@egghead.io>`; subject
  "Get started leveling up with egghead.io" for the account's only transaction,
  otherwise "A new <interval> to learn with egghead.io".
- `app/views/stripe_mailer/stripe_customer_receipt.html.erb` inside the
  `responsive_email` layout, through the Premailer interceptor
  (`config/initializers/premailer.rb`), which also generates the text part.

`templates.ts` and `fixtures/rails-rendered.json` come from `fixtures/render-rails.rb`,
which runs the real mailer, layout and Premailer with the renewal fixture's pinned gems.
Six synthetic receipts are compared byte for byte, HTML and text, including Premailer's
65-column text wrap and Central-time dates across both DST changes.

## Where CourseBuilder differs, and why

- First or renewal comes from the invoice's `billing_reason` (`subscription_create` is
  first). Rails counted every transaction on the account, so a returning buyer's new
  subscription got the renewal subject there and gets the first-invoice subject here.
- Amount and date are the invoice's `amount_paid` and `status_transitions.paid_at`
  (Rails: the balance transaction's amount and time). USD only; anything else alerts.
- An invoice somebody marked as paid by hand gets no receipt (`receipt-paid-by-hand`).
  Stripe took no money, so there is nothing to receipt. This goes for our own plans too,
  whatever the settings below say. Rails sends none either.

Same as Rails: the renewal subject names the Stripe price's `interval` only. Rails stored
`plan.interval` and never read `interval_count`, so quarterly Pro (a month price with
`interval_count` 3) says "A new month to learn with egghead.io". The fixture renders it.

## Flow

The webhook publishes `invoice.payment_succeeded` as a billing signal only when CB owns
the event. A plan Rails still bills is in [its own section](#plans-rails-still-bills).
`egghead-subscription-payment-receipt` then:

1. skips when writes are blocked, the event is Rails-owned, or sending is off;
2. reads the invoice and subscription fresh (restricted GET key) and keeps only ids and
   numbers: paid, amount above zero, USD, the same subscription and customer, egghead
   catalogue;
3. resolves the owner with the renewal recipient rules (never the Stripe billing email).
   A first invoice waits up to six five-minute sleeps for checkout to write the owner;
   a renewal never waits. No owner alerts `receipt-owner-missing`;
4. in one step: re-reads the owner, checks erasure suppression and renders the mail,
   then claims the invoice in `SubscriptionReceiptClaim`, calls Postmark once and records
   the outcome. The suppression rule is
   [the renewal notice's](../renewal/README.md#renewal-specific-suppression). Only the
   Postmark call sits between the claim and the record:
   - a suppression lookup or row that can't be read, a plan that starts later than our
     clock, a render error or a configuration error throws before the claim, and the step
     retries;
   - Postmark 401, 403 or 429 accepted nothing: the claim is `released` and the step
     throws, so Inngest retries and takes the claim back (per-invoice concurrency 1).
     When the retries run out, `onFailure` alerts and the row stays `released`;
   - a 5xx, a network error or an unreadable reply may have been accepted: `ambiguous`,
     never resent;
   - any other row (`sent`, `erased`, `disabled`, `rejected`, `ambiguous`, or `claimed`
     after a crash) means this invoice is never mailed again. A run that finds one says
     what became of the receipt, with the same line as the run that wrote it.

Logs: `receipt=subscription.receipt_sent` with the event, invoice, subscription and
customer ids. A run that finds the row already `sent` (it mailed but lost its step
result) logs the same line with `"replay":"journal"`. Failures are `alert=receipt-*`.

A finished invoice answers from its journal row first, before any owner or suppression
read, so a replay raises no false alarm. The erasure suppression key
comes from the job's own environment; a missing or unusable key throws before any
lookup, so it can never record a permanent `erased`.

Known gaps, all deliberate:

- Switching the flag off stops new runs. A run already past its start can still finish
  either way: if prepare sees the flag off, it records a permanent `disabled` row and
  switching back on does not mail that invoice; if the flag flips in the millisecond
  between prepare and the Postmark call, the mail still goes.
- Postmark account-level 422s (`ErrorCode` 405 and 412) are recorded as a permanent
  `rejected`, like a bad recipient. They alert (`alert=receipt-rejected`); those invoices
  are not mailed after the account is fixed.
- While membership writes are blocked, a paid invoice logs a warning,
  `skipped reason=writes-blocked` (not an alert), and gets no receipt; nothing replays
  it when writes resume.

## Plans Rails still bills

Two settings say who sends the receipt for them. Rails reads the same two, by the same
rules, and compares them with the same time: when Stripe created the event. So each
receipt has one sender, however late or often the event arrives.

| Setting                           | Meaning                                                        |
| --------------------------------- | -------------------------------------------------------------- |
| `EGGHEAD_RECEIPT_OLD_PLANS_FROM`  | We send for a payment from this moment on. Unset: Rails sends. |
| `EGGHEAD_RECEIPT_OLD_PLANS_UNTIL` | Optional. Rails sends again from this moment on.               |

Only `2027-01-05T16:00:00Z` counts as a moment: UTC, whole seconds. A value nobody can
read, only the second one, or a second one that isn't after the first never means that
nobody sends: Rails sends as before, we don't, and
`alert=receipt-old-plans-from-invalid` says so at each such payment.

- The owner on the Stripe customer comes first. These settings only matter when that's Rails.
- Only the receipt moves. It travels as `egghead/stripe-old-plan-receipt`, which nothing
  but the receipt job hears. The plan, its access and everything else stay with Rails.
- An invoice without a plan isn't part of this. Rails keeps sending those.
- Rails is silent from our moment on whether we send or not. So for these plans every
  reason the job finds not to send is an alarm: `alert=receipt-not-sent` when sending or
  membership changes are off, and `alert=receipt-not-egghead` when the catalogue no longer
  knows a plan that the webhook still did.
  An invoice for zero raises none. While membership changes are off, nobody looks up
  whose plan it is, so that alarm can name a payment of another site.

**Before setting a moment:**

1. Sending and membership changes are both on in production, and both have been read back
   there. The best proof is a receipt for one of our own plans. If one of them is off when
   the moment comes, Rails is silent, we only raise alarms, and nothing sends those
   receipts later.
2. Run `pnpm receipt:dry-run`. It asks Stripe for every plan that hasn't ended, also the
   ones that wait for a payment, and looks up who would get the receipt. It reads only,
   with the settings of `pnpm renewal:dry-run`, and prints:
   - counts, and in `problems` the ids of the plans whose receipt wouldn't go out. It ends
     with 2 if there are any. That list has to be empty. A plan whose first payment
     hasn't gone through can be in there without an owner. Look again a day later: by
     then it's paid or over.
   - `otherSitePrices`: every price of the plans it counts as another site's. A person has
     to look at each one. The webhook turns away payments for a price of ours that's missing
     from the catalogue, as another site's and without an alarm, and nobody would send
     those receipts. The daily check names such a plan only if our database has its owner.

**A new moment counts only once both sides have been read back with the same value.** A
setting changes nothing until that side has been deployed again, so pick a moment at least
an hour ahead. This is what happens when only one side has the new value:

| Only this side has it | First moment     | Second moment    |
| --------------------- | ---------------- | ---------------- |
| Rails                 | **nobody sends** | both send        |
| web                   | both send        | **nobody sends** |

In Rails each service has settings of its own, and the receipt is decided in the worker
for the `critical` queue. So set the moments there and read them back there. Set only on
Rails' web service, they do nothing, which is the row "web" above.

Nothing here can see what the other side has. When time runs short, move the moment, don't
hurry. Set the moments in production only.

**To see what Rails did,** look in that worker's own log. The logs of Rails' other services
don't have these lines:

- `stripe.receipt.enqueued`: Rails sends the receipt.
- `stripe.receipt.skipped` with the reason `sent_by_new_site`: Rails leaves it to us.
- `stripe.receipt.skipped` with `no_account_subscription`: Rails has no plan for that
  payment, so it sends none.

**The way back:** set `EGGHEAD_RECEIPT_OLD_PLANS_UNTIL` on both sides, at least an hour
ahead. Leave sending on until that moment has passed, the last receipts before it are out
and Rails' log shows that it sends again. Taking the first setting away instead moves the
past too. Rails sends only when it records a payment for the first time, and it records
them while we send as well, so an event that comes twice still gets no second receipt. But
one that reaches Rails for the first time after that would get one from both.

**So take the settings away only when no older payment job is left in Rails.** Look for
`RecordTransactionWorker` in the `critical` queue and among the jobs that wait to be tried
again. A payment Rails hasn't recorded yet can have its receipt from us already.

**To come back to us,** set the new, later first moment and take the second one away in one
deploy, on both sides. Never one after the other. With the old first moment alone, a late
event for a payment Rails has receipted gets a second receipt from us. With the new first
moment and the old second one, nobody can read the pair, and every payment raises an alarm
until the second is gone.

## The daily check

`egghead-subscription-receipt-check` runs at 8:00 in the morning, Los Angeles time. It takes
the paid invoices of 50 hours from Stripe, up to two hours before the run, and looks for
each one's row, 50 invoices in a step. What it can't read it tries once more five minutes
later. It reads only.

Every morning leaves one of these lines, so a morning without any means that nobody looked:

- **`receipt=receipt-check`:** every payment that needed a receipt from us got one, or its
  owner is erased. `leftOut` says how many weren't ours to receipt, and why. Look at it when
  it jumps: `rails` (Rails sends it), `no-plan`, or the job's own words for another site's
  plan, an amount of zero, or paid by hand.
- **`receipt=receipt-check-disabled`:** sending is off and no first moment is set, so nobody
  expects a receipt from us. If that's a surprise, a setting got lost.
- **`alert=receipt-missing`:** at least one didn't. The line names the invoices, each with
  the reason. `missing` is the full count, and there's a line for every 40 of them (`line`
  says which one):
  - `no-row`: we never sent one.
  - `unread`: Stripe, the owner or the row couldn't be read, or the event can't be. An
    event without a readable invoice is named by its own id.
  - `not-recognised`: our database has an owner for the plan, but its price isn't in the
    catalogue. So the webhook and the job take it for another site's, and nobody sent it.
  - `owner-unknown`: one of our plans, but the Stripe customer is deleted and nobody wrote
    down who billed them. If it was Rails, Rails sent the receipt.
  - anything else is the state of its row.
- **`alert=retries-exhausted` with that function's name:** nobody has looked. Run it again.

Each payment is looked at on two mornings, also when the clocks change, so a missing
receipt is named twice, and one run that didn't happen loses nothing. After two in a row,
a day of payments is never looked at.

**After a moment has moved,** it can also name an invoice that Rails has receipted since: we
took it on and failed, and only then did it become Rails' to send. Our row still says so, on
both mornings. If Rails' log has the receipt, there's nothing to do.

It runs while sending is on, and as soon as a first moment for the plans Rails still bills
is set. On the first two mornings after switching sending on, it also names payments from
before that: they had no receipt from us either.

What it can't see:

- a plan of ours that neither the catalogue nor our database knows. `otherSitePrices` of
  the dry run shows its price;
- whether Rails has the same moments as we do. After each change, compare `rails` in
  `leftOut` with what Rails logged for the same hours. Once the 50 hours lie wholly after
  the first moment, and there's no second one, `rails` has to be 0. Anything else means
  that our side has lost the first moment. If Rails still has it, nobody sent those
  receipts;
- whether sending is on, once a first moment is set. The check runs either way then, and a
  morning without a payment for us looks the same;
- whether a mail arrived: `sent` means that Postmark took it. Or whether somebody got two;
- whether an `erased` mark is right.

A `no-row` or `released` invoice can still get its receipt. Fix the cause, then rerun the
failed run in Inngest, or send the Stripe event again if there is none ("Resend a delivery"
in [CHECKOUT.md](../CHECKOUT.md); within 24 hours of the first delivery that can start
nothing). The other states are final.

## Switching it on

1. Apply `migrations/0001-subscription-receipt-claim.sql` and grant the renewal job's
   database user SELECT, INSERT and UPDATE on it.
2. Set `EGGHEAD_RECEIPT_SEND_ENABLED=true` on egghead-web (with `SEND_EMAILS=true`).
   `RENEWAL_DATABASE_URL`, `STRIPE_SECRET_TOKEN`, `POSTMARK_API_KEY` and
   `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` are the renewal job's existing settings.

Rollback: unset the flag. Invoices paid while it is off get no receipt; nothing replays them.
With a moment set for the plans Rails still bills, go [the way back](#plans-rails-still-bills)
first.
