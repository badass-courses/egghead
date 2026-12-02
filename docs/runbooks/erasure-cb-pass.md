# CourseBuilder erasure pass

**Review candidate only. No production reads or writes have run in this packet.** The desk routes the next review before Lockjaw runs the live dry run. Switchboard approves the particular delete set and receipt SHA before any apply. Only version-3 operator receipts from this revision are accepted. Earlier version-1/2 receipts are not reusable.

## Groups and evidence

Identity is the shared `suppressionHmac` / `normalizeSuppressionEmail` contract, never SQL email equality. A chunked payload census matches active suppression HMACs against `User.email` and Account email-bearing fields. The checked-in Account schema has no dedicated email column; the reader handles an email column when present, email-shaped provider identities and structured fields. It does not claim to reconstruct opaque or expired provider history. A raw non-ASCII candidate email, or a difference from ASCII-only case folding, blocks deletion. Account creation is compared with the Axiom erasure time when that column exists. An Account created after erasure is a return signal; a dated Account from before erasure is not held merely for being OAuth. Missing Account creation time produces `OAUTH_ACCOUNT_CREATION_UNKNOWN` for a known erasure time. The checked-in Account schema lacks that column, so custody must not invent it. JWT sign-ins with no recorded evidence cannot be reconstructed.

Erasure time comes **only** from the custody-approved event file below. CB tombstone `createdAt` is load metadata, not an erasure date. Rails `updated_at` and Mailkick `created_at` are not substitutes.

The six mutually exclusive groups are:

1. **Returned:** with a known erasure date, CB creation or observed sign-in/session/progress/purchase activity after it, or a newly created Stripe subscription. An undated extant session is conservatively held here, not certified as a dated return. Stripe charge dates alone never prove a return.
2. **Paid:** a live Stripe subscription (`active`, `trialing`, `past_due`, `unpaid`) takes precedence over dated return signals. Recent purchases or paid charges that are not known refunded also hold the person. Stripe cancellations, endings and renewal dates never count as returns.
3. **Delete:** only clean users with no other hold. Its count is the exact proposed delete set, never blocked users.
4. **Erasure time unknown:** no traceable event authority. Never delete, even with no observed activity; billing alerts/live counts remain visible.
5. **Charged after erasure:** at least one **paid** Stripe charge created after a known erasure event, even if the subscription was later canceled or a refund already occurred. This group takes precedence over paid/returned. Charges are deduplicated by Stripe charge ID per CB user, and the public total deduplicates the same charge across users; unpaid attempts are neither counted nor alerted. Counts describe observed charges, not the amount still owed in refunds. Refund decisions belong to Switchboard; this CLI never refunds.
6. **Held: unresolved coverage:** users otherwise eligible for deletion with unresolved identity, schema, finance or payload blockers. They are not written and do not stop clean users. `blockerCounts` reports the number of affected users per code; the same person can contribute to several codes. Shared-tombstone ambiguity always moves **every** matching CB user here, regardless of their other group. Per-user keyed `subject` values distinguish them without exposing CB IDs; Stripe identities/evidence are keyed by CB user, never HMAC alone.

Other held groups keep their blocker details. Unknown identity schema or an unscannable table can conservatively hold all affected candidates when scope cannot be established. Three-per-second CB creation/import ambiguity remains a whole-run refusal, not a coverage hold.

Receipts include aggregate date histograms, CB creation versus tombstone dates, tombstone versus verified Rails erasure dates, and exact-timestamp clusters. Tombstone load clusters are informational warnings only, as approved by the desk once event authority was explicit. They never affect grouping. Three or more identical **CB user creation** timestamps are an ambiguity signal, not a claim that an import caused them. Ambiguous CB creation/import dates produce `IMPORT_SHAPED_DATES_REQUIRE_REVIEW`, exit 2 and no applyable plan. Returned/paid/delete counts are left unclassified in that diagnostic receipt; the independently known unknown-time count and activity aggregates remain visible.

Unknown-time activity facts are aggregates only: observed auth/session/progress/device/purchase/subscription records or sign-in/verification markers, records showing none since import, and an unknown boundary/time count. These are observed records, not a claim to reconstruct expired or unrecorded history. An empty observed history is counted as none observed since import; it does not establish expired or unrecorded history. With records present, the script does not equate CB `createdAt` with import time or claim a missing boundary proves inactivity. The current access-delta projector deliberately preserves Rails user creation dates (`rails-access-delta.ts`), so those dates cannot establish the import boundary. A verified optional import boundary in the evidence model can support that comparison; the supplied Rails exporter does not invent one.

