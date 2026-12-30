# Paid-access delta (Rails to CourseBuilder)

`pnpm access:delta` re-projects who has paid access from a Rails export into CourseBuilder. It replaces the one-shot July 2026 projection with a delta you can rehearse now and rerun at the flip.

Law: **ADR-0008, strict paid-through for account subscriptions.** Only `active` with a strictly future paid boundary grants subscription access, and teams require a valid seat. Other grant promises keep their separate laws. See [paid-through access](../docs/paid-through-access.md) for the reader audit, Stripe seam, loss report and rollout gate.

ADR-0006 note: grants follow Rails `is_pro?` today. Live legacy backing (an active gift, managed subscription or legacy subscription) only explains a grant and sets its expiry; it never widens it. Bare `pro` with no backing is granted only to users active in the last year. Rails' own sign-in check would strip the others the next time they log in.

> **No full import runs until three changes are on main: one access grant per plan, end dates for managed team grants, and "the grant writer's date wins" (this one).** Without the last, an import can shorten a plan that just renewed, or give access back after Stripe gave up on a renewal. The daily bridge check is a different tool and isn't affected.

## Pieces

| File                                              | Role                                                                                      |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `scripts/sql/rails-access-export.sql`             | Read-only Postgres export, run by the desk on Rails. Emits JSONL.                         |
| `scripts/sql/rails-access-coverage.sql`           | Read-only Rails counts for legacy paths the export does not cover. Aggregates only.       |
| `apps/web/src/access/rails-access-delta.ts`       | Pure: parse and verify the export, resolve identity, build expected rows, diff, simulate. |
| `apps/web/src/access/writer-plans.ts`             | Pure: which plans keep the grant writer's date, and what happens to their grants.         |
| `apps/web/src/access/rails-access-shadow.ts`      | Pure: "Rails says X, CourseBuilder says Y" per user.                                      |
| `apps/web/src/access/rails-access-delta-store.ts` | CourseBuilder reads and idempotent writes through the app's Drizzle database.             |
| `apps/web/src/access/rails-access-delta-plan.ts`  | Plan and cursor files for apply and resume.                                               |
| `scripts/access-delta-run.ts`                     | Analysis, receipt, apply preconditions and verification shared by the CLI and tests.      |
| `scripts/access-delta-managed-rows.ts`            | Pure: what a kept managed grant is worth, and what happens to every one without an end.   |
| `scripts/access-delta.ts`                         | CLI.                                                                                      |
| `scripts/access-delta.test.ts`                    | Pure tests plus the MySQL fixture suite.                                                  |

## Desk commands

The export needs a Rails read connection, and the dry run needs a CourseBuilder read connection. Neither prints secrets. Keep every output folder in a private directory outside any git work tree (`$WORK` below). The tool refuses an `--out` inside a work tree and sets every `--out` to mode 0700, including existing folders. A dry run refuses a folder that holds an apply, halfway or finished: writing over its `plan.json` would leave that import without a resume or an undo. When a folder's `cursor.json` is there but can't be read, nothing runs in that folder. Keep it as it is, because an undo needs that file, and tell Piston. Without `--out`, a dry run writes to a new folder under `$XDG_STATE_HOME/egghead-access-delta` (default `~/.local/state`). `plan.json` holds customer emails and names; it must never leave that directory.

1. Count the legacy backing paths (once per rehearsal; aggregates only):

   ```sh
   psql "$RAILS_DATABASE_URL" -X -q -A -v ON_ERROR_STOP=1 -f scripts/sql/rails-access-coverage.sql
   ```

   Each row is a path (active gifts, active gifts without an account subscription, active managed-subscription members, active legacy subscriptions) with its user count and how many of those users still hold `pro`. Only backing for users Rails grants as pro is exported and granted; the rest is counted in the manifest (`backedWithoutPro`). The coverage SQL counts users and the receipt counts rows, so a user with two legacy subscriptions counts once there and twice in `backingGrants.bySourceType`.

2. Capture the list of plans whose renewal Stripe gave up on, **right before** the Rails export and in the same run. It is the same file `access:bridge` takes as `--exhausted`: `{capturedAt, pairs: [{stripeSubscriptionId, railsAccountSubscriptionId}]}`. Every full dry run, apply and resume below needs `--exhausted "$WORK/exhausted-retries.json"`; without it the command stops before it reads anything. An empty list is a file with `pairs: []`. The list must be captured before the export, and at most `--max-export-age` (default 2 hours) before it. An apply or resume also checks its age against the clock.

   Then export from Rails (Postgres; a read replica is fine). The SQL pins the session to UTC and opens a `READ ONLY` repeatable-read transaction:

   ```sh
   psql "$RAILS_DATABASE_URL" -X -q -A -t -v ON_ERROR_STOP=1 \
     -f scripts/sql/rails-access-export.sql -o "$WORK/rails-access-export.jsonl"
   tail -1 "$WORK/rails-access-export.jsonl"   # the manifest line
   ```

3. Dry run against beta. It is read-only, and the beta guard needs `EGGHEAD_BETA_DB_APPROVED=true` and the PlanetScale URL (inject it with agent-secrets rather than exporting it):

   ```sh
   EGGHEAD_RUNTIME=beta EGGHEAD_BETA_DB_APPROVED=true DATABASE_URL="$BETA_DATABASE_URL" \
     pnpm access:delta --export "$WORK/rails-access-export.jsonl" --out "$WORK/beta-dry-run" \
       --exhausted "$WORK/exhausted-retries.json" \
       [--previous-receipt "$WORK/<last run>/receipt.json"]
   ```

   `--previous-receipt` must be a receipt of this format, from a strictly earlier export, for the same target (runtime, database, host and user), with a passing gate.

   The analysis clock is the export's `exportedAt`, the moment Rails decided what had expired. `--now <iso>` overrides it for a dry run; `--apply` and `--resume` refuse `--now`, so a write always uses the export's clock.

   On beta and production, CourseBuilder is read query by query: PlanetScale caps transaction time, and a full read of every entitlement and membership does not fit in one transaction. A read that straddles a write can only produce a plan that a fresh read disagrees with, and `--apply` refuses that. On the local runtime the read runs in one `REPEATABLE READ, READ ONLY` transaction. `--snapshot-transaction` and `--no-snapshot-transaction` override the default; the receipt records which ran (`snapshotTransaction`).

   Granted rows per gated source type (`rails_gift`, `rails_managed_subscription`, `rails_legacy_subscription`, `rails_bare_pro_active`) need a check against something. With `--previous-receipt`, a type that more than doubles since that run fails the gate until `--allow-backing-growth`. Without one (a first run), every type above zero needs `--accept-first-backing <sourceType>=<count>`, and the count must equal what the plan grants.

   Ask about one learner with `--user`, repeated as needed. It accepts a Rails user id, a CourseBuilder user id or an email, and prints one JSON line with `railsSays`, `cbSays` and a verdict, both now and after the simulated apply.

