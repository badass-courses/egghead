# Imported subscription grant mirror

This is a separate, default-off writer for existing `egghead_Entitlement` rows whose exact `sourceType` is `rails_account_subscription` and whose type is `egghead_all_access_subscription`. It never creates grants, changes identity or seat assignments, clears `deletedAt`, touches CB-native grants, or replaces the ordinary subscription writer's ownership/write gates. Runtime does not read Rails or write Stripe.

The shared shadow projection supplies catalogue/tenant checks and the event-created-time customer ownership rule. Only Rails-owned events reach imported grants. This remains the imported-grant writer until a separately reviewed handover. ADR-0008's applied rule grants active and past-due access strictly before Stripe's fresh `current_period_end`, not the stale imported expiry. Collection evidence never buys the full unpaid period: open invoices extend only to `min(current_period_end, next_payment_attempt + 1 day)`; drafts only to `min(current_period_end, invoice.created + 3 days)` and only when `auto_advance === true` and fresh `pause_collection === null`. Held/paused drafts refuse as `renewal_not_collecting`. Exhausted open retries on fresh past_due shorten to `min(existing, max(matching line period.start, now))`, even without a terminal event. Paid invoices still extend to the full fresh period.

## Runtime seam and activation

`POST /api/stripe/subscription-grants` is a thin Node-default route mounting `handleGrantRequest`. It verifies the same Stripe v1 signature/timestamp as shadow before allocating any clients. Disabled or unapproved configuration returns 503 for retry, never silently acknowledges lost renewals; bad signatures return 400 before configuration, and GET returns 405. The existing shadow endpoint is unchanged and its import graph excludes this writer. The desk owns endpoint creation, signed delivery and activation at cutover. `dispatchGrantEvent` is internal only: mount it only behind the signature verifier, never as a public route. Its other caller is explicit offline replay. The existing verifier uses `timingSafeEqual` with a 32-byte HMAC and a regex-validated 64-hex-character v1 value (also 32 bytes); malformed lengths never reach the comparison.

