# Rails access bridge

This is an operator CLI, not an application import or an armed scheduled job.
The **default grant-only mode** creates no User, Account, Organization or
OrganizationMembership. Its first approved run is the writer's final access
top-up. The separately approved new-paid mode is documented below; neither
mode changes writer flags or arms a timer.

**Default mode: add or extend only.** There is no end/revoke operation in that
writer. Existing grants can
only move from a finite expiry to a strictly later finite expiry. They are never
shortened, and an existing NULL/open-ended expiry is never replaced with a date.
Rails shortenings and seat removals increment `would-shorten-or-end` and go to a
separate private list for desk review. Longer access is deliberately preserved.
Dated-to-NULL transitions are held as `would_become_open_ended`, with a distinct
count in plan/readback and private Support rows; the desk must resolve them
before their current expiry. New permanent grants may still be added. A real
revocation is never part of the default mode. The one non-monotonic path is the
separately invoked, receipt-hash-approved rollback command below.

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

Every HMAC in `egghead_ErasureSuppression` excludes, **including lifted rows**, unless
the lift names this Rails account and the address hasn't been erased again since.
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

The import closes a legacy subscription's open-ended grant when an account
grant pays for the same plan ("One grant per plan" in `scripts/access-delta.md`).
The bridge uses the same rule, with the same teams CourseBuilder owns. One that
is still live is left for the import. It never gives back a grant that was closed
as covered, or gives one whose account plan ended or isn't paid; only the import
can, with a name somebody checked in Stripe.

A covered grant without a live row is left out if the account grant is live or in
the same plan. Otherwise there are two cases:

- `account_grant_missing`: the account grant can't be made yet, because the person
  has no membership of that team in CourseBuilder, under any id. The bridge writes
  the old grant, and the next import closes it. If it can't write that either, the
  entry says `not_given`.
- `account_grant_held`: the account grant is held on purpose, so the old one isn't
  written in its place. The grant writer or the exhausted list decides on that plan,
  or a row or membership doesn't match and somebody has to look (`ambiguous`).

`legacyReview` in the output counts these people by reason. The receipt has the
list, as `legacySubscriptions`. It holds member ids, so keep it private.

A managed team's grant ends 30 days after the team's paid-to day. The bridge adds
it with that end and moves a dated one forward when the team pays. An open-ended one
from before that rule is counted as `would-shorten-or-end` until the import
dates it. So is a dated one whose end would move earlier. A closed grant stays
closed and counts as `ambiguous`. A new managed grant whose date is too late to
store is not written, and counts as `would_become_open_ended`.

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

- A complete v4 JSONL export from `scripts/sql/rails-access-export.sql`, with its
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
Organization, Subscription (its handover markers), ErasureSuppression and
GrantSubscriptionMap. Apply additionally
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
mise exec pnpm@11.29.1 -- pnpm exec tsx --tsconfig apps/web/tsconfig.json \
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
mise exec pnpm@11.29.1 -- pnpm exec tsx --tsconfig apps/web/tsconfig.json \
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
The private receipt adds only exhausted Stripe **last-six suffixes** and the
`legacySubscriptions` list; the private
held file contains the Support handoff. `unmatchedPaid` counts distinct unmatched
Rails paid-through seat holders, excluding exhausted sources. Held records mark
these subjects with `paidSubscription: true` so Support can prioritize them.
This is Rails paid-through evidence, not a fresh Stripe invoice attestation.
Neither private file goes into Brain or logs.

### 3. Independent readback

Refresh the pending/open captures first. Inject the CB reader again:

```sh
mise exec pnpm@11.29.1 -- pnpm exec tsx --tsconfig apps/web/tsconfig.json \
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
- `apps/web/src/access/rails-access-delta-undo.ts` (`writeRow`): operator rollback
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
- `apps/web/src/access/rails-access-delta-rollback.ts` (`readRows`) and
  `rails-access-delta-undo.ts` (`writeRow`): complete
  row/before-image readback and restoration, including organization scope.

The bridge's own planner/SQL adapter also read this field for exact grant
identity, team-roster checks, write preconditions and shared-reach alarms.

## Offline and physical proof

```sh
mise exec pnpm@11.29.1 -- pnpm exec tsx --tsconfig apps/web/tsconfig.json \
  --test scripts/access-bridge.test.ts

