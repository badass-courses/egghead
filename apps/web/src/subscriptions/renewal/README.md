# Yearly renewal notices

Default off. This packet does not apply DDL, fill mapping tables, change environment
variables, send mail, or disable the Rails cron.

## Rails contract

Sources in egghead-rails:

- `app/workers/account_subscription_renewal_worker.rb:12-27` selects
  `AccountSubscription.yearly.enabled.upcoming_renewal`. One approved difference: Rails
  also writes to a `past_due` plan, and we don't. A failed payment needs the mail about
  the payment, not one that says the plan renews soon.
- `app/models/account_subscription.rb:2,21,26,35-36`: interval year; status trialing,
  active or past_due; cancel_at_period_end false; current_period_end between the
  Chicago day's first and last second, 15 calendar days ahead.
- `config/schedule.yml:10-12`: 00:10 America/Chicago, every day.
- `app/mailers/renewal_mailer.rb`: account.owner, not Stripe billing email.
  Subject and from address are copied verbatim. The sentences about Discord, Twitter
  and the course survey are out of the text, here and in Rails.
- Both complete as-sent bodies in `templates.ts` come from Rails ActionMailer
  6.0.6.1 rendering the mailer, the complete `responsive_email` layout and its
  pinned Premailer delivery interceptor (1.12.0 / Premailer 1.19.0), with the actual
  `config/initializers/premailer.rb`: preserve_styles=true and remove_ids=true. The HTML
  wrapper, inlined styles, 600px container, copy/typos and CRLF text trailing
  newlines are preserved. Six synthetic Rails-rendered fixtures compare complete
  bodies, sender, subject, tag and classification, not fragments.
  Desk ruling: null, empty or whitespace-only stored names use “there”. Every
  nonblank stored name is used exactly as stored, including surrounding whitespace
  and all words. The blank fallback is an explicit approved difference from the raw
  Rails empty-string fixture; the original Rails fixtures remain unchanged.
  No stored recipient snapshot. Postmark receives the tag once, as API Tag
  `RenewalMailer.reminder`, plus X-egghead-classification `transactional`.
  There is no duplicate X-PM-Tag custom header.

Stripe GETs use the existing restricted GET scope, API version 2024-06-20, no caching.
A current_period_end envelope bounds the list to the target UTC date plus 30 hours;
local Chicago-date filtering remains authoritative. This avoids scanning historical
canceled subscriptions on every cron. Live GETs verified this filter under the pinned API.
Selection uses the shared egghead catalogue plus metadata veto. Every item must
be annual (one year), with one consistent period end; mixed/unknown shapes fail
closed. Each send refreshes the subscription and customer, and rechecks eligibility.
A read-only catalogue audit on 2026-12-01 scanned 51 recurring Stripe prices:
34 matched the catalogue, including 20 one-year prices and no multi-year prices.
The remaining matched cadences were one, three or six months.
Each run also scans the previous two Chicago notice days: an eligible subscription
with no journal row can receive its notice 14 or 13 calendar days before renewal.
Every subscription is isolated: exhausted pre-claim/runtime step failures are counted
as failed and the batch proceeds. Inngest can retry pre-claim steps; later runs can
catch up absent rows, but never reclaim any existing row.

## Whose day it is

Rails and web read the same two settings, by the same rules (`renewalDays` in `policy.ts`).
Both are Chicago days, written `YYYY-MM-DD`.

| Setting                     | Meaning                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| `EGGHEAD_RENEWAL_FIRST_DAY` | The first notice day that's ours. Rails sends nothing from that day on.                     |
| `EGGHEAD_RENEWAL_UNTIL_DAY` | Optional. The first day that Rails sends again. From then on we only send for plans we own. |

A value nobody can read, only the second day, or a second day that isn't after the first
never means that nobody sends: Rails sends as before, we don't, and
`alert=renewal-cutover-day-invalid` says so, also while sending is off.

Rails is silent on our days whether we send or not. So if one of our days comes and
`EGGHEAD_RENEWAL_SEND_ENABLED` or anything else that allows sending is off, that's
`alert=renewal-day-not-sent`. Fix it within two days, and the run catches up by itself.
That goes for our last days too: on the until day and the day after it, our run still
makes up for them. Rails never looks back, so nobody else would.