The Stripe endpoint subscribes to exactly the [same event list as shadow](../shadow/README.md#events), defined by `SHADOW_STRIPE_EVENTS`. Deployment protection may exempt only the exact signed POST `/api/stripe/subscription-grants`, never GET or `/api/*`. Endpoint creation, its own signing secret and the protection exception belong on the cutover card; none are performed by this packet. Create the endpoint while the writer is off so 503 responses queue retries, then complete the top-up/map/enable/catch-up sequence below. Do not abandon the endpoint in this retrying state.

**Ownership is a separate cutover gate.** This mirror acts only on Rails-owned events under the shared event-created-time rule. Flipping customer ownership markers to CourseBuilder means new CB-owned events no longer extend these imported grants. A marker flip needs its own reviewed grant-writer handover; it is not part of merely enabling this route.

Exact `EGGHEAD_GRANT_WRITER_ENABLED=1` enables configuration. Other values, including unset/`true`/`0`, remain off and allocate no writer. Configuration additionally requires:

- `GRANT_WRITER_DATABASE_URL`: a dedicated main-branch readwriter password, never a reader/auth/admin fallback or reused app password.
- `GRANT_WRITER_USERNAME`: independently attested, decoded, case-sensitive username for that branch password.
- `GRANT_WRITER_DB_APPROVED=1`: operator attestation after branch, role and table readback.
- `GRANT_WRITER_DATABASE_NAME`: independently attested exact database name, pinned in addition to username.
- `VERCEL_ENV=production` AND app runtime `production`: mandatory. A beta project's production deployment still refuses via the existing runtime identity guard.
- `STRIPE_SHADOW_READ_KEY`: the verified restricted GET-only Stripe key.
- `STRIPE_GRANT_WEBHOOK_SECRET`: this endpoint's own signing secret, never reused from shadow or the CB webhook.
- `GRANT_WRITER_PAUSE_WAIVERS`: the approved private JSON manifest, production only, verified against the source-pinned canonical SHA-256. Missing or tampered manifests fail configuration with 503/retry.

PlanetScale connections require verified TLS, UTC date decoding and UTC session time. Local SQL tests require a localhost database ending `_test`. Stripe reads pin API `2024-06-20`, reject redirects, expose only the shared projection GET scope plus the isolated subscription-filtered invoice-list GET for roster lineage, and make one attempt with a 3-second per-GET timeout plus a 12-second configuration deadline. A runtime 429/5xx/timeout never waits on Retry-After: roll back and return 503 for delivery retry. Failures surface fixed errors, never connection strings, response bodies or raw provider errors. Console completion logs contain counters only; canonical receipts contain event/grant lineage and before/after dates, not emails or payloads.

## Transaction/state contract

The statechart is `absent → transaction(claimed → locked → refreshed → applied → receipted) → complete`. Any failure or process death before commit returns to `absent`; a duplicate waits for the transaction and then observes `complete`. A committed claim without a committed receipt is invalid and must not be treated as success.

One SQL transaction inserts the event-ID claim, resolves the read-only map, locks existing grants in sorted source-ID order, re-reads current Stripe state **after acquiring those locks**, updates only dates, and inserts the receipt before commit. No lease, claim UPDATE/DELETE, partial completion or overwritten receipt exists. The existing live CB grants for the exact subscription source are the roster. Each row renews independently; a beneficiary's grant under another source is never touched. No member or seat is created, deleted or reassigned.

Fresh reads after locks matter: an old paid worker that read before waiting must not overwrite a newer cancellation. The tradeoff is holding row locks across bounded GET calls. A timeout, lock conflict or driver failure rolls back and lets delivery retry. Locking SELECT and claim INSERT carry Vitess `QUERY_TIMEOUT_MS=2000` hints; a 15-second transaction budget is checked before updates and receipt completion, below PlanetScale's documented 20-second transaction limit. Keep live writer concurrency low: renewal bursts and failed-payment events share the restricted read key's rate limit. Retry-After handling exists only in the offline replay transport, outside SQL transactions. See [PlanetScale system limits](https://planetscale.com/docs/vitess/troubleshooting/planetscale-system-limits). The replay-only in-memory store has the same atomic/no-partial-write contract; it is never a production fallback.

## Events and tests

Tests are in `../ownership/grants*.test.ts` and the extended `shadow.test.ts` import fences, under the existing `pnpm check` test scope.

| Event / situation                              | Existing grant effect                                                                                                                                                                                                                                                 |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invoice.paid`, `invoice.payment_succeeded`    | Extend only to a later fresh period end, with a bound paid invoice or exact approved pause credit; collection-only draft/open evidence has the finite limits below.                                                                                                   |
| Subscription updated, cancel-at-period-end set | Catch up a lagging grant to the evidenced current period end; never extend beyond that period. Turning off auto-renew does not revoke an already paid period.                                                                                                         |
| Cancel-at-period-end cleared                   | Never shorten; extend only if the later period has authorized current renewal evidence.                                                                                                                                                                               |
| Subscription deleted                           | Fresh Stripe read; end at min(existing expiry, fresh ended-at or now).                                                                                                                                                                                                |
| Refund / every subscribed dispute event        | Fresh state; active stays unchanged, terminal state ends. Never extend from a refund/dispute.                                                                                                                                                                         |
| Failed invoice / `past_due`                    | Exact current binding/line coverage required. Open + next attempt: cap at min(current period, next attempt + 1 day). Exhausted open + past_due: shorten to min(existing, max(line start, now)); paid recovery restores the full period.                               |
| `unpaid`, `incomplete_expired`, `canceled`     | End at min(existing expiry, now).                                                                                                                                                                                                                                     |
| Team quantity delta                            | Renew eligible live CB member rows and the org row under the same payment evidence. Count each signed quantity transition once; never infer a member assignment or release. The source roster, not quantity or a historical Rails team label, controls row selection. |
| Zero seats                                     | Existing CB members retain access when fresh active/past_due evidence qualifies, matching Rails' role-based rule. With no live member roster, count `zero_seat_policy_unknown`. Trialing never grants. Terminal/exhaustion still close all live source rows.          |
| No grant                                       | No create; count `no_grant_found`.                                                                                                                                                                                                                                    |
| Customer deleted                               | Fresh list and shared tenant/ownership checks for every subscription; treat projected subscriptions as canceled.                                                                                                                                                      |
| Unknown tenant / catalogue conflict            | Counted skip, same vetoes as shadow.                                                                                                                                                                                                                                  |
| Missing / ambiguous map                        | Counted skip, no email lookup or guessed identity.                                                                                                                                                                                                                    |
| Deleted grant / missing nonterminal boundary   | Counted skip; no undelete or invented unbounded expiry. A terminal or exact exhausted-past-due closure can close an existing NULL (unbounded) expiry.                                                                                                                 |

Extension evidence is always the freshly fetched subscription's latest invoice, exactly linked to that subscription, with a subscription line covering the fresh period end. For fresh `active` or `past_due`, paid invoices support the full period. Open invoices require a non-null next attempt and are capped at that attempt plus one day AND the current period end. Each later attempt can carry that window forward. Drafts require `auto_advance === true` plus fresh subscription `pause_collection === null`, and are capped at creation plus three days AND current period end. Other drafts refuse as `renewal_not_collecting`. Missing required retry/creation/line fields roll back/retry. Fresh past_due with a bound open invoice and explicit null next attempt closes at `min(existing, max(matching invoice line period.start, now))`, named `renewal_retries_exhausted_end`; an already closed row stays closed. Recovery to paid extends fully. `void` and `uncollectible` still refuse; only the exact approved active-subscription pause policy below can waive a void. Missing/mismatched latest invoice or insufficient matching line coverage refuses.

The event's invoice payload is not renewal evidence: even an older delivery inspects the current bound invoice and current subscription state after locks. Receipts distinguish `stripe_paid_invoice` (`paid`), `renewal_in_progress` (`draft`/`open`) and `approved_pause_void` (`void`), and include the actual invoice status. Counters distinguish `paid_extension`, `renewal_in_progress_extension` and `pause_void_extension`; none labels a draft/open invoice as cash paid. A later canceled/unpaid/incomplete-expired/deleted state ends access at the terminal boundary. `charge.*` never extends, trialing never grants, and cancel-at-period-end never extends past the evidenced current period. Terminal or exact exhausted-past-due shortening closes every live eligible source row, including member, org and NULL rows. Ambiguous source mappings still refuse; shared beneficiaries across source rows are not an ambiguity.

Evidence is fetched when a row could extend AND for every non-charge fresh past_due source with a live row, even if a previous collection event already extended it, so exhaustion cannot be hidden behind the old boundary, roster or ambiguity checks. Unknown provider shapes roll back/retry. Exact exhausted-past-due closure is the only non-terminal shortening; other extensions never shorten or exceed the fresh period.

## CB roster and payer protection

The writer uses every imported source's live CB grant set, including a one-member source. It never reads Rails at runtime. A known non-owner member row can renew when its expiry is at or after the previous Stripe billing period's start. Equality qualifies; an older row stays unchanged as `team_member_outside_previous_period`. Organization rows renew normally.

The payer is exempt from this age cutoff. `payer-evidence.ts` reads the import's scoped owner boolean from the row's exact `OrganizationMembership`, checking matching CB user, organization, membership id, Rails user id and Rails account id. A true `hasAccountOwnerRole` protects the payer. An explicit false with exact scope identifies a non-owner. Missing/incomplete proof preserves the previous extension behavior; it must never deny a stale individual. An IO failure is retryable, not permission to assume missing proof.

Previous period start comes from actual non-prorated subscription invoice lines ending exactly at the fresh `current_period_start`, never calendar subtraction. Ambiguous, incomplete or absent lineage is a named refusal for non-owner extensions; HTTP/schema/cursor errors roll back for retry. Payer, missing-proof fallback, terminal and exhaustion decisions do not depend on this lookup. Runtime invoice-list GETs share the same one-attempt 3-second call / 12-second request deadline. Replay caches its read-only observation separately.

The lifecycle remains `claim -> mapping -> sorted grant locks -> fresh Stripe/payment evidence -> scoped payer/roster eligibility -> date updates -> receipt -> commit`; any IO/SQL failure rolls back the entire event. Quantities only produce `quantity_changed`; no transition changes memberships. Receipts retain payer evidence, source quantity and any proved previous-period start. Replay and census name every quantity-one non-owner cutoff refusal; an exposed payer stops the packet.

Rails parity: `AccountSubscription.active_for_user` selects the member role and enabled statuses without a quantity predicate. `Subscription::ProStatusChecker` feeds `Subscription::UserStatusVerifier`, which maintains the pro role used by `Ability#pro_user_permissions`. Zero quantity is seat availability, not a revocation of existing member-role access. Trialing remains this writer's explicit no-grant state.

The CB access reader joins organization membership and requires `fields.hasAccountMemberRole=true` for the organization path (`access/evaluate.ts`). Raw Rails `account_users` rows without that role are not a roster to recreate. The private proof distinguishes direct member rows, org coverage, other grants and rows with no Rails member role.

## Exact one-period pause waivers

The reviewed pause reconciliation authorizes exactly 49 invoice/subscription digest pairs, for fresh active subscriptions only. A void is accepted only when it is the current invoice, exactly bound to the same subscription, and its current period is within BOTH the reviewed cap and the matching invoice-line period. Every other void still refuses. The list comes from 42 authoritative desk void-ledger entries, five provider-generated pause voids, and two separately authorized Lockjaw void receipts. The last two must also be fresh active subscriptions with the exact void latest invoice and matching one-period line coverage. This is not the subset of subscriptions that happened to appear in a replay. There is no date-window wildcard and no future unpaid-period rollover.

This is an access credit, not a Stripe cash payment. Receipts identify `evidenceKind=approved_pause_void`, the invoice lineage and manifest digest; `pause_void_extension` is separate from `paid_extension`. This code never changes the invoice, charges the customer or records Stripe `paid=true` for a void.

The private operator copy is `${XDG_STATE_HOME:-$HOME/.local/state}/egghead-grant-writer/waiver49-final/manifest.json`; the private cutover report records its hosting location. It is never committed or read from that file by the deployed route. Lockjaw injects its JSON as `GRANT_WRITER_PAUSE_WAIVERS` alongside the dedicated credential, in web production only and never previews. `pause-waivers.ts` pins its canonical SHA-256; whitespace and entry order do not change the canonical digest, but identities, caps, duplicate identities, extra fields or any unapproved content fail validation. Missing or tampered data returns 503 before any claim or date update, so delivery retries rather than silently losing resumed access.

Adding or extending a waiver requires a new reviewed private manifest AND a source-pin change. Do not add customer invoice IDs or manifest entries to source, tests or Brain. The money implications of the already-voided invoices are an operator decision separate from this access mirror. The manifest alone is safe to inject before that money decision: re-billing changes the latest invoice so the old waiver no longer matches. But the money ruling or a specific exclusion must precede the final top-up, which can independently set the annual date. A later re-bill does not automatically undo an already written credit; that needs a reviewed reconciliation or an applicable terminal/exhausted-past-due close.

## Operator-applied schema and least privilege

`migrations/0001-imported-grant-mirror.sql` is approved source only. **Never run it during deploy or at runtime.** Lockjaw applies it to the verified main branch after review. It introduces `GrantEventClaim`, `GrantEventReceipt` and `GrantSubscriptionMap`, not Entitlement schema changes. Keep claims/receipts permanently for dedupe and audit; never prune them to make a replay run again.

**PlanetScale cannot enforce table or column grants.** Its readwriter role reaches the whole branch, including users, purchases and all entitlement columns. There is no enforceable SQL GRANT statement for the originally requested capability. The dedicated readwriter password is therefore broader than this module's needs; the code's own checks are the only data-write limit. This risk was accepted for the default-off packet; granting the password and activation still need the cutover decision.

Lockjaw keeps its own secret-store name, distinct from app and auth URLs, with first-revoke custody, production-only injection (never previews), and a revoke-first rotation/TTL date on the cutover card. Never use an admin password. See [PlanetScale MySQL compatibility](https://planetscale.com/docs/vitess/troubleshooting/mysql-compatibility).

Compensating code checks, each under regression tests: `multipleStatements: false`; positive-decimal source-ID validation; binary source-type/source-ID matches; exact locked-row identity; `affectedRows === 1`; only `expiresAt`/`updatedAt` in UPDATE; no Entitlement INSERT, DELETE or undelete. The runtime code never writes the map and never updates/deletes claims or receipts. A fresh marker decision never authorizes another source type. These are code controls, not database privileges.

## Mapping fill, after the cutover top-up

Imported `sourceId` is the Rails account-subscription ID; metadata does not carry Stripe subscription identity. The one-to-one map is therefore a separately provisioned cutover artifact, not an email lookup.

Order: close Rails checkout → create the signed Stripe endpoint while the writer is off (503 queues retries) → desk's exhausted-retry exclusion gate → final access-delta top-up and stop overwrite-capable scheduled writers → review/fill/read back the map → enable the fully configured production writer → run the ordinary catch-up from the top-up snapshot time and the historical pause-credit catch-up below. Reconcile both before gating access. **Desk-owned top-up exclusion gate:** immediately before the final top-up, generate a read-only Stripe list of egghead `past_due` subscriptions whose exact latest invoice is `open` with null `next_payment_attempt`. Exclude them from boundary advances so their existing grant expiry is held; the top-up receipt lists the exclusions by suffix. Otherwise the Rails-derived projection can install a fresh unpaid period while the mirror is still off. Once enabled, the new exact exhausted-past-due decision can shorten it without waiting for terminal status. This packet does not change the access-delta writer. After top-up the mirror owns subsequent reconciliation, including terminal and exact exhausted-past-due closes.

A later Rails-derived top-up must not overwrite the mirror's cancellation dates. Lockjaw owns the fill and credential; this packet does not execute it.

```sh
pnpm exec tsx apps/web/src/subscriptions/grants/fill-map.ts --dry-run
```

Inject `GRANT_REPLAY_CB_READER_URL`, `GRANT_REPLAY_RAILS_READER_URL`, and `GRANT_REPLAY_RAILS_CA` by the secret-manager/environment boundary, never URL arguments. Dry run prints only rows/sources/mapped/unmapped/duplicate counts, allocates no map writer and changes nothing. Multiple entitlement rows per source are normal. Missing Stripe references remain counted; duplicate Stripe/source mappings block application rather than choosing a winner.

Explicit `--apply` additionally needs `GRANT_MAP_APPLY_APPROVED=1`, `GRANT_MAP_PROVISION_DATABASE_URL`, `GRANT_MAP_PROVISION_USERNAME` and `GRANT_MAP_PROVISION_DATABASE_NAME`, with a separately custodied operator readwriter lease. PlanetScale cannot restrict that password to the map either; this script's fixed SELECT/INSERT-only SQL is a code control, not an enforceable database privilege. It inserts missing identities in a transaction, accepts identical existing identities, and refuses every conflicting or extra existing mapping. It never updates/deletes a map row or touches Entitlement. The reader and writer must have identical host, port and database, in addition to the independent writer database-name pin. Host/path checks cannot distinguish PlanetScale branches; record separately attested branch credential usernames for BOTH reader and writer on the cutover card. This mode requires separate operator approval; do not run it as a test.

## GET-only catch-up and pause-credit application

`catch-up.ts` pages Stripe Events GETs over an explicit bounded window. Default is enumeration-only dry-run: no store or writer client is allocated. `--apply` additionally needs `GRANT_CATCHUP_APPLY_APPROVED=1` and all normal production writer configuration. Apply runs from an operator shell under Lockjaw custody. In that shell `VERCEL_ENV=production` and `EGGHEAD_RUNTIME=production` are operator declarations, not platform-attested protection; credential identity and custody are the real guard. It dispatches each provider event through the real dispatcher and real SQL store, with fresh deadline-bearing dependencies per event, serially. Source GET listing retries occur outside transactions. An error exits nonzero; restart the same window and canonical claims dedupe both live delivery and catch-up. Never synthesize event IDs or delete claims.

```sh
pnpm exec tsx apps/web/src/subscriptions/grants/catch-up.ts --from '<top-up RFC3339 timestamp>'
pnpm exec tsx apps/web/src/subscriptions/grants/catch-up.ts --from '<top-up RFC3339 timestamp>' --apply
```

After map fill, also dry-run/review/apply the approved historical pause window, not just the top-up gap:

```sh
pnpm exec tsx apps/web/src/subscriptions/grants/catch-up.ts --from '2026-11-30T10:16:00-08:00' --to '2026-12-01T12:56:00-08:00'
# Same command plus --apply only after the explicit production apply approval.
```

Those real historical events can apply the 49 exact credits while their reviewed void invoice is still current; a matching next event can also do so. The final top-up may already set their dates: it projects Rails' current period end, including the annual ends. The recorded proof's `approvedPauseTopupProjection` lists each reviewed subscription/grant's before, Rails/top-up boundary and mirror result; it is a boundary projection, not a live top-up execution. Read back which mechanism actually set each date before calling it complete.

**Stripe retains Events for only 30 days; this command enforces a 29-day safety margin.** A start older than 29 days fails loudly/nonzero, never a possibly trimmed empty success. The Nov 30–Dec 1 history must be run within that margin (around Dec 29), before provider retention; if cutover slips beyond retention, the 49 credits require a separately reviewed explicit apply. Do not widen the date or waiver policy to fake a catch-up. Audit retired Rails webhook delivery at cutover too: a failing `invoice.created` receiver can delay finalization. Removing it is a separate authorized operator step. Confirm dunning's configured terminal outcome, and monitor `renewal_retries_exhausted` and 503 rates at low writer concurrency.

## Real local SQL integration

Use a fresh, explicit localhost database ending `_test`; the suite refuses pre-existing tables rather than overwriting anyone's work. Inject `GRANT_MYSQL_TEST_URL` and `GRANT_MYSQL_TEST_DATABASE`, then run:

```sh
pnpm exec tsx --test apps/web/src/subscriptions/grants/mysql.integration.ts
```

It executes the real migration/store SQL: claim, map, FOR UPDATE, UTC date update, receipt, concurrent duplicate, two events sharing a row, rollback after UPDATE, lock timeout → HTTP503, and catch-up through the real store. This is explicit-only, not a skipped unit test. Local MySQL does not prove Vitess query-hint behavior; a separately approved PlanetScale dev-branch smoke/readback remains a cutover item.

## Recorded replay proof

```sh
pnpm exec tsx apps/web/src/subscriptions/grants/collect-replay.ts --read-only-copy
```

Inject the three SELECT-only database URLs/key references as `GRANT_REPLAY_SHADOW_READER_URL`, `GRANT_REPLAY_CB_READER_URL`, `GRANT_REPLAY_RAILS_READER_URL`, plus `GRANT_REPLAY_STRIPE_KEY`, `GRANT_REPLAY_RAILS_CA` and a new private `GRANT_REPLAY_OUTPUT_PATH`. The replay additionally requires the same approved manifest, either through `GRANT_WRITER_PAUSE_WAIVERS` or offline-only `GRANT_REPLAY_PAUSE_WAIVERS_FILE`. No runtime writer is accepted. Rails uses a read-only transaction and certificate-verified TLS; database URLs stay in environment, never argv.

The fixed observation window is 2026-11-30 18:16Z to 2026-12-01 20:56Z. Enumerate its recorded IDs from shadow, refetch each event via exact Stripe GET, copy imported grants and Rails mappings into memory, and dispatch the real writer against the copy. A proof-only GET snapshot cache freezes current provider reads across chronological and reverse-order passes; production never uses it. This is current-state convergence, not a claim to reconstruct historical Stripe state. Source snapshots are only in memory and disappear at process exit. A maximum of four event-read workers and bounded GET-only transient retries respect Stripe `Retry-After`; any unrecovered source error fails the proof.

Duplicate every event and repeat in reverse order. A duplicate must write nothing; reverse-order final expiries must match. Diff every affected copied grant against current Stripe period/status and Rails period/status. The private report contains event-type/outcome counts, dates, named differences, unjudged grants, no-row refusals and ID suffixes only, with no raw source data. `unexplained > 0` exits nonzero and blocks completion. Counted team/zero-seat/no-map/no-grant refusals are not agreements and remain desk follow-ups. Do not label unexplained over/under-grants away to obtain a green report.

Rollback: disable the exact flag and signed writer delivery; leave the ordinary shadow endpoint and canonical receipts intact. Date changes already committed need reviewed replay/reconciliation, not deletion of event claims. The operator cutover card must list schema apply, map fill and readback, dedicated readwriter custody/rotation, approved private manifest injection, the independent signing secret and exact POST protection exception, replay evidence and the activation decision.