4. Read `<out>/receipt.json`. Before trusting the total, read `changes.reasons`: a reason that covers nearly every row means the real July rows differ from what the delta expects. The flip gate is `gate.pass`, and `changes.planSha256` names the plan you reviewed. The gate fails when, after the simulated apply:
   - any Rails-granted user is still under-granted, including unresolved identities;
   - any user is over-granted from Rails rows. An over-grant is accepted only when every owned row behind it is one a hold keeps (a held stale legacy subscription, a held bare or stale-only holder) or reaches the user through a seat ruled `keep`. A second, unruled seat for the same user still fails;
   - the plan does not converge;
   - there are identity conflicts (`identityConflicts`): Rails emails the column collation treats as one, emails owned by another Rails user, or held email updates. If the plan has `user_email_update` or `user_link` ops, run the identity pass (step 5) first;
   - there are held bare `pro` holders (`proCrossCheck.bareProHolders`): Rails holds `pro`, and nothing else grants the user (no special role, `basic`, member seat, membership purchase or live backing), and they did not sign in within `--bare-pro-active-days` (default 365) of the export. Recently active ones are granted instead (`bareProActive`). The receipt lists every held id, a `sample` of 20 spread across the list, and `bareProSignIn` buckets. Accepting means no new grant for the held ones; their existing rows and seats are kept. Once a person has ruled, pass `--accept-bare-pro <bareProHolders.sha256>`. The sha covers the exact set, so a changed list fails again even at the same size;
   - somebody Rails calls pro signed in within `--bare-pro-active-days` and would have no Pro access from anything after this plan (`proCrossCheck.activeWithoutAccess`). It looks at the grants as they would be, not at the plan, and also at people the plan leaves out. An account linked to another Rails id counts for that person only, whatever its address. Check each one, put those who keep Pro on `--carry-bare-pro` (see [People a person checked](#people-a-person-checked)), dry-run again, and accept the rest with `--accept-active-without-access <activeWithoutAccess.sha256>`. The sha covers exactly those people. Active holders with access on one CourseBuilder account of theirs and none on another are on a list of their own, `proCrossCheck.partlyServed` (`accounts`, `accountsWithAccess`), also when they are on `--carry-bare-pro`. It stops nothing and `--carry-bare-pro` doesn't help them: they may sign in with the account that has nothing, so look at it;
   - people have an address on the block list and the run doesn't say yes to leaving exactly them alone (`--accept-blocked-people <blocked.sha256>`), one of them has a running plan in Rails, nobody could be looked up, or the list has entries and nobody in the export is on it (`proCrossCheck.blocked`; see [People on the block list](#people-on-the-block-list)). This holds for an identity pass too;
   - Rails has something for people an operator changed on an old team, which this import leaves alone (`proCrossCheck.changedByHand.missed`), and the run doesn't say yes to exactly that (`--accept-changed-by-hand <changedByHand.sha256>`; see [People an operator put on an old team or took off one](#people-an-operator-put-on-an-old-team-or-took-off-one)). This holds for an identity pass too;
   - somebody on `--carry-bare-pro` can't be carried (`proCrossCheck.carried.problems`). There is no flag for that: take them off the list or settle it, then dry-run again;
   - there are held stale legacy subscriptions (`heldLegacySubscriptions`): a pro holder's legacy subscription whose `currentPeriodEnd` is more than `--legacy-stale-days` (default 45) before the export, or missing, because Stripe stopped renewing it without a cancel. A holder whose only backing is such a subscription is bare `pro` with dead billing, so the same sign-in window decides: inside `--bare-pro-active-days` they get `rails_bare_pro_active` (counted in `grantedInWindow` and the first-backing count); outside it the subscription is held. A holder granted another way is on no list, and a stale-only holder is never also on the bare list. `holderSignIn` buckets every stale-only holder. Accepting means no new grant; existing rows are kept. Accept the held set with `--accept-stale-legacy <heldLegacySubscriptions.sha256>`;
   - there are held managed subscriptions (`heldManagedSubscriptions`): managed-only holders on a team that cancelled or stopped paying, when Rails has no paid-to date for it or they have no live row to put the date on. A live row without a paid-to date is on this list too when something else grants the person: only that row is kept. Each entry shows its `reason`, whether there is a live row (`liveRow`) and that row's end (`expiresAt`, null for none), and whether anything else gives the person Pro after this plan (`proElsewhere`). **Read the ones with a live row and no other Pro first**: that row alone keeps their access. All of it is in the hash, so the approval stops fitting when one of them changes. Accept with `--accept-stale-managed <heldManagedSubscriptions.sha256>`. Acceptance grants nothing, creates no user and keeps existing access. Another independent source can still grant a holder; those are not managed-only holds;
   - managed grants would get their first end date or an earlier one, or other changes take something from people on a team that cancelled or stopped paying (`backingGrants.managedEnds`; see [Managed teams end after the paid-to day](#managed-teams-end-after-the-paid-to-day)). **This includes teams that pay**: from then on, a transfer that arrives after the grace costs their members access. Check each one, then pass `--accept-managed-ends <managedEnds.sha256>`. One approval covers each team, person and end date, and every change in `managedEnds.otherRemovals` with the people it reaches and what the row becomes (`to`: its new end, type, user, organization or seat; null when it is closed). An end that moves later needs none. Each grant shows its team's state (`reason`) and whether it is a `first` or an `earlier` end. `managedEnds.alreadyEnded` lists people whose end an earlier run set, for information. The dates have two lines in the summary and in `changes.byClass`: `managed_team_not_paid`, and `managed_team_dated` for teams that pay or are in the grace. `--allow-large-revoke` does not approve them, and the dates don't count toward its alarm;
   - a managed team's paid-to date is too late to store (from the end of 2037), so its grants would never end (`backingGrants.endlessManagedGrants`). There is no flag for it: correct the date in Rails and export again;
   - a managed grant without an end is not accounted for (`unexplained` in `backingGrants.openManagedRows`; see [Before the first import with this rule](#before-the-first-import-with-this-rule)). There is no flag for this either;
   - any op takes something from a held user (`revokesOnHeldUsers.ops`; must read 0). The receipt joins revokes, expiries, seat-flag clears, an `entitlement_update` that moves a row to another user or organization or brings its expiry forward (except a managed row taking exactly the end listed in `managedEnds`), and a `membership_update` that moves a seat, to the Rails ids they reach: through the row's `railsUserId`, its linked user, or, for an organization row, every member whose seat flag grants. An op whose row is not in the snapshot counts in `missingTargets`, which must also read 0. Either count above 0 is a bug: do not apply;
   - there are orphan grants (`orphanGrants`): grant lines for a Rails user with no user line. Their rows are revoked (below), so look first: an export that dropped user lines would read as paying users deleted. Accept with `--accept-orphan-grants <orphanGrants.sha256>`;
   - legacy grants would be closed because an account grant pays for the same plan (`backingGrants.coveredByAccountGrant`; see [One grant per plan](#one-grant-per-plan)). **Somebody checks that list against Stripe before it is approved**: the import can't ask Stripe. Then pass `--accept-covered-by-account-grant <coveredByAccountGrant.sha256>`. They have their own line in the summary and in `changes.byClass` (`covered_by_account_grant`), and `entitlement_revoke` counts only people who lost a grant for any other reason. `--allow-large-revoke` does not approve them, and they don't count toward its alarm;
   - a legacy grant marked that way would leave its person without a live grant from that same account subscription (`withoutAccountGrant`). A dry run works this out from the simulated rows, and the apply checks the real ones again. It must be empty; anything else is a bug: do not apply;
   - old subscriptions are not given because their row was closed as covered, or their account plan ended or isn't paid (`backingGrants.legacyNotGiven`; see [Old grants that aren't given](#old-grants-that-arent-given)). **Somebody checks each one in Stripe**, names the people who still pay with `--give-legacy-grant <legacySubscriptionId>:<railsUserId>`, dry-runs again, and passes `--accept-legacy-not-given <legacyNotGiven.sha256>`;
   - Rails says somebody has paid access, but their plan is mapped or on the exhausted list and they would have none (`writerPlans.paidWithoutAccess`; see [The grant writer's date wins](#the-grant-writers-date-wins)). That includes a grant that ends soon: an apply can run up to `--max-export-age` after the export, so their access has to last a day longer than that. Somebody who gets no grant at all needs other access for as long as Rails says they paid, because the writer never opens one that isn't there. The same goes for an open grant on an exhausted plan that isn't mapped: the writer never moves its end; for a bare `pro` role that is access without an end. **Somebody checks each plan in Stripe**, then passes `--mapped-plan <railsAccountSubscriptionId>=rails` or `=writer`. After an apply with `=rails`, [look for older ends](#order-for-the-last-import) (step 4 there); that goes for every `=rails` below too. A ruling for a plan that is neither mapped nor exhausted fails the gate;
   - the exhausted list names a plan that CourseBuilder doesn't know and the export lacks, or has without an account (`writerPlans.unknownExhausted`), so nothing can tell whose it is. Look it up in Stripe, check that its owner doesn't get access another way, then pass `--mapped-plan <railsAccountSubscriptionId>=writer`;
   - an account deleted in Rails still has an open grant on a mapped plan (`openAndDeletedInRails` in `writerPlans.closed`). A deletion cancels the plan, so somebody may still be paying. Check it in Stripe, then pass `--mapped-plan <railsAccountSubscriptionId>=rails` to close the grant;
   - the owner of a mapped plan has no seat on it in Rails, so the import would close their open grant (`openAndOwner` in `writerPlans.closed`). They may be the one paying. If neither Rails nor CourseBuilder names an owner, anybody's open grant on that plan counts. Check, then pass `--mapped-plan <railsAccountSubscriptionId>=rails` to close it. A removed member who isn't the owner needs no ruling;
   - somebody's seat has a new id, and the grant for it ends sooner than their open one under the old id (`openAndReplacedSooner` in `writerPlans.closed`). Check in Stripe until when they paid, then pass `=writer` to accept the plan's own end or `=rails` to take Rails' end. For a plan on the exhausted list neither gives a later end: if they paid, capture the list again, export again and dry-run again;
   - non-held users keep all access only through an organization row held for a held member's seat (`heldOrganizationReach`: over-granted after the simulated apply through that row). Rule on them, then pass `--accept-held-org-reach <heldOrganizationReach.sha256>`;
   - a first run has a granted source type without a matching `--accept-first-backing`;
   - a held seat flag (`heldSeatFlags`) has no ruling. A seat flag on an organization with CourseBuilder-native grants (a Stripe team) is held because clearing it also cuts the native grant. Rule on each by membership id with `--held-seat-flag <membershipId>=clear` (revoke the seat; the member loses the native grant too) or `=keep` (leave it; that member's over-grant is accepted). A held seat keeps its flag and the role it implies; every other change Rails made to the membership still applies. A ruling for a membership that is not held fails the gate;
   - a gated source type more than doubled since `--previous-receipt` without `--allow-backing-growth`;
   - identity ops (`user_email_update` plus `user_link`) exceed `--max-identity-ops` (default 50), or any identity write collides: two writes onto one email, a write onto an email another user holds, or conflicting links (`identityOps`). Both passes check this;
   - the shadow summary disagrees with its user list (a guard against a truncated compare);
   - revokes and access moves trip the alarm without `--allow-large-revoke`. The alarm counts entitlement revokes, seat-flag clears (`membership_revoke` and a `membership_update` that clears the seat), `entitlement_update` ops that move a row to another user, type or organization, expiries of subscription rows, and end dates that move earlier (`datesMovedEarlier`, also its own number in the summary).

   `proCrossCheck.exportHasRailsLacks` (the export grants all access, Rails has no `pro` and grants no role, `basic` or membership purchase) is reported but does not fail the gate: it is `account_member` seats whose role sync lags. `backingGrants.backedWithoutPro` counts backing for users Rails does not grant as pro; it grants nothing and never gates.

   Held means nothing revoked: a held legacy subscription, a held bare holder or a held stale-only holder gets no new grant and no user create, email sync or link, and every existing owned row and seat flag for that user stays. That covers a seat Rails no longer lists, the seat's row, and an organization row while the held user holds a granting seat in it (`policy.revokeHeldForHeldUser`, `policy.membershipRevokeHeldForHeldUser`). No hold ever writes, expires or revokes a `rails_legacy_pro_role` quarantine row.

   Orphans (`orphanGrants`: grant lines for a Rails user with no user line, a user deleted in Rails) are revoked: Rails grants a deleted user nothing. The gate still asks for their sha first (above). The receipt counts them and the rows and seats revoked for them (`rowsRevoked`); they count toward the revoke alarm.

5. **Identity pass, when step 4 reports identity conflicts.** A learner who moved from address X to Y in Rails, followed by a new Rails user signing up on X, conflicts until CourseBuilder's copy of the first learner moves to Y. Apply the identity ops (email updates and links) on their own, then plan everything again:

   ```sh
   … pnpm access:delta --export … --out "$WORK/identity" --identity-pass
   … pnpm access:delta --export … --out "$WORK/identity" --identity-pass \
       --apply --expect-plan <changes.planSha256> --confirm-database <database>
   ```

   The identity pass gate checks that the identity ops converge, stay under `--max-identity-ops` and do not collide. `afterIdentityPass` in its receipt previews the full plan's under-grants, over-grants and conflicts once they land. Then run the full dry run again into a new folder (step 3 or 6).

6. At the flip, export Rails again (step 2), then dry-run against production into the folder you will apply from. This writes the `plan.json` that step 7 applies, and it reads production with the same guards (`EGGHEAD_RUNTIME=production`, the production PlanetScale URL):

   ```sh
   EGGHEAD_RUNTIME=production DATABASE_URL="$PRODUCTION_DATABASE_URL" \
     pnpm access:delta --export "$WORK/rails-access-export.jsonl" --out "$WORK/flip" \
       --exhausted "$WORK/exhausted-retries.json"
   ```

   Review `$WORK/flip/receipt.json` as in step 4. If it reports identity conflicts, run step 5 against production, then repeat this step into `$WORK/flip-2`.

7. Apply the reviewed production plan. Writes need `commerceWritesAllowed` (local Docker or production PlanetScale), the target database name, and the reviewed plan's sha. Beta stays read-only for commerce, so the guard refuses beta writes.

   ```sh
   EGGHEAD_RUNTIME=production DATABASE_URL="$PRODUCTION_DATABASE_URL" \
     pnpm access:delta --export "$WORK/rails-access-export.jsonl" --out "$WORK/flip" \
       --exhausted "$WORK/exhausted-retries.json" \
       --apply --expect-plan <changes.planSha256> --confirm-database <database> [--batch-size 10]
   ```

   `--apply` writes exactly `$WORK/flip/plan.json`, in batches of `--batch-size` ops (default 10), one transaction each. The default is small because PlanetScale ends a transaction after 20 seconds: a batch of 100 ran past that and rolled back, and 10 stayed well inside it. When a batch is ended that way, nothing of it was written, and the batches before it stay; run again with `--resume` and a smaller `--batch-size`. The apply receipt records each batch's wall time (`apply.timing`), so check the longest one (`maxMs`) before you raise the size. It refuses when:
   - `--expect-plan` is missing or names a different plan;
   - the plan came from another export, or targets another database name, host or database user (plans and receipts store sha256s of the host and user, never the values). A PlanetScale branch shares its production host, and each branch password has its own user, so a branch-reviewed plan refuses production. A beta or production `DATABASE_URL` without a user name is refused outright;
   - the plan is an identity pass and `--identity-pass` is missing, or the reverse;
   - any gate input differs from the reviewed dry run's (`plan.json` records them as `gateInputs`): `--allow-large-revoke`, `--accept-bare-pro`, `--accept-stale-legacy`, `--accept-orphan-grants`, `--accept-held-org-reach`, `--accept-covered-by-account-grant`, `--accept-legacy-not-given`, the `--give-legacy-grant` names, the sha256 of the `--exhausted` file, the `--mapped-plan` rulings, the sha256 and the count of the `--carry-bare-pro` file, `--accept-carry-not-signed-in`, `--accept-active-without-access`, `--accept-blocked-people`, `--accept-changed-by-hand`, `--accept-managed-ends`, `--accept-first-backing`, `--allow-backing-growth`, the sha256 of the `--previous-receipt` file, the `--held-seat-flag` rulings, `--max-identity-ops`, `--legacy-stale-days` and `--bare-pro-active-days`. The refusal names the fields. Only `--accept-no-block-list-match` may be added later: somebody can come onto the block list while an import is halfway;
   - the export is older than `--max-export-age` (default `2h`; accepts `90m`, `2h`, `1d`) or dated in the future;
   - a fresh read of CourseBuilder no longer produces the same plan, or other rows and seats are left to the grant writer than in the reviewed run (`writerPlans.kept.sha256`);
   - the gate fails.

   Exit 0 means applied and verified: a fresh re-read plans 0 changes. Exit 3 means it stopped early (`--max-batches`); continue with `--resume`. Exit 2 means changes remain after verification, or active Pro holders have no access who weren't on the accepted list (`apply.verify.activeWithoutAccess`), or somebody on `--carry-bare-pro` doesn't have their grant (`apply.verify.carriedWithoutGrant`), or couldn't be carried any more as the database is now, for example because they bought something while the apply ran (`apply.verify.carryProblems`). All of it is read from the database as it is after the apply. Exit 75 means a lock conflict with another writer (a MySQL deadlock or lock wait timeout, for example against a team adoption) and that nothing of the failed step was written. In an apply batch, the batch rolled back and the plan is still good, so rerun with `--resume`. In the read before any write (a dry run too), rerun the same command. Exit 76 means the conflict hit verification: every batch that ran committed and `cursor.json` records it. Verification also runs after `--max-batches` stops early, so batches may still be pending; `--resume` applies any that are, writes nothing more when none are, and verifies again. Exit 1 is a refusal or an error.

   **Approve the saved plan file, not only the plan's sha.** `changes.planSha256` covers the operations alone, so a second dry run with one more `--mapped-plan …=writer` can show the same sha. Whoever approves names the sha256 of the whole file (`sha256sum "$WORK/flip/plan.json"`), and whoever applies checks it again right before. That file holds the rulings, every accepted list, the exhausted file's sha256 and what is left to the grant writer. A new dry run always changes it, because the file also has the time it was made; only a dry run writes it.

8. Resume a stopped apply with the same flags and `--resume` in place of `--apply`:

   ```sh
   … pnpm access:delta --export … --out "$WORK/flip" --exhausted … \
       --resume --expect-plan <changes.planSha256> --confirm-database <database>
   ```

   `--resume` runs every check `--apply` runs: the sha, the export age, the gate, and a fresh read. The fresh read may lack ops the stopped run already applied, but any op it plans that the saved plan does not have refuses the resume. Apply and resume write `apply-receipt.json` and `resume-receipt.json`; they never overwrite the reviewed `receipt.json`.

   **Don't resume a plan that an older version of this command made.** Make a new dry run in a new folder, because an older plan doesn't say who loses access.

### Order for the last import

1. Close the old checkout, so no new plan starts in Rails.
2. Run the last full import (steps 2 to 8), with a fresh exhausted list and export.
3. Fill the `GrantSubscriptionMap`, so the grant writer keeps every plan from then on.
4. Look for payments that fell in between. The grant writer skips a plan without a map row, and marks that event as done, so a catch-up doesn't bring it back. Filling the map only adds map rows: it moves no end. And the daily bridge leaves mapped plans alone. So nobody else repairs a renewal that came after the export of step 2 and before the plan was mapped.

   Rails must still be receiving Stripe's events here. Capture a new exhausted list, export again, dry-run into a new folder, and list the mapped plans that Rails calls paid for longer:

   ```sh
   jq '[.writerPlans.differences.grants[] | select(.railsStatus == "active" and .railsEndsAt > (.grantEndsAt // ""))]' "$WORK/after-map/receipt.json"
   ```

   Check each one in Stripe. If it was paid, dry-run again with `--mapped-plan <railsAccountSubscriptionId>=rails`, review and apply. The list must be empty at the end, except for plans somebody ruled `=writer`.

   **After every apply with a `=rails` ruling, repeat the list.** The apply doesn't notice a renewal that moved such a plan after the dry run, so a new member can get the older end. An empty list only counts if:
   - Rails already has Stripe's current period for each plan just ruled. Export again and compare `status` and `currentPeriodEnd` with Stripe. If Rails is behind, the list can't show the difference: wait and export again;

     ```sh
     jq -c 'select(.kind == "subscription" and .railsAccountSubscriptionId == "<id>") | {status, currentPeriodEnd}' "$WORK/rails-access-export.jsonl"
     ```

   - the dry run leaves out the `=rails` ruling. A plan ruled that way isn't on the list. The gate may ask for the ruling again; the receipt has the list either way;
   - the dry run writes to a new folder, for example `$WORK/after-map-2`, and `jq` reads that folder's `receipt.json`, not the one from before.

5. Count. No running plan may be without a map row, and no mapped plan without a grant the writer can find. Look into anything above zero before going on.

### When a run is refused

**When an apply or resume is refused or fails.** This covers `CourseBuilder changed since the reviewed dry run`, a `UserCreateCollisionError` or `UserWriteConflictError` (a signup or edit raced the apply; that batch rolled back), a `PlanEndMovedError` (the grant writer moved a plan's end, for example for a renewal, while the apply was about to give a new member that end; that batch rolled back), `row changed since review: …; replan` (somebody changed a row this batch was about to write, so nothing of it was written), exit 2, or an export that got too old. In every case: export Rails again if the export is old, dry-run into a **new** `--out` folder (for example `$WORK/flip-2`), review that receipt, and `--apply` that plan. The old folder stays locked by its unfinished `cursor.json`, which is fine. Every write is idempotent, and the new plan accounts for whatever the partial apply already did.

**Two members whose addresses move on.** If one member moves to a new address and another one takes the address they left, no plan has both changes and the gate refuses. An address decides who can sign in, so a person settles the first one by hand, in this order: find the CourseBuilder account by its Rails id, not by name or address; check that no other account has the new address and that the gate didn't name this person as on the block list; then set that one address to the one Rails has. Dry-run again: the second change is then in the plan.

## Canary and rollback

Use a private, whitespace-separated file of Rails user ids. Pass `--only-users "$WORK/canary-users.txt"` on the dry run, apply, resume and rollback. Selection is bound to the reviewed plan, not the filename; changing its ids refuses apply. A shared organization must include every member or the canary refuses it. Pick individual holders for the first 50-user canary.

The receipt's plan SHA covers the selected operations. The gate still checks the full export and its holds before any selected writes. Post-apply `remainingOps` is scoped to the selected users, so unselected work does not fail canary verification.

```sh
# Use the same runtime, injected URL and acceptance flags as the full dry run.
pnpm access:delta --export "$WORK/rails-access-export.jsonl" --out "$WORK/canary" \
  --exhausted "$WORK/exhausted-retries.json" \
  --only-users "$WORK/canary-users.txt" <reviewed-acceptance-flags>
pnpm access:delta --export "$WORK/rails-access-export.jsonl" --out "$WORK/canary" \
  --exhausted "$WORK/exhausted-retries.json" \
  --only-users "$WORK/canary-users.txt" <reviewed-acceptance-flags> \
  --apply --expect-plan <canary-plan-sha> --confirm-database <database>

# Read-only preview is the default; no export-age deadline on undo.
pnpm access:delta:rollback --plan "$WORK/canary/plan.json" \
  --applied "$WORK/canary/cursor.json" --only-users "$WORK/canary-users.txt"
pnpm access:delta:rollback --plan "$WORK/canary/plan.json" \
  --applied "$WORK/canary/cursor.json" --only-users "$WORK/canary-users.txt" \
  --apply --expect-plan <canary-plan-sha> --confirm-database <database>
```

For a full-plan rollback, omit `--only-users` on both planning and rollback. Rollback never infers a new subset from a full-plan cursor: review a selected plan before applying a canary.

The target must match runtime, database, host hash and database-user hash. Writes use the same commerce guard as apply (beta remains read-only), reviewed SHA and database confirmation. An old cursor without undo proof refuses rollback. Full undo images remain in mode-0600 plan/cursor files, not receipt samples.

### Undo an import

`access:delta:rollback` gives people back the access they had before the import. It works in batches of `--batch-size` rows (default 10), one transaction each, because PlanetScale ends a transaction after 20 seconds.

**Before you start:** write down who at the desk you can call, and that they are there now. Most repairs after an undo are theirs, and somebody on the block list can keep access until one is done. Stop the import, if it still runs.

**No lift from the block list while an undo runs.** Ask whoever applies lifts (`returned:lift --command apply`) to stop, and wait until they confirm that none is running and that none will be started. Only then start the real run. Tell them when a real run has ended with 0 (everybody has their old access) or 2 (it is through, and some rows need the desk); the table below has both. After any other exit code nobody applies one, also not between two runs. If the undo is given up, Piston says when lifts can go on. The undo starts by ending the seats the import opened for people on the list, and it doesn't open one again when they come off it later. A lift from a sign-in changes nothing here, because it names no Rails account.

**After the sign-up index is sealed, look at the released addresses first.** The undo also takes off a Rails id that this import gave to an account. For a member who left an address that was released since, that id is what keeps their old row from counting. Without it, whoever has the address now is taken for the old member. The real run has to wait for the answer, so ask Lockjaw to read it with a read-only login:

```sql
SELECT c.userId, c.createdAt
FROM egghead_MemberEmailChange AS c
JOIN egghead_User AS u ON u.id = c.userId
WHERE c.state = 'released'
  AND u.fields->>'$.legacyRailsUserLinkedBy' = 'rails_access_delta';
```

The table has no date for the release, so check everybody the query finds. If the plan of this import has a `user_link` for one of them, don't undo it, and ask Piston. If it finds nobody, go on.

**If a lift was applied anyway,** tell Piston and the Egghead desk who it was. That person can be without their team seat or another grant, and the undo may not list it. Let the undo run on. Before it takes anything more from that person, it looks at everything again. What it already took of the import's access stays gone; their old access comes back only if the undo can still restore it. The next import gives them back what Rails still has for them. Don't open anything by hand.

Then set these in one shell, the way the import had them when it was applied:

```sh
OUT="$WORK/flip"        # the --out folder of the import you want to undo
export TZ=UTC EGGHEAD_RUNTIME=production DATABASE_URL="$PRODUCTION_DATABASE_URL"
# EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY has to be set too: the key the live site has.
```

The undo refuses in three cases. For each, first [compare your key with the live site's](#compare-the-key-without-showing-it). Only if they are the same, add `--block-list-key-checked <key mark>` to both commands below; the refusal names the mark. That yes is for this one key, and with another key it is refused. If they aren't the same, set the live site's key and run the undo again.

- **It isn't the key the import had.** If yours is the live site's, the import had the wrong one: tell Piston and the Egghead desk, because it may have let people on the block list in. Then add the flag. If yours isn't the live site's, set the live one and run the undo again.
- **The plan is too old to say which key it was.** Add the flag once the two are the same.
- **It is the import's key, but the import found nobody on the block list to leave alone.** Then nothing shows that the key was right: the import and the undo can have the same wrong one. Add the flag once the two are the same. If you have to set the live site's key instead, the first case applies.

Use the same database user as the import. If that one no longer exists, ask the desk: the command refuses any other, and says which part of the target differs. Use the import's own folder, and don't copy the cursor.

**1. Dry run.** It writes nothing to the database:

```sh
pnpm access:delta:rollback --plan "$OUT/plan.json" --applied "$OUT/cursor.json"
```

**2. Is this the right import?** Every import has its own folder, and an undo of the wrong one passes all other checks. Print which one this is:

```sh
jq '{planSha256, generatedAt, database, changes: (.ops | length)}' "$OUT/plan.json"
```

A second person compares all four with the record of the import that has to go.

**3. Read the line that starts with `Import planned`,** as described below. It has the same date and number of changes, and then how much is left alone. Above 5 percent, stop and ask the desk.

**4. Is everybody it calls blocked really that person?** If `blockedPeople` in the output isn't 0, the private file `$OUT/cursor.json.rollback-check.json` has their account ids under `blockedPeople`. For each one, a person looks up the account and compares its address and name with the erasure request. If the import linked somebody to the wrong Rails id, the undo takes them for the person who has that id, and ends their access. The same happens when an address moved from one person to another and only one of them asked to be erased. **If one account is the wrong person, don't start.** Write to the desk: no option leaves somebody out. An account that is gone also counts as blocked.

**5. The real run.** Paste the hash and the database name that the second person approved. Don't let the shell read them from the file, because then they always match:

```sh
pnpm access:delta:rollback --plan "$OUT/plan.json" --applied "$OUT/cursor.json" --apply \
  --expect-plan '<the approved planSha256>' --confirm-database '<the approved database>'
```

Was the import a canary with `--only-users`? Then add the same `--only-users <file>` to both commands. An import made with another file is refused.

**6. Look at the exit code** (`echo $?`) and go on with the table below.

**What comes back, and what stays:**

- Every row the import changed gets back all the columns it had, times and JSON included. Grants the import added are deleted, and seats it added are ended the way the import ends one.
- **People and teams the import created stay**, and the private file lists them. Without a grant they give nothing, the next import finds them again by their Rails id, and somebody may have bought something with such an account since.
- A sign-in since the import counts as no change: `emailVerified` may have got a date or a later one, and it keeps that. When the undo gives somebody their old address back, that address also gets its own old date back, because the new one is proof for the other address. An earlier or an empty date is a change like any other. An import from before this rule has no hash for it in its cursor, so there a sign-in leaves that person's row alone.
- **A row that changed since the import stays as it is now**, for example because the plan renewed: that date is newer than the import. If the row now gives less than before the import, the people it reaches also lose nothing else in this undo, and they still get what gives them more. A row that gives as much as before, or more, holds nothing back.
- Somebody on the block list gets nothing back: no grant, no longer end, no seat and no address. What the import added for them is still removed, and an old state that only gives less is still put back. The exception is a grant of theirs that names their team too: it lets the whole team in, so it stays when a colleague may lose nothing else. All of it is listed. A grant that the import moved from somebody else to them goes back. The grant of a team comes back when somebody who has a seat there after the undo is not on the list. A seat the import added or opened for somebody on the list ends, also when their team is in use. A seat the import moved from one team to another stays where it is, because its old state would give them a seat too. Every open seat of theirs in a team with a live grant of the import is listed (`blockedSeats`). So is every other open seat or live grant that the undo put back (`blockedStillIn`): they came onto the list after that, or the import had only made it longer.

**The order.** Nobody who has access both before and after the import is without it at any point where the run can stop:

1. `close`: seats the import opened for somebody on the block list, so that nothing that comes back for their team reaches them through these.
2. `give`: rows whose old state gives more.
3. `swap`: rows that gave access to somebody or something else. Those that reach the same people change in one transaction, also when that is more than a batch.
4. `rest`: rows whose old state gives less or the same.
5. `remove`: first the grants the import added, then the other seats it opened. A grant that is renewed until its turn then still finds its seats.

**The line `Import planned … Left alone: …`** says which import this is, how many of its changes were written, how many rows and people would be left alone, out of how many, and why. **Above about 5 percent of either, stop and ask the desk before `--apply`.** A few renewals are normal. Many changed rows mean that something else wrote to them, and then most people don't get their old access back from this command. The real run prints the same line before it writes. If it also names seats and grants that have to be ended after the undo, leave them alone until then: one you end now counts as a row somebody changed.

The private file `<cursor>.rollback-check.json` (a dry run) or `<cursor>.rollback.json` names every row. In `left`, rows that gave more before the import come first (`gaveMore`), because somebody could be missing access there:

- `changed`: the row is neither as before the import nor as the import left it, or it is gone;
- `team_handed_over`: CourseBuilder runs that team now;
- `address_taken`: somebody else has the address this person had;
- `in_use`: a seat the import opened, in a team with a live grant that this undo doesn't settle: one the import never touched, one that changed since, or one that stays.

`kept` has the rows that stay because of those: taking them away could leave somebody without access they had before. `endedSince` has grants whose old end has passed since the import. They come back, and they give nothing any more.

Every batch locks its rows and looks at all of this again. When something moved, that batch writes nothing, and the command looks at everything again and goes on. After five times in a row without a batch in between, it stops with exit 3. **To go on after a stop, run the same command again.** What is left is read from the database, not from the file. Every run takes the addresses and Rails ids the import wrote from `plan.json`, so it finds the same people on the block list, also when the row that had them is gone or put back already.

| Exit | What it means                                                                                                                                                                                                                            | What to do                                                                                                                                                                                         |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Everybody has their access of before the import, and the accounts and teams it created stayed. For a dry run it only means the real run can start: nothing is undone yet, and rows can still be left alone. `Left alone:` says how many. | After a real run: the comparison below.                                                                                                                                                            |
| 1    | Refused before the first batch; this run wrote nothing. The import can still go on with `--resume`, unless an earlier real run of the undo got as far as saving `<cursor>.rollback.json`.                                                | Read the message. For `group_too_large` see below.                                                                                                                                                 |
| 2    | Finished, but some rows stayed as they are, or somebody is on the block list.                                                                                                                                                            | Go through the list, see below.                                                                                                                                                                    |
| 3    | Stopped partway: `--max-batches`, something that kept moving, an import that is still writing, or an error. The batches before it stay.                                                                                                  | Run it again until it exits 0 or 2, also when a dry run shows nothing left. Then go through the list. Don't leave it standing: people on the block list can have access until the undo is through. |
| 75   | A lock conflict, a timeout or a lost connection. That batch normally wrote nothing. If the connection went right at a commit it may have; the next run sees that itself.                                                                 | Run the same command again. After the second time in a row at the same place, add `--batch-size 3`. If that doesn't help either, ask the desk.                                                     |

**After exit 2, go through the list in the private file (`end`), in this order.** The file has the ids. There is no command that ends one seat or repairs one grant, so where it says "to the desk", hand over the table, the id and the reason, and don't write a database update of your own.

**Never give access back to somebody on the block list,** also when their plan still runs at Stripe. They asked to be erased. Take that plan to the desk. Those rows have `blocked: true`.

1. `blockedSeats` and `blockedStillIn`: to the desk, first of all. These people can have access now, through their team or a grant of their own, and it has to be ended. Tell the desk which of these it is:
   - A grant with an `organizationId` belongs to a team. **Don't end that grant,** because colleagues may need it. End this person's seat, and take their name off the grant if it has their `userId`, because that gives them access by itself.
   - A grant without a team: end it.
   - A seat: end it. One in `blockedStillIn` may give nothing at the moment, because its team has no live grant of the import.

   The same row can be in `blocked` (`restored: "less"`) and in `blockedStillIn`, so don't add those two numbers up.

2. Every other row that stayed and is about somebody on the block list: to the desk, **to end what still gives access, never to give anything back.** These are the rows in `left` and `kept` with `blocked: true`, and those in `blocked` with `restored: "nothing"`. A seat the import moved to another team is among the last ones. A row in `kept` lets a colleague in too: the colleague needs their own access back first, and then it has to be ended.

The other steps are only for rows with `blocked: false`:

3. `left` with the reason `changed` and `gaveMore: true`. For a grant, look up the plan at Stripe. If it runs and the person is without access, take the grant to the desk. If it ended, the row is right. For a seat or a person, don't look at Stripe: somebody changed it after the import, for example a manager who removed a member. Give the desk the row, and say that it may be on purpose.
4. `team_handed_over`: leave it, CourseBuilder decides there.
5. `in_use`: the seat gives access through a grant that stays. Leave it, unless that person doesn't belong in the team. Then: to the desk.
6. `address_taken`: to the desk. Two accounts claim one address, and a person has to say whose it is.
7. The rest of `left` and `kept`: these people have at least what they had. Nothing is urgent, but `kept` can be more than they paid for, so write down who it is. For the grant of a team that is `changed`, check that the people who should use it have a seat there: a seat the import moved to that team may be back in its old one.

**Never edit a row back to an old state, and never remove a handover marker, to make the undo run.** A renewal, a purchase or a handover is newer than the import and must stay. No option skips a row, because the undo already leaves such rows alone by itself.

**`group_too_large`** means more than 40 rows would have to change in one transaction, and PlanetScale could end that. Nothing is written for anybody. Don't work around it by changing rows. Give the list to the desk, it is in `<cursor>.rollback-check.json`. The limit is `UNDO_MAX_GROUP`, and raising it needs a timing on a test database first, because forty rows took about ten of the 20 seconds.

**Then compare with Stripe.** The grant writer skips an event when it thinks the end is already right, so after an undo it doesn't repair an old end by itself. Run `pnpm exec tsx apps/web/src/subscriptions/grants/compare-stripe.ts --out '<private file>'` and take what it finds to the desk, but nothing about somebody on the block list goes back to them. Compare with Rails as well, with a new dry run of the import in a new folder. **The undo only knows the import's own rows.** Two things it can't see: a grant the import never touched that ran out by itself since, and something that was taken away by hand after the import had already closed it. The undo opens such a row again.

**One at a time.** Don't run an undo beside an apply, a resume or another undo. There is no lock for that, only two checks. The undo looks at the import's cursor before every batch and once more at the end, and stops with exit 3 when it changed. The import looks for the undo's file (`<cursor>.rollback.json`) before it starts and at every batch, and stops when it is there. Both only work in the same folder, and nothing notices a second undo.

**Never apply or resume the old plan after an undo.** Always make a new dry run in a new folder.

The output has only counts and the longest batch (`longestBatchMs`). On a local MySQL with a delay on every query, set so that ten changes of an import take three seconds, an undo of 1,696 changes took seven minutes. Ten rows took about two and a half seconds, at most three and a half; forty took about ten. `--batch-size` can be 40 at most.

Lifecycle: `reviewed -> prepared (undo proof saved inside the batch transaction) -> committed (cursor advanced) -> rollback reviewed -> rolled back`. A crash between prepare and commit leaves the rows of that batch as they were. Resume writes them again, and an undo has nothing to do for them. When the commit landed and only its answer was lost, resume finds the rows as written and goes on. A row in neither state refuses a resume, and an undo leaves it alone.

See [the no-sends proof](./access-delta-no-sends.md) for each checked trigger and its source. Before live apply, the desk must confirm the target's DB triggers as well; only the disposable branch was inspected here.

## Export format (`egghead-rails-access-export/v4`)

One JSON object per line, ordered by kind then id:

- `user`: Rails id, email, names, avatar, confirmed and created timestamps, banned flag, sign-in count, token-present flag. Only users that some other line references, including pro holders (the delta ignores pro holders it does not grant: no create, no email sync, no link).
- `role_grant`: a global special role (`lifetime_subscriber`, `VIP`, admin, analyst, content_tester, editor, instructor, publisher).
- `basic_grant`: the global legacy `basic` role (ADR-0007).
- `subscription`: an account subscription in an enabled status, with status, quantity, period start and end (UTC ISO; Rails stores epoch seconds), and every member with `hasMemberRole` (scoped `account_member`) and `hasOwnerRole`. Role-only members have a null `railsAccountUserId`.
- `purchase`: a viewable sellable purchase (`expires_at` null or in the future, and not `access_revoked`), with its bulk flag and coupon country restriction. `refunded` purchases are viewable in Rails, so they are exported.
- `pro_holder`: a user holding the global `pro` role, which is what Rails checks (`Ability#lesson_permissions` calls `is_pro?`; `UserStatusVerifier` syncs it from `Subscription::ProStatusChecker`), with `lastSignInOn`: `GREATEST(current_sign_in_at, last_sign_in_at)` as a date, null if never.
- `backing_grant`: live legacy backing for users Rails grants as pro (`pro`, `basic` or a special role). `gift` is `Gift.active` (`claimed_at` within `COALESCE(duration_months, 12)` months; a NULL `claimed_at` or 0 months is never active), with that end as `expiresAt`. `managed_subscription` is membership of a managed subscription with `is_active`, joined to `subscriptions` through `subscription_id`. It grants only if that row has `cancelled_on IS NULL` and a `currentPeriodEnd` date at most 30 days before the export's UTC date. The export marks every other case, and any date in the past, with `heldReason` (`no_subscription`, `cancelled`, `no_period_end`, `period_end_stale`). Managed-only holders never fall back to a recent-sign-in grant. `legacy_subscription` is `Subscription.active` (`cancelled_on IS NULL` and `willCancelAfterPeriod = false`; NULL is not false), with `currentPeriodEnd` as metadata only. It also carries `accountMatch`: every Rails account with the same Stripe customer, whether one of them has an account subscription in any status, and whether a Stripe subscription id stored on the old record belongs to one of them. The match runs inside the export SQL, so no Stripe id is exported, and only real `cus_` ids match.
- `manifest`: the last line, with per-kind counts from the same snapshot, and `backedWithoutPro`: live backing per source for users Rails does not grant as pro (counted, never exported).

The parser refuses an older format, a `legacy_subscription` line without `accountMatch`, a file without the manifest, with lines after it, with counts that disagree, or with duplicate users. A truncated export therefore can never read as "these people lost access". A grant line for a Rails user with no `user` line is an orphan: held, listed in `orphanGrants`, and the gate fails until accepted.

## Delta rules

Identity, in Rails id order:

1. A CourseBuilder user whose `legacyRailsUserId` matches is the user (`matched`).
2. Otherwise, a CourseBuilder user with the same email and no legacy id is linked (`user_link` sets `legacyRailsUserId`). Emails are compared under the `egghead_User.email` column collation: the store pairs export emails with CourseBuilder users in SQL, and reads each export email's `WEIGHT_STRING` so Rails users are compared with each other the same way. `ß` and `ss` are one email, as MySQL's unique key says.
3. Otherwise a new user is created with the July id (`eh_user_<sha1>`). If another user took the email between plan and apply, the batch fails loudly and writes nothing; the next dry run links instead.
4. Empty emails, emails already claimed by a lower Rails id, and emails owned by a different Rails user stay unresolved. Their grants are not projected, and their existing entitlements and seat flags are held, never revoked. They fail the gate.
5. A user matched by legacy id whose Rails email differs from CourseBuilder's (under the collation) gets `user_email_update`: Rails is the source of truth for email until the flip, so they can sign in with the address they use today. If another user already holds the Rails email, the update is held, the old email stays, and the conflict fails the gate. A case-only change is the same email and is left alone.

Expected rows preserve the July projection's ids and keys. Subscription metadata and boundaries now follow ADR-0008; other grants keep their approved laws:

- special roles: `egghead_lifetime_access` (lifetime_subscriber, VIP) or `egghead_staff_special_access`;
- `basic`: `egghead_basic_legacy_access`, which the runtime treats as full access;
- each active or past_due subscription with a strictly future `currentPeriodEnd`: an organization-level `egghead_all_access_subscription`, plus one seat row per member holding the scoped `account_member` role. Both rows store that boundary in `expiresAt` under `adr-0008-strict-paid-through`. Equality, missing/invalid boundaries, trialing and unpaid deny. Past_due grants until the same boundary as active. Cancel-at-period-end grants only until the boundary. New users, organizations and memberships are created only to back a planned grant or surviving live entitlement. Members without the role do not get grantless membership rows. The receipt reports skipped creates under `identity.skippedGrantless` with counts and sample Rails ids. Several subscriptions on one account share one membership. Renewal extends the same entitlement ids. A boundary beyond the MySQL TIMESTAMP range refuses planning instead of creating an indefinite grant;
- purchases: `egghead_membership_access` for `Resource::Membership`, otherwise `egghead_playlist_access`, with the purchase's expiry (anything past MySQL's 2038 limit means no expiry). Bulk playlist pools and purchases without a sellable grant nothing;
- backed `pro`: one `egghead_all_access_subscription` row per live backing of a user Rails grants as pro, with source type `rails_gift` (expires with the gift; an end past 2038 means no expiry), `rails_managed_subscription` (expires 30 days after the team's paid-to day, or with it if the team cancelled) or `rails_legacy_subscription` (no expiry; the period end is metadata, and `legacySubscriptionsPastPeriodEnd` counts granted ones already past it). A legacy subscription past `--legacy-stale-days` is held instead. When the backing lapses or the user loses `pro`, the row expires or is revoked like any owned row. The runtime enforces every source's `expiresAt`, including gifts and account subscriptions;
- bare `pro` (including a holder whose only backing is a stale legacy subscription) signed in within `--bare-pro-active-days`: one `egghead_all_access_subscription` row with source type `rails_bare_pro_active`, keyed on the Rails user id, no expiry, lenient law, with any stale subscription ids in `staleLegacySubscriptionIds`. The sign-in date stays in the plan and receipt, not the row: it would churn an update every run. The window decides only the first grant: a later run keeps the row while Rails keeps the user's `pro` role, and revokes it when the role goes.

### People an operator put on an old team or took off one

`pnpm old-team:member` changes one person on a team that Rails still bills ([runbook](../docs/runbooks/old-team-member.md)). Rails doesn't know of it, so its export still says the opposite, and an import would take the change back. The command leaves a mark on that person's membership row (`oldTeamChange` in its `fields`), and the import leaves whoever has one alone, the way it does with people on the block list: no account, seat, grant, end date or new address for them, and nothing they have here is closed. Their team and their colleagues go on as usual.

- `proCrossCheck.changedByHand` lists them (`railsUserIds`), and the summary has a line `changed_by_hand`. That alone needs no yes.
- It goes for everything of theirs, not just the team. A change in Rails that has nothing to do with it doesn't reach them any more. Grants of a running plan still get their dates from the grant writer.
- **What doesn't reach them needs a yes.** `proCrossCheck.changedByHand.missed` lists every change this import would make for them if they had no mark, outside the team they were changed on: a gift, a plan or a course of their own, another team, a new address, and also access Rails has ended. For a grant it says whether it `opens`, `changes` or `closes`, and until when. On the team itself it names only who runs it: `owner` is `starts` or `stops`. **Look at that one at once:** if Rails has given the team to somebody with a mark, this import takes it from the owner before and gives it to nobody. The gate fails until somebody has looked at each one. Either let it in: undo the operator's change, run the import, then make the change again. Or leave it out: pass `--accept-changed-by-hand <changedByHand.sha256>`. The yes is for exactly that list, with everything in it. If the change's folder is deleted already, it can't be undone. Then do by hand what they should have, and say yes to the rest.
- **Undoing the change takes its mark away.** The next import treats them like anybody else again only if no other mark is left on any of their rows: from a second change, or on another team. The undo says so (`stillLeftAlone`).
- Somebody with a mark is left alone even if the export has no user line for them. It has one only for people Rails still gives something, and somebody who was put back on a team may have nothing else there.
- Rails has deleted the account of somebody with a mark, and grant lines of theirs are left (`orphanGrants`): then they aren't left alone. If the command gave them a seat, the gate counts them as over-granted until somebody takes them off the team with the same command. **Without grant lines the export can't tell them from somebody who has nothing in Rails,** so they are left alone. The deletion here and the block list look after those, as after anybody without a line.
- **While somebody is left alone, a grant of their own from the team stays open** until its paid-for date, and it opens the team's lessons for every colleague who has a seat. If Rails ends the plan earlier, this import closes the team's other grants and not that one. For a plan the grant writer looks after, the grant writer closes it.
- No op may touch them. The gate looks at the finished plan once more, by the marks alone (`proCrossCheck.blocked.ops.onChangedByHand`), and fails on any. That would be a bug.
- The import doesn't touch a team that has moved to billing here, so a seat the command gave there isn't counted.
- If the block list has them as well, the rules below count.

### People on the block list

`egghead_ErasureSuppression` holds the addresses of people whose account was deleted at their request. The import must not bring them back, and they must not stop everybody else. So the plan leaves them alone by name: no account, seat, grant, end date or new address for them, and nothing they still have here is closed. Their team and their colleagues go on as usual.

Somebody is blocked when their address in Rails is on that list, or the address of a CourseBuilder account of theirs. A lift opens an address for exactly the Rails account it was made for, and not after a new erasure.

- **`EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` is needed for every run,** a dry run and an identity pass too. Without it nobody can be looked up, and the gate fails.
- **It has to be the key the list was written with, and that is the one the live site has.** With another key nobody is found, and everybody on the list whose address is still in the export, or on an account of somebody in it, would be let in again. So the gate fails when the list has entries, lifted ones too, and nobody in the whole export is on it (`noneMatches`; the summary has a line `block_list_no_match`). [Compare the key with the live site's](#compare-the-key-without-showing-it) first. Only when it is the same one, and really nobody is on the list, pass `--accept-no-block-list-match <key mark>`; the failure names the mark. That yes is for this one key: with another key it is refused, and so it never carries over to a run where nobody compared. If the list gets its first entry while an import is halfway, a resume asks for the same yes, and you can add it there.
- The plan keeps a mark of the key, the start of a one-way fingerprint. It doesn't give away a long random key, but somebody who has it can test guesses, so the plan stays private. An apply or a resume with another key is refused. If the reviewed run had the live site's key, set that one and run the same command again; if it had another one, dry-run again in a new folder. A plan from before the mark is refused too: dry-run again. An undo refuses in more cases, until a person has compared the key ([Undo an import](#undo-an-import)).
- **These checks notice a wrong key, but they don't prove the right one.** The proof would be to compare its fingerprint with the one the deletion pass keeps, `egghead_LegacyIdentityIndexLock.suppressionKeyFingerprint`. For that, the import's database user has to be allowed to read that table.
- **Never change this key without a plan for the rows already on the list.** They hold hashes made with it, so they can't be converted. The live site reads the same list with the same key: with a new one, sign-in, mail and every import stop recognising those people.
- `proCrossCheck.blocked` lists them (`people`), with `runningPlans` and whether Rails calls them pro with a recent sign-in (`activePro`). `lifted` lists the people whose address is lifted for them.
- **Lift an address only when the person has asked to come back,** never to get a clean dry run. A lift lets the import write for somebody who asked to be deleted.
- **Somebody with a running plan stops the run, and no flag accepts that.** They may be paying: it is a plan they own or have alone, or an old subscription of their own. Find out what they asked for. End the plan only if nobody else is on it. `runningPlansWithOthers` names the plans that have other people: give those another owner in Rails and take this person off them, so nobody else loses access. Then export and dry-run again.
- **A seat on a running plan with other people stops it too** (`seatsOnRunningPlans`). Don't end that plan: take their seat away in Rails, then export and dry-run again. Usually Rails shows somebody else as the owner. `seatsWithoutOwner` names the plans where it shows nobody, so find out who pays before you change anything.
- `openGrants` lists their other grants and purchases that haven't ended, such as a course they bought. A `legacy_subscription` there has no end date or one ahead, so check in Stripe that nobody still pays for it. They stop nothing; look at them before you say yes.
- A seat on a managed team that pays doesn't stop the run, because the team pays and not they. They don't get it, and one they have stays as it is. The gate's message and `onPaidManagedTeams` name each person and team, so look at them before you say yes.
- For the rest, check the list and pass `--accept-blocked-people <blocked.sha256>`. It covers who is left alone and who loses Pro access by this plan (`access.losses`), so a change in either needs a new yes. The dates aren't part of it: if a resume finds that somebody loses it earlier than reviewed, its receipt shows the earlier date.

The gate also fails, without a flag for it, when:

- **an op touches one of them** (`ops.onBlocked`). That is a bug. Don't apply, and report it;
- **an account here could be theirs or somebody else's** (`ops.onShared`), and the plan writes to it or it would get Pro access (`access.sharedGains`), for example through a seat on a team that is renewed. Both people have the same address and the account is linked to nobody. A person says whose it is and links it to that Rails account, then dry-run again;
- **an op is for an account that an erasure emptied,** here or in Rails, or brings the address it leaves (`ops.onEmptied`). The block list has the address they had before, so it doesn't find them. Never put the old address back. Find what Rails or this site still has for them, have that removed there, then export and dry-run again;
- **one of them would get Pro access or keep it longer** (`access.gains`), for example through a seat they still have here when the team's own row is renewed. Take that person's seat away on this site and leave the team's grant alone, then dry-run again. A loss (`access.losses`) needs nothing changed, only your yes: the message names each person, and `blocked.sha256` covers them. `at` is the first moment that differs;
- **an apply would refuse the plan before its first write** (`refusedAtApply`):
  - `railsUserIds`: they came onto the list while the plan was made. Dry-run again;
  - `opKeys`: ops for an address on the list. Dry-run again. If they are still there, the address is lifted for somebody and the op doesn't name that Rails account: report it;
  - `accountOpKeys`: ops for an account that is gone, was emptied or has no address. Dry-run again. If an account still only lacks its address, give it the one Rails has, but never when that person is on the block list or is being erased. Report the others.

The saved plan names them (`blockedRailsUserIds`). Before its first write, an apply or a resume looks everybody up again and refuses when somebody is on the block list whom the plan doesn't name, or when it would write for one of them. Every batch looks once more, for the accounts it writes and for the owners of the rows it closes.

**When somebody is erased while an apply runs,** it depends on which comes first:

- the erasure is recorded before their batch looks: that batch rolls back and the run stops. The batches before it stay. Dry-run into a new folder, review it and apply that plan;
- their batch has already looked: the erasure waits for the batch, then finds what it wrote and deletes it. The apply goes on.

An address that is lifted for one Rails account and also new in the same plan can pass the dry run and still stop a later batch. Nothing is written for it; dry-run again in a new folder.

Adding many addresses to the list and a batch can also wait for each other. MySQL then ends one of the two, and that one has written nothing. If it is the import, it exits 75: go on with `--resume`. If it is the command that adds the addresses, run it again. The deletion pass keeps that person for a later pass.

#### Compare the key without showing it

Print the start of its hash in the shell that has it:

```sh
printf %s "$EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY" | sha256sum | cut -c1-12
```

Ask whoever keeps the live site's secrets to do the same with the live key, and compare the 12 characters. One space or line end more makes it another key. `e3b0c44298fc` means that the key is empty in that shell. These 12 characters aren't the key mark that the commands name, and can't be compared with it. Never send the key itself.

### People a person checked

Rails keeps the `pro` role for some people whom nothing in the export grants, because their plan ended years ago or their team stopped paying. The import gives them nothing, and a recent sign-in doesn't change that while they still have a seat on such a plan. When a person has checked them one by one, name them in a private file and pass it with `--carry-bare-pro <file>`. Each gets the `rails_bare_pro_active` grant described above: the same row, without an end. An old row of theirs that this import closes goes only after the new one is there.

One person per line, with single spaces:

```
<rails user id>[ <rails plan id>...]
```

**A plan on the line means that a person checked that it is over.** Either Stripe shows it as `canceled`, or it is a stand-in: its Stripe number in Rails is one we made up (`sub_…not_in_stripe_…`), so it never was a plan at Stripe, and it ended more than 60 days ago. The import can't see that itself: Rails can call such a plan `past_due` or `active` for years, and leaves a canceled one out of the export. Name every plan of theirs that is over in that sense, and no other. A plan that is `past_due` or `unpaid` at Stripe, or has a real number that Stripe can't find, never goes on the line.

The import believes nothing on the list. It fails the gate and says why (`proCrossCheck.carried.problems`) for somebody who:

| `reason`               | Meaning                                                                                                                             |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `not_in_export`        | The export has no such user.                                                                                                        |
| `deleted_in_rails`     | There are grant lines, but the account is gone.                                                                                     |
| `changed_by_hand`      | [An operator changed them on an old team](#people-an-operator-put-on-an-old-team-or-took-off-one), so the import leaves them alone. |
| `not_pro_in_rails`     | Rails has no `pro` role for them.                                                                                                   |
| `not_signed_in_lately` | No sign-in within `--bare-pro-active-days`. See below.                                                                              |
| `plan_not_over`        | One of their plans isn't over. See below.                                                                                           |
| `plan_not_theirs`      | The line names a plan that is somebody else's, in the export or on a grant.                                                         |
| `identity_unresolved`  | The import can't match or make their CourseBuilder user.                                                                            |
| `erased_or_suppressed` | They are [on the block list](#people-on-the-block-list), or an account of theirs was emptied by an erasure.                         |
| `has_other_access`     | Something else gives them access after this plan, on any account of theirs, so they don't need the grant.                           |
| `not_given`            | They would not have the grant after this plan. This is a bug: do not apply.                                                         |

`carried.problems` lists every reason, so somebody can be there twice. While a plan of theirs isn't settled, the last four reasons can still be missing.

**No recent sign-in.** `carried.notSignedIn` lists the people whose line would pass except for the sign-in, with their number and a sha256. They get the grant only with `--accept-carry-not-signed-in <carried.notSignedIn.sha256>`, a yes to exactly those people. With one person more or fewer, or any other sha256, none of them is given and the gate fails. The yes opens nothing else: another reason still refuses, and the dry run shows it before anybody says yes (`carried.problems`). Settle those first, because taking somebody off the list changes the sha256. The dry run with the yes is a plan of its own: read all of it before the apply, also what it says about people off the list. It also leaves `--bare-pro-active-days` alone, so nobody off the list gets a grant from it and `activeWithoutAccess` stays the same.

**When a plan is over.** The import looks at every plan of theirs: each one in the export, with or without a seat, and each one it only knows from a grant, open or closed. A grant is theirs when it has their Rails id, when its account is linked to them, or when it names nobody and its account has their address and no link to somebody else. A grant in a team is also theirs when they have a seat in that team here, by the same three ways, and the export names nobody on the plan: it doesn't have the plan, or has it without an account or without any members. A closed seat counts too, because it can have closed with the plan. It is still there to count: neither the import nor the daily bridge deletes a seat, they only mark it as closed. No plan passes while a grant of it is open, also a colleague's, while it is on the exhausted list, or while Rails has it as `active` or `trialing` with its period end ahead. Naming it doesn't change that. Apart from that, a plan passes in one of two ways:

- the line names it, because a person checked that it is over as described above. Naming a plan skips the check of 60 days below, so that person also looks at the made-up number and the end date;
- Rails calls it `active`, its period ended more than 60 days ago, and the grant writer doesn't have it (no `GrantSubscriptionMap` row). Most stand-ins are in that table, so they have to be named. The 60 days leave room for Stripe's renewal retries, during which Rails can still say `active`.

A plan on a line that neither the export nor any grant knows opens nothing and refuses nobody. `proCrossCheck.carried.unknownPlans` lists those. `carried.given` counts the grants as they are after this plan.

The file is part of the reviewed plan by its sha256, so an apply with another file is refused, even with the same people in another order. Later imports don't need the file: they keep the row while Rails keeps the `pro` role. The daily bridge never touches these rows. `--identity-pass` refuses the option, because it writes no grants.

### The grant writer's date wins

A plan with a `GrantSubscriptionMap` row belongs to the grant writer: it hears about renewals and failed payments from Stripe directly, while Rails can be a renewal behind. For those plans the import takes no date from Rails. It only lists the difference:

| Rails says                                                  | The plan's grant       | What the import does                                                               | `outcome`                |
| ----------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------- | ------------------------ |
| another end date, earlier or later                          | open                   | Keeps the grant's date. Other repairs still land.                                  | `grant_date_kept`        |
| the period is over, or the plan is unpaid                   | open                   | Keeps it open.                                                                     | `open_past_rails_period` |
| nothing: the export doesn't have the plan                   | open                   | Keeps the grant and the team's seats.                                              | `open_not_in_export`     |
| paid, and this person has no grant (say, a new team member) | open for somebody else | Gives the grant with the latest end among the plan's open grants, not Rails' date. | `given_plan_date`        |
| paid                                                        | none open              | Doesn't give one. If Rails says `active`, the gate asks for a ruling.              | `not_given`              |

An ended grant of a mapped plan is never deleted while the person has the seat, because the writer can only move the end of a row that is there. If the export doesn't have the plan or its team, the seats stay too, so a late payment finds them; a seat that also gives access to the team's own CourseBuilder plan still needs its ruling. `writerPlans.kept` lists every row and seat left alone this way. A plan's grant that has no end date keeps none, and lends no date to another grant.

**A plan on the exhausted list** (Stripe gave up on its renewal) never gets a new grant and never a later end, mapped or not. A grant that is still open keeps its own end while Rails shows the plan as paid. A new team member gets no grant of their own, but shares the team's open one until it ends. These have their own line in the summary (`renewal_exhausted`) and their own block in the receipt (`writerPlans.exhausted`).

Nobody gets a new bare `pro` grant because Rails still has their `pro` role after such a plan ended (`writerPlans.bareProNotGiven`): that grant has no end date. This also covers the owner of a plan the export has, if they hold no seat on it. One they have already stays.

**What Rails still decides.** Somebody removed from a team in Rails loses that seat, also on a mapped plan. So does somebody whose account was deleted, after a ruling for Rails if their grant is still open. Both count in the removals and the alarm, and `writerPlans.closed` lists the grants. An old legacy grant beside a mapped plan is covered only by that person's own open grant, and by its date, not Rails'. A colleague's grant or the team's doesn't count.

**When Rails is right.** Support may have ended a plan by hand in Rails. Check the plan in Stripe, then name it:

- `--mapped-plan <railsAccountSubscriptionId>=rails` takes Rails' answer for that plan, also an earlier end or a close. If the plan is on the exhausted list, it can only shorten. It gives nothing back, so the gate still fails for somebody Rails calls paid: if they paid since, capture the list again, export again and dry-run again. After the apply, [look for older ends](#order-for-the-last-import) (step 4 there);
- `--mapped-plan <railsAccountSubscriptionId>=writer` leaves the plan as the writer has it, and accepts that Rails calls it paid.

There is no flag for all of them at once. The rulings and the exhausted file's sha256 are part of the reviewed plan, so the apply must pass the same ones.

### One grant per plan

Rails can hold one plan twice: an old legacy subscription and an account subscription. The account grant ends with the paid period. The legacy grant has no end date, so on its own it would keep Pro open after the member cancels. A legacy grant is **covered**, and not given, when all of these hold:

- the old record and an account in Rails have the same Stripe customer;
- that customer has exactly one running account subscription (`trialing`, `active`, `past_due` or `unpaid`), counted over every account with that customer. Rails allows only one such account; if there were ever two, nothing is covered;
- the person has a member seat on it, and it gives access right now;
- if the old record stores a Stripe subscription id (almost none do), it is that subscription's;
- if the legacy row is live, the account grant lasts more than a day past the export.

The row is then closed as an `entitlement_revoke` with the reason `covered_by_account_grant`, also stored as `revokedReason`. The person keeps Pro through the account grant and loses it when that ends. Rollback puts the row back exactly.

**When a covered member renews,** the live grant writer extends the account grant from Stripe's own events, so no import has to run for them. A daily bridge check mails the desk when an account grant is behind Rails.

The day of margin counts from the export's time, not from the apply. `--apply` refuses an export older than `--max-export-age` (default 2 hours) and reads CourseBuilder again, so with the default at least 22 hours are left when a row closes.

A live row that isn't covered always stays. `backingGrants.legacyAccountReview` lists the ones beside an account plan, with a reason:

| Reason                   | Meaning                                                                                                        | What to do                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `no_stripe_customer`     | Either side has no Stripe customer.                                                                            | Find both plans in Stripe by email. If they are one plan, fix the customer id in Rails and export again.     |
| `different_customer`     | The old record's customer has no account plan. For example, a seat on a team's plan beside their own old plan. | Nothing if the person really pays for both. If they don't, end the old record in Rails.                      |
| `shared_customer`        | Two or more Rails accounts have that customer.                                                                 | Clear the customer id on the wrong account in Rails, then export again.                                      |
| `different_subscription` | The old record stores a Stripe subscription id that is none of the customer's account subscriptions.           | Look that subscription up. If it still runs, the person pays for two plans; if it ended, end the old record. |
| `several_running_plans`  | Two or more running account subscriptions on that customer.                                                    | Ask whether they meant to buy both. Cancel and refund a double, then export again.                           |
| `account_plan_ended`     | The customer's account subscription, or the one the old record names, no longer runs.                          | Check whether Stripe still bills the old plan. If not, end the old record in Rails.                          |
| `account_plan_not_paid`  | It runs, but gives no access now.                                                                              | Wait for Stripe's retries, or for the member to pay. Once it is paid, the next import tidies up.             |
| `no_seat`                | The person has no member seat on it.                                                                           | Give them their seat in Rails, or leave it if the seat belongs to somebody else.                             |
| `handed_over`            | CourseBuilder owns that team.                                                                                  | Check that CourseBuilder gives them access, then end the old record in Rails.                                |
| `ends_within_a_day`      | The account grant ends too soon to rely on.                                                                    | Nothing. The next import closes the row once the plan has renewed.                                           |

`ends_within_a_day` means a member renewing that afternoon can't lose access. A second run some days later is normal.

#### Old grants that aren't given

Without a live row, an old grant that nobody pays for would open Pro with no end date. Two kinds are never given by themselves (`row: "not_given"`):

- the row was closed as `covered_by_account_grant` before. It stays closed whatever the match says now;
- the row was never made, or was closed for another reason, and the reason is `account_plan_ended` or `account_plan_not_paid`.

These people don't get a new bare `pro` grant either. A bare `pro` grant they already have stays, and the entry says `liveBarePro: true`. Every other reason is given as before and only listed (`row: "granted"`).

They are on one list, `backingGrants.legacyNotGiven`, and the plan doesn't apply until somebody has checked each one in Stripe:

1. Look up the member in Stripe. Do they still pay for the old plan? The reason is only about the account plan, so look at `alsoCheck` too:
   - `names_another_subscription`: the old record names a Stripe subscription that is none of the customer's account plans. **Look that one up as well.** They may still pay for it.
   - `coursebuilder_team`: CourseBuilder owns that account's team, so what Rails says about its plan can be old. Check the plan in CourseBuilder and Stripe.
2. If they do, add `--give-legacy-grant <legacySubscriptionId>:<railsUserId>`, once per person. A named grant is given even past `--legacy-stale-days`. A name that isn't on the list fails the gate.
3. Dry-run again, then pass `--accept-legacy-not-given` with `backingGrants.legacyNotGiven.sha256` for the people who are left. The hash covers each person's reason, account subscriptions and `alsoCheck`, so if one of those changes, somebody has to look again.

A named grant is an ordinary live row afterwards, so later imports keep it without the name.

#### Checking that nobody is left with neither grant

Everyone covered who has a CourseBuilder user must have a live account grant, also the people whose old grant was closed before or never made. `backingGrants.coveredByAccountGrant.noLiveGrant` counts and lists those. There is nothing to approve for them, because nothing of theirs closes. Somebody whose old row still gives them access passes too: the plan holds it.

Somebody covered without a CourseBuilder user gets no grant at all, because the plan can't match or make one for them. `coveredByAccountGrant.withoutUser` lists them, and they don't fail the gate. Give them a usable email in Rails, then export again.

- **Dry run:** `coveredByAccountGrant.withoutAccountGrant` must be empty, or the gate fails. The known cause is a person who is linked in CourseBuilder but has no email in Rails, so the plan can't write to them. Give them their email in Rails and export again. If that isn't possible, end their old subscription in Rails, so the rule no longer applies to them, and give them access by hand. With `--only-users`, only the chosen people count.
- **After an apply:** the same check runs on what the database holds. `apply.verify.coveredClosed` counts the rows this plan closed, `coveredChecked` everyone it looked at, and `coveredWithoutAccountGrant` must be empty. If it isn't, the command exits 2.

A run that stops early checks only the rows it closed so far. The resume checks everyone. Its receipt shows the whole approved list again, so the same approval still fits. The same goes for `managedEnds`: the plan file keeps its `otherRemovals`, because the rows no longer show them once they are applied.

### Managed teams end after the paid-to day

A managed team's members get their grant from the team's legacy subscription. Rails stores its paid-to date without a time, and that whole day counts, in UTC. The grant ends:

- **30 days after that day** if the team hasn't cancelled (`MANAGED_GRACE_DAYS`). Only an import or `access:bridge` moves the end forward when the team pays, and both are run by hand. Rails doesn't cut a late team off either, so a renewal nobody has imported yet must not cost paying members their access. **Run one of them at least once a month**;
- **with that day** if the team cancelled. Only a full import can bring the end forward: `access:bridge` never shortens anything. So after a team cancels, its members keep up to 30 extra days until the next full import.

`currentPeriodEnd` in the row's metadata is always the paid-to day itself. A later `expiresAt` is grace, not a payment.

Rails can leave a team switched on after it cancels or runs past the grace. What happens to a member then depends on the date and their row:

| Rails has a paid-to date | Live managed row | What the import does                                                                            |
| ------------------------ | ---------------- | ----------------------------------------------------------------------------------------------- |
| yes                      | yes              | The row takes the end above, on its own line and approval (`managed_team_not_paid`).            |
| no                       | yes              | The row stays as it is, and the person is listed in `heldManagedSubscriptions`.                 |
| either                   | no               | No grant. The person is listed in `heldManagedSubscriptions` unless something else grants them. |

Somebody on two such teams, one of them with a live row and no date, keeps both rows and is listed for both. If something else grants the person, only the row without a date is kept.

A row that ends is dated, not closed, so if the team pays again the next import moves the date forward and the member is back in. That person isn't treated as bare `pro`, because that grant has no end date.

They aren't held either, so the normal rules apply to their other rows: a plan or purchase of their own stays, and a later purchase still arrives. Anything else the plan takes from them has its own line, `managed_team_other_removal`, listed in `managedEnds.otherRemovals` and part of the same approval. It still counts toward the `--allow-large-revoke` alarm.

#### Before the first import with this rule

Grants from before this rule have no end. **On the first dry run, account for every one of them by its row id.** Read them straight from CourseBuilder:

```sql
SELECT id FROM egghead_Entitlement
WHERE sourceType = 'rails_managed_subscription' AND deletedAt IS NULL AND expiresAt IS NULL
ORDER BY id;
```

Compare that list with `backingGrants.openManagedRows.rows` in the receipt. Both must have the same ids. Each row has one outcome:

| Outcome                                                                                 | Meaning                                                                                                               |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `gets_an_end`                                                                           | On the `managedEnds` list.                                                                                            |
| `kept`                                                                                  | On the `heldManagedSubscriptions` list, or held with its person for another reason.                                   |
| `date_too_late`                                                                         | On the `endlessManagedGrants` list. The gate refuses it.                                                              |
| `removed_deleted_in_rails`, `removed_not_pro_in_rails`, `removed_not_on_an_active_team` | Closed, and why. Look each person up in Rails.                                                                        |
| `unexplained`                                                                           | The row's id isn't the one the import works out for that team and person, or nothing above fits. The gate refuses it. |

**If an id is missing on either side, or a row is `unexplained`, stop.** Don't apply, and find out why first.

Change classes, applied in this order so a crash never removes access before granting it:

| Class                 | When                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| `user_create`         | Rails user with no CourseBuilder match.                                                                 |
| `user_email_update`   | Matched by legacy id, but the Rails email changed. Guarded on the old email; a raced write fails.       |
| `user_link`           | Email match to a CourseBuilder user without a legacy id. Re-read after write; a raced link fails.       |
| `organization_create` | Subscription account with no CourseBuilder organization.                                                |
| `membership_create`   | Member with no membership row.                                                                          |
| `membership_update`   | Membership role, user or seat flags differ (including losing `account_member` while staying a member).  |
| `entitlement_grant`   | Expected row missing, or soft-deleted (`restored`, which also clears the delta's revoke marker).        |
| `entitlement_extend`  | The only change is a later `expiresAt` or `currentPeriodEnd`.                                           |
| `entitlement_update`  | Any other difference (status, quantity, owner, earlier expiry). Extra stored metadata is kept.          |
| `membership_revoke`   | A Rails-sourced membership with no Rails member row still grants a seat; clears `hasAccountMemberRole`. |
| `entitlement_revoke`  | A live row with a delta-owned source type that Rails no longer grants; soft-deletes it.                 |
| `entitlement_expire`  | The same, for a row whose `expiresAt` had passed by export time. It does not count toward the alarm.    |

Owned source types: `rails_user_role`, `rails_account_subscription`, `rails_sellable_purchase`, `rails_legacy_basic_role`, `rails_gift`, `rails_managed_subscription`, `rails_legacy_subscription`, `rails_bare_pro_active`. CourseBuilder's own rows (`stripe_subscription` and anything else) and the legacy-pro quarantine rows (`rails_legacy_pro_role`) are never touched: the store never selects them for an op.

A seat flag is never cleared on an organization that also holds a live grant the delta does not own, such as a CourseBuilder Stripe team subscription, unless a person rules `--held-seat-flag <id>=clear`. The receipt lists these holds (`heldSeatFlags`, with any ruling) and counts them (`membershipFlagHeldForNativeOrganization`).

A team CourseBuilder adopted (team-seats S5, ADR-0001 open item 9) belongs to CourseBuilder until a handback. The snapshot reads every `egghead_Subscription` row whose `fields.handover.state` is `adopted`. It also reads every row whose `fields` is stored as a JSON string, whatever the text, and parses it: a string that is not a JSON object, or holds a bad marker, refuses the read (`HandoverMarkerError`); the plan then makes no op in that team's organization or for its Rails subscription: no re-grant of the imported grants adoption closed, no member-flag reset, no membership create, update or revoke, and no seat-flag hold to rule on. The shadow compare ignores Rails' seats on that team too, so a member removed in CourseBuilder is not an under-grant. A grant counts as the team's when either the row the plan writes or the row it would overwrite sits in that organization or carries that Rails subscription as its source, so nothing moves into or out of an adopted team. If the adopted organization itself is missing, its create is withheld too. The receipt counts every withheld op under `handedOver` (`teams`, `entitlementOps`, `membershipOps`, `organizationOps`). A `released` marker hands the team back and the next run plans for it again. A marker that does not parse, or that names another organization than its row in any state (released included), refuses the snapshot read (`HandoverMarkerError`). At apply time, before any write, each batch locks in the order adoption does: first every Rails source it touches (share locks through `GrantSubscriptionMap`, the merchant subscription and the subscription row), then the rows it overwrites (`FOR UPDATE`, in id order), then every organization's subscription rows, for both the written and the overwritten rows. An adoption that committed after the plan fails the whole batch and writes nothing (`HandedOverConflictError`). An adoption still in flight either finishes first and is seen, or waits for the batch and then reads what it wrote. A row the batch overwrites whose Rails source changed after the plan fails the batch the same way. A row whose organization changed is checked against the organization it now sits in, and fails the batch only if that team is adopted. A deadlock is still possible, for example a batch that only creates memberships on a team, whose inserts can wait on an adoption's gap locks while the batch holds that organization's share lock. MySQL then rolls one side back: an adoption retries on its own, and the import exits 75 with nothing written in that batch, so rerun with `--resume`.

Revokes trip an alarm when access removals and moves exceed the larger of 50 or 1% of live owned rows plus granting Rails seat flags. Rows and flags on adopted teams are left out of that base, so an adoption can only lower the threshold (more alarms, never fewer). They are `entitlement_revoke`, `membership_revoke`, a `membership_update` that clears the seat flag, an `entitlement_update` that changes the row's user, type or organization or moves its end date earlier, and an `entitlement_expire` on a subscription row. `largeRevoke` counts each kind. A managed grant's first or earlier end doesn't count: it has its own approval (`managedEnds`). Other expiries do not count. The gate then fails, and `--apply` refuses until `--allow-large-revoke`.

Writes that find the row changed since the plan fail the whole batch and write nothing: a `user_create` whose email another user took (`UserCreateCollisionError`), and a `user_link` or `user_email_update` that the re-read shows did not land (`UserWriteConflictError`), and any op in a team adopted since the plan, or on a row whose Rails source changed since the plan, or whose organization is now an adopted team (`HandedOverConflictError`). Dry-run into a new `--out` folder and apply that plan (see "When an apply or resume is refused or fails").

## Receipt (`receipt.json`)

It holds no emails or names. It contains:

- the export sha256 and manifest, and the analysis clock;
- snapshot counts;
- counts per class and per reason, the plan sha256, and identity outcomes;
- the target as runtime, database name and a sha256 of the host;
- the gate inputs (`gateInputs`), as `plan.json` records them;
- identity conflicts, identity-op counts and collisions, and the Rails pro-holder cross-check (every held bare `pro` id with the list's sha256 and a spread sample, the granted bare-active ids, sign-in buckets, and up to 20 ids the other way);
- `staleLegacyReconciliation`: every user with a pro-eligible stale legacy subscription in exactly one bucket (`held`, `grantedInWindow`, `orphan`, `grantedAnotherWay` split by reason, `other`, which should be 0), and `grantedAnotherWayWithoutAllAccess`, which must be 0;
- granted rows per gated source type, backing without `pro`, growth against `--previous-receipt`, held legacy subscriptions (with its sha256), orphans (with their sha256) and the rows revoked for them, `revokesOnHeldUsers` (`ops` and `missingTargets` must read 0), `heldOrganizationReach`, held seat flags with rulings, accepted over-grants by `keep` and by hold, `handedOver` (adopted teams and the ops withheld for them), and `afterIdentityPass` on an identity pass;
- `writerPlans`: every grant left differently from what Rails says, the exhausted plans and the ones nothing here knows, the rows and seats left to the writer (with their sha256), grants of mapped plans this import closes, people Rails calls paid who would have no access, and the rulings;
- policy counts: bulk, country-restricted, members without the role, purchases without a sellable, held revokes and held seat flags;
- 20 sample ops spread across classes;
- the shadow compare before and after the simulated apply, with under- and over-grant samples;
- whether a second pass would still change anything;
- the revoke alarm (each removal and move kind counted separately) and the gate.

Apply and resume receipts add the cursor, the batch size, per-batch wall times and a post-apply verification from a fresh read.

**Every production run comes from current main** (team seats S5, ruling 5). A pre-R5 checkout has no `handedOver` skip: one apply after an adoption reopens the adopted team's closed Rails grants and resets its member flags. The handover runner refuses to move a customer unless its `--access-delta-receipt` is a production receipt that carries `handedOver`, was generated after PR 186 merged, and is at most 7 days old (`scripts/team-handover-preconditions.ts`). Retire `--out` folders from before R5: `--apply` already refuses a plan whose export or gate inputs differ, so the residual risk is an old CLI, which that receipt check makes visible.

## Tests

```sh
pnpm access:delta:test          # pure suite; the MySQL suite skips
ACCESS_DELTA_MYSQL_URL=mysql://…@127.0.0.1:PORT/<name>_test pnpm access:delta:test
# The export SQL through real psql, on a throwaway Postgres:
ACCESS_EXPORT_TEST_PG_URL=postgresql://…@127.0.0.1:PORT/<name>_test pnpm access:delta:pg-test
```

The MySQL suite drops and recreates four `egghead_` tables in a disposable loopback database whose name ends in `_test`. `scripts/access-delta-fixture-proof.ts` also runs it against the exact in-process leased fixture user, bound by `ACCESS_DELTA_MYSQL_FIXTURE_USER_SHA256`, after the round trip on the fixture's existing live-schema tables. No live/beta credential is accepted by that runner. It reads with a page size of 3 and a chunk size of 2, so keyset paging and chunked lookups really run. It also drives the CLI as a child process. `pnpm check` runs only the pure suite; the MySQL suite needs a fixture database, so CI does not run it.

All fixture data is synthetic (`scripts/access-delta.fixtures.ts`): emails are `@example.test` and ids are invented.

The pure suite covers:

- renewed (extended) user, cancelled user and new paying user;
- a team with an owner without a seat, a kept seat, a new seat and a removed seat;
- lifetime role, lifetime (no-expiry) purchase, basic legacy role;
- trialing subscription with a role-only member, two subscriptions on one account;
- lapsed `past_due` user who loses subscription access;
- beta signup linked by email, collation-paired emails;
- bulk buyer, purchase without a sellable, expired purchase classed as `entitlement_expire`;
- CourseBuilder-native and quarantine rows left alone, seat flags held for native organizations;
- identity conflict, held revoke and held seat flag;
- collation twins (`ß`/`ss`), email drift and a held email update;
- the pro-holder cross-check both ways;
- seat-flag clears in the revoke alarm;
- host binding and export age;
- backed `pro` from a gift, a managed subscription and a legacy subscription, an expired gift, bare `pro` accepted by its exact id set, and backing growth;
- backing for a user without `pro` (counted, not granted) and for a `basic` user (granted);
- first-run acceptance by exact count, and `--previous-receipt` replacing it;
- a stale and an undated legacy subscription held by sha, a wider window granting it, and an earlier run's row kept with its over-grant excused;
- the stale legacy reconciliation with a user in every bucket;
- a stale-only holder inside the sign-in window granted `rails_bare_pro_active`, one list per person, stale and bare sign-in buckets kept apart, and an earlier bare-active row kept outside the window;
- bare `pro` granted inside the sign-in window, held outside it, dormant holders never touched, sign-in buckets, and an earlier row kept while `pro` stays and revoked when it goes;
- `basic` holders and membership purchasers off the bare list;
- quarantine rows untouched for bare, backed and stale holders;
- an orphan Rails user revoked (rows and seat) and counted;
- one grant per plan (`scripts/access-delta-one-grant.test.ts`): each rule above, a second run, a renewal, past due and then given up, and the two approvals kept apart;
- managed teams (`scripts/access-delta-managed-end.test.ts`): the paid-to day in UTC, the grace and a late renewal, a team that cancels, a team that stops paying and one that pays again, a member with a plan or a course of their own, two teams, no date, no row, first, earlier and later ends, and the approval, also after a stop at any change;
- an undo in batches (`scripts/access-delta-undo.test.ts`, in a database of its own beside the given one): made-up imports stopped after every batch with everybody's access read each time, sign-ins, the block list, a team handed over, rows that change in between, a whole import undone and imported again, and the exit codes;
- the grant writer's date (`scripts/access-delta-writer-plans.test.ts`): each row of the table above, a removed seat, the exhausted list, both rulings, the alarm's earlier dates, and the saved plan;
- held means nothing revoked: a dormant bare holder keeps a June seat, its row and the organization row; a held member's seat-flag clear is held; a held stale-only holder's rows are kept with no user create; a held user's unlabelled row is found through the linked user; and the receipt join catches a plan that revokes them;
- `rails_bare_pro_active` metadata without a sign-in date, and through MySQL: applied, re-read, a fresh plan of 0 ops, and the runtime granting it;
- round 8: orphans gated by sha, held-organization reach counted and gated by sha, an id both held and orphaned refused, the join failing on a missing target and catching moves and earlier expiries, a held seat flag keeping its flag while other changes apply, an empty database user refused, and `--resume` refusing another database user;
- `--previous-receipt` format, strictly-earlier export, target and gate checks, `--now` refused with `--apply`, and a plan reviewed as another database user refused;
- `keep` scoped to the kept seat;
- the shadow list complete beyond any sample size, and the summary invariant;
- gate inputs compared field by field;
- the identity-op cap and every collision kind;
- type and organization changes counted as moves;
- a gift past 2038;
- an X to Y email move plus a new signup on X, cleared by an identity pass;
- seat-flag rulings `clear`, `keep` and a stale ruling;
- access moves, seat clears by update and subscription expiries in the alarm;
- update and revoke dedupe, restored row, revoke alarm;
- apply preconditions, export clock;
- truncated and inconsistent exports.

The MySQL suite covers:

- dry run without writes;
- apply with every runtime verdict checked by the app's own `evaluateContentAccessForUser`;
- idempotent re-runs;
- resume after a stop and after a crash between commit and cursor save;
- paging and chunking;
- restore clearing the revoke marker;
- an unresolved member keeping their seat;
- a signup collision failing loudly and then linking;
- `ß`/`ss` pairing with CourseBuilder users and between Rails users;
- an email update through SQL, and a raced address failing the batch;
- a raced `user_link` failing the batch;
- the CLI refusing `--apply` without the plan sha, on a stale export, on a failing gate and on a large revoke, refusing an `--allow-large-revoke` added only at apply, then applying once the dry run has it;
- a dry run leaving all four tables' `CHECKSUM TABLE` unchanged;
- the identity pass then the full pass through SQL;
- the runtime denying an expired `rails_gift` row and granting a live one;
- a covered legacy grant closed through the CLI on its own approval, access ending with the account grant, and a rollback that restores every column;
- a managed team that cancels, through the CLI on its own approval: access ends, a rollback restores every column, and a payment brings access back until the new date;
- an export that is a renewal behind, through the CLI: renewed plans keep the writer's date, an open retry keeps its cap, a given-up plan stays ended, a plan missing from the export stays, and a second run writes nothing;
- managed ends for chosen people (`--only-users`) through the CLI, stopped twice: each resume has the reviewed list, hash and clock, and nobody else changes;
- a quarantine row byte-identical through a backed apply and a bare apply;
- the CLI refusing an apply whose gate inputs differ from the dry run's (an added flag, a missing acceptance), binding `--previous-receipt` by sha, writing a default `--out` under `$XDG_STATE_HOME` with mode 0700, refusing writes without `--out`, and rejecting malformed `--held-seat-flag` and `--accept-first-backing`;
- the CLI refusing an `--out` inside the repo, tightening an existing folder to 0700, refusing `--resume` without the sha, on an export that aged, and on a drifted database, a refused apply recovered through a new `--out`, and the identity pass end to end.