# Only a newly named loopback MySQL 8 *_test schema. The suite refuses reuse.
ACCESS_BRIDGE_MYSQL_URL='<disposable local test URL>' \
  mise exec pnpm@11.29.1 -- pnpm exec tsx --tsconfig apps/web/tsconfig.json \
  --test scripts/access-bridge.mysql.test.ts

mise exec pnpm@11.29.1 -- pnpm check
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
historical import-epoch machinery are deliberately left out. The default mode
never creates identities. Neither mode imports progress or feed tokens.

## Separately approved new-paid mode

This is default off. It requires **both** `--create-new-paid-users` and
`EGGHEAD_ACCESS_BRIDGE_CREATE_NEW_PAID_USERS_APPROVED=1`, including for planning.
Without the flag, the default grant-only path is unchanged. There is no web
runtime import, checkout activation, automatic identity creation or timer.

The frozen `egghead-new-paid-plan/v1` lists each operation explicitly:

- `create_user`: exactly the importer's eight User fields, then one purchased
  subscription grant. `emailVerified` copies Rails `confirmedAt`, or stays NULL.
  No organization/account/membership is created for an individual purchase. A
  team grant requires an already existing exact membership and remains direct.
- `create_account_for_existing_user`: an already bound CB user, with BOTH Rails
  id and suppression-normalized email matching, needs a new single-seat Rails
  account. Its account creation time must also be after the cutoff. Insert only
  the missing Organization and one Membership, plus a direct grant. An existing
  empty organization is reused only when its deterministic id and stored Rails
  source/account metadata match, with no personal-organization owner. It is
  never updated. Any existing membership, other member, multi-seat account,
  conflicting identity, personal organization or pre-existing target grant
  stays held/ambiguous. There is no merge, reparenting or scope repair.

Apply without `--apply` is an **artifact-only preview**: its operation counts
come from the hash-approved frozen plan, even if current evidence would produce
a different draft. It makes no live eligibility or clean-hold claim. Its empty
reserved held-list file is not a fresh Support assessment. Actual writes always
recheck current eligibility. The frozen plan is the private operation list.

Both counts are printed separately. Frozen approval never authorizes extra
subjects discovered later. Applying an already-created identity is a hold, not
an upsert. Grants are inserted with NULL organization scope, never shared reach;
existing grant rows are not overwritten by this creation tool.

### Cutoff proposal and custody gate

**Confirmed cutoff: `2026-11-21T08:00:00.000Z`, midnight Pacific on Nov 21.**
Piston confirmed the Nov 21 cutoff during PR 124 review. Custody must use this
frozen instant, not infer a different time from a Rails User creation date. There is no
implicit cutoff: `--import-cutoff` is required at plan and apply, is frozen in
its approved hash, and must match verbatim. Stripe subscription creation AND
first paid-invoice payment must be strictly later. Rails User creation time is
never substituted for either. The new-account case additionally requires the
live Rails account creation time after that cutoff.

All implementation proof uses synthetic data and owned loopback MySQL. Live
inputs never enter the implementation session. After review and merge, Lockjaw
assembles the private evidence and runs a SELECT-only plan; Yolk supplies the
October card-testing list. The initial acceptance target is exactly **3**:
**2 `create_user` and 1 `create_account_for_existing_user`**, with zero suppressed,
pending or open subjects selected. That is a required live readback, not a claim
that the synthetic suite certified production. Any different counts go back to
the desk before approving a write.

### Exact private inputs

Use the existing custody-attested reader/writer usernames and target binding,
canonical suppression key, repeatable-read Rails export, known-suppressed
canaries, complete pending-deletion capture, explicit open-erasure list and
exhausted source pairs from the default mode. Historical suppression rows remain
excluded even if lifted. All mapped writer sources remain excluded even when
the writer is disabled. Missing tables, failed readers or incomplete captures
are not empty lists.