Every live-subscription, post-erasure-charge or recent-charge-with-unknown-time fault contains the target's keyed HMAC prefix. Each receipt target lists its live-subscription count. Nonterminal subscription is not proof that money was collected; investigate the `charge_after_erasure` alert and provider records as a support fault. The CLI never cancels, refunds or sends anything.

## Read pipeline and scale

No Stripe call happens inside a DB transaction. There is no production full-database row snapshot.

- Identity/payload discovery selects primary keys plus text/JSON columns in keyset pages of 250 rows. It scans **all text columns**, including policy tables. The identity census runs first; later pages also follow exact CB/provider references, including JSON keys and references known only from the Rails handoff. Plans are built per target and merged with cross-target overlap checks, not by repeatedly processing a whole database. A matching email in an unmapped column is a blocker. Unknown identity columns on mapped tables are blockers too.
- Subsequent data reads use candidate user/member/customer/charge/purchase keys. `IN` inputs are chunked to 100 keys; result pages remain bounded. Payload hits are re-read by their **entire** composite primary key, not its first component.
- The reader retains matching keys and target row closures, not unrelated payload pages. Unrelated rows containing a target email are held for review, never assumed to be owned by that target.
- Stripe lists customers **by candidate email**, including original and normalized forms, and follows known CB/Rails customer IDs and Rails subscription IDs. It lists subscriptions and charges from the earlier of the known erasure event or 365 days before the receipt, for those customers. Only charges within the recent-year window contribute to the separate recent-unrefunded hold. There is no account-wide customer scan. HTTP is GET-only, rejects redirects and pins `2024-06-20`.
- HTTP 429 gets bounded exponential backoff with `Retry-After`; exhaustion remains a named failure, not an empty billing result.
- Partial/missing Rails identity coverage or an unsupported transitional subscription state yields incomplete Stripe evidence. The production planner can actually reach `Stripe evidence missing`; it is not a pre-filled zero.
- Dry receipts measure payload scan, per-target read times/row counts and planning time, record remaining attestation validity, and flag scans over 15 minutes as `DISCOVERY_MAY_EXCEED_ATTESTATION_WINDOW`. One-hour custody windows can be exhausted by full scans or repeated composite-key pages; the script does not renew them. Native timings are not PlanetScale/Vitess query-plan or throughput proof. Custody should stop and revisit the plan if observed scan cost leaves insufficient execution time.

Relation filters may be unindexed, so their scans are **always unlocked**. Before using their results, the transaction re-reads each row by its complete primary key with `FOR UPDATE` and requires identical contents. No non-primary filter is locked. A two-connection native test proves that an unrelated membership can be updated while an unindexed `userId` relation is read and its target rows locked. This does not prove Vitess query plans or prevent newly inserted matching rows; the external writer/DDL quiet state is still required. Per-user reads and exact-key locks have a 10-second budget. Mutation calls have a 15-second budget and per-action readback an 18-second budget, with remaining-budget query timeouts. The 20-second PlanetScale transaction limit still needs live observation. Slow preflight reads refuse an unproved transaction budget rather than holding broad locks. Normal writers and DDL changes must be quiesced for apply; no code in this packet stops them.

## First handoff: schema and hashed candidates

Lockjaw supplies a pinned source attestation before even the preparatory read. `ERASURE_CB_DATABASE_URL` comes from `egghead-cb::live_reader_url`, `ERASURE_STRIPE_READ_KEY` comes from `egghead::stripe_read_key` with read-only grants verified by custody, and the suppression key keeps its existing bytes. Inject secrets into environment, never arguments or printed lease output.

Source attestation JSON, mode 0600 in a private directory:

```json
{
  "verifiedBy": "Lockjaw",
  "branch": "main",
  "credentialId": "<provider-credential-id>",
  "credentialBinding": "<HMAC commitment described below>",
  "role": "reader",
  "livenessTable": "egghead_LessonProgress",
  "verifiedAt": "<UTC ISO timestamp>",
  "expiresAt": "<UTC ISO timestamp>"
}
```

`credentialBinding` is the exported `keyed(connectionUrl, suppressionKey)` calculation, done in custody memory without printing either value. It binds the exact credential-bearing URL, not just its host. The role, branch and credential ID are Lockjaw's control-plane-verified facts. The script does not query PlanetScale's control plane or treat an environment label as authentication. An attestation is at most one hour old, unexpired, and pinned by its file SHA. Dry run requires `reader`; apply requires a separately minted `readwriter` attestation.

