# CourseBuilder erasure pass

**Review candidate only. No production reads or writes have run in this packet.** The desk routes the next review before Lockjaw runs the live dry run. Switchboard approves the particular delete set and receipt SHA before any apply. Only version-6 operator receipts from this revision are accepted. Earlier version-1/2/3/4/5 receipts are not reusable; regenerate the pinned handoff rather than interpreting an old receipt.

## Groups and evidence

Identity is the shared `suppressionHmac` / `normalizeSuppressionEmail` contract, never SQL email equality. Only tables whose names start with the exact `egghead_` prefix are in scope; the receipt names ignored tables. A chunked payload census matches active suppression HMACs against `User.email` and Account email-bearing fields. The checked-in Account schema has no dedicated email column; the reader handles an email column when present, email-shaped provider identities and structured fields. It does not claim to reconstruct opaque or expired provider history. A raw non-ASCII candidate email, or a difference from ASCII-only case folding, blocks deletion. Account creation is compared with the Axiom erasure time when that column exists. An Account created after erasure is a return signal; a dated Account from before erasure is not held merely for being OAuth. Missing Account creation time produces `OAUTH_ACCOUNT_CREATION_UNKNOWN` for a known erasure time. The checked-in Account schema lacks that column, so custody must not invent it. JWT sign-ins with no recorded evidence cannot be reconstructed.

Erasure time comes **only** from the custody-approved event file below. CB tombstone `createdAt` is load metadata, not an erasure date. Rails `updated_at` and Mailkick `created_at` are not substitutes.

The six mutually exclusive groups are:

1. **Returned:** with a known erasure date, CB creation or observed sign-in/session/progress/purchase activity after it, or a newly created Stripe subscription. An undated extant session is conservatively held here, not certified as a dated return. Stripe charge dates alone never prove a return. A valid paid CB purchase linked to a new checkout session, with no old-subscription charge link, or a dated self-initiated Rails sellable purchase takes this group before paid/charge holds. That is a deliberate new purchase, not evidence of an automatic renewal.
2. **Paid:** a live Stripe subscription (`active`, `trialing`, `past_due`, `unpaid`) takes precedence over other dated return signals, except a proved self-initiated post-erasure purchase. Recent purchases or paid charges that are not known refunded also hold the person. Stripe cancellations, endings and renewal dates never count as returns.
3. **Delete:** only clean users with no other hold. Its count is the exact proposed delete set, never blocked users.
4. **Erasure time unknown:** no traceable event authority. Never delete, even with no observed activity; billing alerts/live counts remain visible.
5. **Charged after erasure:** at least one **paid** Stripe renewal after a known erasure event, tied by an expanded invoice's `subscription_cycle` reason to a subscription known to predate erasure, even if it was later canceled or a refund already occurred. A proved new checkout is group 1 instead. Missing or contradictory charge-origin evidence is `CHARGE_ORIGIN_UNRESOLVED`, not an invented renewal fault; it prevents a proposed deletion and raises an investigation alert. Charges are deduplicated by Stripe charge ID per CB user, and the public total deduplicates the same charge across users; unpaid attempts are neither counted nor alerted. Counts describe observed charges, not the amount still owed in refunds. Refund decisions belong to Switchboard; this CLI never refunds.
6. **Held: unresolved coverage:** users otherwise eligible for deletion with unresolved identity, schema, finance or payload blockers. They are not written and do not stop clean users. `blockerCounts` reports the number of affected users per code; the same person can contribute to several codes. Shared-tombstone ambiguity always moves **every** matching CB user here, regardless of their other group. Per-user keyed `subject` values distinguish them without exposing CB IDs; Stripe identities/evidence are keyed by CB user, never HMAC alone.

Other held groups keep their blocker details. Unknown identity schema can conservatively hold affected candidates when scope cannot be established. Multiple suppressed identities produce a `MULTIPLE_SUPPRESSED_IDENTITIES_FOR_USER` hold only for that CB user. A text/JSON table without a primary key refuses the entire run with `UNSCANNABLE_TABLE:<table>`; it is not redistributed as a user hold. Three-per-second CB creation/import ambiguity remains a whole-run refusal unless every subject in the cluster has the desk-reviewed exception below. Unknown identity columns on an owned `egghead_` table still block globally, even if that table is outside the policy list; other applications' prefixes are ignored, never scanned.