New-paid input/output files must be owned, private files in an owned mode-0700
run directory outside checkout, Git and Brain. Files have no group/other bits;
outputs are exclusive mode 0600 and never overwritten. Input leaf symlinks are
refused. All output files are reserved before connecting, so a reused output
name fails before SQL mutation. Keep plaintext evidence, the frozen plan and Support holds in custody, never in
PRs, logs, tickets or Rat King. A private directory is not permission to copy
personal data into a receipt: new-paid receipts and journals must contain no
plaintext emails, names, profile fields or full operations.

`--paid-evidence` is this exact strict JSON shape. The following values are
**synthetic examples**, not customer records or source attestations:

```json
{
  "capturedAt": "2026-12-10T12:00:00.000Z",
  "coverage": [
    "stripe-subscription",
    "first-paid-invoice",
    "latest-invoice",
    "latest-charge",
    "disputes",
    "early-fraud-warnings",
    "rails-user",
    "rails-account",
    "rails-membership",
    "rails-email-changes"
  ],
  "subjects": [
    {
      "railsUserId": "105",
      "railsAccountSubscriptionId": "9001",
      "emailHmac": "0000000000000000000000000000000000000000000000000000000000000000",
      "railsUserExists": true,
      "railsUserBanned": false,
      "railsEmailScrubbed": false,
      "railsConfirmedAt": null,
      "railsAccountId": "7001",
      "railsAccountCreatedAt": "2026-11-27T12:00:00.000Z",
      "railsAccountMemberCount": 1,
      "railsAccountUserId": "8005",
      "stripeSubscriptionId": "sub_synthetic_paid",
      "stripeCustomerId": "cus_synthetic_paid",
      "stripeStatus": "active",
      "railsStatus": "active",
      "railsHasMemberRole": true,
      "railsHasOwnerRole": true,
      "railsQuantity": 1,
      "railsPeriodEnd": "2026-12-27T12:00:00.000Z",
      "stripeCreatedAt": "2026-11-27T12:00:00.000Z",
      "firstPaidInvoicePaidAt": "2026-11-27T12:00:00.000Z",
      "latestInvoiceStatus": "paid",
      "stripePeriodEnd": "2026-12-27T12:00:00.000Z",
      "disputed": false,
      "earlyFraudWarning": false,
      "riskLevel": "normal",
      "amountRefunded": 0,
      "refunded": false,
      "emailChangedAt": null,
      "emailHistoryAvailable": false
    }
  ]
}
```

The coverage array is required in exactly that order. Rails ids are canonical
positive-decimal **strings**, never numeric conversions or trimmed aliases.
`emailHmac` uses the unchanged canonical key/normalizer, not a guessed email
binding. Rails account/user/member ids, role flags, count, quantity, confirmation
and email HMAC must agree with the frozen export. Unknown Rails existence,
ban/scrub state, paid history or fraud coverage must fail the producer, not be
invented as false. `railsAccountCreatedAt` may be null for a new-user proposal,
but not for account creation. `railsAccountUserId` may be null only for an
exported scoped-role membership. Period-end fields may parse null, but a
candidate with either null is held, not made permanent.

Stripe must be active, Rails active and paid-through, and the latest invoice
paid. The first paid invoice cannot predate Stripe subscription creation. Both
cutoff clocks must be in the past. The grant expires at the earliest of the
exported boundary, live Rails boundary and live Stripe boundary. Duplicate or
inconsistent Stripe/Rails source bindings refuse; no email-only Stripe lookup
establishes ownership. Each capture is at most **60 seconds** old (or the
shorter export bound), and apply needs new captures after plan generation.

`riskLevel` is one of `normal`, `not_assessed`, `elevated`, `highest`. The last
two hold. Any dispute, early fraud warning, full refund or positive refunded
amount also holds. A missing/failed latest-charge or history read cannot be
represented by empty fraud flags. The custody executable must read Rails and
Stripe without writes, emit only this JSON on its captured stdout, and fail
nonzero on unavailable coverage. `--paid-reader` is an absolute executable with
no arguments; its credential leases stay in its environment, not command args.
It has a 30-second timeout and 16-MiB output bound. Reader stderr and exceptions
are never forwarded to public output. This packet defines the producer contract,
not a production producer or permission to acquire live credentials.

