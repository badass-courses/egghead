# Payment receipts for CB-owned invoices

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

- The invoice link goes to `https://egghead.io/profile`, not `/invoices`, which
  CourseBuilder has not built (owner ruling, Piston 2026-12-18, option 3). `/profile`
  needs a log in and shows the latest invoice. Move `RECEIPT_INVOICES_URL` back when
  `/invoices` exists.
- First or renewal comes from the invoice's `billing_reason` (`subscription_create` is
  first). Rails counted every transaction on the account, so a returning buyer's new
  subscription got the renewal subject there and gets the first-invoice subject here.
- Amount and date are the invoice's `amount_paid` and `status_transitions.paid_at`
  (Rails: the balance transaction's amount and time). USD only; anything else alerts.

Same as Rails: the renewal subject names the Stripe price's `interval` only. Rails stored
`plan.interval` and never read `interval_count`, so quarterly Pro (a month price with
`interval_count` 3) says "A new month to learn with egghead.io". The fixture renders it.

## Flow

The webhook publishes `invoice.payment_succeeded` as a billing signal only when CB owns
the event. `egghead-subscription-payment-receipt` then:

1. skips when writes are blocked, the event is Rails-owned, or sending is off;
2. reads the invoice and subscription fresh (restricted GET key) and keeps only ids and
   numbers: paid, amount above zero, USD, the same subscription and customer, egghead
   catalogue;
3. resolves the owner with the renewal recipient rules (never the Stripe billing email).
   A first invoice waits up to six five-minute sleeps for checkout to write the owner;
   a renewal never waits. No owner alerts `receipt-owner-missing`;
4. in one step: re-reads the owner, checks erasure suppression and renders the mail,
   then claims the invoice in `SubscriptionReceiptClaim`, checks suppression once more,
   calls Postmark once and records the outcome. The suppression rule is
   [the renewal notice's](../renewal/README.md#renewal-specific-suppression). Only that
   last check and the Postmark call sit between the claim and the record:
   - a suppression lookup, render or configuration error throws before the claim, and
     the step retries;
   - someone erased since the first check gets nothing: `erased`, which is final;
   - Postmark 401, 403 or 429 accepted nothing, or the last check couldn't be read: the
     claim is `released` and the step throws, so Inngest retries and takes the claim back
     (per-invoice concurrency 1).
     When the retries run out, `onFailure` alerts and the row stays `released`;
   - a 5xx, a network error or an unreadable reply may have been accepted: `ambiguous`,
     never resent;
   - any other row (`sent`, `erased`, `disabled`, `rejected`, `ambiguous`, or `claimed`
     after a crash) means this invoice is never mailed again.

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

## Switching it on

1. Apply `migrations/0001-subscription-receipt-claim.sql` and grant the renewal job's
   database user SELECT, INSERT and UPDATE on it.
2. Set `EGGHEAD_RECEIPT_SEND_ENABLED=true` on egghead-web (with `SEND_EMAILS=true`).
   `RENEWAL_DATABASE_URL`, `STRIPE_SECRET_TOKEN`, `POSTMARK_API_KEY` and
   `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` are the renewal job's existing settings.

Rollback: unset the flag. Invoices paid while it is off get no receipt; nothing replays them.