Receipts include aggregate date histograms, CB creation versus tombstone dates, tombstone versus verified Rails erasure dates, and hour-coarsened cluster summaries. Exact seconds are used only in memory to detect creation clusters and apply reviewed exceptions; public histograms/cluster times are rounded down to the hour. Run metadata such as `asOf` can retain exact time, never user timestamps. Tombstone load clusters are informational warnings only, as approved by the desk once event authority was explicit. They never affect grouping. Three or more **CB user creations in the same second** are an ambiguity signal, not a claim that an import caused them. Ambiguous CB creation/import dates produce `IMPORT_SHAPED_DATES_REQUIRE_REVIEW`, exit 2 and no applyable plan. Returned/paid/delete counts are left unclassified in that diagnostic receipt; the independently known unknown-time count and activity aggregates remain visible.

A reviewed creation-cluster exception is a private JSON file `{ "version": 1, "approval": "<desk review receipt>", "subjects": ["<16-hex keyed subject>"] }`. `subjects` uses the receipt's `keyed(userId, suppressionKey).slice(0,16)`, not raw IDs or email HMAC prefixes. Pass `--creation-exceptions <file> --creation-exceptions-sha <SHA256>` on dry run and apply. Every person in a refused cluster must appear; a partial list does not clear it. The receipt records the pin/count and retains the cluster counts and hour-coarsened summaries. Apply refuses a changed/missing exception pin. The exception cannot supply a missing creation date or erasure time and does not clear any identity/billing hold. Lockjaw verifies the desk's review receipt before accepting the file.

Unknown-time activity facts are aggregates only: observed auth/session/progress/device/purchase/subscription records or sign-in/verification markers, records showing none since import, and an unknown boundary/time count. These are observed records, not a claim to reconstruct expired or unrecorded history. An empty observed history is counted as none observed since import; it does not establish expired or unrecorded history. With records present, the script does not equate CB `createdAt` with import time or claim a missing boundary proves inactivity. The current access-delta projector deliberately preserves Rails user creation dates (`rails-access-delta.ts`), so those dates cannot establish the import boundary. A verified optional import boundary in the evidence model can support that comparison; the supplied Rails exporter does not invent one.

Every live-subscription, confirmed-renewal, unresolved-paid-charge-origin or recent-charge-with-unknown-time alert contains the target's keyed HMAC prefix. Each receipt target lists its live-subscription count. Nonterminal subscription is not proof that money was collected; investigate the `charge_after_erasure` alert and provider records as a support fault. The CLI never cancels, refunds or sends anything.

## Read pipeline and scale

No Stripe call happens inside a DB transaction. There is no production full-database row snapshot.

