# Grant-only Rails access refresh and bridge

This is an operator CLI, not an application import or a scheduled job yet. It
creates no User, Account, Organization or OrganizationMembership. The first
approved run is the writer's final access top-up. Later runs use the same code.
Nothing in this packet arms a timer, reads production, or changes writer flags.

**Add or extend only.** There is no end/revoke operation. Existing grants can
only move from a finite expiry to a strictly later finite expiry. They are never
shortened, and an existing NULL/open-ended expiry is never replaced with a date.
Rails shortenings and seat removals increment `would-shorten-or-end` and go to a
separate private list for desk review. Longer access is deliberately preserved.
Dated-to-NULL transitions are held as `would_become_open_ended`, with a distinct
count in plan/readback and private Support rows; the desk must resolve them
before their current expiry. New permanent grants may still be added. A real
revocation tool would require its own separate approval.

Plans now use `egghead-access-bridge-plan/v2`. Re-plan old v1 artifacts; they
cannot authorize this implementation.

## Binding, exclusions and team reach

A subject must have **both** an existing CB `legacyRailsUserId` equal to exactly
one exported Rails user id and an exactly equal email after
`normalizeSuppressionEmail`. That is the ErasureSuppression normalization, not
MySQL's accent-insensitive email collation. Email alone never links a person.
Missing source rows, empty/scrubbed addresses, mismatched addresses, reserved
erasure identities, banned sources and duplicate bindings are held. Rails'
`user_<id>_<8 hex>@example.com` scrub shape is rejected even if CB copied it.

Every HMAC in `egghead_ErasureSuppression` excludes, **including lifted rows**.
Pending deletions and open Support/desk erasure asks are additional exclusions.
Known-suppressed canaries must pass both the shared `suppressionHmac` calculation
and table membership. A wrong key, missing canary, absent table, failed query or
stale evidence refuses the run. No unbounded erasure-history reconstruction is
needed, and this CLI never lifts or deletes suppression rows.

Only direct subject grants are candidates. New seat grants use the existing
projection id and membership pointer, but have **null `organizationId`**. Their
original organization is stored as `metadata.bridgeOrganizationId` and checked
against the existing exact membership and Rails account binding. An absent or
drifted membership is held, never created or repaired.

Existing seat rows keep all their scope fields. Only a dated expiry can extend.
An existing organization-scoped subject row is held if any flagged member of
its organization is excluded, unbound, removed, or lacks a paid seat for the
same Rails subscription. This check is recomputed inside each apply transaction
from locked current members, their actual seat rows, identity bindings, source
scope and exclusions. A missing, deleted or scope-drifted peer seat also holds
the extension. The stored `metadata.bridgeOrganizationId` must agree with the
source organization, and membership is checked against that stored scope, not
only a reconstructed expected row. An old paid-period expiry alone does not mean
Rails stopped billing. Never reuse the plan's shared-roster verdict.
Organization-only grants are never written. The reason
is concrete: the current access query inherits **any** organization-scoped row,
including a row that also has a user, through the member flag. The dry-run
`baseline.sharedReach` measures those unsafe reach relationships. A nonzero
value needs targeted review; this tool does not repair the organization graph.

All `rails_account_subscription` sources present in `GrantSubscriptionMap` are
skipped, **even with the grant writer off**. A missing/unreadable map refuses the
run. Both map adapters use the writer's canonical positive-decimal source id
form, exact string comparison, and no trimming, integer conversion or case
folding. The writer validates that form in its MySQL map boundary. Scope UPDATE
checks use binary comparisons; source ids contain digits, not case variants.
`mappedExpiringWriterOff` counts mapped, undeleted rows already expired or
due within seven days while the writer is off. This deliberately includes
already-lapsed rows, not just future expiries. It is a cutover warning, not
permission for this CLI to take ownership back.

Exhausted-retry sources are also held without changing their existing expiry.
The desk's read-only gate identifies `past_due` subscriptions whose latest
invoice is open with no next payment attempt. It supplies verified Rails/Stripe
pairs from Rails' own subscription columns. The access export itself contains
no Stripe identifiers. The bridge does not infer a Stripe binding from email.

Bare legacy `pro` grants nothing. Existing approved paid-through, gift, basic,
special-role and purchase projection rules are reused. Stale legacy/managed
backing is not converted into a new broad promise.

## Custody inputs