`--card-testing` is a **required** Yolk-supplied October list snapshot, not an
optional empty default. Its exact strict format is:

```json
{
  "capturedAt": "2026-12-10T12:00:00.000Z",
  "railsAccountIds": [],
  "stripeCustomerIds": [],
  "emailHmacs": []
}
```

The empty arrays above show syntax only; they do not attest an empty cohort.
Rails account ids use the same positive-decimal strings; Stripe ids are exact,
case-sensitive values and email HMACs are lowercase 64-hex canonical digests.
Any hit holds. The capture must be within the frozen export-age bound. The file
is reread before each write and again before commit, not cached from the plan.
An updated list can stop a proposal; it never adds an unapproved subject.

**Known email-history gap:** Rails destroys a consumed email-change request.
An empty request table does not prove no post-import change. The producer must
report `emailHistoryAvailable: false` when no complete history exists; the CLI
surfaces `emailHistoryGaps`. Any recorded change after cutoff holds. Do not
synthesize historical certainty from `updated_at`, a current address or an
empty Session/Account table. The exact current email is checked again at apply.

### State and transaction boundaries

Lifecycle sketch: `Planned -> Locked -> Revalidated -> Prepared -> Committed`.
A failure before commit rolls the SQL transaction back. `Prepared` is fsynced to
the private journal before commit; `Committed` is acknowledged afterward. Any
prepared entry without an acknowledgement is `Uncertain`, including a failed
run whose caller cannot establish the final database outcome. It is never
silently replayed or treated as proof of absence.

One subject commits per transaction. Current identity rows and canonical email
candidates are locked, alongside map/account/member scope. New-paid suppression
is initially read consistently without locking, then its full sorted HMAC and
lift state is re-read with current locks before final custody capture. Any
insert or lift since the snapshot refuses and rolls the subject back. These
final locks fence later suppression changes until COMMIT. Packet 1 retains its
original suppression-locking behavior. The
unique email, generated Rails id and primary keys arbitrate concurrent signup;
a collision is a private hold, never a merge. The canonical-email check locks
the User range, not just the exact SQL spelling: this is an operator-only cost,
not a hot request path. Native proof is not a PlanetScale lock/query-time proof.
A source-reader timeout or database transaction limit refuses; previous subjects
may already be committed, so inspect the durable receipt and independent
readback before retrying with fresh output names.

Live paid/fraud/account facts and the October list are checked inside the
transaction before inserts and again after exact SQL readback. All crypto,
paid-reader I/O and journal fsync finish before the final pending/open capture.
Only synchronous validation/comparison then precede COMMIT. A new pending/open
subject or exhausted source rolls that subject back atomically, including a
new user or account graph. The remaining cross-system capture/COMMIT gap is the
same as in the default mode: a later deletion is detected next run and handled
by the separate erasure workflow, not revoked by this creation command.

### Numeric driver boundary

Custody connections preserve BIGINT as strings. Packet 2's computed `blocked`
CASE can therefore arrive as `"0"` or `"1"`, even when native MySQL reports
numbers. The binding reader accepts only numeric `0`/`1` and those two exact
strings, then normalizes them to numbers before the planner's banned-user hold.
A string `"1"` must never pass through unnormalized. Other representations are
rejected, not repaired.

The packet-1 store has no computed numeric SELECT columns: it reads string ids,
JSON and dates. Its `affectedRows` checks are small OK-packet mutation counts,
not BIGINT result columns. The packet-2 store's only computed integer projection
is this CASE. Native bridge connections share the custody big-number options;
a driver-string regression also covers the Vitess/native metadata difference.

### Custody commands

Keep input evidence in its own owned `0700` bundle directory, `EVIDENCE_DIR`,
separate from operational outputs in `RUN_DIR`. Evidence data files and the
approved frozen plan are `0600`; approved reader executables remain private
`0700` producers. Custody holds these sources and disposes of them with the
run. Never copy the frozen plan, including a JSON-encoded copy, into a receipt,
journal, log, stdout or stderr.