**Plans we own stay ours after the until day.** Rails doesn't know a plan that was bought
here. It leaves out one that has moved to us only with `EGGHEAD_OWNERSHIP_ROUTING=1` on the
worker that sends the notices. **Without that setting both sites write to those people.**
Turn it on before the first plan moves that Rails bills. If it isn't on yet, turn it on in
the same deploy that sets the until day there.

So sending has to stay on here, and `renewal-day-not-sent` comes every night if it's off.
We read whose plan it is from the marker on its customer in Stripe, as it was at 00:10
Chicago time, when both runs start. A plan that moves to us a day later has had Rails'
notice and doesn't get a second one from our catch-up. All other plans end as
`left-to-rails` in the log and in the counts.

**Don't let a plan move from midnight Chicago time until Rails' run for that day has
finished.** Rails asks who has the plan at the moment it gets to it. If its job is late, that
isn't 00:10. Then both sites could write, or neither. The run has finished when that worker's log
has `job.completed` for `AccountSubscriptionRenewalWorker`, from after 00:10 that day. Without
that line, nothing moves. After a `job.failed` it's tried again, so wait for the next
`job.completed`.

**A marker nobody can read** is `alert=renewal-owner-unreadable`, and we don't send. Rails
counts such a plan as its own and writes. Before you repair the marker, look at the plan's
notice day. If it's today or one of the two days before, look in Rails' log whether it wrote
to that plan. If it did, repair the marker only after our run two days after the notice day.
Otherwise our catch-up writes a second time.

**On each morning after the until day,** look in Rails' log for `renewal_owner_unavailable`.
For such a plan Rails couldn't ask Stripe who has it. It sent nothing, only warned, and never
looks back. If the plan is Rails', send that notice by hand (see "Rails' last run", case 2).
If it's ours, we have sent it or the next runs do.

**A new day counts only once both sides have been read back with the same value,** and
before Rails' run at 00:10 Chicago time. A setting changes nothing until that side has
been deployed again. This is what happens when only one side has the new value:

| Only this side has it | First day        | Until day        |
| --------------------- | ---------------- | ---------------- |
| Rails                 | **nobody sends** | both send        |
| web                   | both send        | **nobody sends** |

In Rails each service has settings of its own, and the notice is decided in the worker for
the `default` queue. So set the days there and read them back there. Set only on Rails'
web service, they do nothing, which is the row "web" above.

Nothing here can see what the other side has. When time runs short, move the day, don't
hurry.

**Set the days in production only.** Any other deployment that has them, but may not
send, raises `renewal-day-not-sent` every night.

EGGHEAD_RENEWAL_FIRST_DAY is required for sending.
Catch-up never crosses before that watermark: earlier days belonged to Rails and
have no CB journal rows. Missing/malformed watermark alerts before reads and sends
nothing. If sending is enabled before that day, a lower-level warning is queued.
Never backdate it, or catch-up could duplicate previously sent Rails notices. The one
exception is a last day on which Rails sent nothing at all, see below.

### Rails' last run

Rails sends for the last time at 00:10 Chicago time on the day before our first day. If
that run fails, Sidekiq tries it again. But from midnight on Rails is silent, also in a
retry, and we don't look at days before our first. So look at Rails' log for that day in
the morning, while Rails can still send:

- `subscription.renewal_batch_started` with `renewal_count`: how many it found.
- `subscription.renewal_reminder_sent`: one line for each notice, with the plan's
  `account_subscription_id`.

As many lines as it found, or a count of 0: done. Fewer can be right too, because Rails
leaves out a plan that has moved to us, and one whose owner it couldn't read
(`stripe.worker.ownership_refused`). Otherwise find out why, and let Rails finish before
midnight. **A retry starts from the beginning.** So when some notices have gone out, don't
let it run again. Delete the retry and go on with the second case.

If it's past midnight and notices are missing, it depends on whether Rails sent any for
that day:

1. **Not one line: we send that day.** Set EGGHEAD_RENEWAL_FIRST_DAY one day earlier, here
   and in Rails, and read both back. That has to be live here before our run on the second
   day after the missed one, the last run that looks back to it. That run makes up for the
   missed day. Notices we have sent since are in the journal, so nobody gets a second one.