Keep every input, plan, held list and receipt private. Use a new custody-owned
0700 run directory **outside the checkout and Brain**. Set `umask 077`. Output
files are created exclusively with mode 0600 and symlink-leaf protection.
Existing files are never truncated. Plan and receipt paths must also be outside
the checkout; held and would-shorten lists are never printed. Use fresh held,
would-shorten and receipt filenames for each command, including a retry.

Required inputs:

- A complete v3 JSONL export from `scripts/sql/rails-access-export.sql`, with its
  final manifest and matching row counts. Embedded `exportedAt` must be no more
  than `--max-age-seconds` old, default 7200. Future or invalid clocks refuse.
- A pending-deletion JSON envelope:
  `{"format":"egghead-bridge-pending/v1","generatedAt":"<RFC3339>","coverage":["queues","scheduled","retry","dead"],"hmacs":[]}`.
  The four coverage entries are required, in that order. Empty is explicit.
- An open-erasure envelope:
  `{"format":"egghead-bridge-open/v1","generatedAt":"<RFC3339>","hmacs":[]}`.
  There is no implicit empty list. Pending/open captures must be at most five
  minutes old, or the export age bound if that is shorter.
- A nonempty canary array: `[{"email":"<custody known-suppressed address>","hmac":"<64 lowercase hex>"}]`.
  Custody provides a real known-suppressed canary. An invented HMAC cannot prove
  key parity. The address and hash remain in the private input, never stdout.
- A required exhausted-retry envelope outside the checkout:
  `{"capturedAt":"<RFC3339>","pairs":[{"stripeSubscriptionId":"<Stripe subscription>","railsAccountSubscriptionId":"<Rails source>"}]}`.
  Empty `pairs` must be explicit. It is re-read for every apply batch. Missing,
  malformed, future, over-age, or later-than-`exportedAt` captures refuse. Its
  age bound is the frozen export bound, default two hours. Capture this gate
  **before** the Rails export. A duplicate Stripe id or Rails source refuses.
  Pairs absent from this export's subscription candidates increment
  `exhaustedOutsideScope`; they are not an error.
- For real apply, `--pending-reader` names an absolute custody-owned executable
  that emits a **new** complete pending envelope on stdout each time. It must
  cover all deletion-worker queues, scheduled, retry and dead sets, and resolve
  subjects to HMACs using the same key. It must fail nonzero on any missing
  queue/store, malformed job or unresolved deletion identity. It must not
  emit jobs, addresses or credentials. Apply requires its capture to be newer
  than the frozen plan and re-invokes it before **each** bounded DB transaction and again immediately
  before its COMMIT. The final read occurs while the DB scope is still locked.
  Any pending/open membership change for a locked subject or reached peer rolls
  back that batch. A failed or stale final producer read also rolls it back.
  Roster HMACs and canary proof are computed before the final read; afterward
  only synchronous validation and comparison precede COMMIT. A deletion arriving
  in the remaining few milliseconds between final capture and COMMIT is detected
  on the next run. This is not cross-system atomicity or a measured latency bound.
  The separate erasure workflow removes access; this tool never revokes it.
  A stale plan-time file is not an apply-time deletion read.

The open-erasure and exhausted files are re-read at both batch boundaries too. Custody
owns the producers and their credentials. A new exhausted capture later than
the export requires a new export and plan, not an age override at apply.

## Credentials and target pins

Inject values into the process environment through custody tooling, never shell
history, files in this repository, or command arguments:

| Name                                   | Needed for                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------ |
| `ACCESS_BRIDGE_DATABASE_URL`           | CB reader for plan/dry apply/readback; approved writer only for explicit apply |
| `ACCESS_BRIDGE_READER_USERNAME`        | Independently attested CB main reader username                                 |
| `ACCESS_BRIDGE_WRITER_USERNAME`        | Independently attested CB main writer username                                 |
| `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` | Exact Rails/CB suppression key, including canary parity                        |
| `EGGHEAD_GRANT_WRITER_ENABLED`         | Explicit `0` or `1` from verified writer configuration, for lapse reporting    |

The frozen target hash binds host, port, database and **both** attested usernames.
Host/database alone cannot identify a PlanetScale branch. Lockjaw must attest
that both credentials address main before signing the run. The current URL's
username must equal the appropriate pin. Plan/readback sessions additionally
set MySQL `TRANSACTION READ ONLY`. They execute only fixed SELECTs after session
setup. Remote connections require verified TLS hostname identity. Loopback
connections are accepted only for disposable `_test`/`_local` schemas.