The physical end-to-end privacy assertion excludes only two exact source paths:
the single frozen-plan file and the input-evidence bundle directory. It uses no
filename patterns or extra plan-file exemptions. It scans every other emitted
file, including failed-run reservations, kept lists and rollback journals,
together with stdout and stderr from every CLI invocation. Rails identifier
values and the subject's email must be absent throughout that audited output.

After the exact cutoff is confirmed, lease the reader and unchanged key; use
fresh private paths. Export the explicit approval flag only in the operator
process that is authorized for this counted mode:

```sh
export EGGHEAD_ACCESS_BRIDGE_CREATE_NEW_PAID_USERS_APPROVED=1
IMPORT_CUTOFF='2026-11-21T08:00:00.000Z' # confirmed cutoff
pnpm exec tsx --tsconfig apps/web/tsconfig.json scripts/access-bridge.ts \
  --create-new-paid-users --command plan --import-cutoff "$IMPORT_CUTOFF" \
  --export "$EVIDENCE_DIR/rails-access-export.jsonl" --pending "$EVIDENCE_DIR/pending-plan.json" \
  --open "$EVIDENCE_DIR/open-erasure.json" --canaries "$EVIDENCE_DIR/suppression-canaries.json" \
  --exhausted "$EVIDENCE_DIR/exhausted-retries.json" --paid-evidence "$EVIDENCE_DIR/paid-plan.json" \
  --card-testing "$EVIDENCE_DIR/october-card-testing.json" --plan "$RUN_DIR/new-paid-plan.json" \
  --held-for-support "$RUN_DIR/new-paid-plan-held.json"
```

Save the printed plan hash separately, review both counts and the private
`held-for-support` list, and obtain approval for that exact frozen file. Route
holds to the desk for manual repair within a day. A collision or changed email
is not permission for an automatic merge. For a separately approved write,
use the attested writer and new pending/paid capture executables:

```sh
pnpm exec tsx --tsconfig apps/web/tsconfig.json scripts/access-bridge.ts \
  --create-new-paid-users --command apply --apply --hash "$PLAN_SHA256" \
  --import-cutoff "$IMPORT_CUTOFF" --plan "$RUN_DIR/new-paid-plan.json" \
  --export "$EVIDENCE_DIR/rails-access-export.jsonl" --pending-reader "$CUSTODY_PENDING_READER" \
  --paid-reader "$CUSTODY_PAID_READER" --open "$EVIDENCE_DIR/open-erasure.json" \
  --canaries "$EVIDENCE_DIR/suppression-canaries.json" --exhausted "$EVIDENCE_DIR/exhausted-retries.json" \
  --card-testing "$EVIDENCE_DIR/october-card-testing.json" --receipt "$RUN_DIR/new-paid-receipt.jsonl" \
  --held-for-support "$RUN_DIR/new-paid-apply-held.json"
```

The v2 receipt contains only ids, keyed email HMAC, operation hash, timestamps,
the approved plan hash and commit acknowledgements. Prepared entries contain
`userId`, `grantId`, `emailHmac`, `opHash` and `insertedAt`. They do not duplicate
`railsUserId`: both readback and rollback recover the Rails source id from the
frozen operation selected by `opHash`, then verify its user and grant ids. It contains no plaintext
email, User profile, graph after-image or full operation. The original frozen
plan remains the sole source of those after-images. Readback and rollback
require both that artifact's independently approved hash and the independently
approved whole-receipt hash. They resolve by id and verify the op hash before
using any after-image. Old PII-bearing v1 receipts are refused. Read the receipt
id privately; do not send any row to Rat King. Switch to the attested reader:

```sh
pnpm exec tsx --tsconfig apps/web/tsconfig.json scripts/access-bridge.ts \
  --create-new-paid-users --command readback --plan "$RUN_DIR/new-paid-plan.json" --plan-hash "$PLAN_SHA256" --receipt "$RUN_DIR/new-paid-receipt.jsonl" \
  --receipt-id "$RECEIPT_ID" --hash "$RECEIPT_SHA256"
```