2. **At least one line: Rails sends the rest, by hand.** Leave the first day where it is,
   or our catch-up mails everybody Rails has already written to. In Rails, take the yearly
   plans that are enabled, not cancelled, and renew 15 days after the missed day. Leave out
   the ids that have a line, and those that have moved to us. Send
   `RenewalMailer.reminder` for each one left, after the block list check below.
   The settings stop only the nightly job, not this mailer. Compare the list with
   `pnpm renewal:dry-run` for that day first, and have a second person look at it. This is
   a send to customers, so it needs its own approval.

## Recipient evidence

Imported subscriptions: GrantSubscriptionMap -> active imported root entitlement
-> organization membership with explicit hasAccountOwnerRole -> current CB user.
Membership and user Rails identities must agree. Individual root beneficiaries
without organizations can name the user directly. Multiple owners fail closed.

Native subscriptions: MerchantSubscription.identifier -> Subscription.fields.ownerId
-> current CB user. The merchant customer, when present, must match the fresh
Stripe customer's id and that owner. Both owner chains, when present, must agree.
An untouched Rails Subscription projection with no ownerId is not a native chain:
the importer assigned its merchant customer to an arbitrary last membership.
No new recipient-map table and no billing-email fallback.

Requires the existing imported grant map to be operator-filled. New purchases
depend on checkout preserving the existing fields.ownerId contract. Missing,
conflicting or unimported ownership stays closed and must appear in dry-run review.
Every owner-mismatch is counted and listed by suffix in the run report, raises an
existing-channel alert, and sets activationBlocked=true. It is not a routine silent skip.

## Durable no-resend state machine

`absent -> claimed -> sent | erased | disabled | rejected | provider-error | ambiguous`.

`failed` is a batch/alert receipt for a final failed step, not a terminal journal row:
an absent row must remain eligible for catch-up. A claim acknowledgement lost after
commit may still leave a row; the next read refuses it, never reclaiming it.
`stuck-claimed` names a persisted claimed row, not another write state.
The unused `suppressed` state has been removed from the unapplied DDL.

The primary key is subscription plus current period end. A persistent
RenewalNoticeSubscription mutex row serializes claims for that subscription, including
different period ends. Within the transaction, an existing sent/claimed/ambiguous row
within ±2 Chicago calendar dates blocks the new claim. The indexed UTC envelope is
filtered by Chicago dates, including DST, not elapsed 48-hour arithmetic.
The claim transaction commits before any provider call. MySQL transaction methods
are used, not prepared START TRANSACTION statements. There is no lease, TTL, DELETE,
reclaim, or automatic resend. Existing
claimed rows mean potentially sent, even if the process died before calling mail.
Unknown provider outcomes and receipt-update failures produce an ambiguous signal.
A COMMIT acknowledgement lost after commit also cannot lead to a second send.

Each committed claim permits **at most one automatic send attempt**, not exactly-once
email delivery. Only the separately approved reset of a confirmed provider error can
start a fresh claim; sent, claimed and ambiguous rows must never be reset.
An operator must investigate claimed/ambiguous rows against provider evidence.
**Before anybody sends a notice by hand, ask the block list the way the job does:**
`blockListAnswer` in `delivery.ts`, with the owner's address today, the plan and its owner.
Such a row can belong to somebody who has been erased, and by hand nothing checks.

- `false`: free, so send it.
- `true`: blocked, so no mail.
- It throws: no answer. Send nothing, and find out why.

Don't just look for the address on the list. A lifted address is still on it, and that
member would be left out without anybody noticing.

Never clear a claim merely because a run failed. Preserve the journal on rollback.
Postmark 401/403/429 are our authentication/authorization/throttle failures:
provider-error, with renewal-provider-error alerts, never labelled bad recipients.
Other explicit 4xx rejection bodies with positive ErrorCode are recorded as rejected.
Neither state is automatically retried; both remain visible on replay without another
provider attempt. Unknown/error/malformed responses remain ambiguous.

The run-scoped provider circuit is `closed -> open` after the first provider error,
including a persisted error seen on replay. Remaining candidates are not attempted or
claimed, and later discovery windows are not opened. The final report and unresolved
scan still run. Unclaimed candidates remain eligible for catch-up after recovery;
the failing row needs the explicit operator reset below.

