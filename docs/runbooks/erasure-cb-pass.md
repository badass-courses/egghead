# CourseBuilder erasure pass

**Review candidate only. No production reads or writes have run in this packet.** The desk routes the next review before Lockjaw runs the live dry run. Switchboard approves the particular delete set and receipt SHA before any apply. Only version-9 operator receipts from this revision are accepted. Earlier version-1/2/3/4/5/6/7/8 receipts are not reusable; regenerate the pinned handoff rather than interpreting an old receipt.

## New confirmed erasure: check and re-arm account access first

Before any erasure, run the read-only `pnpm erasure:lift-check --hashes <private-subject-hashes-file>` against that newly confirmed subject's HMACs. Do not use the full historical ledger. It reports counts only; exit 2 means an active lift and names `pnpm erasure:rearm` as the next command. Errors also refuse. If a lift is active, obtain that erasure's completed Axiom episode or custody erase receipt, review and pin its bytes/scope, and run explicit re-arm before erase apply. Its authority event time must be strictly after the active lift. Recheck for zero active lifts afterward. See [the re-arm custody steps](./returned-payer-lift.md#explicit-approved-re-arm).

This event clock ends account access; it does **not** replace this pass's canonical-start erasure-time authority for classification. Re-arm clears lift/self-sign-in metadata and retains audit atomically. Bootstrap/top-up remains missing-only and never clears a lift; its receipt counts lifted HMACs seen in a replay. Re-erasure yields the same HMAC, so ledger capture time cannot reveal a new request. There is no runtime open-ask feed. Unconfirmed asks and a missed explicit re-arm remain operational residuals.

Yolk/Lockjaw own the external desk erase wrapper. They must call this repo's lift-check command and the required explicit re-arm step; do not edit an installed copy or assume this packet installs the external guard. Future CB-native erasure must use the shared re-arm operation, not an unchanged-HMAC upsert.

## Groups and evidence

Identity is the shared `suppressionHmac` / `normalizeSuppressionEmail` contract, never SQL email equality. Scan scope is the exact `egghead_` prefix **plus the six explicitly named owned writer tables below**; all other unprefixed tables stay ignored and are named in the receipt. A chunked payload census matches active suppression HMACs against `User.email` and Account email-bearing fields. The checked-in Account schema has no dedicated email column; the reader handles an email column when present, email-shaped provider identities and structured fields. It does not claim to reconstruct opaque or expired provider history. A raw non-ASCII candidate email, or a difference from ASCII-only case folding, blocks deletion. Account creation is compared with the Axiom erasure time when that column exists. An Account created after erasure is a return signal; a dated Account from before erasure is not held merely for being OAuth. Missing Account creation time produces `OAUTH_ACCOUNT_CREATION_UNKNOWN` for a known erasure time. The checked-in Account schema lacks that column, so custody must not invent it. `User.emailVerified` after the Axiom erasure date is a return signal, even without other rows. Any dated VerificationToken evidence after erasure, including its expiry, also preserves the user. Token email identity is matched by normalized HMAC, not SQL collation. JWT sign-ins leave no row and cannot be reconstructed; this scanner cannot prove their absence.

Erasure time comes **only** from the custody-approved event file below. CB tombstone `createdAt` is load metadata, not an erasure date. Rails `updated_at` and Mailkick `created_at` are not substitutes.

The six mutually exclusive groups are:

1. **Returned:** with a known erasure date, CB creation or observed sign-in/session/progress/purchase activity after it, or a newly created Stripe subscription. An undated extant session is conservatively held here, not certified as a dated return. Stripe charge dates alone never prove a return. A valid paid CB purchase linked to a new checkout session, with no old-subscription charge link, or a dated self-initiated Rails sellable purchase is return evidence, not an independent paid hold or evidence of an automatic renewal. Independent paid/live or charged-after-erasure evidence takes precedence over this group.
2. **Paid:** a live Stripe subscription (`active`, `trialing`, `past_due`, `unpaid`) takes precedence over dated return signals, including a proved self-initiated post-erasure purchase. Recent purchases or paid charges that are not known refunded also hold the person. Stripe cancellations, endings and renewal dates never count as returns.
3. **Delete:** only clean users with no other hold. Its count is the exact proposed delete set, never blocked users.
4. **Erasure time unknown:** no traceable event authority and no qualifying clockless binding authority below. Hold with one named reason; missing dates never supply authority. Billing alerts/live counts remain visible.
5. **Charged after erasure:** at least one **paid** Stripe renewal after a known erasure event, tied by an expanded invoice's `subscription_cycle` reason to a subscription known to predate erasure, even if it was later canceled or a refund already occurred. A proved new checkout or a charge on a subscription created after erasure is return evidence, not a historical-charge fault. Any live subscription or independent paid/charged-after-erasure signal wins the group label over return evidence; a new subscription's own charges alone do not set recent-paid evidence. Missing or contradictory charge-origin evidence is `CHARGE_ORIGIN_UNRESOLVED`, not an invented renewal fault; it prevents a proposed deletion and raises an investigation alert. Charges are deduplicated by Stripe charge ID per CB user, and the public total deduplicates the same charge across users; unpaid attempts are neither counted nor alerted. Counts describe observed charges, not the amount still owed in refunds. Refund decisions belong to Switchboard; this CLI never refunds.
6. **Held: unresolved coverage:** users otherwise eligible for deletion with unresolved identity, schema, finance or payload blockers. They are not written and do not stop clean users. `blockerCounts` reports the number of affected users per code; the same person can contribute to several codes. Shared-tombstone ambiguity always moves **every** matching CB user here, regardless of their other group. Per-user keyed `subject` values distinguish them without exposing CB IDs; Stripe identities/evidence are keyed by CB user, never HMAC alone.

Other held groups keep their blocker details. Unknown identity schema can conservatively hold affected candidates when scope cannot be established. Multiple suppressed identities produce a `MULTIPLE_SUPPRESSED_IDENTITIES_FOR_USER` hold only for that CB user. A text/JSON table without a primary key refuses the entire run with `UNSCANNABLE_TABLE:<table>`; it is not redistributed as a user hold. Three-per-second CB creation/import ambiguity remains a whole-run refusal unless every subject in the cluster has the desk-reviewed exception below. Unknown identity columns on an owned `egghead_` table still block globally, even if that table is outside the policy list; other applications' prefixes are ignored, never scanned.

Receipts include aggregate date histograms, CB creation versus tombstone dates, tombstone versus verified Rails erasure dates, and hour-coarsened cluster summaries. Exact seconds are used only in memory to detect creation clusters and apply reviewed exceptions; public histograms/cluster times are rounded down to the hour. Run metadata such as `asOf` can retain exact time, never user timestamps. Tombstone load clusters are informational warnings only, as approved by the desk once event authority was explicit. They never affect grouping. Three or more **CB user creations in the same second** are an ambiguity signal, not a claim that an import caused them. Ambiguous CB creation/import dates produce `IMPORT_SHAPED_DATES_REQUIRE_REVIEW`, exit 2 and no applyable plan. Returned/paid/delete counts are left unclassified in that diagnostic receipt; the independently known unknown-time count and activity aggregates remain visible.

A reviewed creation-cluster exception is a private JSON file `{ "version": 1, "approval": "<desk review receipt>", "subjects": ["<16-hex keyed subject>"] }`. `subjects` uses the receipt's `keyed(userId, suppressionKey).slice(0,16)`, not raw IDs or email HMAC prefixes. Pass `--creation-exceptions <file> --creation-exceptions-sha <SHA256>` on dry run and apply. Every person in a refused cluster must appear; a partial list does not clear it. The receipt records the pin/count and retains the cluster counts and hour-coarsened summaries. Apply refuses a changed/missing exception pin. The exception cannot supply a missing creation date or erasure time and does not clear any identity/billing hold. Lockjaw verifies the desk's review receipt before accepting the file.

Unknown-time activity facts are aggregates only: observed auth/session/progress/device/purchase/subscription records or sign-in/verification markers, records showing none since import, and an unknown boundary/time count. These are observed records, not a claim to reconstruct expired or unrecorded history. An empty observed history is counted as none observed since import; it does not establish expired or unrecorded history. With records present, the script does not equate CB `createdAt` with import time or claim a missing boundary proves inactivity. The current access-delta projector deliberately preserves Rails user creation dates (`rails-access-delta.ts`), so those dates cannot establish the import boundary. A verified optional import boundary in the evidence model can support that comparison; the supplied Rails exporter does not invent one.

Every live-subscription, confirmed-renewal, unresolved-paid-charge-origin or recent-charge-with-unknown-time alert contains the target's keyed HMAC prefix. Each receipt target lists its live-subscription count. Nonterminal subscription is not proof that money was collected; investigate the `charge_after_erasure` alert and provider records as a support fault. The CLI never cancels, refunds or sends anything. Each support fault is synchronously appended and fsynced immediately to `<out>.faults.jsonl` (exclusive-create, mode 0600), deduplicated by keyed subject/kind, included in the dry receipt or apply journal, and still printed as a structured event. Exit 4 at completion means support faults were observed, even if allowed work completed. The desk relays them; the CLI has no Rat King transport. A fault-write failure stops the run rather than losing the fault.

### Pre-Axiom own-login binding authority (desk policy)

The desk approved a second, clockless authority for already-erased people whose real address remains in CB. It is **not** a fallback timestamp or a wider delete. An unknown-time candidate qualifies for the existing reviewed delete only when all four conditions hold:

1. CB's generated `User.legacyRailsUserId` and `fields.legacyRailsUserId` agree on one canonical positive Rails id. The bridge stores this same field, not an alternate source id. That Rails user's **own-login** opt-out row carries the suppression HMAC. Contact-only, missing or malformed binding holds as `binding_unclear`. A collision of distinct Rails ids is `AUTHORITY_SOURCE_CONFLICT`, counted separately. An opt-out pointing at a missing Rails owner remains in the sealed binding facts with unresolved identity flags; it is never discarded to make the surviving identity look unique.
2. The bound Rails login matches `^user_\d+_[0-9a-f]{8}@example\.com$`, names are clear and `can_contact` is false. Another live Rails login with the same HMAC holds as `returned`. No email address is returned in the new binding facts.
3. No CB-native life **ever**: no Session, sign-in Account or verification token; no Purchase or MerchantCharge; no native Entitlement; no progress except `fields.source = rails_progress_import`; no authored/owned content, organization ownership or live-org seat. Unknown progress provenance is native/unproven, not an import. The reviewed LessonProgress schema has no import source field, so those rows hold. Known Rails delta entitlement source types are imported; unknown types hold. The desk additionally requires any UserRole/UserPermission row to hold as `cb_activity:<table>` because those tables have no import-provenance field. Comment/content authorship holds as `authored`; these reasons are counted separately for later desk review. An extant organization is conservatively live because this schema has no deleted/live flag. Reasons are `cb_activity:<table>` or `authored`.
4. No CB/Stripe active, past_due or trialing subscription (also retain unpaid conservatively), and no open Stripe dispute. `paid` holds known money in flight; missing/partial Stripe evidence, denied dispute permission, unknown dispute ownership or a read-budget failure is `stripe_unknown`, never an empty result. Disputes are read through bounded GET-only pagination, including guest charge identities, without a historical time cutoff. A present CB Subscription or MerchantSubscription needs independently validated status sources. The top-level status is mandatory; it cannot inherit a terminal JSON status when missing or null. Only `canceled` and `incomplete_expired` are terminal. JSON may omit the `status` key; that absence does not hold a row with a valid terminal top-level status. If the JSON key is present, both values must be valid, terminal and equal. Blank, null, unrecognized or numeric values, malformed non-null JSON metadata, or disagreeing terminal values hold as `stripe_unknown`. A recognized live state on either side holds as `paid`, even when the other side says terminal. Neither source masks the other. The reviewed MySQL MerchantSubscription status is an integer, so an extant row conservatively holds until a separately reviewed mapping exists; zero is not invented as cancellation.

The new authority cannot clear an existing safety hold. `recentPaid` evidence holds as `paid`, and the existing paid-charge, Rails-purchase, return and coverage classifications remain effective. The clockless deletion commitment is assigned only when those checks allow deletion and no candidate or batch blocker exists.

There is **no clock** in this predicate: Rails `updated_at`, CB `updatedAt`, import dates and creation clusters cannot make it pass. New clockless candidates are excluded from temporal creation/cluster gates; existing known-time authority keeps its original date checks. A partial Rails/billing read or candidate read-budget failure holds the entire new-authority batch, not just that subject. Apply's existing fresh evidence, locks, closure/receipt/source/schema checks and approval gates still apply. Suppression rows are never deleted or changed.

The existing sealed Rails v2 evidence adds per-HMAC binding facts: Rails id, login/contact source, scramble/names/contact flags and live-twin count, plus current single resolved Rails id and explicit unresolved-source flags. `preAxiomReadComplete` records successful completion of every read, not temporal/identity certainty; an actual read error emits no evidence. A separate Rails live-subscription count has no date requirement: nonzero holds as `paid`, missing/unreadable as `stripe_unknown`. Legacy temporal `coverage` stays unchanged. Missing billing dates cannot block this clockless route, and a fully read binding collision holds only that person; it does not become a partial-batch failure. The full nested recipient envelope must fit **150,000 bytes including its newline** before file or stdout emission; oversized evidence refuses, never truncates. The transport and inner authentication formats are unchanged. Older evidence has no binding facts and therefore cannot grant this new authority.

Axiom and custody authority still take precedence and their contracts/producers are unchanged. Unresolved custody/Axiom conflict cannot reach the clockless fallback. The desk also conservatively holds unresolved upper-bound-only custody as `custody_unresolved_upper_bound`, counted separately from genuine `AUTHORITY_SOURCE_CONFLICT`. Neither is silently upgraded into authority. If the current known-time capture has missing/ambiguous binding it holds `binding_unclear`; disagreement with CB's binding holds `AUTHORITY_SOURCE_CONFLICT`. The historic authority wire contains no Rails user id: current resolved identity is checked, never fabricated as an event's historic identity. Original authority files and source records remain unchanged. Aggregate receipts count `authoritySources` and `holdReasons`, with no new ids or addresses in those aggregates. The reviewed delete count and receipt SHA still go to Switchboard before apply.

## Read pipeline and scale

No Stripe call happens inside a DB transaction. There is no production full-database row snapshot.

- Identity/payload discovery selects primary keys plus text/JSON columns in keyset pages of 250 rows. It scans **all text columns on prefixed owned tables and the retained writer allowlist**, including policy tables and the explicit retained writer allowlist. Leading/trailing brackets, quotes, curly quotes, stars, pipes and backticks are stripped from extracted addresses; `%40`, `%2B`, `&#64;`, `&#x40;` and `&commat;` are decoded before matching. This same path runs during final rediscovery and before comparing mapped Invite `inviteEmail`/`acceptedEmail` for rewriting. Quoted-printable, base64 and `[at]` obfuscations are not automatically decoded; a clean readback is not arbitrary forensic decoding proof. The identity census runs first; later pages also follow exact CB/provider references, including JSON keys and references known only from the Rails handoff. Plans are built per target and merged with cross-target overlap checks, not by repeatedly processing a whole database. A matching email in an unmapped column is a blocker. Unknown identity columns on mapped tables are blockers too.
- Subsequent data reads use candidate user/member/customer/charge/purchase keys. `IN` inputs are chunked to 100 keys; result pages remain bounded. Payload hits are re-read by their **entire** composite primary key, not its first component.
- The reader retains matching keys and target row closures, not unrelated payload pages. Unrelated rows containing a target email are held for review, never assumed to be owned by that target.
- Stripe discovers customers with case-insensitive **Customer Search**, then HMAC-checks each returned email for exact normalized identity. Stripe documents `customers?email=` as case-sensitive, while Search string matching is case-insensitive ([list](https://docs.stripe.com/api/customers/list), [Search rules](https://docs.stripe.com/search)). If Search is unavailable/unsupported, stored-case and normalized list variants are attempted but `STRIPE_EMAIL_SEARCH_UNCHECKED` remains a counted per-user gap. Search can lag (normally under a minute, up to an hour in an outage) and is not read-after-write proof; custody must confirm checkout/customer writers are quiet and allow index catch-up before trusting the live read. Known CB/Rails customer and subscription IDs are followed independently. It lists subscriptions and charges from the earlier of the known erasure event or 365 days before the receipt, for those customers. Only charges within the recent-year window contribute to the separate recent-unrefunded hold. There is no account-wide customer scan. At the start of each dry/apply invocation, one customer-less `/charges` history scan covers all original candidates and records a scan-start time cursor. Subsequent per-user fresh reads **repeat email Customer Search** for that person, union newly found customers with known/discovered IDs, and read those customers, plus **one global `created[gte]=cursor` guest delta**, not the old history again. Inclusive cursor overlap and charge-ID deduplication prevent same-second gaps/double counting; matched deltas are retained for later candidates. The held-billing read also uses this same ledger. The initial scan pages all charges from the earliest relevant erasure/year boundary, matches `billing_details.email`/receipt email by normalized HMAC locally and discards unrelated identities. It is not a targeted Stripe query and may be expensive; custody must budget for it. No unrelated buyer data is persisted or printed. A paid guest row with no usable email cannot be assigned to any candidate: it contributes only to global `unattributedPaidGuestCharges`, never holds everyone. A guest JSON/charge shape mismatch is a run-level `STRIPE_GUEST_SHAPE_INVALID` error, not a coverage gap. A failed/unsupported guest read or invalid pagination still makes coverage unavailable for every affected candidate and produces counted `GUEST_CHARGES_UNCHECKED` gaps instead of silent zero. Paid charges with unresolved origin are separately held for investigation. Unpaid guest attempts alone do not cause a charge alert/hold. HTTP is GET-only, rejects redirects and pins `2024-06-20`.
- HTTP 429 gets bounded exponential backoff with `Retry-After`; exhaustion remains a named failure, not an empty billing result.
- Partial/missing Rails identity coverage or an unsupported transitional subscription state yields incomplete Stripe evidence. The production planner can actually reach `Stripe evidence missing`; it is not a pre-filled zero.
- A specific stored `cus_`/`sub_` read returning 400 or 404 (deleted, test-mode or foreign-account ID) records `STRIPE_ID_UNRESOLVED` for **that user**. A null financial identifier does the same; a missing User row is held as `USER_ROW_MISSING`, not a run-level date/parse failure. Other clean users can proceed. Authentication failures (401/403), exhausted rate limits and 5xx are **run-level failures**, including guest/Search and final held-billing reads; they never become empty billing or clean certification. A timeout inside one user's Search/subscription/charge reads records `STRIPE_READ_TIMEOUT` for that user. If a fresh apply read times out, that user becomes a retry hold while other users continue. Retry and deferred users join final held billing checks.
- A row scheduled for deletion with null `userId` and only payload/reference evidence records `OWNERSHIP_UNPROVEN`, never a delete. This does not forbid explicitly reviewed **anonymization** of Invite rows with null `userId` and a proven matching email/inviter.
- Dry receipts measure payload scan, per-target read times/row counts and planning time, record remaining attestation validity, and flag scans over 15 minutes as `DISCOVERY_MAY_EXCEED_ATTESTATION_WINDOW`. One-hour custody windows can be exhausted by full scans or repeated composite-key pages; the script does not renew them. Native timings are not PlanetScale/Vitess query-plan or throughput proof. Receipts also record initial Stripe/guest scan timing, discovery timing, guest cursor, globally unattributed paid charges, `projectedApplyMs` and remaining custody validity. The dry projection uses a fresh writer window, default one hour or a smaller explicit `--writer-window-ms`, not the reader attestation's already-consumed time. It counts the observed discovery cost once for apply's future discovery, then a 10-second count-preflight allowance plus the full 19.5-second transaction budget per proposed delete, twice measured per-person Stripe read cost and twice measured guest-page latency per delta. Apply's remaining projection excludes its already-finished discovery and checks the actual remaining writer/backup validity. `APPLY_WINDOW_PROJECTION_EXCEEDED` refuses before any mutation if the relevant projection exceeds that window. `--max-delete-users <positive-count>` seals a deterministic limited batch, ordered by keyed identity then ID; other deletable candidates become `BATCH_DEFERRED` holds. Apply pins the batch size and window. Later batches need fresh discovery/evidence and their own approved sealed receipt; there is no automatic batch cursor or old-receipt replay. A dry diagnostic returns exit 2 and no sealed plan. This is an estimate, not a bound on future Stripe bursts/latency; per-user attestation checks and partial-run recount still stand.

### Heavy users: bounded per-user holds, all-delete preflight

`--max-lock-round-trips` is configurable from 1 to **53**, default 53, and is pinned in the version-9 receipt as `maxLockRoundTrips`. **This is a query cap, not a 53-row cap.** Each lock query uses only a complete primary-key `IN` predicate with at most 100 keys, including tuples for composite keys. Receipt `primaryKeyBatchSize` is 100 and `maxLockRowsUpperBound` is the theoretical cap × 100 (5300 at default), not a promise that every user can consume that many rows. Apply uses the pinned cap if the flag is omitted; a changed value refuses.

The ceiling keeps the same budget arithmetic: reserve 2 seconds, assume 100 ms per query, and take the smaller of the 10-second read/lock allowance and the 18-second three-phase lock/write/readback allowance. Exact-key deletes and absence checks also batch up to 100; retained-row anonymizations remain individual, verified updates and consume one round trip each. The write/readback batch count must also fit the cap, so cheap locks do not conceal hundreds of individual updates. These are conservative assumptions, not measured PlanetScale guarantees; custody must lower the cap if observed cost demands it.

Dry traversal reports both `timings.lockedRows` and projected `lockingRoundTrips`, plus `mutationRoundTrips`. Complete PKs already loaded/locked are de-duplicated; remaining reference-hit reads are also grouped by table and full PK rather than re-reading each hit individually. Each fetched row is compared against its lock result, and repeated conflicting observations refuse. The traversal stops when projected locking queries exceed the cap. A write/readback batch count over the same cap also holds the user. `TOO_LARGE_FOR_ONE_TRANSACTION` moves that user to held while others proceed. Counts are lower bounds when `lockCostCountComplete` is false; no claim of exact full counts after early stop. Only User/suppression anchors are retained for that oversized subject, with explicit incomplete billing coverage; it is never part of the write plan. Apply re-counts **every proposed delete** before the first transaction, including again after initial Stripe/classification, and refuses the whole apply if any fresh count exceeds the cap. A per-transaction count guard still catches growth after that preflight; external quiescence remains necessary.

Relation filters may be unindexed, so their scans are **always unlocked**. They now read explicit physical-primary-key windows before applying an unindexed filter to the bounded ID set; an index fast path is used only when its complete order covers the filter and cursor. An empty filtered page advances by the physical window, not by matching rows. [The full read/index inventory and budget contract](erasure-cb-reads.md) lists every dry-path query family and fixture index. Named `DB_READ_TIMEOUT:<query-name>` holds contain no SQL or parameters. Candidate-local timeouts reconnect and let other candidates continue. Broad discovery/bootstrap timeouts after a complete identity census hold every established candidate because unread global coverage cannot prove anyone unaffected. If the census or earlier metadata cannot complete, dry mode writes a zero-delete, `readyForApply: false` non-approval diagnostic and exits 3; it is not an approval receipt or a Rails handoff. No timeout is increased and no DDL is added. Before using their results, the transaction re-reads complete primary keys in `IN` batches of at most 100 with `FOR UPDATE` and requires identical contents and cardinality. Composite keys use full tuples, not a wider prefix/userId predicate. Already checked rows are not locked again. No non-primary filter is locked, including the sentinel check: its userId predicates are read unlocked, then only any found rows are locked/rechecked by their complete primary key. A two-connection native test proves that an unrelated membership can be updated while an unindexed `userId` relation is read and its target rows locked. This does not prove Vitess query plans or prevent newly inserted matching rows; the external writer/DDL quiet state is still required. Per-user reads and exact-key locks have a 10-second budget. Mutation calls have a 15-second budget and per-action readback an 18-second budget, with remaining-budget query timeouts. The 20-second PlanetScale transaction limit still needs live observation. Before subject reads, metadata from `information_schema.STATISTICS` identifies policy lookup columns without a leading index. The dry receipt's `unindexedLookups` lists them with approximate `TABLE_ROWS` estimates, not exact counts or query-plan proof. No DDL runs. If live reads are too slow, the desk decides on indexes separately. A per-user read budget or MySQL query timeout becomes a local `TRANSACTION_READ_BUDGET_EXCEEDED` hold in dry planning and the all-user preflight; safe users continue. Expired connections are discarded and reconnected. Apply never treats the partial closure as absence or replays that held user. A slow post-commit or held-user readback is journaled as `readback_pending`; other users continue, no `clean_readback` is emitted and cleanup is forbidden. Real-clock tests inject slow native queries, not a fake monotonic time alone. Normal writers and DDL changes must be quiesced for apply; no code in this packet stops them.

## Optional pinned subject set

Use `--subject-file <private-json> --subject-sha <SHA256-of-exact-file-bytes>` on preparation, reviewed dry run and apply to work on a subset. The file is strict JSON `{ "version": 1, "hmacs": ["<64-lowercase-hex suppression HMAC>"] }`. At least one HMAC is required; duplicates are removed and the selected set is sorted for planning. The SHA hashes the original Buffer before decoding, not decoded text or a rewritten manifest. Invalid UTF-8 and duplicate JSON members (including escaped key spellings) refuse. Missing pins, malformed/empty manifests and HMACs outside the globally discovered candidates refuse before planning.

Discovery and payload coverage still run globally. Only after discovery does the pass select every CB identity matching the requested HMACs. The emitted `.candidates.json` and authenticated Rails evidence always cover exactly the full discovered candidate set, including every unselected peer. Subset Rails evidence refuses with `RAILS_CANDIDATE_SET_MISMATCH`. Full Rails facts seed the same global reference map before payload scanning. Only planning, billing reads, receipt targets, sealed targets and apply narrow to the selected set. Creation-second clusters are counted across the full discovered census, even when only one member is selected. Filtered runs add a light primary-key read of `User.id, createdAt` in batches of at most 100, under one ten-second deadline, without reading unselected target closures. Every selected cluster member needs its own reviewed creation exception; unselected members do not need exceptions for that scoped run. An incomplete census refuses rather than reducing the cluster count. Apply reads that census again inside its own invocation and re-evaluates the cluster rule; it does not trust the dry-run census. An unrelated unreviewed cluster blocks an unfiltered run but not a filtered run whose selected subjects are outside it, because those clustered users are not being deleted. `SOURCE_DATE_MISSING` remains run-wide: a missing or unparseable creation date for any non-clockless discovered identity refuses even when that identity is unselected. Census deadlines are checked before batches, after the last result and after identity validation, so a late final result cannot count as complete.

Pre-Axiom coverage is also run-wide. If full authenticated Rails facts enable clockless pre-Axiom authority for any discovered identity and the filter omits any discovered identity's closure, the run refuses with `PRE_AXIOM_UNSELECTED_CLOSURES_UNREAD`, even when the selected subject is custody- or Axiom-clocked. A peer's unread CB relationships or provider coverage cannot be treated as absent; full Rails facts and global reference discovery do not certify those unread closures. Selecting every discovered identity retains the existing complete-batch coverage checks. There is no filtered full-read mode in this implementation.

The evidence-required handoff reports `candidateSha` for the full `.candidates.json` file that Rails evidence must bind. With a subject file it also reports `selectedCandidateSha` for the selected set. The dry-run receipt and apply journal keep their selected-set candidate hash, matching the selected sealed targets.

The receipt and sealed plan record `subjectSha256`; apply requires the identical pin from its arguments, receipt and sealed plan. Removing the filter or changing its bytes requires a new reviewed plan. No filter retains the existing all-candidate output, without adding a subject field.

This is not an approval or a hold bypass. Authority, pre-Axiom checks, global discovery blockers, returned-payer lift checks, schema pins, budgets, sentinel and `--max-delete-users` still apply. Suppression rows remain unchanged.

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

`credentialBinding` is the exported `keyed(connectionUrl, suppressionKey)` calculation, done in custody memory without printing either value. It binds the exact credential-bearing URL, not just its host. For `.psdb.cloud`, `connect()` requires `rejectUnauthorized: true`, `verifyIdentity: true` and minimum `TLSv1.2`: both the CA chain and intended hostname must verify before credentials are trusted to that connection. Factory tests assert this exact policy for reader and writer modes; they do not claim a live TLS handshake. The role, branch and credential ID are Lockjaw's control-plane-verified facts. The script does not query PlanetScale's control plane or treat an environment label as authentication. An attestation is at most one hour old, unexpired, and pinned by its file SHA. Dry run requires `reader` and the connection issues `SET SESSION TRANSACTION READ ONLY` before inventory/discovery, even if fixture grants could write; failure to set it stops the read. Apply requires a separately minted `readwriter` attestation and does not set read-only mode.

Choose a fresh absolute `PRIVATE_RUN` path in Lockjaw's approved private storage. Create it **once, before the preparatory read** (or reuse the mode-0700 folder already made for this run's recipient keypair), then populate `reader.json` and inject the leased environment described above. Do not use the repository, a shared directory or a public artifact store. These are Bash snippets; `set -C` prevents shell redirects from overwriting existing captures.

```sh
: "${PRIVATE_RUN:?Set a new absolute private custody directory}"
case "$PRIVATE_RUN" in /*) ;; *) printf 'PRIVATE_RUN must be absolute\n' >&2; exit 1 ;; esac
umask 077
set -C
set -e
if [ ! -e "$PRIVATE_RUN" ]; then mkdir -m 700 -- "$PRIVATE_RUN" || exit 1; fi
node -e 'const s=require("node:fs").lstatSync(process.argv[1]);if(!s.isDirectory()||(s.mode&63)!==0||s.uid!==process.getuid())process.exit(1)' "$PRIVATE_RUN" || exit 1
# Lockjaw supplies reader.json, its approved SHA and the leased environment here.
prepare_status=0
pnpm erasure:cb \
  --source-proof "$PRIVATE_RUN/reader.json" --source-sha "$READER_PROOF_SHA" \
  --out "$PRIVATE_RUN/prepare.json" \
  > "$PRIVATE_RUN/prepare.stdout.log" 2> "$PRIVATE_RUN/prepare.stderr.log" \
  || prepare_status=$?
printf '%s\n' "$prepare_status" > "$PRIVATE_RUN/prepare.exit-code"
```

This intentionally returns exit 2 (`SCHEMA_AND_RAILS_EVIDENCE_REQUIRED`). It creates a HMAC-only `<out>.candidates.json` and a fresh `<out>.live-schema.sql`. The latter comes from `SHOW CREATE TABLE`, with data-only auto-increment counters removed. **Lockjaw must compare it with the checked-in `apps/builder-egghead/test/fixtures/live-schema.sql` and have any schema drift reviewed.** Do not silently refresh the fixture in code. The second read takes the approved capture as `--schema-file` and refuses if the current schema differs. The approved receipt pins that schema again for apply.

Always use new output paths. Existing files are never overwritten. Candidate handoffs contain full HMACs because Rails needs them; aggregate receipts use keyed prefixes. Both are private operator artifacts, not outward publications. Keep the sealed plan, Rails evidence, transport captures and handoff files only in Lockjaw's mode-0700 private run directory, with mode-0600 files. Do not upload them to tickets, Brain, logs, CI artifacts or a shared file store. The sole reviewed transport exception below is a private S3 bundle containing public code and authenticated ciphertext input, with a short-lived GET URL and verified object deletion after the run. Never upload plaintext handoffs, authority data, shared keys or the recipient private key. After verified readback/recount establishes every commit outcome and any needed fresh remainder handoff exists, Lockjaw deletes these sensitive working artifacts and verifies their removal. Do not discard them while a commit remains uncertain. Retain aggregate receipts/journals, approval references and SHA commitments; backup retention remains its separate seven-day policy.

## Rails read and erasure-date authority

The desk confirmed Axiom dataset `egghead-rails` begins on 2026-02-04. Deletion events use top-level CloudWatch-flattened columns `['unknown.event']`, `['unknown.email']`, and `['unknown.timestamp']`, not assumed root `email`/`event` fields. The Rails worker and service can both log `user.deletion_started` before scrambling. The service logs `user.deletion_completed` with `user_id` but without email. Authority queries both events and joins them by the same Rails `user_id` in memory; IDs are never written to authority or receipts. The timestamp is a string and must parse strictly with a timezone. Missing email cannot authorize anyone's erasure; it is counted as `no_email`. This code lane has not queried production Axiom.

Axiom-only authority remains **version 2**, byte-for-byte unchanged. Mixed Axiom/custody authority is **version 3**. Both strict contracts live in `scripts/erasure-cb-authority-contract.ts`; `scripts/fixtures/erasure-cb/authority.json` remains the complete synthetic v2 example, not custody approval.

- The root contains `version`, `approval`, `receipt` and `records`.
- Authority and external receipt files use one exact canonical wire form: UTF-8 without a BOM; recursively ascending ASCII object keys; preserved array order; two-space JSON indentation; a colon followed by one space; commas followed by a newline between entries; no trailing commas; empty arrays/objects as `[]`/`{}`; and exactly one trailing LF. Non-empty containers put each entry on its own indented line. Strings use standard JSON escaping; all strings in the validated authority schema are ASCII. Node and Ruby must produce identical bytes. Node sealing, Ruby bootstrap/direct export and the receipt requery reader compare the original file bytes to this serialization after parsing/validation. Duplicate members, reordered keys, extra whitespace and alternate spellings refuse rather than being silently normalized. Generators write this form directly. Regenerate old noncanonical v2 files; do not hand-edit custody bytes. The separate compact fixed-order query-descriptor hash format is unchanged. Legacy v1 authority retains its explicit refusal code before canonical checking.
- Every record contains HMAC, canonical `erasedAt` and `completedAt`, and source `axiom-completed-deletion-start`. Completion must follow the start and precede the query end.
- The embedded completion receipt is version 2 with policy `completed-deletion-start-v2`. It carries the exact dataset, pinned API host, both APL queries, start/end bounds, query-descriptor SHA, candidate-file SHA, row/start/record counts and hold counters. The separate receipt adds the authority-file SHA, avoiding a self-referential digest.
- The Node task sealer, Ruby bootstrap before boot, and direct Ruby exporter validate this contract and its query/candidate bindings. A real v1 start-only file refuses with `AUTHORITY_V1_START_ONLY_REFUSED`; regenerate it through the collector. Adding a label or a completion-looking field to old bytes is not an upgrade.

There is **no signature or invented issuer scheme**. `pnpm erasure:cb:authority` reads the exact preparatory candidate file and its SHA, queries Axiom with the custody token in `AXIOM_QUERY_TOKEN`, normalizes/HMACs start-event email in memory using the shared contract, selects only completed deletion episodes, sorts by HMAC and writes canonical version-2 authority bytes with the embedded completion receipt.

The chosen date is the latest unambiguous completed episode's **start**, not its completion, so activity during deletion cannot be hidden by a later timestamp. Only starts with the same Rails user ID, canonical time and normalized email HMAC are duplicates. Different normalized emails at the same time remain distinct starts and force review. Completion duplicates deduplicate by user ID and time; an extra completion before a later start cannot complete that start. Omit the subject's authority record and increment its aggregate `held` reason when:

- Different starts precede one completion. Do not guess that a worker/service double-start is one episode.
- One HMAC maps to different Rails user IDs, or a start has no valid user ID.
- No completed deletion can be matched.
- The latest start has no completion. The collector has no CB activity input, so a possible return must hold.

A completion must be strictly after its start and within the fixed query window; equal timestamps cannot prove ordering. Starts under other or scrubbed addresses for the same user also participate in ambiguity checks, so their completions cannot close an unrelated earlier start. A later retry without completion never advances the date.

No tombstone-to-deletion-instance custody source exists in the current schema: its `createdAt` is a load time, not erasure evidence. This completed-episode rule is the owner-approved fallback, not proof of a tombstone instance binding. The subsequent CB dry read and custody review must still check every activity/sign-in signal after the chosen start; returned users must remain held, never erased.

The collector never prints or persists raw query rows/emails/IDs. Starts without email increment `no_email`; completions need no email. Invalid/out-of-window timestamps refuse. Absence of an event means unknown time, never a synthesized date.

The fixed start is `2026-02-04T00:00:00.000Z`. Choose an explicit UTC end once and retain it for the re-query; do not use a moving `now()` in APL. Exact APL for an example frozen end of `2026-12-02T18:00:00.000Z`:

```apl
['egghead-rails']
| where _time >= datetime(2026-02-04T00:00:00.000Z) and _time < datetime(2026-12-02T18:00:00.000Z)
| where ['unknown.event'] in ("user.deletion_started", "user.deletion_completed")
| project _time, event_time = ['unknown.timestamp'], email = ['unknown.email'], event = ['unknown.event'], user_id = ['unknown.user_id']
| order by _time asc
```

The companion completeness query uses the identical dataset, time filter and event filter, replacing the final two lines with `| summarize row_count = count()`. The script records **both actual APL strings and exact start/end** in `authority.receipt.json`. It requests uncached tabular results, refuses partial/estimated data and requires returned row count to match the separate count query. Truncation is a refusal, not missing authority silently interpreted as zero. There is no hard-coded expected event count; missing-email and matching counts are measured on each read.

After preparation, lease `AXIOM_QUERY_TOKEN` and the unchanged suppression key into the custody process. The API host is pinned to `api.axiom.co`; any different `AXIOM_API_HOST`, including the EU endpoint, refuses before HTTP. Node tools accept `ERASURE_SUPPRESSION_HMAC_KEY` or the existing prefixed name, rejecting different dual values. The CB CLI itself still needs `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`. Use fresh output names for the verification read:

```sh
FIXED_QUERY_END_UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
pnpm erasure:cb:authority \
  --candidate-file "$PRIVATE_RUN/prepare.json.candidates.json" --candidate-sha "$CANDIDATE_SHA" \
  --end "$FIXED_QUERY_END_UTC" \
  --out "$PRIVATE_RUN/authority.json" --receipt-out "$PRIVATE_RUN/authority.receipt.json"
pnpm erasure:cb:authority \
  --candidate-file "$PRIVATE_RUN/prepare.json.candidates.json" --candidate-sha "$CANDIDATE_SHA" \
  --end "$FIXED_QUERY_END_UTC" --verify-receipt "$PRIVATE_RUN/authority.receipt.json" \
  --out "$PRIVATE_RUN/authority.requery.json" --receipt-out "$PRIVATE_RUN/authority.requery.receipt.json"
```

Set `CANDIDATE_SHA` from the reviewed exact candidate bytes. The second command must succeed with the same authority SHA; changed APL/range/candidates/authority refuses. The unsigned receipt contains version, dataset, APL/count APL, bounds, query/candidate/file SHA commitments, row count, `no_email` (starts only), matched-start count, authority-record count and aggregate hold-reason counts. Keep these receipts and authority files private. `AUTHORITY_SHA` is the verified authority file SHA used below. No traceable event means safe holds; 113 matches is not a promised delete count.

### Custody erase receipts as a second authority source

Some operator erasures have no Axiom deletion events. Lockjaw can supply a second, HMAC-keyed source in the **same** authority file. Use the same private run directory, custody review and external signed receipt binding, exact file pins, encryption and fresh Rails read as above. The JSON source label and SHA do not authenticate an operator or independently prove an erasure. This adds no issuer/signature scheme and bypasses none of the existing custody gates.

The strict custody input format is version 1 with a `records` array. No email, raw user ID, arbitrary flag or free-form source description is accepted. Every field below is required, including nullable `completedAt` and the possibly empty `timeEvidence` array:

```ts
{
  version: 1,
  records: [{
    hmac: "64 lowercase hex characters",
    source: "custody-erase-receipt",
    erasedAt: "canonical millisecond UTC boundary",
    completedAt: "canonical millisecond UTC scramble completion, or null",
    checksCompletedAt: "canonical millisecond UTC later clean-check time",
    completionBasis: "emitted-completion | run-start-lower-bound | readback-upper-bound",
    timeEvidence: [{
      source: "issued-command | cloudtrail-execute-command",
      recordedAt: "canonical millisecond UTC evidence timestamp",
      receiptSha256: "SHA-256 of the exact source evidence bytes",
    }],
    postErase: {
      email_scrambled: true,
      name_clear: true,
      cannot_contact: true,
      contacts_scrambled: true,
      optouts_hashed: true,
    },
    phaseBClean: true,
    customerIoClean: true,
    receiptSha256: "SHA-256 of the canonical record excluding this field",
  }],
}
```

The format block describes allowed alternatives, not literal timestamp/hash values. Missing/unknown fields, any non-true post flag or clean marker, duplicate HMACs, changed file pins, noncanonical bytes, invalid record hashes, and records outside the candidate handoff refuse. `cannot_contact` is the explicit adapter of the script readback's `can_contact === false`; never copy or accept arbitrary booleans from its raw output. The other four flags retain the operator readback's exact names. Phase B and Customer.io checks are later separate operations: `checksCompletedAt` is their later verified per-subject clean readback, not an invented scramble time.

- **Emitted completion:** `completionBasis` is `emitted-completion`; `erasedAt` equals a non-null `completedAt`, and `timeEvidence` is empty. This is the forward producer's per-subject time after `DeleteUserService` returns and post flags pass.
- **Conservative lower bound:** `run-start-lower-bound` requires one `issued-command` evidence item and optionally one `cloudtrail-execute-command` item. `erasedAt` must equal the **earliest recorded time minus `CUSTODY_EVIDENCE_CLOCK_SKEW_MS` (60,000 ms)**. This moves the “deleted no earlier than” boundary one full allowed skew earlier; a producer clock up to 60 seconds fast must not hide a real return between true erasure and its fast timestamp. CloudTrail remains allowed as corroboration and participates in the minimum; neither source is restricted. The issued command must precede that subject's erase call. Its evidence SHA hashes the exact transcript JSONL tool-call line bytes, without the trailing newline. CloudTrail evidence SHA hashes the exact returned `CloudTrailEvent` JSON string bytes; select the earliest matching execution event. `completedAt` may be null when no historical completion time was recorded. If known, it cannot precede the bound. Activity between the bound and actual erase remains visible as post-bound activity and holds the subject; this is the safe direction.
- **Readback upper bound:** `readback-upper-bound` is represented but supplies **no authority record**. The subject holds as `CUSTODY_ERASURE_TIME_UNPROVEN`. A later bound could hide a return between real erasure and readback; never substitute it for a deletion boundary.

All recorded times use the same strict canonical UTC form as v2. The clean-check time must follow the known completion or lower bound and fall before the fixed query end. Every individual evidence timestamp must be at or before the known `completedAt` (or `checksCompletedAt` when exact historical completion is unknown), strictly before the fixed query end, and no later than validator time plus `CUSTODY_EVIDENCE_CLOCK_SKEW_MS` (60,000 ms in both Node and Ruby). Checking only the earliest time would let a future issued-command item hide behind an earlier CloudTrail item; both validators check every item. Record SHA covers `canonicalAuthorityBytes` of the full record excluding only its own `receiptSha256`; nested evidence hashes remain. Input-file SHA covers its exact canonical version-1 bytes. These are commitments to independently reviewed custody evidence, not a way to manufacture successful clean checks.

Each authority operation captures one validation instant, which is passed to every nested Node validator. Explicit schema factories accept that instant; default schemas capture it afresh for each parse, never at module load or first use. The Ruby ECS bootstrap passes the same instant into task-input validation and post-boot exporter revalidation. Ruby parses complete timestamps without consulting the clock for timezone defaults and compares integer/rational epoch milliseconds, not floats. The same fixed-instant boundary tests cover exactly 60,000 ms and 60,001 ms in Node and Ruby.

This shared instant is **authority validation only**. CB plan/apply's live backup, source, lock, HTTP and round-trip expiry/deadline checks keep reading the real clock. Freezing those checks across an apply could accept an expired condition. Source capture-completion timestamps also retain their live-clock meaning.

Previously issued lower-bound receipts with unadjusted `erasedAt = min(recordedAt)` now refuse. Custody must recompute the conservative boundary, record hash, file commitment and reviewed downstream pins; validators never silently rewrite signed/reviewed input bytes.

HMAC uses the existing suppression key (`egghead::erasure_suppression_hmac_key` in custody), SHA-256, lowercase hex, and shared normalization. Match the deployed primary `ERASURE_SUPPRESSION_HMAC_KEY`; conflicting legacy `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` refuses. Strip Ruby ASCII whitespace/NUL at the ends, then lowercase per code point; keep plus tags. Use the shared helper or Ruby `normalize_email`/`hash_email` and check `normalization-vectors.json`. Do not use JavaScript Unicode `trim` or change key bytes.

Supply both pinned arguments on **both** the initial collection and same-query requery:

```sh
pnpm erasure:cb:authority \
  --candidate-file "$PRIVATE_RUN/prepare.json.candidates.json" --candidate-sha "$CANDIDATE_SHA" \
  --end "$FIXED_QUERY_END_UTC" \
  --custody-file "$PRIVATE_RUN/custody.json" --custody-sha "$CUSTODY_SHA" \
  --out "$PRIVATE_RUN/authority.json" --receipt-out "$PRIVATE_RUN/authority.receipt.json"
```

For requery add `--verify-receipt` and use new output paths as in the v2 example. The same-query requery recomputes v3 resolution, source/basis counts and all SHA commitments. Without custody arguments, the existing v2 bytes and command behavior are unchanged.

The canonical v3 authority has `version`, `approval`, `receipt`, `records`, and `sources`. `sources.axiom` is the original complete canonical v2 authority; `sources.custody` is the pinned custody input. `records` contains **one resolved record per HMAC**, never one record per source. Both Node and Ruby independently reconstruct resolution from those retained sources before accepting the file. The embedded receipt retains the original query descriptor and Axiom event counts, switches to policy `completed-deletion-or-custody-v3`, adds `custodySha256`, and records:

```ts
{
  authorityRecords: "resolved count",
  authoritySources: { axiomCompletedDeletionStart: "count", custodyEraseReceipt: "count" },
  custodyTimeBases: { emittedCompletion: "count", runStartLowerBound: "count" },
  held: {
    AUTHORITY_SOURCE_CONFLICT: "count",
    CUSTODY_ERASURE_TIME_UNPROVEN: "count",
    ERASURE_TIME_UNKNOWN: "count",
  },
}
```

The external receipt adds the final authority SHA exactly as before. Original Axiom hold reasons remain in `sources.axiom.receipt.held`; v3 top-level holds count the final unresolved candidates. Accepted source counts sum to resolved records; accepted custody basis counts sum to accepted custody records. Conflicted subjects have no resolved record and therefore retain the existing downstream unknown-time hold.

For two emitted completion sources, absolute completion-time difference over **1,000 ms** holds as `AUTHORITY_SOURCE_CONFLICT`. A corroborated custody lower bound may precede the Axiom start by any amount; only a bound more than 1,000 ms **after** that start contradicts it and holds. Agreement always preserves the earlier activity boundary, never advances it. A readback upper bound always holds, even with another source present. The actual timestamp, not the later clean-check time, participates in conflict comparison.

For known-time candidates, only the existing authority supplies the boundary. The separate pre-Axiom four-condition predicate above has no time boundary. Source/schema pins, writer locking, delete scope, recount and the fresh Rails read before apply remain unchanged. No historical time is inferred from an output file's modification time.

The approved ECS bootstrap fetches the private pinned bundle, checks its SHA before loading code, and restores the exact candidate and authority files in a temporary mode-0700 directory, verifies both original file SHAs, and supplies `ERASURE_CANDIDATE_FILE`, `ERASURE_DATE_AUTHORITY_FILE`, `ERASURE_DATE_AUTHORITY_SHA256` and a new `ERASURE_RAILS_EVIDENCE_OUT` internally. Production Rails uses `ERASURE_SUPPRESSION_HMAC_KEY` from its already deployed secret environment. `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` is legacy fallback only; if both names are set and differ, the exporter refuses before reading models. Neither name's bytes are trimmed or changed.

The script uses a read-only Postgres transaction and silences SQL logging for the read. It resolves users from current email HMACs and the original Mailkick identity association, never SQL email equality. It inspects `users.stripe_customer_id` **if that column exists**; the checked-in Rails schema has no such column. It also reads legacy subscriptions, owned accounts and their subscriptions, sellable purchases and gifts. It exports no emails, names or Rails user IDs. Customer/subscription lineage is inside an AES-GCM-encrypted evidence file, bound to the candidate-file SHA. Missing/ambiguous people or dates remain explicit. Gift/refund ambiguity is held conservatively, not treated as a proven refund. `Gift::Claim` assigns Gift.user to the recipient, so a gift does not certify that this person paid or came back. The exporter marks sellable purchases as self-initiated and gifts as not proved self-initiated; post-erasure purchases without checkout/intent evidence remain `PURCHASE_ORIGIN_UNRESOLVED` rather than an invented return.

### Exact ECS custody transport (operator-only; not launched by this lane)

Rails runs on ECS, **not Heroku**. Confirmed deployment shape: EC2 capacity provider, `awsvpc`, `awslogs`, image entrypoint `["/bin/bash", "-l", "-c"]`, working directory `/app/`. Therefore the command override is **one string**, not several argv elements. Use a one-off task, never exec into a serving task. At launch Lockjaw reads the current deployed web task definition/revision, existing capacity-provider strategy, subnets/security groups and log configuration through the approved AWS executor/profile. Save those metadata and the exact revision-qualified ARN in the private launch receipt; never use an unversioned family/latest guess, register a definition, change roles, or switch to Fargate. The existing SSM secrets attach unchanged. Never use `heroku run -e`, print a shared key, or put secret values in arguments.

Capture the current service and revision at launch. `APPROVED_CLUSTER`, `APPROVED_RAILS_WEB_SERVICE`, region and container name are custody-verified metadata, never guessed from this example. Copy its exact strategy/network into the named private JSON files; all captures inherit the private umask. If the deployed image/entrypoint differs from the reviewed `/app` login-bash shape, stop for review.

```sh
aws --profile egghead --region "$APPROVED_AWS_REGION" ecs describe-services \
  --cluster "$APPROVED_CLUSTER" --services "$APPROVED_RAILS_WEB_SERVICE" \
  > "$PRIVATE_RUN/service-before.json"
DEPLOYED_TASK_DEFINITION_ARN="$(node -e 'const r=require("node:fs").readFileSync(process.argv[1],"utf8");const v=JSON.parse(r);if(v.failures?.length||v.services?.length!==1||!/:\d+$/.test(v.services[0].taskDefinition))process.exit(1);process.stdout.write(v.services[0].taskDefinition)' "$PRIVATE_RUN/service-before.json")"
aws --profile egghead --region "$APPROVED_AWS_REGION" ecs describe-task-definition \
  --task-definition "$DEPLOYED_TASK_DEFINITION_ARN" > "$PRIVATE_RUN/task-definition-before.json"
node --input-type=module - "$PRIVATE_RUN" <<'NODE'
import fs from 'node:fs';
const dir=process.argv[2];
const service=JSON.parse(fs.readFileSync(dir+'/service-before.json','utf8')).services[0];
if(!service.capacityProviderStrategy?.length||!service.networkConfiguration?.awsvpcConfiguration)throw new Error('EC2 strategy/network metadata required');
fs.writeFileSync(dir+'/approved-capacity-providers.json',JSON.stringify(service.capacityProviderStrategy),{mode:0o600,flag:'wx'});
fs.writeFileSync(dir+'/approved-awsvpc.json',JSON.stringify(service.networkConfiguration),{mode:0o600,flag:'wx'});
NODE
```

Lockjaw verifies the captured task definition requires EC2/awsvpc and the selected container uses awslogs, and records the image/entrypoint/working-directory check. These snapshots are operator evidence, not authentication just because a JSON field says approved.

**Recipient keypair:** reuse the pair already created for this private run. Public key is RSA-3072 SubjectPublicKeyInfo PEM (`BEGIN PUBLIC KEY`); private key is PKCS#8 PEM, mode 0600, never outside `PRIVATE_RUN`. Set `RECIPIENT_PUBLIC_KEY`, `RECIPIENT_PRIVATE_KEY` and the approved exact public-file `RECIPIENT_PUBLIC_SHA` to those existing paths/pin. Do not regenerate/overwrite it. The task receives only `ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM`. RSA OAEP-SHA256/MGF1-SHA256 wraps a fresh random AES-256-GCM key; output AAD is `egghead-erasure-rails-transport-v1`, with recipient SPKI fingerprint and plaintext SHA. There is no outer HKDF. The encrypted incoming handoff uses the unchanged shared key with HKDF info `rails-task-input-v1`, separate from existing Rails evidence sealing. Public-file SHA and SPKI-DER fingerprint are different commitments and are named separately in the receipt.

**Bundle:** the sources do not exist in the Rails image. The builder reads all three files from the reviewed merged commit, encrypts the exact candidate/authority bytes, and writes one private gzip bundle plus its receipt. It contains public source and ciphertext input only, no readable handoff or key. The source SHA must be on freshly fetched main. The failed inline-only experiment needed over 13 KiB at 113 subjects; do not truncate or split subjects, add a deploy, or bypass the 8192-byte guard.

```sh
pnpm erasure:cb:prepare-rails-task --mode bundle \
  --revision "$REVIEWED_MERGED_SHA" \
  --public-key "$RECIPIENT_PUBLIC_KEY" --recipient-sha "$RECIPIENT_PUBLIC_SHA" \
  --candidates "$PRIVATE_RUN/prepare.json.candidates.json" --candidate-sha "$CANDIDATE_SHA" \
  --authority "$PRIVATE_RUN/authority.json" --authority-sha "$AUTHORITY_SHA" \
  --out "$PRIVATE_RUN/rails-task.bundle.gz"
```

Set `BUNDLE_SHA` from the resulting `rails-task.bundle.gz.receipt.json`, retaining its input/source/recipient commitments. Lockjaw verifies an existing private bucket in the egghead AWS account, with public access blocked and the account/owner checked. Choose a random run-specific object key, never an email/ID/HMAC. Confirm **the task network**, not merely the operator's host, can reach this S3 HTTPS endpoint through the approved route; record a read-only probe if needed before launch. Do not weaken TLS or silently change networks. Upload only this bundle. Generate the presigned GET immediately before launch, expiry at most 900 seconds; keep its bearer URL in a private file, never mail, command arguments, CI artifacts or a public document.

```sh
aws --profile egghead --region "$APPROVED_AWS_REGION" s3api put-object \
  --bucket "$APPROVED_BUNDLE_BUCKET" --key "$BUNDLE_OBJECT_KEY" \
  --expected-bucket-owner "$APPROVED_AWS_ACCOUNT_ID" \
  --body "$PRIVATE_RUN/rails-task.bundle.gz" > "$PRIVATE_RUN/bundle-upload.json"
aws --profile egghead --region "$APPROVED_AWS_REGION" s3 presign \
  "s3://$APPROVED_BUNDLE_BUCKET/$BUNDLE_OBJECT_KEY" --expires-in 900 \
  > "$PRIVATE_RUN/bundle.url"
pnpm erasure:cb:prepare-rails-task --mode overrides \
  --container "$APPROVED_RAILS_CONTAINER" \
  --bundle "$PRIVATE_RUN/rails-task.bundle.gz" --bundle-sha "$BUNDLE_SHA" \
  --bundle-url-file "$PRIVATE_RUN/bundle.url" \
  --public-key "$RECIPIENT_PUBLIC_KEY" --recipient-sha "$RECIPIENT_PUBLIC_SHA" \
  --out "$PRIVATE_RUN/rails-task-overrides.json"
```

Task overrides also force `HONEYBADGER_REPORT_DATA=false` and `SCOUT_MONITOR=false`, so this read does not send model data to those monitoring paths. The whole overrides JSON still must fit **8192 bytes**, including the one-string command, expiring URL and public key. Oversize/invalid/expired URL refuses before writing a launch artifact, with required/limit bytes on oversize. The inline bootstrap enforces HTTPS certificate/hostname checks and TLS 1.2, rejects redirects/fetch errors, checks the bundle SHA **pinned in the command** before parsing/loading code, and verifies source-file hashes. Only then can it access the shared key, authenticate the input and read models. It suppresses raw boot/model output before Rails loads, forces read-only PG defaults before boot plus the existing read-only transaction, and writes only one base64 recipient-envelope line to saved stdout. Other failures emit fixed non-subject error codes to stderr. No plaintext evidence goes to CloudWatch.

The following private JSON files are exact snapshots reviewed from the running service: `approved-capacity-providers.json` is its capacity-provider strategy array; `approved-awsvpc.json` contains its `awsvpcConfiguration` with the same subnets/security groups and disabled public IP. Use the deployed revision-qualified task definition, not a new definition. A stable run-specific client token makes an identical retry identifiable; do not change parameters and relaunch blindly.

```sh
aws --profile egghead --region "$APPROVED_AWS_REGION" ecs run-task \
  --cluster "$APPROVED_CLUSTER" --task-definition "$DEPLOYED_TASK_DEFINITION_ARN" \
  --capacity-provider-strategy "file://$PRIVATE_RUN/approved-capacity-providers.json" \
  --network-configuration "file://$PRIVATE_RUN/approved-awsvpc.json" \
  --overrides "file://$PRIVATE_RUN/rails-task-overrides.json" \
  --client-token "$CUSTODY_TASK_CLIENT_TOKEN" --count 1 > "$PRIVATE_RUN/task-start.json"
```

Lockjaw verifies no placement failures, waits for that exact one-off task to stop, and captures its revision/container exit code and exact task log stream. A failed/missing exit code is not success. Fetch **only that task's stream** with the CLI's normal pagination enabled; never sample just the first event or collect serving-task logs. Late/missing/truncated logs mean preserve state and retrieve the existing task's complete stream, not relaunch the export to manufacture a green result.

```sh
aws --profile egghead --region "$APPROVED_AWS_REGION" ecs wait tasks-stopped \
  --cluster "$APPROVED_CLUSTER" --tasks "$TASK_ARN"
aws --profile egghead --region "$APPROVED_AWS_REGION" ecs describe-tasks \
  --cluster "$APPROVED_CLUSTER" --tasks "$TASK_ARN" > "$PRIVATE_RUN/task-complete.json"
aws --profile egghead --region "$APPROVED_AWS_REGION" logs filter-log-events \
  --log-group-name "$APPROVED_TASK_LOG_GROUP" --log-stream-names "$EXACT_TASK_LOG_STREAM" \
  --output json > "$PRIVATE_RUN/task-stdout.json"
pnpm erasure:cb:decrypt-rails --capture "$PRIVATE_RUN/task-stdout.json" \
  --private-key "$RECIPIENT_PRIVATE_KEY" --out "$PRIVATE_RUN/rails.sealed"
```

After successful task exit and authenticated local decryption, retain the printed `RAILS_EVIDENCE_SHA`. The decrypt helper verifies OAEP/GCM, the recipient fingerprint and the SHA of the restored **inner sealed bytes**, then writes exclusively mode 0600; it never prints facts. Authenticate the inner Rails evidence with the existing key and check candidate/authority bindings before the CB dry read (the CLI enforces these too). The capture selector ignores profile/bundler noise and selects exactly one line that structurally decodes as a transport envelope; decryption then authenticates it. Zero or multiple candidate lines refuse, even identical duplicates. It never joins messages or fragments to manufacture an envelope. Incomplete output or bad authentication refuses, not partial evidence.

The private upload receipt records bucket, object key, account/region, bundle SHA, upload time, VersionId if returned, URL expiry and capture references. Never substitute a fresh key/bucket during cleanup. After the run, delete **only the uploaded object/version from this run**, and record deletion in that receipt. If `bundle-upload.json` has a VersionId, delete that exact version; a delete marker alone does not erase a versioned object. Verify the named object/version is gone; access errors are not proof of absence. Preserve ciphertext/log receipts and local sensitive artifacts until verified readback/recount, then verify their disposal, including the recipient private key. Keep only aggregates, references and SHA commitments. No public URL or subject data goes in mail.

### Rails compatibility before custody

The checked-out real egghead-rails `.ruby-version` is **3.1.3** and `Gemfile.lock` agrees: **3.1.3p185**, Bundler 2.4.7, **Mailkick 0.4.3**. All six shared normalization/HMAC vectors passed under `mise exec ruby@3.1.3` (`ruby 3.1.3p185`, x86_64 Linux), not merely the default test Ruby. This does not boot Rails or prove the deployed process uses that version. Its schema has `mailkick_opt_outs(active,email,list,user_id,user_type)`, Contact.user_id, the legacy Subscription stripe/state/cancel fields, Account customer ID and AccountSubscription stripe/status fields used by the stubs. Account is a Rolify resource. These source checks found no mismatch in required column/version names, but they do not establish what is deployed. One intentional variation is the optional `User.stripe_customer_id`: the stub exercises its presence, while the checked-in User schema lacks it and the exporter checks that before selecting it. Before the custody read, inspect the deployed lockfile and model `column_names`/method availability read-only, compare them with `scripts/fixtures/erasure-cb/rails-models.json` and the exporter, and report any mismatch rather than editing stubs to conceal it. In particular, do not assume Mailkick 1.x still has `Mailkick::OptOut`.

Plan and Rails envelopes now use different HKDF info labels: `private-target-plan-v2` and `rails-evidence-v2`; the shared salt remains `egghead-erasure-cb-v1`. Neither artifact decrypts in the other's purpose. Regenerate old evidence instead of trying the old label.

This Ruby read has not been executed against production in this packet. Schema differences or association failures return a named read/authority failure rather than partial zeros.

## Reviewed dry run: exact Lockjaw invocation

**Only after the desk's gate, Bastion's review and merge of the reviewed code.** Lockjaw runs this from that merged checkout with its pinned pnpm version. This lane does not run it. The first handoff above and the reviewed Rails read must already be complete. Keep the same absolute, mode-0700 `PRIVATE_RUN` as the output directory; use a new directory/paths for every later attempt. Never overwrite or discard an earlier result to retry.

Custody inputs, by exact name:

| Input                                                | What Lockjaw supplies/verifies                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ERASURE_CB_DATABASE_URL`                            | Branch-scoped reader URL leased from `egghead-cb::live_reader_url`; actual grants, TLS certificate chain/hostname and API-pinned branch/credential identity verified. No writer/admin/app credential.                                                                                            |
| `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`               | The unchanged existing suppression key, leased into environment. Never an argument or a printed value.                                                                                                                                                                                           |
| `ERASURE_STRIPE_READ_KEY`                            | `egghead::stripe_read_key`, leased into environment after verifying read-only grants. Stripe calls are GET-only.                                                                                                                                                                                 |
| `$PRIVATE_RUN/reader.json` and `READER_PROOF_SHA`    | Lockjaw's fresh reader attestation and its independently approved exact-byte SHA-256. Binding must match this URL/key; verified within one hour and still unexpired. Renew the custody attestation if preparation consumed its lifetime.                                                         |
| `$PRIVATE_RUN/approved-live-schema.sql`              | The reviewed bytes of `prepare.json.live-schema.sql`, compared against the checked-in schema. No silent fixture refresh or DDL. There is no separate `--schema-sha` flag.                                                                                                                        |
| `$PRIVATE_RUN/rails.sealed` and `RAILS_EVIDENCE_SHA` | Authenticated Rails evidence, no more than 24 hours old for dry run, bound to the exact `prepare.json.candidates.json` SHA and immutable authority SHA. The pin comes from verified custody/exporter evidence, not blind approval of whatever file is present.                                   |
| Authority and transport custody records              | The reproducible Axiom authority/receipt and successful same-query SHA verification, approved private S3 bundle/upload/deletion records, deployed ECS revision/network metadata and authenticated recipient-envelope checks described above. They are upstream evidence, not extra CB CLI flags. |

No secret values belong in a shell command, log, ticket or this runbook. Set the two SHA variables from verified custody pins, not from unreviewed replacement files. Supply all three leased environment variables even for preparation; the entry point requires them before it reaches discovery.

The baseline invocation classifies the full discovered set: no hard-coded 113 and no limited batch. It is read-only by default and explicitly requests the default 53 query-trip cap and one-hour **projection** window. This does not pause writers or authorize a later apply.

```sh
: "${PRIVATE_RUN:?Use the existing private directory from preparation}"
: "${READER_PROOF_SHA:?Supply the verified reader attestation SHA}"
: "${RAILS_EVIDENCE_SHA:?Supply the verified sealed Rails evidence SHA}"
umask 077
set -C
dry_status=0
pnpm erasure:cb \
  --source-proof "$PRIVATE_RUN/reader.json" --source-sha "$READER_PROOF_SHA" \
  --schema-file "$PRIVATE_RUN/approved-live-schema.sql" \
  --rails-evidence "$PRIVATE_RUN/rails.sealed" --rails-sha "$RAILS_EVIDENCE_SHA" \
  --max-lock-round-trips 53 --writer-window-ms 3600000 \
  --out "$PRIVATE_RUN/dry.json" \
  > "$PRIVATE_RUN/dry.stdout.log" 2> "$PRIVATE_RUN/dry.stderr.log" \
  || dry_status=$?
printf '%s\n' "$dry_status" > "$PRIVATE_RUN/dry.exit-code"
if [ -f "$PRIVATE_RUN/dry.json" ]; then
  sha256sum "$PRIVATE_RUN/dry.json" > "$PRIVATE_RUN/dry.json.sha256"
fi
```

**Do not add** `--apply`, receipt/sealed-plan inputs, backup-proof flags, `--sentinel-guard-live`, `--grant-writer-paused` or readback-only flags. None is required for this dry run. Do not run the later apply example as a follow-up. A creation-cluster refusal is not permission to invent an exception: only after the desk reviews it may a fresh attempt add `--creation-exceptions "$PRIVATE_RUN/creation-exceptions.json" --creation-exceptions-sha "$CREATION_EXCEPTIONS_SHA"` with the verified pin. A smaller window/cap or `--max-delete-users <count>` also needs a separately reviewed fresh attempt; do not silently batch away the initial full-set counts.

Outputs stay inside `PRIVATE_RUN`: `dry.json` (receipt/diagnostic), `dry.json.candidates.json` (private full HMAC handoff), `dry.json.live-schema.sql`, `dry.json.sealed-plan` when emitted, and `dry.json.faults.jsonl` only when support faults occur. Captures are `dry.stdout.log`, `dry.stderr.log`, `dry.exit-code` and, if a receipt exists, `dry.json.sha256`. The sealed plan is a dry-run artifact, **not permission to apply**. Shell captures use the private umask; CLI artifacts are exclusive-create mode 0600.

| Exit | Meaning and next action                                                                                                                                                                                                                                                                                     |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Completed, possibly with partial per-user holds or no candidates. Inspect all six groups, blockers and readiness; not permission to apply.                                                                                                                                                                  |
| `1`  | Named thrown refusal/I/O/schema/transport failure. Preserve partial artifacts and report the code; no blind retry.                                                                                                                                                                                          |
| `2`  | Expected for preparation with `SCHEMA_AND_RAILS_EVIDENCE_REQUIRED`. For the reviewed read, a date/window/sentinel diagnostic or global coverage refusal; preserve the diagnostic. Date/window refusals emit no sealed plan. Date-refused group counts can be null, not zero. Route the finding to the desk. |
| `3`  | Candidates exist but none is deletable. All remain held; report the real split, not a failed erasure count.                                                                                                                                                                                                 |
| `4`  | Normal dry completion observed support faults. Preserve/relay the keyed fault file through the desk; do not retry to make the exit green. Inspect readiness separately. Earlier diagnostics still return `2`; always inspect artifacts, not only the status.                                                |

Lockjaw reports the exact exit code, receipt SHA and private custody artifact reference to the desk, with the six-group split, `expectedDeleteCount`, `readyForApply`, blocker counts, billing faults and measured scan/read/window costs. State missing/null diagnostic counts honestly. Only aggregate/keyed results go to Switchboard; never the sealed plan, full HMAC handoff, raw identities or secret-bearing captures.

The receipt names the six groups, coverage-code counts, per-table counts, per-target keyed prefix/live count/findings, aggregate date/activity facts and timings. A sealed plan contains exact CB user IDs/HMACs. Both outputs are mode 0600 and exclusive-create. The standard SHA-256 of the receipt's exact bytes is the approval pin. Its `expectedDeleteCount` is automatically the actual delete set size; there is **no `--expected` or default of 113**. Exit 0 means the dry read completed (or found no candidates), not that every match is deletable. `readyForApply` in the receipt and dry-run event is true only when delete > 0 and no whole-run/date refusal applies. Exit 3 means candidates exist but none is deletable, all are in never-delete groups; readiness is false and a zero-delete apply refuses `NOTHING_DELETABLE`. Preparation/date/sentinel diagnostic refusals return exit 2; thrown I/O/schema/unscannable-table/apply refusals exit 1 with a named code. Exit 4 takes precedence at completion when support faults were observed; readback/deferred holds return 2 without clean certification. Partial dry holds can coexist with exit 0 and a nonempty clean delete set; inspect every group and `blockerCounts`. A completed dry read is not apply authorization.

The receipt records the original Rails evidence SHA and pins the erasure-authority SHA. Apply requires a **fresh Rails read captured within 15 minutes**, using that same immutable authority file and candidate list. Its fresh evidence SHA is recorded in the journal. Apply parses `candidateSha256` and verifies it against all authenticated sealed candidate HMACs; fresh discoveries cannot add identities outside that sealed set. Normally a changed candidate/delete set refuses. In the slow-user exception only, a shrinking discovery remains allowed: every missing sealed target gets a keyed `vanished` journal event, and the journal records both pinned and current candidate commitments. Missing approved subjects do not silently authorize cleanup. Changed authority, source branch, schema, delete rows or a non-exception delete-count change requires a new reviewed dry run; refreshed billing facts that change a delete decision refuse rather than widening the set. Held users' Stripe changes are reported without stopping unrelated approved deletes; they never expand this run's delete set. Held CB rows are checked separately from Stripe observations.

## Retained unprefixed writer tables

These exact names are owned and scanned even without `egghead_`. They have **retained-only policies and are never added to the mutation allowlist**. They are scanned globally, not pulled into per-user mutation/locking closures merely for safe provider references. Receipts record their policy names separately from ignored tables; existing tables enter the pinned schema/discovery/final readback. An absent future table is not invented, and no migration is run by the erasure CLI. Custody verifies the reader can see **all existing allowlisted tables**, not merely prefixed tables; metadata hidden by insufficient grants is not proof of absence.

| Table                       | Retained policy                                                                                                                                                                                                   |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GrantEventClaim`           | Preserve event claim/idempotency facts. Scan all text/JSON; any target email or raw CB user-ID hit holds that user.                                                                                               |
| `GrantEventReceipt`         | Preserve provider event receipt and expected keyed references. Any target email or raw CB user-ID anywhere in JSON, including keys, holds that user.                                                              |
| `GrantSubscriptionMap`      | Retain Stripe subscription IDs and sourceIds as provider/grant lineage; no unlink/delete by this pass. A personal identity hit still holds.                                                                       |
| `GrantEventResolution`      | Retain resolution/expected keyed-reference state, including when PR 110 introduces it. Scan actual columns generically; personal hits hold. This lane does not assert its future schema from a synthetic fixture. |
| `RenewalNoticeSubscription` | Retain the per-subscription mutex/provider lineage. A personal identity hit holds.                                                                                                                                |
| `RenewalNoticeClaim`        | Retain subscription-period claims and delivery/idempotency state; never reset/reclaim them. A target email or raw CB user-ID hit holds.                                                                           |

`RETAINED_WRITER_PERSONAL_DATA` is a per-user blocker; safe Stripe subscription/source references are not deletion targets or personal-ID hits. Keyed refs are retained, not reverse-engineered. Final rediscovery carries the original deleted users' IDs as well as HMACs so a newly inserted raw user-ID copy cannot hide after the User row disappears. Writer personal-data hits prevent clean certification. Any differently named unprefixed table remains ignored and listed; no wildcard grant/renewal rule exists.

## Row policies and finance

The fixed policy list lives in `erasure-cb-model.ts`. Target-owned authentication, profile/preferences, grants, device/feed/personal tokens, progress, roles, comments and survey rows are removed. Membership roles follow only the target's own membership keys. Any purchase or related membership in a non-personal organization blocks for human review, including team/bulk purchases. Shared personal organizations, seller/authorship contributions, unknown columns/payloads and overlapping target rows also block.

Invites to other people remain, with only the erased inviter/user/email fields anonymized. Purchase transfer history remains for retained purchases, with only the erased source/target user link anonymized. It is not deleted as a side effect of keeping the money record.

Money rows keep amounts, dates, status/refund state, product/seller attribution, tax geography and **all Stripe `cus_`, charge, subscription and checkout-session identifiers**. Only personal fields/links are nulled or tombstoned. Money `fields`/`payload`/`metadata` are cleared only for the reviewed scalar identity-only key set, retaining an embedded `stripeCustomerId` if present. Readback compares these JSON fields by their decoded value so MySQL whitespace normalization cannot create a false failure. Unknown finance keys or malformed JSON hold that user, never crash the whole run. Merchant event payloads require field-level review. Nonempty retained Invite or another member's OrganizationMembership `fields`/`payload`/`metadata` are blocked for review rather than silently left behind.

`Purchase.userId = NULL` is supported by the published CourseBuilder purchase schema, including nullable nested `user`. The contract suite executes that schema. The installed adapter's charge lookup/status update resolves the charge and purchase IDs without requiring the buyer. Its **bulk coupon** reader requires a real nested user, which is another reason bulk/team cases block. This is source/schema evidence, not a promise that every future consumer is tested.

Non-null buyer references use a fixed synthetic erased-user row, with no accounts, sessions, grants or deliverable email. The apply creates/verifies that sentinel only when non-null references actually need it, checks that it has no authentication/grant/membership bindings, and refuses a collision. The receipt explicitly counts an expected auxiliary User insert; the journal verifies its actual count. Unchanged money fields do not cause no-op updates. It is not a real person's dangling user ID. **Runtime guard gate:** apply requires `--sentinel-guard-live <full-40-hex-SHA>` and `--grant-writer-paused <Lockjaw-env-readback-id>`. Lockjaw supplies the readback reference showing the grant writer flag is off. This is an evidence reference, not a boolean or a credential; the CLI validates its shape and records it, not the remote environment itself. The CLI fetches `origin main`, resolves that SHA as a local commit, requires it to be an ancestor of refreshed `origin/main`, and inspects guard content **at that SHA**, not only touched files. One constant in `scripts/erasure-cb-guard.ts` lists the required web guard module, parked-resolution migration and five checkout/grant consumers. Each consumer must have a TypeScript value import of `isErasureSentinelUser` or a named function guard exported by the web sentinel module, and a call to that imported local binding. Type-only imports, re-exports, comments and unused imports fail. Fetch, unresolved SHA, non-main commit, missing files, missing import and missing call retain distinct refusal codes. Core-only commits refuse. The SHA and writer-pause reference are journaled. Dry run needs neither flag and records null unless supplied. Deployment remains the desk's attestation; Git ancestry and import presence do not prove runtime deployment or correct guard behavior. External grant writer and DDL quiet remains mandatory; no global cross-runtime lock-order claim is made.

**Known limit:** the sentinel inherits multiple erased customers' non-null money rows. A future webhook or returning checkout must not resolve those retained customer IDs through the sentinel to a person or grant access to it. Schema/adapter parsing is not proof of that runtime behavior; the owning webhook/auth flow needs its own proof before activation. This erasure pass does not silently re-link a returning account. Retained provider IDs remain resolvable by privileged Stripe operators; this is the requested financial retention, not irreversible anonymization across Stripe or a legal-compliance certification.

**Desk decision on IP:** egghead's Stripe Tax is off and has no registrations; Stripe retains its own billing location. Nulling `ip_address` on retained CB money rows therefore stands. Keep the other approved financial/geography/provider facts. This records the desk's decision, not a production settings read or a general VAT-compliance claim.

### Rails DeleteUserService scope mapping

| Rails action                                    | CourseBuilder counterpart / boundary                                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| User/contact opt-out, can_contact false         | Existing HMAC suppression remains authoritative; remove target communication preferences/profile. A marketing opt-out alone never supplies an erasure date.              |
| Clear GitHub provider/uid                       | Delete target Account/auth-profile linkage and tokens; unknown provider history holds rather than guessing.                                                              |
| Clear sign-in IP/country/city/state             | Delete the User/profile identity; null personal IP on kept CB money rows under the explicit decision above. Retained financial geography is not blanket-cleared.         |
| Scramble password/email; replace Contact emails | Delete CB User and owned identity rows, scrub reviewed retained email/link payloads or hold unknown ones. CB does not copy the Rails scrambled identity as a real user.  |
| Remove pro role                                 | Remove target grants/roles/permissions and own membership-role links; shared/team/authorship cases hold.                                                                 |
| Hard-cancel legacy/account subscriptions        | Read billing and hold paying/renewal cases; **no cancellation/refund replay**. Keep financial/provider lineage with buyer links removed only for approved clean deletes. |
| Destroy session activations                     | Remove CB sessions, personal/device/feed auth tokens under the fixed policies.                                                                                           |

**Desk ruling, 2026-12-02:** deleting more than `DeleteUserService` is intended. Progress, comments and survey responses are the erased person's personal data, covered by their erasure request. Royalty view facts live separately and are **unlinked, not deleted**. This scope comes from the desk ruling, not a claim about Rails service behavior. Provider-copy scope remains separate below.

**Consumer source evidence, not an invented adapter test:** the inspected Rails `egghead-rails/app/services/tax_report_service.rb:10-17` reads Rails Transaction → Subscription → User for stripe_id, city, state and amount minus fee; `:19-47` reads Rails Gift/SellablePurchase geography, product, Stripe and transaction amount/fee. It does not query CB `egghead_Purchase.userId`, `egghead_MerchantCustomer.userId` or `egghead_MerchantCharge.userId`. This CB-only pass does not alter those Rails joins; it does not claim that erasing Rails User geography is harmless to the old report.

The inspected payout source `scripts/egghead-source.sql:26-28,55-99,107-116` emits a `rails-readonly` snapshot from Rails transactions, sellable purchases, seller/licensor/instructor routing, lesson views and Plutus liability accounts. Its user IDs identify payees/instructors/account owners (and distinct viewer counts), not CB purchase buyers. No CB Purchase/MerchantCustomer/MerchantCharge table is referenced. Changing only the three CB buyer linkage columns therefore does not alter these inspected queries. This is a scoped source citation, not a claim that every deployed consumer is audited or that production finance was executed. The published CB purchase schema separately accepts a null buyer.

## Apply, only after Switchboard's specific go

1. Confirm the reviewed code, date/schema/finance findings and exact dry-run SHA.
2. Restore a real data-bearing PlanetScale backup into `erasure-backup-...`. A schema-only branch is not a backup. Custody verifies data readback and recovery counts. Use the real backup snapshot creation time, not an invented cutoff.
3. Observe a naturally newer production liveness witness after that snapshot, **then** quiesce normal writers and DDL through their owning desks. The script does not stop them. Capture the fresh read-only Rails evidence in that quiet state.
4. Mint a short-lived, branch-scoped **readwriter**, never admin/app credentials. Its source attestation binds its branch, actual provider credential ID and exact URL commitment. Revoke it immediately after the run.
5. The backup proof binds `sourceBranch` and `sourceCredentialId` to that writer, not to the backup's password. Fields: `verifiedBy: Lockjaw`, distinct backup `branch`, actual backup `createdAt` no older than 24 hours at each apply check (`BACKUP_TOO_OLD` otherwise), fresh `verifiedAt` no older than one hour, `restoredFromBackup: true`, `dataReadbackSha256`, `approval`, `destroyPolicy: 7 days after clean readback`.
6. The apply independently checks a production liveness fact: the newest timestamp in the attested allowlisted high-churn table must be **strictly newer than backup creation**, not future-dated. Allowed witnesses: User/lesson/resource-progress update time or merchant-event creation time. Lockjaw chooses and verifies an appropriate live table; an empty/stale witness refuses. The script's own synthetic sentinel is excluded. Do not create a fake witness or change timestamps to pass. Capture naturally occurring production activity after backup creation, before quiescing writers.

```sh
EGGHEAD_ERASURE_OPERATOR=Lockjaw pnpm erasure:cb --apply \
  --sentinel-guard-live "<full-PR-110-merge-sha>" \
  --grant-writer-paused "<Lockjaw-env-readback-id>" \
  --source-proof "$PRIVATE_RUN/writer.json" --source-sha "$WRITER_PROOF_SHA" \
  --schema-file "$PRIVATE_RUN/approved-live-schema.sql" \
  --rails-evidence "$PRIVATE_RUN/fresh-rails.sealed" --rails-sha "$FRESH_RAILS_EVIDENCE_SHA" \
  --receipt "$PRIVATE_RUN/dry.json" --receipt-sha "$APPROVED_DRY_SHA" \
  --sealed-plan "$PRIVATE_RUN/dry.json.sealed-plan" \
  --backup-proof "$PRIVATE_RUN/backup.json" --backup-sha "$BACKUP_PROOF_SHA" \
  --out "$PRIVATE_RUN/apply.jsonl"
```

Each mutation uses a fixed-policy table and complete primary keys with bound values. Deletes batch at most 100 keys with `LIMIT 100` and require the exact batch affected-row count; anonymizing updates retain exact-key `LIMIT 1` and individual affected/readback verification. Deleted-key absence checks use the same bounded batches; the only auxiliary insert is the counted synthetic sentinel. Expected affected rows are exactly the number of distinct selected delete keys, or one for an individual update. One transaction per user checks targeted drift and every planned mutation/readback, ordered children before parents using real FK dependencies read from `information_schema.REFERENTIAL_CONSTRAINTS`. This is not a fixed User-last order. FK cycles refuse rather than disabling checks. Dry planning reads both DELETE_RULE and UPDATE_RULE, including cross-schema references touching the current schema. CASCADE or SET NULL touching a planned table refuses with `UNREVIEWED_REFERENTIAL_ACTION:<table>:<constraint>`; no hidden side effect is accepted. Before apply, resolve the named constraint with the desk.

Dry planning checks unique index definitions and NOT NULL for every written column, including the sentinel insert and required missing columns. It checks unchanged rows and planned replacement values using live string collations. NULL conflicts and collisions refuse with the table/column or index name. Prefix/expression unique indexes require review instead of approximate comparison. Known sentinel legacy-field generated projections are NULL under its empty fields object; unknown generated writes require review. DEFAULT_GENERATED defaults the plan actually relies on require literal CURRENT_TIMESTAMP or CURRENT_TIMESTAMP(n), with precision 0–6 (case-insensitive, no whitespace, wrappers or other expressions). Metadata selects a fixed SQL allowlist statement; default expression text is never executed. Other implicit generated defaults refuse during dry planning with PLAN_DEFAULT_REQUIRES_REVIEW. An explicitly bound value bypasses this check because it never executes its default. These are conservative preflights, not permission to change constraints.

BLOB and VARBINARY payloads on owned tables are scanned as UTF-8 for email and user-ID copies in both discovery and rediscovery. Binary columns serialize only as SHA-256 and byte length in snapshots/commitments; their bytes are not printed or copied to receipts. Binary keys/SQL parameters are explicitly unsupported, never silently expanded into a predicate. A failure is journaled with its specific code **before rollback**. A rollback/journal/commit transport failure does not falsely certify that nothing committed. **A COMMIT timeout means outcome unknown: recount, never replay**, even if rollback was requested or failed. Owners must already have quiesced writers and DDL before apply; the script cannot enforce that for them. Earlier users may already be committed. There is no blind mutation retry or resume. Any per-user SQL error before COMMIT rolls the user back and holds them after acknowledgment, rather than terminating unrelated users. `ER_LOCK_DEADLOCK`/1213 uses `DEADLOCK_RETRY`; `ER_LOCK_WAIT_TIMEOUT`/1205 uses `LOCK_WAIT_RETRY`; other SQL errors use `SQL_ERROR_HELD` with the original code. Stripe read timeouts before the transaction also hold locally. Only acknowledged rollback permits continuation from an open transaction. No partial victim write is accepted. A failed rollback or commit-requested error still stops for recount. Retry users need a fresh reviewed dry/apply; the readback-only command below does not retry their deletion.

Final data readback re-inventories/pins the schema, repeats the full HMAC/email/payload census with every original deleted HMAC forced into the search set, and requires zero remaining identity or email-bearing payload hits. A lifted tombstone cannot hide a deleted person's residual email. Incomplete rediscovery or schema drift fails; retained financial provider identifiers are not email matches to erase. It also requires zero original delete-set users. Held-user readback compares that user's own User, direct ownership, membership/customer-linked rows and suppression records, not unrelated rows fetched into its closure. Expected changes already committed by approved deletes are applied to that comparison, for example anonymizing a deleted inviter on the held user's membership. Unexpected drift in the held user's own records still refuses. For an oversized held user, only the bounded User/suppression anchors are compared; there is **no full heavy-closure equality claim**. Its rows are excluded from all deletion writes. Held billing transitions are journaled, not fatal to completed deletes; billing unavailability is explicit. Auth, exhausted rate-limit and 5xx failures still fail the run, including here, and prevent clean certification even if some commits were acknowledged. Only clean data readback starts the backup's **7-day** destruction clock, recorded as `destroyAfter`. Failed/partial runs keep the backup. Destruction is a later custody action, never automatic here.

Lifecycle: `evidence-required -> dates-reviewed -> dry-run-pinned -> backup/branch-verified -> delete-set-recount -> per-user-lock/read/write/readback -> commit -> final-readback`. Refusal never promotes a held user. Errors go to `journal-cause -> rollback-requested -> stopped`; an uncertain commit goes to recount, not automatic replay.

## Recovery after partial apply

There is no old-receipt replay or automatic resume. Users committed before a failure stay committed; failure of user N does not imply users 1 through N−1 rolled back. Keep the backup and journal, and do not start its destruction clock on a stopped run.

1. Verify journal commit acknowledgments and actual DB readback, including uncertain commits. Rediscover with the prior deleted HMACs as well as current active tombstones; any residual personal payload requires review, not just a zero User count. Record already-erased users from the prior plan/journal separately, never add them back to the remainder.
2. Capture fresh Rails evidence bound to the newly discovered candidate handoff. An old receipt must refuse: it no longer matches the candidate/delete set.
3. Produce and review a new receipt for only the remainder. Its delete count plus the prior journal's verified committed count must equal the original approved set, or explain the changed hold/drift before asking for approval.
4. After the new specific go and custody/backup checks, apply only that remainder. Reuse the existing valid synthetic sentinel if required; do not count or touch already-erased users again. Keep the original journal, old receipt and new receipt together.

### Readback-only continuation, never deletion replay

After acknowledged commits and a slow per-user readback, the journal records `readback_pending` and a SHA-pinned `<out>.readback-sealed` plan (mode 0600). It contains encrypted exact deleted keys and expected held snapshots. Retain it with the original receipt and journal; do not clean artifacts while pending.

With a fresh read-only source proof, rerun **only checks**, not the old apply:

```sh
pnpm erasure:cb --readback-only "<apply.jsonl.readback-sealed>" \
  --readback-sha "<exact-file-sha>" \
  --source-proof "<fresh-reader.json>" --source-sha "<reader-file-sha>" \
  --out "<new-readback.jsonl>"
```

The version-2 authenticated readback plan binds source/schema, original receipt SHA, prior guard/pause evidence and a captured journal. Resume validates that its approved subjects and commit acknowledgments account for the exact saved deleted set. It computes `remainingDeleteUsers` from those journal events, not a hard-coded zero. Deferred, retry-held and vanished approved subjects without a commit acknowledgment still count. They produce `readback_incomplete`, exit 2 (or fault exit 4), no `clean_readback`, no cleanup permission and no destruction date, even if all completed deletes verify cleanly. Resume verifies deleted-key absence, current full email/user-ID rediscovery and unchanged held data. Budget expiry stays pending; drift refuses. This path opens read-only, has no mutation calls, does not retry deferred deletes, and cannot resolve an uncertain COMMIT. `--readback-only` refuses `--rails-evidence` or `--rails-sha` with `READBACK_RAILS_EVIDENCE_NOT_USED`: it verifies the saved plan and current database state, not fresh Rails or billing facts. Successful resumed DB readback records `heldBillingChecked:false`; it does not invent a new Stripe proof. Deferred/rolled-back subjects need a fresh dry plan and specific authorization to delete. A new full data-discovery pass can still exhaust a global source/scan window; per-user holding does not certify a partial global census.

The native partial-failure test commits user 1, fails user 2, proves old receipt refusal and the count reconciliation, then applies only user 2 through a fresh receipt. Both need non-null financial buyer references: the sentinel is inserted once, then verified rather than duplicated. This proves the local recovery protocol, not a live recovery authorization.

## Custody dry-run limits and owning systems

A native 500-progress-row user now passes the default cap and actual apply; low round-trip caps hold that same size. Native composite-key tests also prove ≤100-key batching, unchanged/missing-row drift refusal, exact affected-row and absence verification, rollback after partial batch mismatch, and an unrelated user's row remaining writable while the batch locks are held. This is local proof, not a remote latency guarantee.

- **Paging/query plans (Q2.3):** native fixtures are not Vitess proof. Lockjaw measures first/middle/later keyset pages, examined rows versus returned rows, range/index use (including composite row-constructor predicates), per-target lock cost and complete scan time on the actual read-only dry run. Record findings and lower the row cap/stop for a revised plan if the assumptions fail; no production-scale paging performance is claimed here.
- **Outside this scanner (Q2.10):** unprefixed tables other than the six named owned writer tables, opaque/hashed view identities, Redis/outboxes, Typesense and analytics are not certified by CB clean readback. The desk assigns their coverage to the Rails erasure path and suppression owner. Obtain their own coverage/unlink receipts; do not interpret this app-scoped receipt as proof of those stores. The existing suppress → drain → outbox purge → view unlink dependency still belongs to those owners.
- **Quiescence (Q2.11):** owners stop/drain writers and DDL externally and verify that state. Preflight counts/row locks cannot prevent inserts after a snapshot. Any loss of quiet invalidates the execution assumptions; no automatic pause/restart mechanism was added here.
- **Custody authenticity/transport (Q1.6/Q1.7):** a JSON `role`, `verifiedBy` or environment operator label is not authentication. Lockjaw independently verifies the actual credential grants/branch, TLS, backup/restore/readback existence and binding, and the re-query-verified source authority. Lockjaw also prepares and verifies the documented encrypted private-bundle/ECS transport during the dry-run rehearsal. These have not been performed by this code lane; file SHA checks alone do not prove them.
- **Shared runtime guard (Q2.7):** Gratis owns PR 110's sentinel checkout/webhook/grant integration. The desk allows this lane's verified local import of `11abd4e` while PR 110 is still in review. At landing, **whichever PR merges second** merges main without rewriting history and proves an empty diff for `packages/core/src/erasure-sentinel.ts`, its test and `packages/core/package.json`. The desk enforces this; do not wait for PR 110 merely to report the code packet. No runtime guard implementation belongs to this erasure lane.

## Verification and boundaries

`pnpm erasure:cb:mysql-test` runs native MySQL table-policy tests and the CLI suite. It requires a dedicated local Unix socket or an explicitly loopback-only disposable URL. It never consumes `DATABASE_URL`. Fixtures create/drop only uniquely named fixture databases. The CLI happy-path test launches the actual entry point in a child process with a test-only fetch preload; it never calls Stripe. The existing `db-tests` MySQL-service job runs the core sentinel Vitest test, contracts and this native suite. Its paths include all `packages/core/**`, subscription guard/migration consumers and workshop checkout, along with erasure code/schema/config changes.

`pnpm erasure:test` includes Stripe/schema/receipt contracts and a plain-Ruby fixture run of the actual exporter, Ruby syntax checks, shared normalization/HMAC vectors for case/whitespace/plus tags/Unicode, Node decryption of fresh Ruby output and a committed Ruby-generated encrypted fixture, plus sanitized association-failure/logger-restoration proof. These model stubs do not prove live Rails scope/schema. CI ensures Ruby is available and triggers on helper/vector/fixture changes. Run `pnpm check`, native tests, Ruby syntax and workflow lint before commit. Live PlanetScale scale/TLS/grants, real Stripe response/rate behavior, concurrent writers and the Rails/Axiom read still require the routed operator proof. Fixtures do not certify those.

The provider-copy and restore findings remain in the first packet's report. Customer.io suppression is conditional; Kit's directly enqueued sync is disabled; Typesense, historical analytics and log purge are not guaranteed by Rails deletion. The Rails archive's latest-erasure scrub gate does not enforce arbitrary RDS/PlanetScale restores. Restore-rule owner: **Sieve, `egghead/suppress`**. The proposed Rails-to-CB notification/access-delta follow-up is still separate work, not built or deployed by this packet.

View identity retention is a separate activation boundary. The approved view writer retains anonymous lesson/time/delta/paid facts, but viewer key, source-view key and identity fingerprint must be removed. Its activation sequence is: suppress both sides, stop/drain in-flight captures, purge the source Redis outbox (queued and held operation IDs), then call destination `unlinkViewIdentity`. This CLI does not wire or invoke those new privileged actions. Production activation remains off until the desk has proof of the whole sequence; distinct viewer counts may drop.