- Identity/payload discovery selects primary keys plus text/JSON columns in keyset pages of 250 rows. It scans **all text columns on owned `egghead_` tables**, including policy tables. Leading/trailing brackets, quotes, curly quotes, stars, pipes and backticks are stripped from extracted addresses; `%40`, `%2B`, `&#64;`, `&#x40;` and `&commat;` are decoded before matching. This same path runs during final rediscovery and before comparing mapped Invite `inviteEmail`/`acceptedEmail` for rewriting. Quoted-printable, base64 and `[at]` obfuscations are not automatically decoded; a clean readback is not arbitrary forensic decoding proof. The identity census runs first; later pages also follow exact CB/provider references, including JSON keys and references known only from the Rails handoff. Plans are built per target and merged with cross-target overlap checks, not by repeatedly processing a whole database. A matching email in an unmapped column is a blocker. Unknown identity columns on mapped tables are blockers too.
- Subsequent data reads use candidate user/member/customer/charge/purchase keys. `IN` inputs are chunked to 100 keys; result pages remain bounded. Payload hits are re-read by their **entire** composite primary key, not its first component.
- The reader retains matching keys and target row closures, not unrelated payload pages. Unrelated rows containing a target email are held for review, never assumed to be owned by that target.
- Stripe discovers customers with case-insensitive **Customer Search**, then HMAC-checks each returned email for exact normalized identity. Stripe documents `customers?email=` as case-sensitive, while Search string matching is case-insensitive ([list](https://docs.stripe.com/api/customers/list), [Search rules](https://docs.stripe.com/search)). If Search is unavailable/unsupported, stored-case and normalized list variants are attempted but `STRIPE_EMAIL_SEARCH_UNCHECKED` remains a counted per-user gap. Search can lag (normally under a minute, up to an hour in an outage) and is not read-after-write proof; custody must confirm checkout/customer writers are quiet and allow index catch-up before trusting the live read. Known CB/Rails customer and subscription IDs are followed independently. It lists subscriptions and charges from the earlier of the known erasure event or 365 days before the receipt, for those customers. Only charges within the recent-year window contribute to the separate recent-unrefunded hold. There is no account-wide customer scan. At the start of each dry/apply invocation, one customer-less `/charges` history scan covers all original candidates and records a scan-start time cursor. Subsequent per-user fresh reads cover only that person's known/discovered customers, plus **one global `created[gte]=cursor` guest delta**, not the old history again. Inclusive cursor overlap and charge-ID deduplication prevent same-second gaps/double counting; matched deltas are retained for later candidates. The held-billing read also uses this same ledger. The initial scan pages all charges from the earliest relevant erasure/year boundary, matches `billing_details.email`/receipt email by normalized HMAC locally and discards unrelated identities. It is not a targeted Stripe query and may be expensive; custody must budget for it. No unrelated buyer data is persisted or printed. A paid guest row with no usable email cannot be assigned to any candidate: it contributes only to global `unattributedPaidGuestCharges`, never holds everyone. A failed/unsupported guest read or invalid pagination still makes coverage unavailable for every affected candidate and produces counted `GUEST_CHARGES_UNCHECKED` gaps instead of silent zero. Paid charges with unresolved origin are separately held for investigation. Unpaid guest attempts alone do not cause a charge alert/hold. HTTP is GET-only, rejects redirects and pins `2024-06-20`.
- HTTP 429 gets bounded exponential backoff with `Retry-After`; exhaustion remains a named failure, not an empty billing result.
- Partial/missing Rails identity coverage or an unsupported transitional subscription state yields incomplete Stripe evidence. The production planner can actually reach `Stripe evidence missing`; it is not a pre-filled zero.
- A specific stored `cus_`/`sub_` read returning 400 or 404 (deleted, test-mode or foreign-account ID) records `STRIPE_ID_UNRESOLVED` for **that user**. A null financial identifier does the same; a missing User row is held as `USER_ROW_MISSING`, not a run-level date/parse failure. Other clean users can proceed. Authentication failures (401/403), exhausted rate limits and 5xx are **run-level failures**, including guest/Search and final held-billing reads; they never become empty billing or clean certification.
- A row scheduled for deletion with null `userId` and only payload/reference evidence records `OWNERSHIP_UNPROVEN`, never a delete. This does not forbid explicitly reviewed **anonymization** of Invite rows with null `userId` and a proven matching email/inviter.
- Dry receipts measure payload scan, per-target read times/row counts and planning time, record remaining attestation validity, and flag scans over 15 minutes as `DISCOVERY_MAY_EXCEED_ATTESTATION_WINDOW`. One-hour custody windows can be exhausted by full scans or repeated composite-key pages; the script does not renew them. Native timings are not PlanetScale/Vitess query-plan or throughput proof. Receipts also record initial Stripe/guest scan timing, discovery timing, guest cursor, globally unattributed paid charges, `projectedApplyMs` and remaining custody validity. Projection reserves another discovery pass, a 10-second all-target count-preflight allowance plus the full 19.5-second transaction budget per proposed delete, twice measured per-person Stripe read cost and twice measured guest-page latency per delta. If it exceeds source validity (or the fresh backup-proof window for apply), `APPLY_WINDOW_PROJECTION_EXCEEDED` refuses before any mutation. A dry diagnostic returns exit 2 and no sealed plan. This is an estimate, not a bound on future Stripe bursts/latency; per-user attestation checks and partial-run recount still stand.

### Heavy users: bounded per-user holds, all-delete preflight

`--max-locked-rows` is configurable from 1 to **53**, default 53, and is pinned in the version-6 receipt. Apply uses the pinned value if the flag is omitted; a changed value refuses. The conservative ceiling reserves 2 seconds for closure work, assumes 100 ms per row round trip, and takes the smaller of the 10-second read/lock allowance and the 18-second lock/write/readback allowance (three calls per row). These are conservative assumptions, not measured PlanetScale guarantees; custody must lower the cap if observed cost demands it.

Dry traversal counts every would-be PK lock, including duplicate relation reads, and stops that user's closure when the cap is crossed. `TOO_LARGE_FOR_ONE_TRANSACTION` moves that user to held while others proceed. `timings.lockedRows` is a lower bound when `lockRowsCountComplete` is false; no claim of an exact full heavy-user count. Only User/suppression anchors are retained for that oversized subject, with explicit incomplete billing coverage; it is never part of the write plan. Apply re-counts **every proposed delete** before the first transaction, including again after initial Stripe/classification, and refuses the whole apply if any fresh count exceeds the cap. A per-transaction count guard still catches growth after that preflight; external quiescence remains necessary.

Relation filters may be unindexed, so their scans are **always unlocked**. Before using their results, the transaction re-reads each row by its complete primary key with `FOR UPDATE` and requires identical contents. No non-primary filter is locked, including the sentinel check: its userId predicates are read unlocked, then only any found rows are locked/rechecked by their complete primary key. A two-connection native test proves that an unrelated membership can be updated while an unindexed `userId` relation is read and its target rows locked. This does not prove Vitess query plans or prevent newly inserted matching rows; the external writer/DDL quiet state is still required. Per-user reads and exact-key locks have a 10-second budget. Mutation calls have a 15-second budget and per-action readback an 18-second budget, with remaining-budget query timeouts. The 20-second PlanetScale transaction limit still needs live observation. Slow preflight reads refuse an unproved transaction budget rather than holding broad locks. Normal writers and DDL changes must be quiesced for apply; no code in this packet stops them.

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

`credentialBinding` is the exported `keyed(connectionUrl, suppressionKey)` calculation, done in custody memory without printing either value. It binds the exact credential-bearing URL, not just its host. The role, branch and credential ID are Lockjaw's control-plane-verified facts. The script does not query PlanetScale's control plane or treat an environment label as authentication. An attestation is at most one hour old, unexpired, and pinned by its file SHA. Dry run requires `reader` and the connection issues `SET SESSION TRANSACTION READ ONLY` before inventory/discovery, even if fixture grants could write; failure to set it stops the read. Apply requires a separately minted `readwriter` attestation and does not set read-only mode.

```sh
pnpm erasure:cb \
  --source-proof "$PRIVATE_RUN/reader.json" --source-sha "$READER_PROOF_SHA" \
  --out "$PRIVATE_RUN/prepare.json"
```

This intentionally returns exit 2 (`SCHEMA_AND_RAILS_EVIDENCE_REQUIRED`). It creates a HMAC-only `<out>.candidates.json` and a fresh `<out>.live-schema.sql`. The latter comes from `SHOW CREATE TABLE`, with data-only auto-increment counters removed. **Lockjaw must compare it with the checked-in `apps/builder-egghead/test/fixtures/live-schema.sql` and have any schema drift reviewed.** Do not silently refresh the fixture in code. The second read takes the approved capture as `--schema-file` and refuses if the current schema differs. The approved receipt pins that schema again for apply.

Always use new output paths. Existing files are never overwritten. Candidate handoffs contain full HMACs because Rails needs them; aggregate receipts use keyed prefixes. Both are private operator artifacts, not outward publications. Keep the sealed plan, Rails evidence, transport captures and handoff files only in Lockjaw's mode-0700 private run directory, with mode-0600 files. Do not upload them to tickets, Brain, logs, CI artifacts or a shared file store. After verified readback/recount establishes every commit outcome and any needed fresh remainder handoff exists, Lockjaw deletes these sensitive working artifacts and verifies their removal. Do not discard them while a commit remains uncertain. Retain aggregate receipts/journals, approval references and SHA commitments; backup retention remains its separate seven-day policy.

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

One reviewed record per HMAC. Omit untraceable/expired events; absence means unknown time. Preserve the original event-to-person review in custody, not emails or raw user IDs in this artifact. Pin the exact file SHA. The authority file is signed via the Lockjaw custody receipt, which binds that SHA to the reviewed Axiom evidence and approval. The Ruby exporter checks source/shape/SHA, not that signature itself. Before handoff, Lockjaw verifies the receipt signature against its enrolled issuer and checks its exact authority SHA and reviewed source/approval binding; record the verification result, not merely the receipt's presence. Missing/failed signature verification stops handoff until custody resolves it. No source date is synthesized for older tombstones. Expect many safe holds: older events can be unavailable and scrambled Rails identities can be incomplete. The desk takes the actual group/blocker counts to Switchboard; 113 matches is not a promised delete count.

After review, Lockjaw copies `scripts/rails-erasure-cb-evidence.rb` and its sibling `rails-erasure-cb-support.rb` together, then runs the exporter with `rails runner` in the approved Rails environment, with:

- `ERASURE_CANDIDATE_FILE`: the exact first handoff.
- `ERASURE_DATE_AUTHORITY_FILE` and `ERASURE_DATE_AUTHORITY_SHA256`.
- `ERASURE_RAILS_EVIDENCE_OUT`: a new private output path.
- The existing suppression HMAC key in environment.

The script uses a read-only Postgres transaction and silences SQL logging for the read. It resolves users from current email HMACs and the original Mailkick identity association, never SQL email equality. It inspects `users.stripe_customer_id` **if that column exists**; the checked-in Rails schema has no such column. It also reads legacy subscriptions, owned accounts and their subscriptions, sellable purchases and gifts. It exports no emails, names or Rails user IDs. Customer/subscription lineage is inside an AES-GCM-encrypted evidence file, bound to the candidate-file SHA. Missing/ambiguous people or dates remain explicit. Gift/refund ambiguity is held conservatively, not treated as a proven refund. `Gift::Claim` assigns Gift.user to the recipient, so a gift does not certify that this person paid or came back. The exporter marks sellable purchases as self-initiated and gifts as not proved self-initiated; post-erasure purchases without checkout/intent evidence remain `PURCHASE_ORIGIN_UNRESOLVED` rather than an invented return.

### Exact custody transport (not executed here)

The candidate file goes **in via non-TTY stdin**, not shell arguments or a public upload. Lockjaw prepares/reviews a private `rails-read-driver.rb` containing the exact approved bytes of `prepare.json.candidates.json`, the signed-receipt-verified authority JSON, exporter and sibling support module, with their SHA commitments. It contains **no key**. The driver creates a mode-0700 temporary directory in the one-off Rails context, writes those four files mode 0600, verifies the embedded SHA pins, sets the file-path variables above and loads the exporter. The existing dyno secret environment supplies the unchanged suppression key. Never use `heroku run -e` for it, print it, or embed it in the driver. If the key is not already available through the approved secret environment, stop for Lockjaw rather than changing app config here.

The reviewed driver redirects the exporter's aggregate output to stderr and emits only a uniquely framed `ERASURE_SEALED_BEGIN` / `ERASURE_SEALED_END` envelope to stdout after successful sealing. No plaintext evidence leaves Rails. The custody invocation is:

```sh
heroku run --no-tty --app "$APPROVED_RAILS_APP" 'bundle exec rails runner -' \
  < "$PRIVATE_RUN/rails-read-driver.rb" \
  > "$PRIVATE_RUN/rails-return.txt" 2> "$PRIVATE_RUN/rails-read.log"
```

The sealed output comes **out through that captured stdout stream**. Lockjaw extracts the one framed JSON envelope to a new mode-0600 `rails.sealed`, preserving its original bytes, verifies its SHA against the exporter's aggregate receipt, authenticates/decrypts it with `openPlan(bytes, key, 'rails-evidence')` in custody memory and checks candidate/authority bindings. Reject missing/duplicate frames, unexpected output or failed authentication. Keep driver/return/log only in the private directory and dispose of them with the working evidence after verified recount. The driver and Heroku/app identity must be reviewed before this command; this packet neither implements a privileged uploader nor claims a live transport rehearsal.

### Rails compatibility before custody

The checked-out real egghead-rails `.ruby-version` is **3.1.3** and `Gemfile.lock` agrees: **3.1.3p185**, Bundler 2.4.7, **Mailkick 0.4.3**. All six shared normalization/HMAC vectors passed under `mise exec ruby@3.1.3` (`ruby 3.1.3p185`, x86_64 Linux), not merely the default test Ruby. This does not boot Rails or prove the deployed process uses that version. Its schema has `mailkick_opt_outs(active,email,list,user_id,user_type)`, Contact.user_id, the legacy Subscription stripe/state/cancel fields, Account customer ID and AccountSubscription stripe/status fields used by the stubs. Account is a Rolify resource. These source checks found no mismatch in required column/version names, but they do not establish what is deployed. One intentional variation is the optional `User.stripe_customer_id`: the stub exercises its presence, while the checked-in User schema lacks it and the exporter checks that before selecting it. Before the custody read, inspect the deployed lockfile and model `column_names`/method availability read-only, compare them with `scripts/fixtures/erasure-cb/rails-models.json` and the exporter, and report any mismatch rather than editing stubs to conceal it. In particular, do not assume Mailkick 1.x still has `Mailkick::OptOut`.

Plan and Rails envelopes now use different HKDF info labels: `private-target-plan-v2` and `rails-evidence-v2`; the shared salt remains `egghead-erasure-cb-v1`. Neither artifact decrypts in the other's purpose. Regenerate old evidence instead of trying the old label.

This Ruby read has not been executed against production in this packet. Schema differences or association failures return a named read/authority failure rather than partial zeros.

## Reviewed dry run

```sh
pnpm erasure:cb \
  --source-proof "$PRIVATE_RUN/reader.json" --source-sha "$READER_PROOF_SHA" \
  --schema-file "$PRIVATE_RUN/approved-live-schema.sql" \
  --rails-evidence "$PRIVATE_RUN/rails.sealed" --rails-sha "$RAILS_EVIDENCE_SHA" \
  --out "$PRIVATE_RUN/dry.json"
```

The receipt names the six groups, coverage-code counts, per-table counts, per-target keyed prefix/live count/findings, aggregate date/activity facts and timings. A sealed plan contains exact CB user IDs/HMACs. Both outputs are mode 0600 and exclusive-create. The standard SHA-256 of the receipt's exact bytes is the approval pin. Its `expectedDeleteCount` is automatically the actual delete set size; there is **no `--expected` or default of 113**. Exit 0 means the dry read completed (or found no candidates), not that every match is deletable. `readyForApply` in the receipt and dry-run event is true only when delete > 0 and no whole-run/date refusal applies. Exit 3 means candidates exist but none is deletable, all are in never-delete groups; readiness is false and a zero-delete apply refuses `NOTHING_DELETABLE`. Preparation/date/sentinel diagnostic refusals return exit 2; thrown I/O/schema/unscannable-table/apply refusals exit 1 with a named code. Partial holds can coexist with exit 0 and a nonempty clean delete set; inspect every group and `blockerCounts`. A completed dry read is not apply authorization.

The receipt records the original Rails evidence SHA and pins the erasure-authority SHA. Apply requires a **fresh Rails read captured within 15 minutes**, using that same immutable authority file and candidate list. Its fresh evidence SHA is recorded in the journal. Changed authority, source branch, schema, exact delete identities, rows or delete count requires a new reviewed dry run; refreshed billing facts that change a delete decision refuse rather than widening the set. Held users' Stripe changes are reported without stopping unrelated approved deletes; they never expand this run's delete set. Held CB rows are checked separately from Stripe observations.

## Row policies and finance

The fixed policy list lives in `erasure-cb-model.ts`. Target-owned authentication, profile/preferences, grants, device/feed/personal tokens, progress, roles, comments and survey rows are removed. Membership roles follow only the target's own membership keys. Any purchase or related membership in a non-personal organization blocks for human review, including team/bulk purchases. Shared personal organizations, seller/authorship contributions, unknown columns/payloads and overlapping target rows also block.

Invites to other people remain, with only the erased inviter/user/email fields anonymized. Purchase transfer history remains for retained purchases, with only the erased source/target user link anonymized. It is not deleted as a side effect of keeping the money record.

Money rows keep amounts, dates, status/refund state, product/seller attribution, tax geography and **all Stripe `cus_`, charge, subscription and checkout-session identifiers**. Only personal fields/links are nulled or tombstoned. Money `fields`/`payload`/`metadata` are cleared only for the reviewed scalar identity-only key set, retaining an embedded `stripeCustomerId` if present. Readback compares these JSON fields by their decoded value so MySQL whitespace normalization cannot create a false failure. Unknown finance keys or malformed JSON hold that user, never crash the whole run. Merchant event payloads require field-level review. Nonempty retained Invite or another member's OrganizationMembership `fields`/`payload`/`metadata` are blocked for review rather than silently left behind.

`Purchase.userId = NULL` is supported by the published CourseBuilder purchase schema, including nullable nested `user`. The contract suite executes that schema. The installed adapter's charge lookup/status update resolves the charge and purchase IDs without requiring the buyer. Its **bulk coupon** reader requires a real nested user, which is another reason bulk/team cases block. This is source/schema evidence, not a promise that every future consumer is tested.

Non-null buyer references use a fixed synthetic erased-user row, with no accounts, sessions, grants or deliverable email. The apply creates/verifies that sentinel only when non-null references actually need it, checks that it has no authentication/grant/membership bindings, and refuses a collision. The receipt explicitly counts an expected auxiliary User insert; the journal verifies its actual count. Unchanged money fields do not cause no-op updates. It is not a real person's dangling user ID. **Known limit:** the sentinel inherits multiple erased customers' non-null money rows. A future webhook or returning checkout must not resolve those retained customer IDs through the sentinel to a person or grant access to it. Schema/adapter parsing is not proof of that runtime behavior; the owning webhook/auth flow needs its own proof before activation. This erasure pass does not silently re-link a returning account. Retained provider IDs remain resolvable by privileged Stripe operators; this is the requested financial retention, not irreversible anonymization across Stripe or a legal-compliance certification.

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

Tax and royalty scope from the first review remains: Rails `TaxReportService`/`AdminMailer` use financial amounts/fees/dates, provider lineage, product and geography. Tally's producer reads Rails transactions/seller routing, not a CB buyer-identity join. No CB finance adapter contract is invented here.

## Apply, only after Switchboard's specific go

1. Confirm the reviewed code, date/schema/finance findings and exact dry-run SHA.
2. Restore a real data-bearing PlanetScale backup into `erasure-backup-...`. A schema-only branch is not a backup. Custody verifies data readback and recovery counts. Use the real backup snapshot creation time, not an invented cutoff.
3. Observe a naturally newer production liveness witness after that snapshot, **then** quiesce normal writers and DDL through their owning desks. The script does not stop them. Capture the fresh read-only Rails evidence in that quiet state.
4. Mint a short-lived, branch-scoped **readwriter**, never admin/app credentials. Its source attestation binds its branch, actual provider credential ID and exact URL commitment. Revoke it immediately after the run.
5. The backup proof binds `sourceBranch` and `sourceCredentialId` to that writer, not to the backup's password. Fields: `verifiedBy: Lockjaw`, distinct backup `branch`, actual backup `createdAt` no older than 24 hours at each apply check (`BACKUP_TOO_OLD` otherwise), fresh `verifiedAt` no older than one hour, `restoredFromBackup: true`, `dataReadbackSha256`, `approval`, `destroyPolicy: 7 days after clean readback`.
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

Each delete/update uses a fixed-policy table, exact primary key, bound values and `LIMIT 1`; the only auxiliary insert is the counted synthetic sentinel. Each expected affected-row count is one. One transaction per user checks targeted drift and every planned mutation/readback, with the user removed last. A failure is journaled with its specific code **before rollback**. A rollback/journal/commit transport failure does not falsely certify that nothing committed. **A COMMIT timeout means outcome unknown: recount, never replay**, even if rollback was requested or failed. Owners must already have quiesced writers and DDL before apply; the script cannot enforce that for them. Earlier users may already be committed. There is no blind retry or resume.

Final data readback re-inventories/pins the schema, repeats the full HMAC/email/payload census with every original deleted HMAC forced into the search set, and requires zero remaining identity or email-bearing payload hits. A lifted tombstone cannot hide a deleted person's residual email. Incomplete rediscovery or schema drift fails; retained financial provider identifiers are not email matches to erase. It also requires zero original delete-set users. Held-user readback compares that user's own User, direct ownership, membership/customer-linked rows and suppression records, not unrelated rows fetched into its closure. Expected changes already committed by approved deletes are applied to that comparison, for example anonymizing a deleted inviter on the held user's membership. Unexpected drift in the held user's own records still refuses. For an oversized held user, only the bounded User/suppression anchors are compared; there is **no full heavy-closure equality claim**. Its rows are excluded from all deletion writes. Held billing transitions are journaled, not fatal to completed deletes; billing unavailability is explicit. Auth, exhausted rate-limit and 5xx failures still fail the run, including here, and prevent clean certification even if some commits were acknowledged. Only clean data readback starts the backup's **7-day** destruction clock, recorded as `destroyAfter`. Failed/partial runs keep the backup. Destruction is a later custody action, never automatic here.

Lifecycle: `evidence-required -> dates-reviewed -> dry-run-pinned -> backup/branch-verified -> delete-set-recount -> per-user-lock/read/write/readback -> commit -> final-readback`. Refusal never promotes a held user. Errors go to `journal-cause -> rollback-requested -> stopped`; an uncertain commit goes to recount, not automatic replay.

## Recovery after partial apply

There is no old-receipt replay or automatic resume. Users committed before a failure stay committed; failure of user N does not imply users 1 through N−1 rolled back. Keep the backup and journal, and do not start its destruction clock on a stopped run.

1. Verify journal commit acknowledgments and actual DB readback, including uncertain commits. Rediscover with the prior deleted HMACs as well as current active tombstones; any residual personal payload requires review, not just a zero User count. Record already-erased users from the prior plan/journal separately, never add them back to the remainder.
2. Capture fresh Rails evidence bound to the newly discovered candidate handoff. An old receipt must refuse: it no longer matches the candidate/delete set.
3. Produce and review a new receipt for only the remainder. Its delete count plus the prior journal's verified committed count must equal the original approved set, or explain the changed hold/drift before asking for approval.
4. After the new specific go and custody/backup checks, apply only that remainder. Reuse the existing valid synthetic sentinel if required; do not count or touch already-erased users again. Keep the original journal, old receipt and new receipt together.

The native partial-failure test commits user 1, fails user 2, proves old receipt refusal and the count reconciliation, then applies only user 2 through a fresh receipt. Both need non-null financial buyer references: the sentinel is inserted once, then verified rather than duplicated. This proves the local recovery protocol, not a live recovery authorization.

## Custody dry-run limits and owning systems

- **Paging/query plans (Q2.3):** native fixtures are not Vitess proof. Lockjaw measures first/middle/later keyset pages, examined rows versus returned rows, range/index use (including composite row-constructor predicates), per-target lock cost and complete scan time on the actual read-only dry run. Record findings and lower the row cap/stop for a revised plan if the assumptions fail; no production-scale paging performance is claimed here.
- **Outside this scanner (Q2.10):** non-prefixed tables, opaque/hashed view identities, Redis/outboxes, Typesense and analytics are not certified by CB clean readback. The desk assigns their coverage to the Rails erasure path and suppression owner. Obtain their own coverage/unlink receipts; do not interpret this app-scoped receipt as proof of those stores. The existing suppress → drain → outbox purge → view unlink dependency still belongs to those owners.
- **Quiescence (Q2.11):** owners stop/drain writers and DDL externally and verify that state. Preflight counts/row locks cannot prevent inserts after a snapshot. Any loss of quiet invalidates the execution assumptions; no automatic pause/restart mechanism was added here.
- **Custody authenticity/transport (Q1.6/Q1.7):** a JSON `role`, `verifiedBy` or environment operator label is not authentication. Lockjaw independently verifies the actual credential grants/branch, TLS, backup/restore/readback existence and binding, and the signed source authority. Lockjaw also prepares and verifies the documented private stdin/stdout transport during the dry-run rehearsal. These have not been performed by this code lane; file SHA checks alone do not prove them.
- **Shared runtime guard (Q2.7):** Gratis owns PR 110's sentinel checkout/webhook/grant integration. The desk allows this lane's verified local import of `11abd4e` while PR 110 is still in review. At landing, **whichever PR merges second** merges main without rewriting history and proves an empty diff for `packages/core/src/erasure-sentinel.ts`, its test and `packages/core/package.json`. The desk enforces this; do not wait for PR 110 merely to report the code packet. No runtime guard implementation belongs to this erasure lane.

## Verification and boundaries

`pnpm erasure:cb:mysql-test` runs native MySQL table-policy tests and the CLI suite. It requires a dedicated local Unix socket or an explicitly loopback-only disposable URL. It never consumes `DATABASE_URL`. Fixtures create/drop only uniquely named fixture databases. The CLI happy-path test launches the actual entry point in a child process with a test-only fetch preload; it never calls Stripe. The existing `db-tests` MySQL-service job now runs the contracts and this native suite, and triggers on erasure code/schema/core/config changes.

`pnpm erasure:test` includes Stripe/schema/receipt contracts and a plain-Ruby fixture run of the actual exporter, Ruby syntax checks, shared normalization/HMAC vectors for case/whitespace/plus tags/Unicode, Node decryption of fresh Ruby output and a committed Ruby-generated encrypted fixture, plus sanitized association-failure/logger-restoration proof. These model stubs do not prove live Rails scope/schema. CI ensures Ruby is available and triggers on helper/vector/fixture changes. Run `pnpm check`, native tests, Ruby syntax and workflow lint before commit. Live PlanetScale scale/TLS/grants, real Stripe response/rate behavior, concurrent writers and the Rails/Axiom read still require the routed operator proof. Fixtures do not certify those.

The provider-copy and restore findings remain in the first packet's report. Customer.io suppression is conditional; Kit's directly enqueued sync is disabled; Typesense, historical analytics and log purge are not guaranteed by Rails deletion. The Rails archive's latest-erasure scrub gate does not enforce arbitrary RDS/PlanetScale restores. Restore-rule owner: **Sieve, `egghead/suppress`**. The proposed Rails-to-CB notification/access-delta follow-up is still separate work, not built or deployed by this packet.

View identity retention is a separate activation boundary. The approved view writer retains anonymous lesson/time/delta/paid facts, but viewer key, source-view key and identity fingerprint must be removed. Its activation sequence is: suppress both sides, stop/drain in-flight captures, purge the source Redis outbox (queued and held operation IDs), then call destination `unlinkViewIdentity`. This CLI does not wire or invoke those new privileged actions. Production activation remains off until the desk has proof of the whole sequence; distinct viewer counts may drop.