Readback prints counts only and alarms on drift or uncertain commits. The
approved-plan hash is the only public approval token; receipt ids and per-person
rows remain private. No automatic retry, deployment or writer activation follows.

### Separate receipt rollback: the only non-monotonic path

Rollback is **not** a command of the monotonic bridge. It has a separate
entrypoint, explicit flag, receipt-id/whole-file-hash approval and environment
approval. Creation approval does not authorize it. The owner approved this
narrow exception: end only a receipt-created grant whose entire after-image
still matches; a writer-owned, extended, changed or pre-existing grant is never
touched. No identity or graph deletion is ever attempted. An
already expired matching grant is not extended or rewritten.

Users, organizations and memberships are **always kept**. Access rollback has
no User DELETE, grant DELETE, optional sign-in-audit argument or identity-delete
capability. Whether someone has signed in or has activity does not change this
contract. Identity deletion belongs exclusively to the erasure workflow.
The private reason is `user_kept_access_rollback`, or
`existing_user_and_account_kept` for the existing-user account case. A changed
or writer-mapped grant remains untouched and is listed by id. The expired grant
row is retained as evidence, never deleted. The kept list contains only the CB
user id and reason; it does not serialize the Rails user id.

After separately approving the exact receipt hash and the rollback action,
lease the writer and set the rollback-only approval, then run the separate CLI:

```sh
export EGGHEAD_ACCESS_BRIDGE_ROLLBACK_NEW_PAID_USERS_APPROVED=1
pnpm exec tsx --tsconfig apps/web/tsconfig.json scripts/access-bridge-new-paid-rollback.ts \
  --rollback-created-paid-users --apply --plan "$RUN_DIR/new-paid-plan.json" --plan-hash "$PLAN_SHA256" --receipt "$RUN_DIR/new-paid-receipt.jsonl" \
  --receipt-id "$RECEIPT_ID" --hash "$RECEIPT_SHA256" \
  --rollback-kept "$RUN_DIR/new-paid-rollback-kept.json" \
  --rollback-receipt "$RUN_DIR/new-paid-rollback.jsonl"
```

Omit `--apply` with the reader for a non-mutating receipt/drift check; it still
requires its own rollback approval. The dry-run uses one
`START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY` transaction on the
repeatable-read connection. Ownership mappings and every page of the snapshot
come from that same view, even if another connection changes rows mid-read.
Success commits the read transaction; a read or startup failure attempts
rollback, including a lost startup acknowledgement after the server has opened
the snapshot. The CLI closes its dedicated connection in `finally` on every
path, including a failed rollback. No grant is ended by the dry-run. Use new paths. A repeated rollback never
assumes old ended grants still match the creation receipt. Stop and inspect
private journals/readback on any uncertainty, rather than recreating identities.

### Erasure coverage and proof

The native suite creates a user, adds a later synthetic suppression, and calls
the existing CB erasure inventory/discovery and planner against those actual
rows. It finds the same normalized HMAC and proposes deleting that exact User
and grant when separately supplied complete authority/billing facts permit it.
This is fixture coverage, not a production erasure approval or a replacement
for the erasure runbook. No erasure code is changed. The existing JWT sign-in
coverage gap remains explicit.

```sh
pnpm access:bridge:test # also included in root pnpm check
ACCESS_BRIDGE_MYSQL_URL='<owned newly named loopback *_test URL>' \
  pnpm exec tsx --tsconfig apps/web/tsconfig.json --test scripts/access-bridge-new-paid.mysql.test.ts
pnpm check
```

The suite covers the separate approvals, every exclusion, fresh source failures,
concurrent identity collision, unchanged confirmation, exact grant/graph rows,
final pending/open/card/fraud races, graph/member ambiguity, independent rollback
approval, unconditional identity/graph retention, overlapping two-connection signup and
suppression insert/lift races, all three independent expiry caps, and actual
subprocess stdout/stderr privacy. Email-like strings, URLs and long hex are
swept from both streams, with only the verified public plan hash exempted.
