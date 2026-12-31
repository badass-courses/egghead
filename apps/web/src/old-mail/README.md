# Links in mail already sent

All routes are off by default. Do not enable this during a send. A refusal saved
here takes effect in the local marketing list. It does not enqueue a provider
job. Any future sender must consult that list. Keep the existing unsubscribe
pages, receiver and comparisons working while the old account is open.

## Before the switch

1. Finish outstanding deletions and readbacks on their pinned code. Deploy
   erasure support first. Get separate approval for the manual SQL in
   `migrations/0001-old-mail.sql`. Verify the six columns, primary key,
   block and contact indexes, and zero rows before loading. Re-pin any
   erasure plans. Both erasure tools accept a database without this table.
2. Prepare one private, headerless UTF-8 TSV per mailing, final newline
   included, on Linux tmpfs in an owned 0700 folder with mode 0600. Keep it
   out of Git, logs and backups. In order, the nine fields are full delivery
   ID with padding, contact or empty, provider number or empty (ignored),
   UTC day, `newsletterN` or `campaignN`, recipient suppression HMAC, recipient
   marketing HMAC, same address today (`1`, `0`, `-`), sent or delivered
   (`1` or `0`). Use the site's normalization and keys. Omit both hashes
   together if no usable address exists. Record the UTC start of the export,
   before the first read. Reconcile counts against the source for every mail.
3. Use the marketing operator environment and `MARKETING_WRITER_DATABASE_URL`.
   The default cutoff is 2026-01-01 UTC. After the last send take a fresh
   export. Dry-run each nonempty file. Review the SHA-256 against the export
   and check the counts before approving its plan. Example for one file

   ```sh
   pnpm marketing:old-mail --file "$FILE" --captured-at "$START_UTC"
   pnpm marketing:old-mail --file "$FILE" --captured-at "$START_UTC" --apply --plan "$PLAN"
   ```

   The plan binds the database, cutoff, start and bytes. Both runs check the
   key markers. The capture must start over five minutes after the last
   recorded erasure. Each batch of up to 250 takes a shared lock on that
   stamp during apply and checks the block list, including lifted blocks.
   An interrupted run may have committed batches. Rerun the dry run. Stop
   on changed mappings or stale input and investigate before retrying.
   Confirm zero pending, reconcile written and existing counts, and dispose
   of the files. Never import a prefix, a bare provider number or an address
   without both hashes. Investigate every `noBlockHash` and `neither` count.

4. On egghead.io protect **POST** `/api/old-mail/address` with the existing
   firewall at ten per IP per ten minutes. Require an approved 429 retry
   response with Support. The limit must not cover mail app POSTs. The site
   also checks the last ten minutes of new `old-mail-typed` originals via
   `MarketingOptOut_refused`. At 100, show retry and Support. Concurrent
   requests can cross that threshold together. No IP is stored here.
5. Preserve the email host and certificate. Forward to the single origin
   path `/api/old-mail`. Replace viewer-supplied `x-egghead-mail-path` with
   the original path only and `x-egghead-mail-key` with the private origin
   secret matching `EGGHEAD_OLD_MAIL_ORIGIN_KEY` (at least 32 characters).
   Drop cookies, query, credentials and referrer. Pass Origin, Content-Type,
   method and body. Disable caching, request logging and tracing of URLs,
   headers and payloads along the entire path, including outbound requests.
6. Rehearse on a separate protected host, isolated database and no sends.
   In local runtime only, `EGGHEAD_OLD_MAIL_REHEARSAL_ORIGIN` may replace
   the mail host origin for the button. Keep forwarding disabled. Prove
   redaction with synthetic links first. Change only the host on a private
   sample of real GETs and inspect Location without following. Test known
   and expired forms, the pixel, a wrapped question, both mail app encodings,
   retries, deletion and limits using only test recipients for writes.

## Operation

Turn on `EGGHEAD_OLD_MAIL_LINKS=true` only after approval of the wording,
schema, load, firewall and rehearsal. Beta stays closed. The pixel writes
nothing. GET and HEAD never submit a choice. The question on
`email.egghead.io` posts back to that delivery. Unknown browser links go to
`https://egghead.io/unsubscribe` with no identifier. Its form posts directly
to the site. A valid typed address gets the same receipt whether or not
there is an account. Support verifies ownership independently before reviewing
the source and time of a mistaken typed stop. End only that verified stop
and its proven copies. Preserve other refusals and erasure blocks.

Known one-click POSTs commit locally before returning an empty 200. Store
separate contact and address refusals when they agree. If they disagree or
ownership changed, keep the contact and count `old_mail_contact_only`.
With no usable contact, keep just the address. Follow the erasure runbook
to prove **both** marketing identifiers independently before deleting an
account. A delivery link never proves ownership of refusals or saved choices.
The erasure receipt records `deliveryLinksCheckedInSql` for the exact
six-column layout. MySQL checks the shape of every row in bounded batches.
Unexpected formats stop the pass. A changed layout gets the full text scan.
Time a read-only batch on PlanetScale after loading, before the first deletion
relies on it. Verify the scan and per-person locks fit their time budgets.

Only while the provider account is open, enable the separate
`EGGHEAD_OLD_MAIL_FORWARD_MISSES=true` after confirming its response with a
test recipient. An unknown full delivery ID goes to the original unsubscribe
endpoint with the original one-click body. No credentials or redirects.
A failure or three-second timeout returns 503. Investigate `old_mail_failed`
and reconcile every exception. Count `old_mail_unmatched` by month only for
two full weeks. Decide whether to load 2025 with `--since 2025-01-01` before
closing the account. Disable forwarding at closure. Thereafter an unmapped
one-click request gets the same 200 but cannot record a stop.

The click signature is unavailable. Exact outside destinations come from
the separately reviewed public export. Rebuild with
`pnpm exec tsx scripts/marketing-old-mail-targets.ts "$PUBLIC_FILE"` and
compare its output with `targets.json`. The pinned input has 1,354 links
and 1,351 distinct browser URLs. Only five tracking fields are discarded.
Unlisted outside targets go home. Links and images hosted on the provider's
own domains are outside this route.

For rollback restore the former origin first, verify it, then disable these
switches. Retain and reconcile local stops before any sending resumes. After
closure roll back to the last working local handler instead. On **2028-07-01
UTC** the loader and shortcut lookups expire. Stop imports, drain requests,
purge only `egghead_MarketingDeliveryLink` in approved primary-key batches
and verify zero rows. Retain the actual refusals, address form and keys
needed by the other lists. Do not restore expired mappings from backups.