Required CB SELECT surfaces: User, Entitlement, OrganizationMembership,
Organization, ErasureSuppression and GrantSubscriptionMap. Apply additionally
needs Entitlement INSERT/UPDATE. Its code changes no other table; updates set
only `expiresAt`/`updatedAt`. PlanetScale credentials may not enforce that narrow
column scope, so custody approval and this code boundary both matter.

Outside this CLI, custody needs Rails read-only export access, the same HMAC
key, Sidekiq/Redis read access for deletion discovery, and the desk's read-only
Stripe invoice gate. Sending alarms uses the existing enrolled Rat King
send-only identity. No new listener, gateway or egghead-web secret is needed.

## Exact operator commands

Run from the reviewed repository with the pinned pnpm available. `RUN_DIR`,
`CUSTODY_PENDING_READER` and injected credential variables are custody-owned.
The commands below do not acquire credentials or run automatically.

### 1. Plan: no database writes

```sh
mise exec pnpm@11.3.0 -- pnpm exec tsx --tsconfig apps/web/tsconfig.json \
  scripts/access-bridge.ts --command plan \
  --export "$RUN_DIR/rails-access-export.jsonl" \
  --pending "$RUN_DIR/pending-plan.json" \
  --open "$RUN_DIR/open-erasure.json" \
  --canaries "$RUN_DIR/suppression-canaries.json" \
  --exhausted "$RUN_DIR/exhausted-retries.json" \
  --plan "$RUN_DIR/access-plan.json" \
  --held "$RUN_DIR/plan-held.json" \
  --would-shorten-or-end "$RUN_DIR/plan-would-shorten.json" \
  --receipt "$RUN_DIR/plan-receipt.json"
```

Stdout contains the plan hash, counts and pre-apply mismatch baseline. It never
contains a person, email, HMAC, Stripe suffix or target address. A baseline
under-grant is expected before a needed refresh; no alarm is sent by `plan`.
Review shared reach, suppressed grants, held counts and writer lapses before
approval. Record the emitted SHA-256 separately as `PLAN_SHA256`. Do not derive
approval from mutable file contents at apply time.

### 2. Apply: frozen hash and explicit write flag

With the separately approved writer injected as `ACCESS_BRIDGE_DATABASE_URL`:

```sh
mise exec pnpm@11.3.0 -- pnpm exec tsx --tsconfig apps/web/tsconfig.json \
  scripts/access-bridge.ts --command apply --apply \
  --hash "$PLAN_SHA256" --plan "$RUN_DIR/access-plan.json" \
  --export "$RUN_DIR/rails-access-export.jsonl" \
  --pending-reader "$CUSTODY_PENDING_READER" \
  --open "$RUN_DIR/open-erasure.json" \
  --canaries "$RUN_DIR/suppression-canaries.json" \
  --exhausted "$RUN_DIR/exhausted-retries.json" \
  --held "$RUN_DIR/apply-held.json" \
  --would-shorten-or-end "$RUN_DIR/apply-would-shorten.json" \
  --receipt "$RUN_DIR/apply-receipt.json" --batch-size 25
```

Without `--apply`, this command stays read-only and requires `--pending` instead
of the pending reader, plus the reader credential. It reports current planning
counts and mismatch state; it does not write any grant.

Apply locks current subjects, relevant membership rosters, planned grants,
organizations, suppression rows and map rows. It checks current exclusions,
source eligibility and the exact before-image before each mutation. New pending,
open, suppressed, mapped or exhausted subjects are skipped, not replaced with
unreviewed operations. A binding or unrelated row drift refuses the batch.
A fresh unsafe shared roster holds that operation without a write. Batches are
serial, default 25 and maximum 50 operations. There are no ends or shortenings.
Every UPDATE independently requires a non-NULL current expiry earlier than the
new finite expiry, the exact old boundary, and unchanged binary scope fields
and metadata. An UPDATE affecting zero rows is a private, reasoned hold, not an
error or permission to retry without the guard. Every written row is read back
in its transaction. Final pending/open evidence is re-read before COMMIT. A fault rolls
back that batch. Previously committed batches remain visible and a rerun of the
same frozen plan recognizes their exact after-images. There is no UPSERT,
undelete, identity reassignment, or plan expansion.