```sh
pnpm erasure:cb \
  --source-proof "$PRIVATE_RUN/reader.json" --source-sha "$READER_PROOF_SHA" \
  --out "$PRIVATE_RUN/prepare.json"
```

This intentionally returns exit 2 (`SCHEMA_AND_RAILS_EVIDENCE_REQUIRED`). It creates a HMAC-only `<out>.candidates.json` and a fresh `<out>.live-schema.sql`. The latter comes from `SHOW CREATE TABLE`, with data-only auto-increment counters removed. **Lockjaw must compare it with the checked-in `apps/builder-egghead/test/fixtures/live-schema.sql` and have any schema drift reviewed.** Do not silently refresh the fixture in code. The second read takes the approved capture as `--schema-file` and refuses if the current schema differs. The approved receipt pins that schema again for apply.

Always use new output paths. Existing files are never overwritten. Candidate handoffs contain full HMACs because Rails needs them; aggregate receipts use keyed prefixes. Both are private operator artifacts, not outward publications.

## Rails read and erasure-date authority

The desk reports that Axiom `egghead-rails` retains `user.deletion_started` events from February 2026 onward. Those events contain the original email before scrambling. The desk/Lockjaw hashes in memory and emits only HMAC/time rows. This packet does not query Axiom.

The custody authority format is:

```json
{
  "version": 1,
  "approval": "<custody review reference>",
  "records": [
    {
      "hmac": "<64 lowercase hex characters>",
      "erasedAt": "2026-06-01T12:34:56.000Z",
      "source": "axiom-deletion-started"
    }
  ]
}
```

One reviewed record per HMAC. Omit untraceable/expired events; absence means unknown time. Preserve the original event-to-person review in custody, not emails or raw user IDs in this artifact. Pin the exact file SHA. No source date is synthesized for older tombstones.

After review, Lockjaw runs `scripts/rails-erasure-cb-evidence.rb` with `rails runner` in the approved Rails environment, with:

- `ERASURE_CANDIDATE_FILE`: the exact first handoff.
- `ERASURE_DATE_AUTHORITY_FILE` and `ERASURE_DATE_AUTHORITY_SHA256`.
- `ERASURE_RAILS_EVIDENCE_OUT`: a new private output path.
- The existing suppression HMAC key in environment.

The script uses a read-only Postgres transaction and silences SQL logging for the read. It resolves users from current email HMACs and the original Mailkick identity association, never SQL email equality. It inspects `users.stripe_customer_id` **if that column exists**; the checked-in Rails schema has no such column. It also reads legacy subscriptions, owned accounts and their subscriptions, sellable purchases and gifts. It exports no emails, names or Rails user IDs. Customer/subscription lineage is inside an AES-GCM-encrypted evidence file, bound to the candidate-file SHA. Missing/ambiguous people or dates remain explicit. Gift/refund ambiguity is held conservatively, not treated as a proven refund.

This Ruby read has not been executed against production in this packet. Schema differences or association failures return a named read/authority failure rather than partial zeros.

## Reviewed dry run

```sh
pnpm erasure:cb \
  --source-proof "$PRIVATE_RUN/reader.json" --source-sha "$READER_PROOF_SHA" \
  --schema-file "$PRIVATE_RUN/approved-live-schema.sql" \
  --rails-evidence "$PRIVATE_RUN/rails.sealed" --rails-sha "$RAILS_EVIDENCE_SHA" \
  --out "$PRIVATE_RUN/dry.json"
```

The receipt names the six groups, coverage-code counts, per-table counts, per-target keyed prefix/live count/findings, aggregate date/activity facts and timings. A sealed plan contains exact CB user IDs/HMACs. Both outputs are mode 0600 and exclusive-create. The standard SHA-256 of the receipt's exact bytes is the approval pin. Its `expectedDeleteCount` is automatically the actual delete set size; there is **no `--expected` or default of 113**. Coverage/date refusal returns exit 2. A completed dry read is not apply authorization.

The receipt records the original Rails evidence SHA and pins the erasure-authority SHA. Apply requires a **fresh Rails read captured within 15 minutes**, using that same immutable authority file and candidate list. Its fresh evidence SHA is recorded in the journal. Changed authority, source branch, schema, exact delete identities, rows or delete count requires a new reviewed dry run; refreshed billing facts that change a delete decision refuse rather than widening the set. Held users' Stripe changes are reported without stopping unrelated approved deletes; they never expand this run's delete set. Held CB rows are checked separately from Stripe observations.

