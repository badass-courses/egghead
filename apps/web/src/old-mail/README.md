# Links in mail already sent

All routes are off by default. Pause sending during the change. Every sender
must check the local marketing list. Keep the existing unsubscribe pages,
receiver and comparisons working.

## Before the switch

1. Finish outstanding deletions and readbacks on their pinned code. Deploy
   erasure support first. Get separate approval for the manual SQL in
   `migrations/0001-old-mail.sql`. Verify the six columns, primary key,
   block and contact indexes, and zero rows before loading. Re-pin any
   erasure plans. Both erasure tools accept a database without this table.
   Both old-mail routes use `MARKETING_LIST_DATABASE_URL`. Follow the
   [list login checks](../marketing/README.md#the-sites-login-for-the-list)
   before enabling them. Those checks cover locks on `egghead_User`,
   `egghead_ErasureSuppression` and `egghead_MemberEmailChange`.
   Also verify that this login can take shared locks on
   `egghead_MarketingDeliveryLink` and `egghead_LegacyIdentityIndexLock`.
   The loader and erasure tools keep their own logins.
2. Prepare one private, headerless UTF-8 TSV per mailing, final newline
   included, on Linux tmpfs in an owned 0700 folder with mode 0600. Keep it
   out of Git, logs and backups. In order, the nine fields are full delivery
   ID with padding, contact or empty, provider number or empty (ignored),
   UTC day, `newsletterN` or `campaignN`, recipient suppression HMAC, recipient
   marketing HMAC, same address today (`1`, `0`, `-`), sent or delivered
   (`1` or `0`). Use the site's normalization and keys. Omit both hashes
   together if no usable address exists.

   Record the provider check start (`PROVIDER_CHECK_START_UTC`) before
   reading the list of deleted people. Confirm by contact and address that
   the provider has removed everyone on that list. Finish the check before
   starting the export. Record the export start (`START_UTC`) before its
   first read. Keep both UTC times and the confirmation with each file's
   checksum. Reconcile counts against the source for every mail.

3. Use the marketing operator environment and `MARKETING_WRITER_DATABASE_URL`.
   Take a fresh export after the last send. Dry-run each nonempty file.
   Check its SHA-256 and counts against the export before approving its plan.
   For each file run the following commands separately.

   ```sh
   pnpm marketing:old-mail --file "$FILE" --captured-at "$START_UTC" \
     --provider-check-started-at "$PROVIDER_CHECK_START_UTC"
   pnpm marketing:old-mail --file "$FILE" --captured-at "$START_UTC" \
     --provider-check-started-at "$PROVIDER_CHECK_START_UTC" --apply --plan "$PLAN"
   ```

   The plan binds the database, cutoff, both start times and file contents.
   Start the provider check more than five minutes after the last recorded
   deletion. A new deletion requires a new check and a fresh export. Both runs
   check the key markers. During apply, each batch of up to 250 takes a
   shared lock on the deletion timestamp and checks the block list, including
   lifted blocks.
   An interrupted run may have committed batches. Rerun the dry run. Stop
   on stale input or a changed mapping. Only an explicit change from
   matching to different addresses (`1` to `0`) can update a stored link.
   The loader reseals the original contact in the same transaction.
   Confirm zero pending, reconcile written and existing counts, and dispose
   of the files. Never import a prefix, a bare provider number or an address
   without both hashes. Investigate every `noBlockHash` and `neither` count.

4. Apply the agreed per-IP firewall limit on egghead.io to **POST**
   `/api/old-mail/address` only. Verify a 429 with retry and Support.
   Mail app POSTs to `/api/old-mail` must still work. After a typed stop
   commits, the site checks recent new entries on `MarketingOptOut_refused`.
   `old-mail-volume` signals high volume and `old-mail-count` a failed read.
   Neither changes the receipt. The app stores no IP.
5. Preserve the email host and certificate. Route to `/api/old-mail` with
   `Host: egghead.io`. Replace viewer-supplied `x-egghead-mail-path` with
   the original path only and `x-egghead-mail-key` with the private origin
   secret matching `EGGHEAD_OLD_MAIL_ORIGIN_KEY` (at least 32 characters).
   To rotate, deploy the new key and set `EGGHEAD_OLD_MAIL_PREVIOUS_ORIGIN_KEY`
   to the old key. Wait for the origin to accept both, update the edge,
   verify propagation, then remove the previous key. Both keys have the same
   minimum length. The primary key is always required.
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

An empty 200 for a one-click POST means the site saved the stop, the
provider accepted it while reports were enabled, or an erasure block
already covers the recipient. Count each unknown request by delivery month,
including retries.
If it cannot be forwarded, return an empty 404. If the provider request
fails and there is no local save, return 503 so the mail app can retry.

A matching current owner can stop both contact and address. For a contact
with no member or direct link, keep the address too when the export agrees
and no move or block rules it out. That lets a later signup inherit
the stop. If a different person signs up at a reused address without a
recorded move, we cannot distinguish them from the original reader. They
inherit the stop too.

A recorded move away from the address of an unclaimed contact keeps the
stop on the contact alone. A move into the address counts only if it came
after the mail. A move back has its own UTC time and reverses the two
address hashes, so it counts as an arrival at the original address.
If the delivery time is unreadable, count any arrival.
The same contact-only rule applies to conflicting links or a link
to a missing member. Count these with `old_mail_contact_only`. For a moved
address without a contact, show the address form in a browser. A mail app
gets 200 only when the provider accepts the request. Otherwise it gets 503.
`old-mail-moved` indicates forwarding was unavailable. Preserve erasure
blocks in all cases.

Follow the erasure runbook to prove **both** marketing identifiers before
deleting an account. A delivery link never proves ownership of refusals or
saved choices.
The erasure receipt records `deliveryLinksCheckedInSql` for the exact
six-column layout. MySQL checks the shape of every row in bounded batches.
Unexpected formats stop the pass. A changed layout gets the full text scan.
Time a read-only batch on PlanetScale after loading, before the first deletion
relies on it. Verify the scan and per-person locks fit their time budgets.

Before moving traffic, use a real test delivery absent from the local
delivery table. Verify that the report creates a new `customerio-webhook`
refusal. Check that the provider rejects an invented delivery.
If forwarding is configured while reports are off, `old-mail-reports`
alerts only on an unsubscribe. It cannot detect a wrong signing key.
Silence alone proves nothing. Forwarding requires both
`EGGHEAD_OLD_MAIL_FORWARD=true` and `EGGHEAD_MARKETING_CIO_REPORTS=true`
on each request. For a moved address without a contact, the provider
can accept the stop without a local save. Its report brings that stop
back to the site. Mail app requests keep their one-click body.
The button uses a standard one-click POST. Forward after the local commit,
including repeats. Valid unmatched mail app requests can also go directly
to the provider. Never forward typed addresses, blocked matches, credentials
or redirects. No provider job is queued.

A failed forward after a save keeps the receipt and logs
`old-mail-saved-forward`. Compare **all** open stops, including older rows
and repeated clicks, before sending. Check the sources `old-mail-contact`,
`old-mail-address` and `old-mail-typed`. Investigate each `old_mail_failed` alert and count
`old_mail_unmatched` by month only.

Exact outside destinations come from the separately reviewed public export.
Rebuild with
`pnpm exec tsx scripts/marketing-old-mail-targets.ts "$PUBLIC_FILE"` and
compare its output with `targets.json`. The pinned input has 1,354 links
and 1,351 distinct browser URLs. Only five tracking fields are discarded.
Unlisted outside targets go home. Links and images hosted on the provider's
own domains are outside this route.

For rollback restore the former origin first, verify it, then disable these
switches. Retain and reconcile local stops before any sending resumes. If the
former origin is unavailable, use the last working local handler.

On **2028-07-01 UTC** the loader and shortcut lookups expire. Stop imports,
drain requests and purge only `egghead_MarketingDeliveryLink` in approved
primary-key batches. Verify zero rows. Retain the actual refusals, address form and keys
needed by the other lists. Do not restore expired mappings from backups.