After commit, apply recomputes the whole export-vs-CB scope in a read-only
transaction. Unexplained under-grants, any live granting row on a suppressed
person, and unsafe shared/stale reach send **counts only** to
`egghead/rails-off-boss`. Exclusion and delegated-writer buckets explain
intentional under-grants. A failed alarm transport is a failed run, not green.
The private receipt adds only exhausted Stripe **last-six suffixes**; the private
held file contains the Support handoff. `unmatchedPaid` counts distinct unmatched
Rails paid-through seat holders, excluding exhausted sources. Held records mark
these subjects with `paidSubscription: true` so Support can prioritize them.
This is Rails paid-through evidence, not a fresh Stripe invoice attestation.
Neither private file goes into Brain or logs.

### 3. Independent readback

Refresh the pending/open captures first. Inject the CB reader again:

```sh
mise exec pnpm@11.3.0 -- pnpm exec tsx --tsconfig apps/web/tsconfig.json \
  scripts/access-bridge.ts --command readback \
  --hash "$PLAN_SHA256" --plan "$RUN_DIR/access-plan.json" \
  --export "$RUN_DIR/rails-access-export.jsonl" \
  --pending "$RUN_DIR/pending-readback.json" \
  --open "$RUN_DIR/open-erasure.json" \
  --canaries "$RUN_DIR/suppression-canaries.json" \
  --exhausted "$RUN_DIR/exhausted-retries.json" \
  --held "$RUN_DIR/readback-held.json" \
  --would-shorten-or-end "$RUN_DIR/readback-would-shorten.json" \
  --receipt "$RUN_DIR/readback-receipt.json"
```

Exit 0 is clean, 2 means mismatch, and 1 means refused/failed. A mismatch report
is not an apply failure that rolled back already-committed batches. A generic
failure can also follow a committed batch or a failed notification/output; use
independent readback and exact frozen-plan rerun, never assume nothing changed.
Use fresh output filenames on every retry.

Every receipt labels `railsRepeatableReadAt`: the export's exact RFC3339
repeatable-read transaction time. The grant writer's later catch-up `--from`
starts there, not from CLI start/finish time. Map filling and writer activation
remain separate approved steps after the top-up; this CLI does neither.

Count units: add/extend/unchanged, would-shorten/end, would-become-open-ended
and writer/exhausted skips count grant candidates. Suppression/pending/open/
unmatched binding buckets count subjects. Ambiguity counts binding or held-grant
cases. Shared reach counts grant/person relationships, not unique people.
`extend` means strictly dated-to-later-date. The readback additionally exposes
`wouldShortenOrEnd` and `wouldBecomeOpenEnded`. A shortening-only signal is not
itself an under-grant alarm. Removed/shared reach and suppressed access still
raise count-only alarms; this tool never revokes them. Private apply holds name
`sql-boundary-or-scope-guard` or `source-no-longer-authorized` when appropriate.

## Scheduling proposal, not armed

Prefer a custody-owned **user timer under the worker scope**, with a single-run
file lock. A ten-minute interval is a proposed starting point, not a claim about
measured production lag. One cycle captures the exhausted gate, Rails export,
pending deletion and open asks, creates a private plan, and invokes this same
explicit apply/readback under the separately approved bridge policy. Each
cycle uses a new private directory and records its frozen hash. No cycle may
reuse a stale export, swallow an error, or silently omit an exclusion producer.
Route timer failure and missing-cycle alarms through the existing Rat King
sender; the built-in mismatch alarm does not by itself detect a stopped timer.

Credentials stay with custody: Rails SELECT, deletion-queue reads, suppression
key, CB reader/writer and existing Rat King signer. An Inngest cron would need
those cross-system custody surfaces in its runtime. The user timer requires no
new production secret on egghead-web. Do not arm either option until the first
live dry-run, approved apply and readback have passed.

Rollback is to stop the approved runner and re-plan from fresh evidence. Do not
blindly restore old expiries or change suppression/map rows. This packet does
not authorize a timer, a live mutation or a compensating data operation.

## Competing expiry writers and organization readers

Inventory at this packet's base; tests/smokes are not runtime jobs.

Expiry writers outside this bridge:

- `apps/web/src/subscriptions/grants/mysql-store.ts:611`: imported Rails grant
  expiry update. Webhook route `apps/web/src/app/api/stripe/subscription-grants/route.ts:7`
  and replay/catch-up/reconciliation all use this store. Mapped sources are
  excluded here before activation, not just after the writer flag turns on.
- `apps/web/src/subscriptions/store.ts:311` and `:339-350`: CB-native subscription
  reconciliation and team changes soft-end and rebuild native Stripe grants.
  Their source type is not bridge-owned.