## Row policies and finance

The fixed policy list lives in `erasure-cb-model.ts`. Target-owned authentication, profile/preferences, grants, device/feed/personal tokens, progress, roles, comments and survey rows are removed. Membership roles follow only the target's own membership keys. Any purchase or related membership in a non-personal organization blocks for human review, including team/bulk purchases. Shared personal organizations, seller/authorship contributions, unknown columns/payloads and overlapping target rows also block.

Invites to other people remain, with only the erased inviter/user/email fields anonymized. Purchase transfer history remains for retained purchases, with only the erased source/target user link anonymized. It is not deleted as a side effect of keeping the money record.

Money rows keep amounts, dates, status/refund state, product/seller attribution, tax geography and **all Stripe `cus_`, charge, subscription and checkout-session identifiers**. Only personal fields/links are nulled or tombstoned. Money `fields`/`payload`/`metadata` are cleared only for the reviewed scalar identity-only key set, retaining an embedded `stripeCustomerId` if present. Readback compares these JSON fields by their decoded value so MySQL whitespace normalization cannot create a false failure. Unknown finance keys or malformed JSON hold that user, never crash the whole run. Merchant event payloads require field-level review. Nonempty retained Invite or another member's OrganizationMembership `fields`/`payload`/`metadata` are blocked for review rather than silently left behind.

`Purchase.userId = NULL` is supported by the published CourseBuilder purchase schema, including nullable nested `user`. The contract suite executes that schema. The installed adapter's charge lookup/status update resolves the charge and purchase IDs without requiring the buyer. Its **bulk coupon** reader requires a real nested user, which is another reason bulk/team cases block. This is source/schema evidence, not a promise that every future consumer is tested.

Non-null buyer references use a fixed synthetic erased-user row, with no accounts, sessions, grants or deliverable email. The apply creates/verifies that sentinel only when non-null references actually need it, checks that it has no authentication/grant/membership bindings, and refuses a collision. The receipt explicitly counts an expected auxiliary User insert; the journal verifies its actual count. Unchanged money fields do not cause no-op updates. It is not a real person's dangling user ID. Retained provider IDs remain resolvable by privileged Stripe operators; this is the requested financial retention, not irreversible anonymization across Stripe or a legal-compliance certification.

Tax and royalty scope from the first review remains: Rails `TaxReportService`/`AdminMailer` use financial amounts/fees/dates, provider lineage, product and geography. Tally's producer reads Rails transactions/seller routing, not a CB buyer-identity join. No CB finance adapter contract is invented here.

## Apply, only after Switchboard's specific go

1. Confirm the reviewed code, date/schema/finance findings and exact dry-run SHA.
2. Restore a real data-bearing PlanetScale backup into `erasure-backup-...`. A schema-only branch is not a backup. Custody verifies data readback and recovery counts. Use the real backup snapshot creation time, not an invented cutoff.
3. Observe a naturally newer production liveness witness after that snapshot, **then** quiesce normal writers and DDL through their owning desks. The script does not stop them. Capture the fresh read-only Rails evidence in that quiet state.
4. Mint a short-lived, branch-scoped **readwriter**, never admin/app credentials. Its source attestation binds its branch, actual provider credential ID and exact URL commitment. Revoke it immediately after the run.
5. The backup proof binds `sourceBranch` and `sourceCredentialId` to that writer, not to the backup's password. Fields: `verifiedBy: Lockjaw`, distinct backup `branch`, actual backup `createdAt`, fresh `verifiedAt`, `restoredFromBackup: true`, `dataReadbackSha256`, `approval`, `destroyPolicy: 7 days after clean readback`.
6. The apply independently checks a production liveness fact: the newest timestamp in the attested allowlisted high-churn table must be **strictly newer than backup creation**, not future-dated. Allowed witnesses: User/lesson/resource-progress update time or merchant-event creation time. Lockjaw chooses and verifies an appropriate live table; an empty/stale witness refuses. The script's own synthetic sentinel is excluded. Do not create a fake witness or change timestamps to pass. Capture naturally occurring production activity after backup creation, before quiescing writers.