Failures, owner mismatches, ambiguities, stuck claims, clear rejections and provider
errors are collected without emitting inside candidate steps. One memoized
`renewal-report` end-of-run step emits through `subscriptions/alerts.ts`, deduplicating
by code/suffix/day, so ordinary Inngest replays do not re-emit failure alerts.
Alerts contain suffix only, never email or exception text. Counts and owner suffixes
are in the summary. Unexpected function failures use the shared retries-exhausted
alert through a renewal wrapper that names `yearly-subscription-renewal`, not the
cron timer event.
A separate indexed journal scan keeps alerting on old claimed/ambiguous rows outside
the catch-up horizon. Batch attempt counts and unresolved backlog counts are separate;
a failed scan alerts and reports scanFailed instead of pretending the backlog is empty.

`rails-baseline.json` is a sequential, read-only Rails export for 30 notice days,
2026-11-02 through 2026-12-01: 135 eligible cohorts, including 13 on the chosen parity
day. That is 16 effective days, about 8.4 a day, minimum 6 excluding the partial
boundary day (November 16 has one remaining cohort). The fifteen subsequent days
have at least six each; the artifact does not hide the boundary count of one.
This is **expected cohort activity, not delivery history**. Current period-end
roll-forward means this snapshot cannot reconstruct past delivered notices.
A zero current-day discovery against this positive baseline queues
renewal-unexpected-empty and blocks activation review. This is an anomaly alarm,
not a claim that zero is impossible or that mail was definitely missed. Discovery
below two candidates on any scanned day also queues a lower-level
`renewal-low-count` warning against this positive baseline. A one-candidate warning
alone does not block activation. Refresh the
aggregate with `fixtures/rails-baseline.sql` when reviewing the baseline; retain counts
only and use a read-only environment-credential wrapper, never a URL in argv.

## Renewal-specific suppression

The named `sendRenewalNotice` transport is separate from generic delivery.
The desk superseded the original shared-transport requirement: generic sendEmail
must never allow this exception. The small Postmark-wiring duplication is intentional.
Purpose: **subscription-renewal**, not marketing and not a sign-in link.
Fresh tombstone lookup, no cache, by the owner's address today. A tombstone suppresses
unless liftedAt is valid, not in the future and not followed by a new erasure. Then one of
these must hold too:

- The renewing subscription.created is strictly later than the lift. Equal is denied.
- The lift names the Rails account that owns the plan (`railsReturnedUserId`). This is the
  access bridge's rule (`access/account-lift.ts`). It covers a member who already had the
  plan when their address was lifted.

A lift for another account opens no older plan, so one the erased account owned stays
suppressed. So does an older plan whose owner has no known Rails id, or whose address was
lifted by a sign-in, which names no account.

**No answer is not a no.** A lookup that fails, a row that can't be read, an unusable key,
or a plan that starts later than our clock never sends, and never counts as erased either.
The same goes for a lift or a return that lies ahead of our clock, if it would open the
plan once the clock gets there. A new erasure is looked at first and always blocks, also one
from before such a lift, and one row that blocks wins over any other. If the same person
keeps getting no answer while the database is fine, look for a lift with a date in the
future and correct it.

The job asks before the claim: without an answer it throws, there is no row, and the step
tries again. When the tries run out, that's `alert=renewal-failed`, and the next two days'
runs catch up. The transport asks again after the claim, because somebody may have been
erased since. If that second lookup gives no answer, the row becomes `ambiguous`, or stays
`claimed` if that can't be written either. Both raise an alert. Each time, the log has a
`subscription.renewal` line with the plan's suffix and the status `blocklist-unreadable`.
A missing or unusable suppression key stops the job before it opens a connection.
No tombstone mutation or consent inference.

The transport applies the fresh subscription-bound check itself. It independently
checks the default-off flag, SEND_EMAILS, runtime and suppression key before rendering
or sending. A successful response must prove Postmark ErrorCode 0 and a message id;
unknown responses remain ambiguous. Generic mail must not gain this exception.
The erasure-suppression packet (PR 105) lands first; its mandatory all-tombstone check
must still refuse the same lifted person for generic mail.
**Pending until PR 105 lands:** add the in-packet regression with
`isSuppressed: async () => false` and prove generic mail still refuses the erased
person. The private composition check passes against committed PR105 source, but
that is not evidence that the dependency has landed; no skipped test hides this gate. Erased notices are counted in
the batch; per-notice logs contain only subscription suffix and status. Off means
no rendered recipient preview, Stripe reads, connection, journal claim or send.

## Dry run and parity

`pnpm renewal:dry-run YYYY-MM-DD [rails.ndjson]`