- `apps/web/src/access/rails-access-delta-store.ts:586-610`: legacy bulk importer
  inserts/upserts Rails expiries and scope. It is a competing operator path,
  **not** this erasure-safe runner. Do not run it against this bridge's subjects
  under the bridge's approval.
- `apps/web/src/access/rails-access-delta-rollback.ts:160-175`: operator rollback
  can restore a prior expiry with the rest of a captured row. It does not own
  bridge plans; do not use it as an automatic bridge rollback.
- `apps/web/src/access/cold-projector.ts:200-210`: the claimed-subject recovery
  seam can insert an absent grant, including its expiry, but refuses extension
  or overwrite. It is an abstract store seam, not a new scheduled writer.
- `apps/web/src/subscriptions/grants/mysql.planetscale-smoke.ts:104` and `:229`
  are explicit isolated-schema proof mutations, not production jobs.

Readers of the grant organization column that explain why existing scope is
not rewritten:

- `apps/web/src/access/evaluate.ts:26-43`: content-access inheritance.
- `apps/web/src/support/readback.ts:113-117`: Support's access reach/readback.
- `apps/web/src/access/rails-access-shadow.ts:134-145`, `:183-184`, `:291-294`:
  shadow reach and organization loss accounting.
- `apps/web/src/access/subscription-boundary-loss.ts:32-40`: boundary-loss reach.
- `apps/web/src/access/rails-access-delta-store.ts:269` and
  `rails-access-delta.ts:1388`, `:1457`, `:1921-1977`: importer identity/scope
  comparisons, holds, and organization preservation.
- `scripts/access-delta-run.ts:473-508`, `:879` and
  `apps/web/src/access/rails-access-delta-canary.ts:69`: operator blast-radius,
  serialized scope and canary selection.
- `apps/web/src/subscriptions/grants/mysql-store.ts:416`, `:528`, `:574-585`:
  writer preview, locked identity, beneficiary and organization classification.
- `apps/web/src/subscriptions/grants/read-snapshot.ts:66`, `:85-96`: replay and
  read-only snapshots preserve the same scope.
- `apps/web/src/subscriptions/grants/payer-evidence.ts:50-57` and
  `grants/handler.ts:270-318`: **the writer's team-renewal path** checks the
  grant's organization against its membership and classifies payer/roster
  evidence before extending the period. New subject-only rows have unknown
  payer evidence at this seam; that existing writer policy is unchanged here.
- `apps/web/src/subscriptions/store.ts:285-302`: native team reconciliation
  keeps departed memberships still referenced by another live organization
  grant. `apps/web/src/subscriptions/team.ts:63`, `:234` also loads full grant
  rows for team state, though it selects native source types only.
- `scripts/erasure-cb-reads.ts:430-434` and `erasure-cb-model.ts:661-670`:
  erasure relation closure and non-personal organization review holds.
- `apps/web/src/access/cold-projector.ts:74`, `:202`: recovery scope exclusion.
- `apps/web/src/access/rails-access-delta-rollback.ts:90`, `:160-175`: complete
  row/before-image readback and restoration, including organization scope.

The bridge's own planner/SQL adapter also read this field for exact grant
identity, team-roster checks, write preconditions and shared-reach alarms.

## Offline and physical proof

```sh
mise exec pnpm@11.3.0 -- pnpm exec tsx --tsconfig apps/web/tsconfig.json \
  --test scripts/access-bridge.test.ts

# Only a newly named loopback MySQL 8 *_test schema. The suite refuses reuse.
ACCESS_BRIDGE_MYSQL_URL='<disposable local test URL>' \
  mise exec pnpm@11.3.0 -- pnpm exec tsx --tsconfig apps/web/tsconfig.json \
  --test scripts/access-bridge.mysql.test.ts

mise exec pnpm@11.3.0 -- pnpm check
```

The physical suite executes the real CLI with a non-empty plan and captures
stdout and stderr on success, bad input, driver denial, pending-reader refusal,
pre-COMMIT reader failure and Rat King failure. Its Rat King executable is an
owned failing stub, never a live sender. Real child-process counters prove both
reads of each non-empty batch. An executable two-batch race commits the first
subject and skips the newly pending second subject. Wrong and missing approval
hashes fail before mutation. Direct SQL tests also bypass the planner to prove
that shorter, NULL-replacement and scope-drift updates affect zero rows.

The reviewed SQL backing `createdAt` additions from candidate `97303b378c21`
are transplanted onto the current main base. Progress/feed import changes and
historical import-epoch machinery are deliberately left out: this packet
neither creates identities nor imports progress or feed tokens.