```sh
EGGHEAD_ERASURE_OPERATOR=Lockjaw pnpm erasure:cb --apply \
  --source-proof "$PRIVATE_RUN/writer.json" --source-sha "$WRITER_PROOF_SHA" \
  --schema-file "$PRIVATE_RUN/approved-live-schema.sql" \
  --rails-evidence "$PRIVATE_RUN/fresh-rails.sealed" --rails-sha "$FRESH_RAILS_EVIDENCE_SHA" \
  --receipt "$PRIVATE_RUN/dry.json" --receipt-sha "$APPROVED_DRY_SHA" \
  --sealed-plan "$PRIVATE_RUN/dry.json.sealed-plan" \
  --backup-proof "$PRIVATE_RUN/backup.json" --backup-sha "$BACKUP_PROOF_SHA" \
  --out "$PRIVATE_RUN/apply.jsonl"
```

Each delete/update uses a fixed-policy table, exact primary key, bound values and `LIMIT 1`; the only auxiliary insert is the counted synthetic sentinel. Each expected affected-row count is one. One transaction per user checks targeted drift and every planned mutation/readback, with the user removed last. A failure is journaled with its specific code **before rollback**. A rollback/journal/commit transport failure does not falsely certify that nothing committed; recount before any recovery decision. Earlier users may already be committed. There is no blind retry or resume.

Final data readback re-inventories/pins the schema, repeats the full HMAC/email/payload census with every original deleted HMAC forced into the search set, and requires zero remaining identity or email-bearing payload hits. A lifted tombstone cannot hide a deleted person's residual email. Incomplete rediscovery or schema drift fails; retained financial provider identifiers are not email matches to erase. It also requires zero original delete-set users and unchanged held CB data. Held billing transitions are journaled, not fatal to completed deletes; billing unavailability is explicit. Only clean data readback starts the backup's **7-day** destruction clock, recorded as `destroyAfter`. Failed/partial runs keep the backup. Destruction is a later custody action, never automatic here.

Lifecycle: `evidence-required -> dates-reviewed -> dry-run-pinned -> backup/branch-verified -> delete-set-recount -> per-user-lock/read/write/readback -> commit -> final-readback`. Refusal never promotes a held user. Errors go to `journal-cause -> rollback-requested -> stopped`; an uncertain commit goes to recount, not automatic replay.

## Recovery after partial apply

There is no old-receipt replay or automatic resume. Users committed before a failure stay committed; failure of user N does not imply users 1 through N−1 rolled back. Keep the backup and journal, and do not start its destruction clock on a stopped run.

1. Verify journal commit acknowledgments and actual DB readback, including uncertain commits. Rediscover with the prior deleted HMACs as well as current active tombstones; any residual personal payload requires review, not just a zero User count. Record already-erased users from the prior plan/journal separately, never add them back to the remainder.
2. Capture fresh Rails evidence bound to the newly discovered candidate handoff. An old receipt must refuse: it no longer matches the candidate/delete set.
3. Produce and review a new receipt for only the remainder. Its delete count plus the prior journal's verified committed count must equal the original approved set, or explain the changed hold/drift before asking for approval.
4. After the new specific go and custody/backup checks, apply only that remainder. Reuse the existing valid synthetic sentinel if required; do not count or touch already-erased users again. Keep the original journal, old receipt and new receipt together.

The native partial-failure test commits user 1, fails user 2, proves old receipt refusal and the count reconciliation, then applies only user 2 through a fresh receipt. Both need non-null financial buyer references: the sentinel is inserted once, then verified rather than duplicated. This proves the local recovery protocol, not a live recovery authorization.

## Verification and boundaries

`pnpm erasure:cb:mysql-test` runs native MySQL table-policy tests and the CLI suite. It requires a dedicated local Unix socket or an explicitly loopback-only disposable URL. It never consumes `DATABASE_URL`. Fixtures create/drop only uniquely named fixture databases. The CLI happy-path test launches the actual entry point in a child process with a test-only fetch preload; it never calls Stripe. The existing `db-tests` MySQL-service job now runs the contracts and this native suite, and triggers on erasure code/schema/core/config changes.

`pnpm erasure:test` includes Stripe/schema/receipt contracts. Run `pnpm check`, native tests, Ruby syntax and workflow lint before commit. Live PlanetScale scale/TLS/grants, real Stripe response/rate behavior, concurrent writers and the Rails/Axiom read still require the routed operator proof. Fixtures do not certify those.

The provider-copy and restore findings remain in the first packet's report. Customer.io suppression is conditional; Kit's directly enqueued sync is disabled; Typesense, historical analytics and log purge are not guaranteed by Rails deletion. The Rails archive's latest-erasure scrub gate does not enforce arbitrary RDS/PlanetScale restores. The proposed Rails-to-CB notification/access-delta follow-up is still separate work, not built or deployed by this packet.