Inject STRIPE_SECRET_TOKEN (GET-only), RENEWAL_READER_DATABASE_URL (SELECT-only),
and EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY. No writer credential is needed.
The command calls `renewalReadDependencies`, not the send-capable constructor.
Its object contains eligibility/recipient read ports, a suppression predicate and
close; it has no sender, journal or raw database handle. Construction reads no
writer URL, Postmark key or delivery-enable flag and requires a read-only database
session. An old boolean-mode call to the send constructor refuses before connecting.
The journal is explicitly **not checked**, allowing this probe before its DDL.
Output is IDs and suffixes only, never email, name, HMAC, tokens or Stripe rows.
Save live output privately with mode 600, not in fixtures or Brain.

Rails NDJSON rows: subscriptionSuffix (last eight), ownerUserId (Rails id or null).
Optional sourceId is ignored by comparison. Use Rails' exact yearly/enabled/not
canceling predicate and the same chosen Chicago day plus 15 calendar days.
Compare both subscription suffix and owner. Collision or difference fails parity;
an eligibility match with erased/owner-mismatch rows is not launch authorization.
Unavailable recipient tables produce owner-unavailable rows, never guessed identities.
A `payment-failed` row is a plan Rails writes to and we don't. It counts as a match.
The parity result reports eligibilityMatches separately; matches still requires owners.
The dry run does not consult the journal and is not a definitive send list.

## Operator activation, separately approved

1. Review and apply only `migrations/0001-renewal-notice-claim.sql`; never at deploy.
   The second statement uses IF NOT EXISTS, but does not upgrade an existing table:
   inspect its columns, enum and indexes against this file first. The first statement
   remains intentionally fresh-only. If one table already exists, apply only the
   missing statement by hand after review, rather than replaying the entire file.
   Runtime needs SELECT, INSERT and UPDATE on RenewalNoticeClaim and
   RenewalNoticeSubscription, SELECT on the
   existing identity and suppression tables. No DELETE or schema permission.
2. Verify the grant map and scoped ownership imports, native checkout owner fields,
   and fresh suppression table/key. Resolve dry-run mismatches first.
3. Provision RENEWAL_DATABASE_URL on the same approved CB database, Stripe restricted
   GET credential, Postmark key, suppression key and normal Inngest configuration.
4. Compare with Rails before a first day is set. Run the dry run with Rails' list for
   each of the 15 days before the planned first day and the 15 days after it. Repeat all of
   them the day before it. Rails picks its plans by its own copy of the renewal day, which
   can be older than Stripe's. A member whose day has moved could get two notices around the
   change, or none. So for every difference, have Rails read the plan from Stripe again, or
   write down why it's right. Review suppressed and unknown owners too.
5. Land PR 105 and reprove generic refusal. Set EGGHEAD_RENEWAL_FIRST_DAY to the same day
   here and in Rails, and read both back (see "Whose day it is"). The new journal cannot
   deduplicate an old Rails send; do not backdate the day. On the morning before the
   first day, check Rails' last run (see "Rails' last run").
6. Only egghead-web production can send. With separate approval, turn off Stripe’s
   upcoming-renewal email and enable EGGHEAD_RENEWAL_SEND_ENABLED=true in the same
   step. Verify SEND_EMAILS=true. Checkout stays open.
7. Verify Inngest registered yearly-subscription-renewal with
   `TZ=America/Chicago 10 0 * * *`, then monitor counts and journal outcomes.

Rollback:

1. Set EGGHEAD_RENEWAL_UNTIL_DAY to the same coming day here and in Rails, and read both
   back. Rails sends from that day on, and no day has two senders.
2. On that day, see in Rails' log that it did send. If Rails sent nothing at all, move the
   until day to a later, coming day on both sides before our next run. That run makes up
   for the missed day, for up to two days. If Rails sent even some, don't move it; find the
   missing members by hand.
3. Leave sending on. Plans we own still get their notices from us, and our run on the until
   day and the one after it make up for our last whole days. Switched off, every run raises
   `renewal-day-not-sent`, even if there was nothing to send: a run that may not send can't
   know.
4. Keep the tables and all rows.

To come back to us:

1. Not before our run on the day after the until day has finished without errors. New
   settings before that end the catch-up for our last days. **That also goes for our own
   plans later on:** set the new first day only when today's run is through, and nothing from
   today or the two days before has failed or is still open. Otherwise wait, or send those
   notices by hand.
2. Set a new first day that is still to come. Set it first, or change both settings in one
   deploy, on both sides. **Never remove the until day first.** With the old first day
   alone, the days that Rails has sent count as ours, and catch-up mails those members a
   second time. Make it the next day: a run before it sends nothing, not even for plans we
   own.
3. As long as the old until day still stands next to the new first day, that's a pair that
   makes no sense: Rails sends, we don't, and `alert=renewal-cutover-day-invalid` says so.
   Remove the until day on both sides and read both back before the new day comes.
   **If that didn't happen in time, don't just remove it.** Rails has sent for its plans that
   day and nobody for ours. In the same deploy, move the first day to the next coming day.
   Then find our own plans from the missed day and send those notices by hand.
4. Check before that day that sending is on.
5. Never move the first day backward.

## Explicit recovery of provider errors

This is an operator action with separate approval and a credential that permits the
narrow reset; the runtime still has no DELETE permission. It is not automatic
reclaim, and is forbidden for sent, claimed, ambiguous or rejected rows.

1. Disable the renewal flag and let active runs finish. Fix and verify the Postmark
   credential or throttle condition without sending a customer notice.
2. Look up the reported eight-character suffix privately. Require exactly one
   matching subscription; a suffix collision means stop. Inspect its period-end
   and `provider-error` state. Verify that this classification came from this
   implementation's 401/403/429 path and proves the provider did not accept the attempt. Never infer non-delivery from a timeout.
3. Set the verified suffix and period-end parameters, start a transaction, lock its
   persistent mutex row and inspect the row again. This is a manual procedure,
   NOT a batch script; inspect each result before proceeding:

```sql
SET @notice_suffix = 'SFX8HERE'; -- replace with the verified suffix
SET @notice_period_end = 0; -- replace with the verified period-end seconds
START TRANSACTION;
SELECT RIGHT(subscriptionId, 8) AS suffix
FROM RenewalNoticeSubscription
WHERE RIGHT(subscriptionId, 8) = @notice_suffix FOR UPDATE;
SELECT RIGHT(subscriptionId, 8) AS suffix, periodEnd, state
FROM RenewalNoticeClaim
WHERE RIGHT(subscriptionId, 8) = @notice_suffix
  AND periodEnd = @notice_period_end FOR UPDATE;
-- Proceed only for exactly one mutex row and one provider-error claim.
DELETE FROM RenewalNoticeClaim
WHERE RIGHT(subscriptionId, 8) = @notice_suffix
  AND periodEnd = @notice_period_end AND state = 'provider-error';
SELECT ROW_COUNT() AS reset_rows;
-- COMMIT only if reset_rows = 1; otherwise ROLLBACK and investigate.
```

4. Retain an operator receipt with suffix, period and non-acceptance evidence, not
   customer data. Keep the mutex row. Re-enable only after the normal activation
   checks pass. The next run catches up the reset and untouched rows if still in
   its current/previous-two-day windows. Older rows need a separately reviewed
   recovery; never backdate the watermark to force a resend.

## Checks

- `pnpm renewal:test`: DST/date edges, statuses, cancellation, ownership,
  duplicates, crash ambiguity, tombstone/lift ordering and no-send dry run.
- `RENEWAL_MYSQL_TEST_URL=mysql://.../fresh_test pnpm renewal:mysql-test`:
  explicit fresh local MySQL only; creates fixture tables without IF NOT EXISTS.
  Use a disposable container and remove that run's recorded container id afterward.
- `pnpm check`, `pnpm build` (or the relevant web build with its read-only DB prerequisite).
- `fixtures/render-rails.rb`: regenerate from an explicit Rails checkout with the
  fixture Gemfile/lock, then format generated TS/JSON with pnpm exec oxfmt.
  Needs Ruby 3.2 or newer.
  It runs real ActionMailer and the Premailer delivery hook without Rails app boot,
  database access or delivery. An empty helper stands in only because the renewal's
  no-unsubscribe layout invokes no application helpers. Fixture source SHA256s and
  renderer versions are recorded in `fixtures/rails-rendered.json`.
  Install fixture gems outside the repo; point BUNDLE_PATH and TMPDIR at disk-backed
  scratch, never a literal /tmp path. This does not add Ruby to the app runtime.
