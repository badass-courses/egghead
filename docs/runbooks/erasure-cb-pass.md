# CourseBuilder erasure pass

**Review candidate only. No production reads or writes have run in this packet.** The desk routes the next review before Lockjaw runs the live dry run. Switchboard approves the particular delete set and receipt SHA before any apply. Only version-10 operator receipts from this revision are accepted. Earlier version-1/2/3/4/5/6/7/8/9 receipts are not reusable; regenerate the pinned handoff rather than interpreting an old receipt.

## The writers stay on

The pass runs while the site is live. No CourseBuilder writer has to be paused for it. Each rule below is about one writer; don't read one across to another.

| Writer                                                    | During an apply                                                                                                                                                                             | Why                                                                                                                                                                                                                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Subscription writer** (individual and team memberships) | **Never pause it.**                                                                                                                                                                         | Off, it answers Stripe "received" and drops the event, so nothing is sent again. See `apps/web/src/subscriptions/membership-webhook.ts:160-168`, `apps/web/src/inngest/subscription-billing.ts:345-349` and `apps/web/src/inngest/stripe-subscription.ts:188-190`. |
| **Grant writer** (Rails-owned access)                     | Leave it on. It may be paused, and then `--grant-writer-paused` says so.                                                                                                                    | Off, it answers 503 and Stripe sends the event again later, so a short pause loses nothing. The pass gains nothing from it either.                                                                                                                                 |
| **Progress writer**                                       | Leave it on.                                                                                                                                                                                | A lesson saved mid-run holds that person.                                                                                                                                                                                                                          |
| **Block list writer** (`egghead_ErasureSuppression`)      | A new block added mid-run is left for the next run. Don't add one between the dry run and the apply: the apply then refuses with `RAILS_CANDIDATE_SET_MISMATCH` before it deletes anything. | The reviewed list is fixed by the receipt. Lifting a block mid-run holds that person. That isn't only done by hand: a blocked person who signs in lifts their own (`apps/web/src/db/erasure-self-service.ts:61`). See "If someone signs in during the run".        |
| **Schema changes**                                        | Not during a run.                                                                                                                                                                           | The schema is pinned. A change refuses the run, or stops it at `FINAL_SCHEMA_DRIFT`.                                                                                                                                                                               |

What protects a person whose rows change while the pass works on them:

1. The pass locks every row it has read and checks each one is unchanged. A change so far holds the person, for example as `PER_USER_DELETE_DRIFT` or `LOCKED_PRIMARY_KEY_DRIFT`.
2. MySQL still lets a **new** row in, and the pass's own connection can't see it. So just before COMMIT, a second connection reads the person again through the same discovery code. It is read-only, holds no transaction, sees only committed rows and takes no locks. Any difference rolls the person back and holds them as `ROWS_CHANGED_BEFORE_COMMIT`. The journal's `rows_changed_before_commit` names the tables.
3. The second connection shares the transaction's 18 seconds. If it runs out or fails, that person is held (`COMMIT_CHECK_TIMEOUT`, `COMMIT_CHECK_FAILED`, `COMMIT_CHECK_UNAVAILABLE`). If its session isn't autocommit with committed reads, the run stops with `COMMIT_CHECK_SESSION_UNSAFE` before it deletes anyone.
4. The second connection reads one table after another. A row added to a table after its second read, but before COMMIT, isn't seen there. Nor is a copy of the address in a column only the full scan reads. The final scan reads the whole database again and is the only cover for both. Either stops the run with `FINAL_SUPPRESSION_REDISCOVERY_FAILED`, once it has also compared the held people.
5. The final scan reads one table after another too, with the writers still on. A row can land in a table it has already passed. That is what the later scan below is for.

**Nobody is done until a later scan says so.** Every apply saves a readback plan, also when it stopped. Its name and SHA are in the last event of the journal, `clean_readback`, `readback_pending` or `apply_stopped`. Wait at least 15 minutes after the run, so that no request from before the delete is still under way. Then run ["Readback-only continuation"](#readback-only-continuation-never-deletion-replay) with that plan. It only reads.

**Read one event in its journal, `people_done`.** A person is done when their `subject` is under `done`, and only then. Match by `subject`, the same one as in the dry receipt, not by the address prefix. The exit code doesn't matter for this. Everyone else is under `notDone`, with the reasons under `why`:

- `too_soon`: 15 minutes hadn't passed yet. Run it again later.
- `not_read`, `scan_incomplete`: something couldn't be read. Run it again.
- `rows_left`: something is left that a new sign-in doesn't explain. See `remaining` in the `rediscovery` event. Stop and page Piston.
- `refusal_left`: a refusal of marketing mail that can be from before the delete is still on the list. It names them only by a mail number or by the list's own hash of the address. See `left` in the `refusals_after_delete` event. Delete nothing by hand, and page Piston: **it can also be a new one.** Only a click on our own unsubscribe page or on a link in an old mail, more than 15 minutes after the delete, is known to be new. With `deleteTimeKnown` false, not even that one is. An entry with `known` false can be **somebody else's**: the deletion didn't know its number, another refusal led to it. Find out whose it is before anything happens to it. An entry with `known` true can also stand in another member's refusal. Look for a `user` row with the same `eventKey` first. If the number is that member's now, don't remove the row. Link it to them with `marketing:link` **only if they have an open refusal of their own with this number.** The command saves a refusal, and a member who has none, or who has said yes again since, would get no more marketing mail. Otherwise ask Piston, who settles it in writing. **Before any row is removed or linked, settle every row of that scan,** see `refusal_disputed` below. Then run the scan again: that one has to say done. The run ends with `MARKETING_REFUSAL_LEFT_AFTER_DELETE`, unless something else stops it first.
  - `links` in the same event lists rows in `egghead_MarketingDeliveryLink`, which lead from an old mail to a contact number. Each has its `row`, see `refusal_disputed`, and `whose`: `theirs` went to the blocked address or has a number that the deletion knew, `unsure` can be somebody else's. A row can have come from an export loaded after the delete, or have been there all along: the pass leaves a number that it didn't know or that was another member's. **Delete nothing by hand, also under `theirs`.** Page Piston, who finds out whose number it is and whether an export was loaded.
- `refusal_disputed`: there are rows that name them, or that stand beside such a row, but nobody can say whose they are. It's no fault: the pass leaves these rows alone, so the run goes on, and the exit code is the same as without them. It can also come up right after an apply. **The person isn't done until Yolk has found out whose every row is.** `disputed` in the same event lists them, with everything that only they lead to. `claimedBy` says who else has the number:
  - `member`: a line on the list names another member. It can be a real one of theirs, or one that an import has written with this person's number. If that member once had the same address, it can be all of their own refusals.
  - `account`: another account has the contact number. Often it's a former address: an old mail went to it while that member had it. Check that the number is theirs. Then the row is, too.
  - `null`: nobody else.
  - **`row` finds exactly this row again.** Never go by kind, source and time alone: an import gives many lines the same time. `row` is the start of a SHA-256. With the reader, in `egghead_MarketingOptOut`: `WHERE LEFT(SHA2(id, 256), 16) = '<row>'`. For a `saved-choice` it's `refusalId` in `egghead_MarketingSavedChoice`, for a `shortcut` `deliveryHash` in `egghead_MarketingDeliveryLink`. If that finds no row or more than one, stop and ask Piston. The entries under `left` and `later` have it too.
  - **Settle it in writing.** For each row, Yolk sends Piston one encrypted line: `row`, kind, source, time, whose it is and why. Piston confirms exactly these rows. A new one in a later scan starts again.
  - **The person counts as done only if every row is somebody else's or a new no,** also if a later scan goes on listing the same rows. A report from Customer.io can be a new no too, from after the delete.
  - **Settle every row of a scan, under `left`, `links` and `disputed`, before any of them is removed or linked.** Removing or linking one can hide the others, and the next scan then says done. A row that was listed once stays open until Piston has confirmed whose it is, also if a later scan doesn't list it any more. The plan isn't destroyed before that without Piston's word.
  - **If a row is the deleted person's and from before the delete, they aren't done.** Delete nothing by hand. Piston decides how it's removed. Then scan again while the plan is still there.
  - **Don't use `marketing:link` just to make the scan say done.** It saves a refusal for that member, and they get no more marketing mail. Use it only if they have an open refusal of their own with this number. If Yolk isn't sure of that, ask Piston.
  - **Settle it before the plan's `destroyAfter`.** Without the plan and the private number file nobody can look again. [What has to be true before they go](#readback-only-continuation-never-deletion-replay). The backup goes by its date in any case.
- `not_deleted`: nothing was committed for them. They need a new dry run. With `too_soon` next to it, their COMMIT got no answer and could still arrive. Run the scan again later.

**`later` in the `refusals_after_delete` event is not a fault.** The unsubscribe link in an old mail goes on working. Somebody who uses it more than 15 minutes after the delete says no again. That refusal stays, and the person still counts as done.

**With `addressSearched` false in that event, nobody looked for the list's own hash of their address.** No deleted row had the blocked address, so the plan doesn't have it. The person can still be under `done`. `addressNotSearched` in `people_done` counts them, so look at it too: with anything but 0, Yolk has to look on the list for a refusal of that address before the person counts as done.

**A refusal from before the delete can still be saved a week later.** Customer.io can send a report again for seven days if it failed here, and our delivery to Customer.io retries for seven days too. So if either was on **at any time** since the apply, or goes on within the next seven days:

1. **Scan a second time,** seven days and a few hours after the apply. Earlier doesn't count. It has to say done for everybody, or Piston has settled the rest.
2. Keep the readback plan and [the private file with their mail numbers](#link-both-mail-numbers-before-the-dry-run) until then, also if that is a few hours past the apply's `destroyAfter`. The backup still goes by that date.
3. Run the queries for their numbers again on the same day. The scan can't know a number that was never linked.
4. `READBACK_SOURCE_OR_SCHEMA_CHANGED` means that a table has changed since the apply, so **the second scan didn't happen**. Run the queries, keep the plan and page Piston.

**An import can bring them back.** An export from Customer.io, Kit or Rails can still have a deleted person's line. The import leaves out a blocked address, but it writes their mail numbers. So take the lines of everybody who was deleted out of every file before it is [loaded or compared](../../apps/web/src/marketing/README.md#private-files-and-commands). If an import ran without that, scan again while the plan is still there, and page Piston. After every `marketing:old-mail --apply`, scan again too, as long as the plan is there: it leaves out the blocked address, but not their number in a mail to an older one.

**Once the plan and the private number file are gone, never load or compare an export that was made before the latest deletion.** Nobody could find their lines in it any more, and no scan could find what it brought back. So load or throw away every older export first. After that, make a new one.

**May the next run start?** Look at the last event first. It has to be `clean_readback`. After `people_done` the scan still compares the people who were held, and it can stop there, for example with `HELD_DATA_READBACK_DRIFT`. Without `clean_readback` the next run doesn't start: stop and page Piston. That goes for a new sign-in too. With it, `notDoneWhy` in `people_done` decides. It counts the people for each reason. Somebody with two reasons counts under both:

- `{}`: yes. Everybody is done if `addressNotSearched` is 0 too.
- **Only `refusal_disputed`: yes.** Everything of these people that the pass may delete is gone. What remains is Yolk's look at whose the rows are. They aren't done until then, and their plan and numbers stay.
- `too_soon`: wait until 15 minutes after the run and scan again. Then decide.
- Anything else, also beside `refusal_disputed`: **no.** Stop and do what the reason above says.

If there is no `people_done` event, nobody is shown to be done. If the run stopped and there is no saved plan (`readback_plan_failed` on the terminal), stop and page Piston.

A held person keeps everything. The pass carries on with the next one and ends with exit 2, which means not everyone was done. Held people need a new dry run and approval.

**Read the journal as well as the exit code.** If someone the receipt already held (a paying person, for example) has a plan renew during the run, that is journaled as `held_data_changed`. It doesn't change the exit code, because that person was never going to be erased by this run.

**If someone signs in during the run:**

- Before their turn, any trace of it (the request, the link or the lifted block) holds them.
- During their turn, the sign-in form waits a few seconds for the pass. They then get the usual "check your email" page and a link. The link signs them in to a new, empty account, because the old one is gone.
- That puts their address back in the database, so the final scan stops the run with `FINAL_SUPPRESSION_REDISCOVERY_FAILED`, and so does every later scan. Everyone was handled, and the held people were compared before it stopped. The journal's `rediscovery` event says what was found, per address prefix and table, under `remaining`.
- The later scan decides whether a new sign-in explains all of it. That takes three things: every row is in `egghead_VerificationToken` (the link, which stays after the click), `egghead_User`, `egghead_Session`, `egghead_Account` or `egghead_ResourceProgress`; none names the deleted account or its membership (`ofErasedAccount` is 0); and every row was made after the delete (`notAfterDelete` is 0). A session and a GitHub login have no date, so they count as new only if their account is.
- The delete is dated by the database. The rows are often dated by the web server, whose clock can be ahead. So a row only counts as made after the delete when it's dated more than a minute later. Someone who really did sign in within that minute gets `rows_left` too. This allows for a clock up to a minute ahead, not more.
- **For `rows_left`, stop and page Piston.** Don't delete anything by hand, and don't erase the new account.

The pass and a writer can deadlock. MySQL stops one of them, and either is safe: the pass holds that person, the grant writer answers 503 and is sent the event again, and the subscription worker runs its transaction again. `scripts/erasure-cb-writers.mysql.test.ts` runs the real writers against the pass to show it.

**An `incomplete-subscription-row` alert right after a pass** usually means someone was erased just before their own cancellation arrived. Their plan row stays, without a name on it, and keeps its old status. The worker skips it and raises the alert. Nothing needs doing if the row belongs to a person that run erased.

## New confirmed erasure: check and re-arm account access first

Before any erasure, run the read-only `pnpm erasure:lift-check --hashes <private-subject-hashes-file>` against that newly confirmed subject's HMACs. Do not use the full historical ledger. It reports counts only; exit 2 means an active lift and names `pnpm erasure:rearm` as the next command. Errors also refuse. **If a lift is active and the person has any account here, [a first account](./returned-payer-lift.md#a-first-account-here) included, stop and page Piston before you re-arm:** a re-arm would lock them out of it (["An old member"](#an-old-member)). Otherwise, if a lift is active, obtain that erasure's completed Axiom episode or custody erase receipt, review and pin its bytes/scope, and run explicit re-arm before erase apply. Its authority event time must be strictly after the active lift. Recheck for zero active lifts afterward. See [the re-arm custody steps](./returned-payer-lift.md#explicit-approved-re-arm).

This event clock ends account access; it does **not** replace this pass's canonical-start erasure-time authority for classification. Re-arm clears lift/self-sign-in metadata and retains audit atomically. Bootstrap/top-up remains missing-only and never clears a lift; its receipt counts lifted HMACs seen in a replay. Re-erasure yields the same HMAC, so ledger capture time cannot reveal a new request. There is no runtime open-ask feed. Unconfirmed asks and a missed explicit re-arm remain operational residuals.

The pass doesn't run the check or the re-arm for you. The rules for every deletion once a lift is active, by hand or by the person themselves, are in [the lift runbook](./returned-payer-lift.md#once-a-lift-is-active-every-later-deletion). Future CB-native erasure must use the shared re-arm operation, not an unchanged-HMAC upsert.

**Ask everybody who wants to be deleted: "did you ever use another address with us?"** A deletion covers the address it is made for. An old account under another address that was never linked to it stays, and no check here can see it. Ask it openly like that, and never name an address they didn't mention themselves.

## Groups and evidence

Identity is the shared `suppressionHmac` / `normalizeSuppressionEmail` contract, never SQL email equality. Scan scope is the exact `egghead_` prefix **plus the six explicitly named owned writer tables below**; all other unprefixed tables stay ignored and are named in the receipt. A chunked payload census matches active suppression HMACs against `User.email` and Account email-bearing fields. The checked-in Account schema has no dedicated email column; the reader handles an email column when present, email-shaped provider identities and structured fields. It does not claim to reconstruct opaque or expired provider history. A raw non-ASCII candidate email, or a difference from ASCII-only case folding, blocks deletion. Account creation is compared with the Axiom erasure time when that column exists. An Account created after erasure is a return signal; a dated Account from before erasure is not held merely for being OAuth. Missing Account creation time produces `OAUTH_ACCOUNT_CREATION_UNKNOWN` for a known erasure time, except on a [GitHub link no sign-in made](#github-links-no-sign-in-made). The checked-in Account schema lacks that column, so custody must not invent it. `User.emailVerified` after the Axiom erasure date is a return signal, even without other rows. Any dated VerificationToken evidence after erasure, including its expiry, also preserves the user. Token email identity is matched by normalized HMAC, not SQL collation. JWT sign-ins leave no row and cannot be reconstructed; this scanner cannot prove their absence.

Erasure time comes **only** from the custody-approved event file below. CB tombstone `createdAt` is load metadata, not an erasure date. Rails `updated_at` and Mailkick `created_at` are not substitutes.

The six mutually exclusive groups are:

1. **Returned:** with a known erasure date, CB creation or observed sign-in/session/progress/purchase activity after it, or a newly created Stripe subscription. [Rows only our progress import wrote](#progress-rows-only-our-import-wrote) are not activity. An undated extant session is conservatively held here, not certified as a dated return. Stripe charge dates alone never prove a return. A valid paid CB purchase linked to a new checkout session, with no old-subscription charge link, or a dated self-initiated Rails sellable purchase is return evidence, not an independent paid hold or evidence of an automatic renewal. Independent paid/live or charged-after-erasure evidence takes precedence over this group.
2. **Paid:** a live Stripe subscription (`active`, `trialing`, `past_due`, `unpaid`) takes precedence over dated return signals, including a proved self-initiated post-erasure purchase. Purchases or paid charges from the last year that are not known refunded also hold the person, unless [all of it is from before the deletion](#paid-before-the-deletion). A charge that is still pending or waiting to be captured holds the person as well, also somebody who never paid before. Stripe cancellations, endings and renewal dates never count as returns.
3. **Delete:** only clean users with no other hold. Its count is the exact proposed delete set, never blocked users.
4. **Erasure time unknown:** no traceable event authority and no qualifying clockless binding authority below. Hold with one named reason; missing dates never supply authority. Billing alerts/live counts remain visible.
5. **Charged after erasure:** at least one **paid** Stripe renewal after a known erasure event, tied by an expanded invoice's `subscription_cycle` reason to a subscription known to predate erasure, even if it was later canceled or a refund already occurred. A proved new checkout or a charge on a subscription created after erasure is return evidence, not a historical-charge fault. Any live subscription or independent paid/charged-after-erasure signal wins the group label over return evidence; a new subscription's own charges alone do not set recent-paid evidence. Missing or contradictory charge-origin evidence is `CHARGE_ORIGIN_UNRESOLVED`, not an invented renewal fault; it prevents a proposed deletion and raises an investigation alert. Charges are deduplicated by Stripe charge ID per CB user, and the public total deduplicates the same charge across users; unpaid attempts are neither counted nor alerted. Counts describe observed charges, not the amount still owed in refunds. Refund decisions belong to Switchboard; this CLI never refunds.
6. **Held: unresolved coverage:** users otherwise eligible for deletion with unresolved identity, schema, finance or payload blockers. They are not written and do not stop clean users. `blockerCounts` reports the number of affected users per code; the same person can contribute to several codes. Shared-tombstone ambiguity always moves **every** matching CB user here, regardless of their other group. Per-user keyed `subject` values distinguish them without exposing CB IDs; Stripe identities/evidence are keyed by CB user, never HMAC alone.

Other held groups keep their blocker details. Unknown identity schema can conservatively hold affected candidates when scope cannot be established. Multiple suppressed identities produce a `MULTIPLE_SUPPRESSED_IDENTITIES_FOR_USER` hold only for that CB user. A text/JSON table without a primary key refuses the entire run with `UNSCANNABLE_TABLE:<table>`; it is not redistributed as a user hold. Three-per-second CB creation/import ambiguity remains a whole-run refusal unless every subject in the cluster has the desk-reviewed exception below. Unknown identity columns on an owned `egghead_` table still block globally, even if that table is outside the policy list; other applications' prefixes are ignored, never scanned.

Receipts include aggregate date histograms, CB creation versus tombstone dates, tombstone versus verified Rails erasure dates, and hour-coarsened cluster summaries. Exact seconds are used only in memory to detect creation clusters and apply reviewed exceptions; public histograms/cluster times are rounded down to the hour. Run metadata such as `asOf` can retain exact time, never user timestamps. Tombstone load clusters are informational warnings only, as approved by the desk once event authority was explicit. They never affect grouping. Three or more **CB user creations in the same second** are an ambiguity signal, not a claim that an import caused them. Ambiguous CB creation/import dates produce `IMPORT_SHAPED_DATES_REQUIRE_REVIEW`, exit 2 and no applyable plan. Returned/paid/delete counts are left unclassified in that diagnostic receipt; the independently known unknown-time count and activity aggregates remain visible.

A reviewed creation-cluster exception is a private JSON file `{ "version": 1, "approval": "<desk review receipt>", "subjects": ["<16-hex keyed subject>"] }`. `subjects` uses the receipt's `keyed(userId, suppressionKey).slice(0,16)`, not raw IDs or email HMAC prefixes. Pass `--creation-exceptions <file> --creation-exceptions-sha <SHA256>` on dry run and apply. Every person in a refused cluster must appear; a partial list does not clear it. The receipt records the pin/count and retains the cluster counts and hour-coarsened summaries. Apply refuses a changed/missing exception pin. The exception cannot supply a missing creation date or erasure time and does not clear any identity/billing hold. Lockjaw verifies the desk's review receipt before accepting the file.

The same private file may carry a separately reviewed `entries` array for **only** `OAUTH_ACCOUNT_CREATION_UNKNOWN`. Each entry has `subject` (the receipt's `target.subject`, using the same keyed user-id prefix as above), `code: "OAUTH_ACCOUNT_CREATION_UNKNOWN"`, `reason: "direct_request"`, `requestedAt` and a nonblank `reviewer`. Keep `approval` and `subjects`; use an empty `subjects` array when there is no creation-cluster approval. `requestedAt` is the customer's own latest deletion request, not a reminder sent by us, an import time or a Rails user date. Use the exact UTC ISO timestamp when available. A date-only value means midnight UTC. ISO timestamps may contain at most three fractional-second digits; greater precision refuses rather than being truncated. Compare to the authoritative erasure time without rounding, to the millisecond: requests at or before erasure refuse, strictly later requests can qualify, and future requests refuse. Missing erasure time, unknown/unselected subjects, duplicate entries, unknown codes and other reasons refuse.

This entry clears only that subject's missing OAuth Account creation-time blocker. It does not assert that the Account is old, and does not change `emailVerified`, sessions, progress, Account activity timestamps, subscription/payment checks, identity/coverage blockers or any other return/hold signal. Nothing changes without a reviewed file. Historical Account clocks remain unknown; never backfill them from user dates, tokens, sessions or migration metadata.

The file's exact SHA and parsed entries are bound into the authenticated sealed plan; the dry receipt and apply journal record its SHA and reviewed-entry count. Reviewer/request metadata stays inside the private file and encrypted plan, never progress diagnostics. Apply must use the identical pinned file and rejects added, edited, removed or differently sealed entries. The locked per-user recheck applies the same narrow exception and still refuses any newly observed return/coverage drift. This is a desk-reviewed exception to one blocker, not authorization to apply: the existing plan, receipt, backup, source/schema and custody approvals remain required.

Unknown-time activity facts are aggregates only: observed auth/session/progress/device/purchase/subscription records or sign-in/verification markers, records showing none since import, and an unknown boundary/time count. These are observed records, not a claim to reconstruct expired or unrecorded history. An empty observed history is counted as none observed since import; it does not establish expired or unrecorded history. With records present, the script does not equate CB `createdAt` with import time or claim a missing boundary proves inactivity. The current access-delta projector deliberately preserves Rails user creation dates (`rails-access-delta.ts`), so those dates cannot establish the import boundary. A verified optional import boundary in the evidence model can support that comparison; the supplied Rails exporter does not invent one.

Every live-subscription, confirmed-renewal, unresolved-paid-charge-origin or recent-charge-with-unknown-time alert contains the target's keyed HMAC prefix. Each receipt target lists its live-subscription count. Nonterminal subscription is not proof that money was collected; investigate the `charge_after_erasure` alert and provider records as a support fault. The CLI never cancels, refunds or sends anything. Each support fault is synchronously appended and fsynced immediately to `<out>.faults.jsonl` (exclusive-create, mode 0600), deduplicated by keyed subject/kind, included in the dry receipt or apply journal, and still printed as a structured event. Exit 4 at completion means support faults were observed, even if allowed work completed. The desk relays them; the CLI has no Rat King transport. A fault-write failure stops the run rather than losing the fault.

### Progress rows only our import wrote

`pnpm progress:import` copies members' watch history from Rails into `egghead_ResourceProgress`. It could write a row after somebody's deletion, and such a row was made by us, not by them. So for a row the import added and nobody has changed since, `createdAt` and `updatedAt` don't count as activity. All of this must be true:

- `fields.source` is `rails_progress_import`;
- `fields.railsImport.at`, the time the import wrote, is exactly the row's `updatedAt`, to the millisecond;
- `fields.railsImport.action` is `insert`, and there is no `prior`. The import writes `prior` when the row was there before.

`createdAt` counts after all if it's more than a minute away from the import's own time. The database sets it while the import inserts the row, so the two are normally a fraction of a second apart.

The receipt has `ignoredImportRows` on the target: how many rows dated after the deletion were left out this way. It's part of the commitment.

**When they finished the lesson always counts.** A `completedAt` after the deletion is a return, whoever wrote the row. The import uses its own time as `completedAt` when Rails has no date at all, so such a row still holds the person.

Finishing a lesson, taking that back and reviewing a course all move `updatedAt`, so the row counts again from then on. The site can also save a lesson only if it isn't saved yet, and that leaves an imported row exactly as it is. That save isn't noticed. A session or a verified address after the deletion still is.

The rule applies only to people with a known deletion date, and only to this table. Without a date, the desk policy below decides about progress as before. If the import ever stops storing its time, or a member's write ever stops moving `updatedAt`, the rule has to go first. `scripts/erasure-cb-own-import.mysql.test.ts` runs the real import and the real writes to watch both.

### GitHub links no sign-in made

`egghead_Account` has no creation date, so a link normally can't show whether it is older than the deletion. For a GitHub link that stores nothing from a sign-in, the missing date doesn't matter: the person didn't make it. Making a link by signing in with GitHub, or by connecting it, needs GitHub's access token first and stores it with the link. Two things write a link without one, and both are ours:

- the user import, which copied each member's GitHub link from Rails;
- the links tool (`docs/runbooks/github-links.md`), which copies the links Rails has. It gives none to anyone erased, suppressed or banned.

So such a link doesn't hold the person by itself. It is deleted with the rest. All of this must be true:

- the provider is `github`, the type is `oauth`, and the link belongs to this user;
- every column a sign-in could fill is `NULL`. An empty text is not `NULL`;
- every other column is `NULL` too, also one this code doesn't know yet;
- the user has a Rails id, and the deletion was on June 9, 2026, 00:00 UTC or later (`GITHUB_LINK_RULE_FROM`).

Anything else still holds with `OAUTH_ACCOUNT_CREATION_UNKNOWN`. Everything else that shows a return stays as it is: a date after the deletion on the link itself, a session, a verified address, progress, tokens and payments. The rules below for people without a deletion date, and for a newer Rails account, still hold for any link.

**Made is not the same as used.** Signing in through a link that is already there writes nothing to the link. It stores a session, and signing out deletes that again. So a link without a token doesn't show that nobody signed in through it. Two things cover that:

- **Before the change that added this rule was deployed:** nobody could sign in with GitHub against this database from June 9, 2026, 00:00 UTC on. That was checked on December 25, 2026, against Vercel's record of settings, the code of each site and beta's test records. It wasn't tried with a real sign-in. It isn't shown for the time before, so the code leaves out earlier deletions: their links still hold. Nobody has to sort them out by hand. **GitHub sign-in must stay off everywhere until this change is deployed.** If it was on, use a checkout without this rule for deletions from before that period ended.
- **Since that change was deployed:** a GitHub sign-in in login-only mode also stores its time in the member's own `egghead_User.fields`, as `githubSignedInAt`, in the same transaction as the session. Signing out leaves it. A time after the deletion there is a return, like any other date in those fields.

**Rolling back:** turn GitHub sign-in off before any rollback of the site or of this change. If it ran without storing the time, use a checkout without this rule for deletions from before that period ended: someone could have come back without a trace.

**The old user import** (`migrate-users.ts` in migrate-egghead) must not run again once GitHub sign-in has been on. It writes `fields` back as a whole and could remove the time. It is retired and refuses the live database; an older checkout of it may not.

This rule needs both halves. If a link sign-in ever stops storing the token, or a GitHub sign-in ever stops storing its time, the rule has to go first. Tests watch both: `scripts/erasure-cb-contract.test.ts` for what the pass makes of them, `apps/web/test/auth/github-account-linking.test.ts` for the token, and `apps/web/test/auth/github-sign-in.test.ts` and `login-only-canary.mysql.ts` for the time.

### Paid before the deletion

A payment holds somebody for a year. If all of it is from before their own deletion, it no longer does. All six have to be shown. If one can't be, the person stays `paid`:

1. **The deletion has its own date,** from the log or a custody receipt.
2. **No plan is live** at Stripe, in Rails or here. At Stripe, `active`, `trialing`, `past_due` and `unpaid` are live. Here, only `canceled` and `incomplete_expired` count as ended, and a status in the row's JSON has to be one of them too.
3. **Open disputes were read, and there is none.** Every state except `won`, `lost` and `warning_closed` counts as open, also one this code doesn't know.
4. **Nothing was paid or bought since the deletion,** not even something refunded later. A payment without a date counts as after it. So does a Stripe charge from the same second.
5. **No money is on its way.** No charge is pending or waiting to be captured, no invoice is open or a draft, and no payment is still running. An attempt left behind at a checkout doesn't count: the person would have to start again.
6. **Stripe's answer is complete,** without a gap, and it shows the charge for every purchase from the last year that wasn't refunded, here and in Rails. If one is missing, we may be looking at another Stripe customer than the one who paid. A gift, or a purchase that cost nothing, has no charge of theirs, so it holds the person as before.

The rule takes away only the payment. A return or anything else that holds the person still does. It doesn't apply to people without a deletion date or to CourseBuilder-native requests. Those keep their own rules. With [a newer Rails account on the address](#a-newer-rails-account-with-the-same-address) it applies only if nobody ever used that account.

**The dispute list** is read once in the dry run, and only if somebody has such a payment and nothing else at Stripe already holds them. It is read again just before each of those people is deleted. It ends after 100 pages of 100. If it's longer, fails, or has an open dispute without an owner, it counts as unread. Then nobody is cleared by this rule, and everyone else keeps their group.

**Open and draft invoices and running payments** are read last, for each Stripe customer of whoever is about to be cleared, and for nobody else. The Stripe key needs read access to invoices and PaymentIntents for that. The order is drafts, open invoices, payments. After that the pass reads the newest charges once more, so it sees something that was paid in the meantime. If a read fails, that person stays `paid`.

**The Rails evidence** carries the Stripe charge of each Rails purchase as `chargeId`. Evidence made before that has none, so everybody with a Rails purchase from the last year stays `paid` with it.

**In the receipt,** whoever is cleared only by this rule has `clearedDespiteEarlierPayment` on their target:

- `deletedOn` and `deletionSource`: the day of the deletion and where the date comes from. Compare it with the next one: a payment shortly before the deletion can mean the date is too late. `unknown` means the evidence is from an older exporter that didn't say.
- `lastPaymentOn`: the day of their last payment.
- `kinds`: what they paid for in the last year. `plan` is a plan that ended, `bought` is something bought once and for good, and `unknown` means Stripe didn't say.

The commitment has the exact times, and the id of each earlier charge with the amount refunded. If a payment, a refund (also of a part), a dispute or an open invoice comes in after the dry run, the apply refuses with `DELETE_SET_DRIFT`, or holds that person with `PER_USER_DELETE_DRIFT` if it comes in during the run.

`olderPurchases` on a target lists purchases here or in Rails that are more than a year old and weren't refunded, with day, kind and place. Here `gift` is a gift they claimed in Rails. It is only information: it holds nobody and isn't in the commitment. It isn't complete either, because the pass doesn't ask Stripe about payments that old. Neither list says what the product was.

**Before an apply, a person checks what the pass can't.** On the day itself, at Stripe and in the private files:

1. For everybody with `clearedDespiteEarlierPayment`: `deletedOn` is the day they were really deleted, not the day of a later receipt, and `deletionSource` isn't `unknown`.
2. None of their payments has an open dispute. Look each one up by its charge id: the pass finds a dispute by customer or address, so it can miss one on a payment as a guest.
3. None of them has an invoice item that isn't on an invoice yet. A Rails job can put one on an invoice and charge it, and the pass doesn't read them.
4. Nobody with a CourseBuilder-native request has a pending charge from after that request. The pass doesn't hold them for one.
5. For everybody with `clearedDespiteEarlierPayment` and `newerRailsAccounts` above 0: the newer account in Rails still has the mark `unverified_email`, no sign-in, no access token or grant, and nothing else of its own. The sign-in count alone doesn't show it: it can stay 0 when somebody comes in through the new front end. If somebody has used it since the evidence was taken, they came back. With a kept file there is nothing to look at any more: its evidence is from after Rails stopped writing.

If one of these isn't so, that person isn't part of the apply. Do the dry run again without them ([pinned subject set](#optional-pinned-subject-set)).

### Pre-Axiom own-login binding authority (desk policy)

The desk approved a second, clockless authority for already-erased people whose real address remains in CB. It is **not** a fallback timestamp or a wider delete. An unknown-time candidate qualifies for the existing reviewed delete only when all four conditions hold:

1. CB's generated `User.legacyRailsUserId` and `fields.legacyRailsUserId` agree on one canonical positive Rails id. The bridge stores this same field, not an alternate source id. That Rails user's **own-login** opt-out row carries the suppression HMAC. Contact-only, missing or malformed binding holds as `binding_unclear`. A collision of distinct Rails ids is `AUTHORITY_SOURCE_CONFLICT`, counted separately. An opt-out pointing at a missing Rails owner remains in the sealed binding facts with unresolved identity flags; it is never discarded to make the surviving identity look unique.
2. The bound Rails login matches `^user_\d+_[0-9a-f]{8}@example\.com$`, names are clear and `can_contact` is false. Another live Rails login with the same HMAC holds as `returned`. No email address is returned in the new binding facts.
3. No CB-native life **ever**: no Session, sign-in Account or verification token; no Purchase or MerchantCharge; no native Entitlement; no progress except `fields.source = rails_progress_import`; no authored/owned content, organization ownership or live-org seat, except an organization from our Rails import that they can leave (below). Unknown progress provenance is native/unproven, not an import. The reviewed LessonProgress schema has no import source field, so those rows hold. Known Rails delta entitlement source types are imported, and so is our own `course_copy_merge`, a second row for a course somebody had bought already; unknown types hold. The desk additionally requires any UserRole/UserPermission row to hold as `cb_activity:<table>` because those tables have no import-provenance field. Comment/content authorship holds as `authored`; these reasons are counted separately for later desk review. An extant organization is conservatively live because this schema has no deleted/live flag. Reasons are `cb_activity:<table>` or `authored`.
4. No CB/Stripe active, past_due or trialing subscription (also retain unpaid conservatively), and no open Stripe dispute. `paid` holds known money in flight; missing/partial Stripe evidence, denied dispute permission, unknown dispute ownership or a read-budget failure is `stripe_unknown`, never an empty result. Disputes are read through bounded GET-only pagination, including guest charge identities, without a historical time cutoff. A present CB Subscription or MerchantSubscription needs independently validated status sources. The top-level status is mandatory; it cannot inherit a terminal JSON status when missing or null. Only `canceled` and `incomplete_expired` are terminal. JSON may omit the `status` key; that absence does not hold a row with a valid terminal top-level status. If the JSON key is present, both values must be valid, terminal and equal. Blank, null, unrecognized or numeric values, malformed non-null JSON metadata, or disagreeing terminal values hold as `stripe_unknown`. A recognized live state on either side holds as `paid`, even when the other side says terminal. Neither source masks the other. The reviewed MySQL MerchantSubscription status is an integer, so an extant row conservatively holds until a separately reviewed mapping exists; zero is not invented as cancellation.

The new authority cannot clear an existing safety hold. `recentPaid` evidence holds as `paid`, and the existing paid-charge, Rails-purchase, return and coverage classifications remain effective. The clockless deletion commitment is assigned only when those checks allow deletion and no candidate or batch blocker exists.

There is **no clock** in this predicate: Rails `updated_at`, CB `updatedAt`, import dates and creation clusters cannot make it pass. New clockless candidates are excluded from temporal creation/cluster gates; existing known-time authority keeps its original date checks. A partial Rails/billing read or candidate read-budget failure holds the entire new-authority batch, not just that subject. Apply's existing fresh evidence, locks, closure/receipt/source/schema checks and approval gates still apply. Suppression rows are never deleted or changed.

The existing sealed Rails v2 evidence adds per-HMAC binding facts: Rails id, login/contact source, scramble/names/contact flags and live-twin count, plus current single resolved Rails id and explicit unresolved-source flags. `preAxiomReadComplete` records successful completion of every read, not temporal/identity certainty; an actual read error emits no evidence. A separate Rails live-subscription count has no date requirement: nonzero holds as `paid`, missing/unreadable as `stripe_unknown`. Legacy temporal `coverage` stays unchanged. Missing billing dates cannot block this clockless route, and a fully read binding collision holds only that person; it does not become a partial-batch failure. The full nested recipient envelope must fit **150,000 bytes including its newline** before file or stdout emission; oversized evidence refuses, never truncates. The transport and inner authentication formats are unchanged. Older evidence has no binding facts and therefore cannot grant this new authority.

Axiom and custody authority still take precedence and their contracts/producers are unchanged. Unresolved custody/Axiom conflict cannot reach the clockless fallback. The desk also conservatively holds unresolved upper-bound-only custody as `custody_unresolved_upper_bound`, counted separately from genuine `AUTHORITY_SOURCE_CONFLICT`. Neither is silently upgraded into authority. If the current known-time capture has missing/ambiguous binding it holds `binding_unclear`; disagreement with CB's binding holds `AUTHORITY_SOURCE_CONFLICT`. The authority file contains no Rails user id, only a keyed hash of the one the log names. A custody record has not even that: current resolved identity is checked, never fabricated as an event's historic identity. Original authority files and source records remain unchanged. Aggregate receipts count `authoritySources` and `holdReasons`, with no new ids or addresses in those aggregates. The reviewed delete count and receipt SHA still go to Switchboard before apply.

### A sign-in in Rails soon after the deletion

Rails can note a sign-in or two from the browser someone deleted their account in. They don't count as a return when all of this holds:

- No address leads to the account any more: the account and its contacts have only its own scrambled address (`onlyOwnScrambledAddress`).
- Every sign-in was at most 24 hours after the **first** logged start, `firstDeletionStartedAt`.
- The last logged completion, `lastDeletionCompletedAt`, was at most 10 minutes after that start.
- Rails keeps the latest sign-in and the one before it. If both are after the start, both have an IP address and it's the same one (`sameSignInIp`). The export says only yes or no, never the address.
- The account did nothing in Rails after the deletion (`activityAfterDeletion` is 0). That counts lesson views and progress by `updated_at`, and access tokens, access grants and rows in `session_activations` by `created_at`.

**Where the count starts.** Rails can run a deletion again, and a client can still get a token while it runs. So if the last completion is at most 10 minutes after the first logged start, the count starts at that completion. If it's later, the person can have come back between the runs, and the count starts at the first start. A custody receipt works the same way with its `erasedAt` and `completedAt`. Without a `completedAt`, it starts at `erasedAt`.

Activity after the deletion is a return even without a new sign-in: a browser or an app can still be signed in from before. If there's an erasure date and the count is missing, the person holds with `RAILS_ACTIVITY_NOT_READ`. Only a reviewed direct request needs no count: Rails never knew that person, or has no deletion of theirs to count from. For an old member a new sign-in there still counts. No row in `session_activations` proves nothing by itself, because Rails removes it when somebody signs out.

Anything else is a return: a later sign-in, or anything dated after the erasure, such as a session, progress, a purchase or a subscription. If one of these facts is missing, the person holds. If one of the reads fails, the export stops and writes nothing. A custody receipt has no logged start, so there every later sign-in is a return.

### A newer Rails account with the same address

Someone can delete their account and sign up again with the same address. The address then no longer says who is meant, so the deleted account goes by its own Rails id. The evidence for that person covers only the deleted account, as `ownRailsUserId`, and names and dates the newer ones in `newerRailsAccounts`. The newer accounts are never touched.

The deleted person can go only when:

- the log names this account with the address, or, if the log names no address, the opt-outs name only this account. It also passes the [four conditions of the desk policy](#pre-axiom-own-login-binding-authority-desk-policy), where the log can stand in for its own opt-out. The newer accounts are the only live logins on the address. The new site was never used at all. Rows outside our Rails import's own tables hold, too.
- every row of the account on the new site has its own user id, and no other Rails account has the address.
- every newer Rails account was created after the **first** logged start, `firstDeletionStartedAt`. One that is older, can't be dated or isn't named holds as `newer_account_unclear`. So does a deletion without a logged start.

**A payment from before the deletion** still holds the person, unless every newer account was never used. The old site makes an account as soon as somebody asks for a sign-in link, also if nobody ever clicks it. Such an account doesn't show that anybody came back. It was decided on December 31, 2026 that asking for a link without ever clicking it doesn't count as coming back. The export says so for each newer account (`neverUsed`). It is only true when Rails has all of this:

- no sign-in at all: the count is 0, and no sign-in or confirmation has a time
- the mark `unverified_email`, which the request sets and only the link takes away
- nothing has changed since the account was made: `updated_at` is at most five seconds after `created_at`. They are never quite equal, because Rails writes the row again when it makes the contact and the mark
- no plan, purchase, gift or payment, also none that ended, and no team. A seat that somebody was taken off leaves no trace
- no lesson view, progress, session or token

Its contact and its role `user` come with every account, so they don't count. If one of these can't be read, or the evidence is from an older exporter, the account counts as used. The rule takes away only that payment, by [the same six conditions](#paid-before-the-deletion) as for everybody else.

`updated_at`, `current_sign_in_at` and the opt-out's own date never stand in for the start of the deletion. An open browser tab can move `updated_at` minutes past the deletion, and then a newer account would look older than it. Receipts count the newer accounts and never name them.

**An older deleted account on the same address.** Rails makes no new opt-out when a hashed one for the address already exists. So the only opt-out can belong to an account that had the address before and was deleted, too. The log then says whose address it was, and the binding has the source `log`. The older account is left out only if it's scrambled under its own id and its opt-out is hashed. If it's live, gone or anything else, the person holds. Without a newer account, too, the facts have to be those of the account the log names. If the opt-outs lead to another one, the evidence is `partial` without a resolved id, and the person holds.

**A custody receipt doesn't name an account.** If the log doesn't either, only the opt-outs say whose facts these are, and that could be an older account that had the address before. The export can't tell. Its opt-out can be years older than the deletion for an ordinary person, too, so that date proves nothing. Whoever writes the receipt has to check that the Rails account they erased is the one the opt-outs name, and that the account on the new site has the same Rails id.

### Organizations from our Rails import

The import made one organization for each Rails team account, with its marks on the organization and on every membership. Two kinds can be left:

- **Alone:** the person is the only member, no grant on the organization is open, and no subscription, purchase, charge or customer is on it. The membership goes, and the organization keeps its row with its name and `fields` cleared.
- **Someone else's:** the person is in it but doesn't own it, holds no open seat, and invited none of the others. Their role has to be `member` or `user`, `hasAccountOwnerRole` exactly `false`, and there is no row for them in `OrganizationMembershipRole`. Only their membership and their own rows go. The organization and everyone else stay as they are.

An open seat is a grant on the person's membership, whoever it names.

A membership that [`pnpm old-team:member`](old-team-member.md) made (`source` `old_team_member`) counts like one of the import's. That person may never have had an account in Rails: then neither the membership nor the account names a Rails id. If both do, it has to be the same one. A membership without one is fine when the account has one; the other way round the person is held.

An owner with other people in the organization holds as `NON_PERSONAL_ORGANIZATION`. So does any organization or membership without the import's marks. If the last check before the commit sees that someone joined, the person is held and nothing changes.

## Read pipeline and scale

No Stripe call happens inside a DB transaction. There is no production full-database row snapshot.

- **The scan's pages grow.** The unlocked scan of whole tables starts at 250 rows a page. A page that comes back in under half a second, with less than a million characters, makes the next one twice as large, up to 1,000 rows. One that takes over 1.5 seconds, or brings over 4 million characters, halves the next one. Every other read stays at 250 rows at most, and so does everything with a lock. `ContentResource` stays at 25 and `ContentResourceVersion` at 250, because one row can hold a whole lesson's text. The size follows from the page before, so 1,000 also has to be safe for rows that are suddenly much longer. Raise it only if the live `scans` show there is room. The receipt's `scans` lists the twelve slowest tables with their rows, pages and time.
- Identity/payload discovery selects primary keys plus text/JSON columns in keyset pages. It scans **all text columns on prefixed owned tables and the retained writer allowlist**, including policy tables and the explicit retained writer allowlist. Leading/trailing brackets, quotes, curly quotes, stars, pipes and backticks are stripped from extracted addresses; `%40`, `%2B`, `&#64;`, `&#x40;` and `&commat;` are decoded before matching. This same path runs during final rediscovery and before comparing mapped Invite `inviteEmail`/`acceptedEmail` for rewriting. Quoted-printable, base64 and `[at]` obfuscations are not automatically decoded; a clean readback is not arbitrary forensic decoding proof. The identity census runs first; later pages also follow exact CB/provider references, including JSON keys and references known only from the Rails handoff. Plans are built per target and merged with cross-target overlap checks, not by repeatedly processing a whole database. A matching email in an unmapped column is a blocker. Unknown identity columns on mapped tables are blockers too.
- Subsequent data reads use candidate user/member/customer/charge/purchase keys. `IN` inputs are chunked to 100 keys; result pages remain bounded. Payload hits are re-read by their **entire** composite primary key, not its first component.
- The reader retains matching keys and target row closures, not unrelated payload pages. Unrelated rows containing a target email are held for review, never assumed to be owned by that target.
- Stripe discovers customers with case-insensitive **Customer Search**, then HMAC-checks each returned email for exact normalized identity. Stripe documents `customers?email=` as case-sensitive, while Search string matching is case-insensitive ([list](https://docs.stripe.com/api/customers/list), [Search rules](https://docs.stripe.com/search)). If Search is unavailable/unsupported, stored-case and normalized list variants are attempted but `STRIPE_EMAIL_SEARCH_UNCHECKED` remains a counted per-user gap. Search can lag (normally under a minute, up to an hour in an outage) and is not read-after-write proof; custody must allow index catch-up before trusting the live read. Checkout stays open; it refuses a blocked address (`apps/web/src/subscriptions/checkout.ts:317`). Known CB/Rails customer and subscription IDs are followed independently. It lists subscriptions and charges from the earlier of the known erasure event or 365 days before the receipt, for those customers. Only charges within the recent-year window contribute to the separate recent-unrefunded hold. There is no account-wide customer scan. At the start of each dry/apply invocation, one customer-less `/charges` history scan covers all original candidates and records a scan-start time cursor. Subsequent per-user fresh reads **repeat email Customer Search** for that person, union newly found customers with known/discovered IDs, and read those customers, plus **one global `created[gte]=cursor` guest delta**, not the old history again. Inclusive cursor overlap and charge-ID deduplication prevent same-second gaps/double counting; matched deltas are retained for later candidates. The held-billing read also uses this same ledger. The initial scan reads three stretches of that time side by side, so the pass never has more than three requests for guest charges open at Stripe. Their borders are worked out once, before the first request, and each charge's date puts it in exactly one of them. The last stretch has no end, as in a single read. It can miss a payment made during the scan, because Stripe lists the newest first. The later reads find that one: they start from the time the scan began. A dry run has no later read. If one stretch fails, the others stop and the whole scan counts as unread, never as read with a part missing. If one fails in a way that has to stop the run, the run stops, whatever happened in the others. It pages all charges from the earliest relevant erasure/year boundary, matches `billing_details.email`/receipt email by normalized HMAC locally and discards unrelated identities. It is not a targeted Stripe query and may be expensive; custody must budget for it. No unrelated buyer data is persisted or printed. A paid guest row with no usable email cannot be assigned to any candidate: it contributes only to global `unattributedPaidGuestCharges`, never holds everyone. A pending one counts in `unattributedPendingGuestCharges` until a later scan reads it again and it has been paid, has failed or has an address. A later scan only reads charges made since the first one began, so an older one stays in the count, and one with an address goes on holding its person, for the whole run. A guest JSON/charge shape mismatch is a run-level `STRIPE_GUEST_SHAPE_INVALID` error, not a coverage gap. A failed/unsupported guest read or invalid pagination still makes coverage unavailable for every affected candidate and produces counted `GUEST_CHARGES_UNCHECKED` gaps instead of silent zero. Paid charges with unresolved origin are separately held for investigation. Failed guest attempts alone do not cause a charge alert/hold; a pending one with a matching address holds that person as `paid`. HTTP is GET-only, rejects redirects and pins `2024-06-20`.
- HTTP 429 gets bounded exponential backoff with `Retry-After`; exhaustion remains a named failure, not an empty billing result.
- Partial/missing Rails identity coverage or an unsupported transitional subscription state yields incomplete Stripe evidence. The production planner can actually reach `Stripe evidence missing`; it is not a pre-filled zero.
- A specific stored `cus_`/`sub_` read returning 400 or 404 (deleted, test-mode or foreign-account ID) records `STRIPE_ID_UNRESOLVED` for **that user**. A null financial identifier does the same; a missing User row is held as `USER_ROW_MISSING`, not a run-level date/parse failure. Other clean users can proceed. Authentication failures (401/403), exhausted rate limits and 5xx are **run-level failures**, including guest/Search and final held-billing reads; they never become empty billing or clean certification. A timeout inside one user's Search/subscription/charge reads records `STRIPE_READ_TIMEOUT` for that user. If a fresh apply read times out, that user becomes a retry hold while other users continue. Retry and deferred users join final held billing checks.
- A row scheduled for deletion with null `userId` and only payload/reference evidence records `OWNERSHIP_UNPROVEN`, never a delete. This does not forbid explicitly reviewed **anonymization** of Invite rows with null `userId` and a proven matching email/inviter.
- Dry receipts measure payload scan, per-target read times/row counts and planning time, record remaining attestation validity, and flag scans over 15 minutes as `DISCOVERY_MAY_EXCEED_ATTESTATION_WINDOW`. One-hour custody windows can be exhausted by full scans or repeated composite-key pages; the script does not renew them. Native timings are not PlanetScale/Vitess query-plan or throughput proof. Receipts also record initial Stripe/guest scan timing, discovery timing, guest cursor, globally unattributed paid charges, `projectedApplyMs` and remaining custody validity. The dry projection uses a fresh writer window, default one hour or a smaller explicit `--writer-window-ms`, not the reader attestation's already-consumed time. It counts the observed discovery cost once for apply's future discovery, then a 10-second count-preflight allowance plus the full 19.5-second transaction budget per proposed delete, twice measured per-person Stripe read cost and twice measured guest-page latency per delta. Apply's remaining projection excludes its already-finished discovery and checks the actual remaining writer/backup validity. `APPLY_WINDOW_PROJECTION_EXCEEDED` refuses before any mutation if the relevant projection exceeds that window. `--max-delete-users <positive-count>` seals a deterministic limited batch, ordered by keyed identity then ID; other deletable candidates become `BATCH_DEFERRED` holds. Apply pins the batch size and window. Later batches need fresh discovery/evidence and their own approved sealed receipt; there is no automatic batch cursor or old-receipt replay. A dry diagnostic returns exit 2 and no sealed plan. This is an estimate, not a bound on future Stripe bursts/latency; per-user attestation checks and partial-run recount still stand.

### Heavy users: bounded per-user holds, all-delete preflight

`--max-lock-round-trips` is configurable from 1 to **53**, default 53, and is pinned in the version-10 receipt as `maxLockRoundTrips`. **This is a query cap, not a 53-row cap.** Each lock query uses only a complete primary-key `IN` predicate with at most 100 keys, including tuples for composite keys. Receipt `primaryKeyBatchSize` is 100 and `maxLockRowsUpperBound` is the theoretical cap × 100 (5300 at default), not a promise that every user can consume that many rows. Apply uses the pinned cap if the flag is omitted; a changed value refuses.

The ceiling keeps the same budget arithmetic: reserve 2 seconds, assume 100 ms per query, and take the smaller of the 10-second read/lock allowance and the 18-second three-phase lock/write/readback allowance. Exact-key deletes and absence checks also batch up to 100; retained-row anonymizations remain individual, verified updates and consume one round trip each. The write/readback batch count must also fit the cap, so cheap locks do not conceal hundreds of individual updates. These are conservative assumptions, not measured PlanetScale guarantees; custody must lower the cap if observed cost demands it.

Dry traversal reports both `timings.lockedRows` and projected `lockingRoundTrips`, plus `mutationRoundTrips`. Complete PKs already loaded/locked are de-duplicated; remaining reference-hit reads are also grouped by table and full PK rather than re-reading each hit individually. Each fetched row is compared against its lock result, and repeated conflicting observations refuse. The traversal stops when projected locking queries exceed the cap. A write/readback batch count over the same cap also holds the user. `TOO_LARGE_FOR_ONE_TRANSACTION` moves that user to held while others proceed. Counts are lower bounds when `lockCostCountComplete` is false; no claim of exact full counts after early stop. Only User/suppression anchors are retained for that oversized subject, with explicit incomplete billing coverage; it is never part of the write plan. Apply re-counts **every proposed delete** before the first transaction, including again after initial Stripe/classification, and refuses the whole apply if any fresh count exceeds the cap. A per-transaction count guard still catches growth after that preflight, and holds that person.

Relation filters may be unindexed, so their scans are **always unlocked**. They now read explicit physical-primary-key windows before applying an unindexed filter to the bounded ID set; an index fast path is used only when its complete order covers the filter and cursor. An empty filtered page advances by the physical window, not by matching rows. [The full read/index inventory and budget contract](erasure-cb-reads.md) lists every dry-path query family and fixture index. Named `DB_READ_TIMEOUT:<query-name>` holds contain no SQL or parameters. Candidate-local timeouts reconnect and let other candidates continue. Broad discovery/bootstrap timeouts after a complete identity census hold every established candidate because unread global coverage cannot prove anyone unaffected. If the census or earlier metadata cannot complete, dry mode writes a zero-delete, `readyForApply: false` non-approval diagnostic and exits 3; it is not an approval receipt or a Rails handoff. No timeout is increased and no DDL is added. Before using their results, the transaction re-reads complete primary keys in `IN` batches of at most 100 with `FOR UPDATE` and requires identical contents and cardinality. Composite keys use full tuples, not a wider prefix/userId predicate. Already checked rows are not locked again. No non-primary filter is locked, including the sentinel check: its userId predicates are read unlocked, then only any found rows are locked/rechecked by their complete primary key. A two-connection native test proves that an unrelated membership can be updated while an unindexed `userId` relation is read and its target rows locked. This does not prove Vitess query plans. It also does not stop a new matching row being inserted; the second connection's read before COMMIT finds those (see [The writers stay on](#the-writers-stay-on)). Per-user reads and exact-key locks have a 10-second budget. Mutation calls have a 15-second budget and per-action readback an 18-second budget, with remaining-budget query timeouts. The 20-second PlanetScale transaction limit still needs live observation. Before subject reads, metadata from `information_schema.STATISTICS` identifies policy lookup columns without a leading index. The dry receipt's `unindexedLookups` lists them. That is no query-plan proof. It has no row counts: MySQL works those out for every table when asked, if its saved ones are missing or out of date, and that can take longer than a read may. No DDL runs. If live reads are too slow, the desk decides on indexes separately. A per-user read budget or MySQL query timeout becomes a local `TRANSACTION_READ_BUDGET_EXCEEDED` hold in dry planning and the all-user preflight; safe users continue. Expired connections are discarded and reconnected. Apply never treats the partial closure as absence or replays that held user. A slow post-commit or held-user readback is journaled as `readback_pending`; other users continue, no `clean_readback` is emitted and cleanup is forbidden. Real-clock tests inject slow native queries, not a fake monotonic time alone. Schema changes must wait until an apply has finished; no code in this packet stops them. The writers stay on.

## Reviewed direct requests

Two kinds of people are deleted by a direct request:

- **People Rails never knew.** They signed up here.
- **Old members who have an account here.** Their request says `"oldMember":true`. **They are deleted here first, and then in Rails on the same day,** for as long as Rails runs. ["An old member"](#an-old-member) has the order. [Somebody Rails had deleted before their account came here](#deleted-in-rails-before-they-came-here) goes this way too.

**Delete somebody in Rails first only if they have no account here.**

A person who only ever had a CourseBuilder account (native signup) has no Rails erasure, so no Axiom event or custody receipt can certify one. A custody receipt's `postErase` flags describe a Rails user, and for this person they would be vacuously true. So these subjects take a separate entry, `scripts/erasure-cb-native-request.ts` (Piston, 2026-12-15). Custody, Axiom and the Rails task are unchanged. The Ruby exporter gained one additive evidence field, `railsUserCount` (Piston, r1): **native requests need Rails evidence from the updated exporter.** Older evidence has no count, so it never qualifies a native request; it still works for everything else.

Each step waits on the one before:

1. **Support verifies the person and cancels any live subscription.** A live Stripe subscription, or a CourseBuilder `Subscription` row still `active`, `trialing`, `past_due`, `unpaid`, `incomplete` or `paused` (resumable), holds the subject as `paid`. A Stripe subscription that is `paused` or `incomplete` isn't counted live, but it leaves Stripe coverage incomplete, so the subject holds with `Stripe evidence missing`; that is the shared check, unchanged for every path.
2. **The desk writes the request file.** It is strict, canonical JSON (requests sorted by HMAC, compact, one trailing newline), and `canonicalNativeRequests` produces that form:
   `{"version":2,"approval":"<desk review ref>","requests":[{"hmac":"<64-hex suppression HMAC>","requestedAt":"<when the person's own message arrived, ISO, in UTC>","reviewer":"<name>","supportReference":"<case ref>","provenBy":"<see below>"}]}`

   For an old member, `"oldMember":true` comes right after `provenBy`. Somebody who only has an account on the old site, and none here, isn't a case for the pass. As long as Rails runs, delete them there. After that, [the kept file's runbook](erasure-kept-file.md#somebody-who-only-has-the-old-account) says what to do. A file in the old format refuses with `NATIVE_REQUEST_FILE_OLD_VERSION`: write it again.

   **`provenBy` says how the person showed that the account is theirs.** A request that nobody proved isn't filed.
   - `own-address`: they wrote from the account's address, and answered when Support wrote back to it.
   - `answered-mail`: they wrote from another address, and answered a mail that Support sent to the account's address.

   - `deleted-in-rails`: nobody wrote to us. It is only for [somebody Rails had deleted before their account came here](#deleted-in-rails-before-they-came-here).

   **In the first two cases the answer from the account's address has to say that they want the account deleted.** "What is this about?" is an answer, and no yes. **A sign-in proves nothing:** the real member can sign in while somebody else asks. If the person can't answer from that address, don't file the request. Page Piston with the case.

   **Until step 4 has written the block, Support sends the person no sign-in link and doesn't ask them to sign in.** Anything dated after `requestedAt` holds them as `returned`: a sign-in, a finished lesson, and also a sign-in link that was asked for and never opened. A session that is still open doesn't. The way out is a later message of their own. If they write again from the account's address and still want it, `requestedAt` is the time that message arrived. Never change the time without one.

   **If they hold as `returned` after step 4,** for example because they signed in on the old site, the block is there already. **Ask them once. Don't wait for the answer: put everybody else into a new file without them and go on today. Without a request their row waits and is never deleted.** Withdraw the old file, take the others' requests over unchanged, and leave out whoever is deleted already. If the person then writes that they still want it, file that later message as a new request. In both cases go on with step 5 and leave out steps 3 and 4: both would refuse with `NATIVE_REQUEST_ALREADY_SUPPRESSED`. **If no such message comes, or the person wants to stay, page Piston:** they are locked out, and can't lift the block themselves.

   **Copy `requestedAt` from the `Received` header our own mail provider added, normally the top one, and convert it to UTC.** The sender can write the others. Never estimate it, and never use the time it was filed. (Only `deleted-in-rails` does, because nobody wrote to us.) A date alone must be the UTC date, which can be a day off the local one. Too late a time can erase the address's new owner.

   It holds at most 100 requests. It carries no address, name or provider id. Lockjaw pins the SHA-256 of its exact raw bytes. The file must be UTF-8 without a byte-order mark; a BOM or any invalid byte refuses with `NATIVE_REQUEST_FILE_ENCODING`, even when the pin matches.

3. **Preflight, read-only:** the pass's dry run with fresh Rails evidence plus `--native-requests <file> --native-requests-sha <sha> --native-preflight`. Each request stands in as an unlifted `cb_native_request` tombstone in memory only, so the full eligibility, Stripe, activity and money checks run exactly as they will in the real pass, and nothing is written. It refuses if any request's HMAC already has a row (`NATIVE_REQUEST_ALREADY_SUPPRESSED`), and outside a dry run (`NATIVE_PREFLIGHT_DRY_RUN_ONLY`). Its receipt carries `nativePreflight: true` and `readyForApply: false`: it is the writer's evidence, and the pass refuses to apply it (`NATIVE_PREFLIGHT_RECEIPT_NOT_APPLICABLE`).

   Don't run an [email change](member-email-change.md) for anyone in the file between this and the next step. If one happened anyway, the next step refuses, and "A request that could mean someone other than who has its address now" below says what to do.

4. **Write the suppression rows:** `pnpm erasure:native-request --requests <file> --requests-sha <sha> --preflight <receipt> --preflight-sha <sha>`, adding `--apply --confirm-database <name> --confirm-branch <branch>` to write. The command is a dry run by default. `--apply` always requires `--preflight`; a dry run checks the preflight only when `--preflight` is given, and without it only validates the request file and reports zero writes. The receipt must match its pin (`NATIVE_PREFLIGHT_PIN_REQUIRED`), be a native preflight (`NATIVE_PREFLIGHT_RECEIPT_INVALID`) for this exact request file (`NATIVE_PREFLIGHT_FILE_MISMATCH`), be at most one hour old (`NATIVE_PREFLIGHT_EXPIRED`) and have no run-level blocker (`NATIVE_PREFLIGHT_RUN_BLOCKED`). Every request must be exactly one `delete` target with no blocker. If any would hold, the command prints `native_request_would_hold` with each case's support reference, subject prefix and reason (`NO_SINGLE_TARGET`, `GROUP:<group>`, `BLOCKED:<codes>`), writes nothing, and refuses with `NATIVE_REQUEST_WOULD_HOLD`. Fix or drop those requests, then write a new file and preflight. With `--apply`, it needs `EGGHEAD_ERASURE_NATIVE_REQUEST_APPROVED=true`, `--confirm-database <name>`, `--confirm-branch <branch>` (`NATIVE_REQUEST_BRANCH_REQUIRED`) and the pass's `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`. Before it connects, it refuses:
   - any non-empty `EGGHEAD_DB_READ_ONLY` (`session`, `guard` or anything else), as `NATIVE_REQUEST_READ_ONLY`, checked first;
   - a `--confirm-database` that isn't its own `DATABASE_URL`'s database (`NATIVE_REQUEST_WRONG_DATABASE`);
   - a `--confirm-branch` that isn't the preflight's branch (`NATIVE_REQUEST_WRONG_BRANCH`). PlanetScale branch credentials share host, port and database, so the URL can't tell branches apart; the operator names the target branch independently;
   - a preflight whose `source` fingerprint (host, port, database and branch, not credentials) differs from its own `DATABASE_URL` under the confirmed branch (`NATIVE_PREFLIGHT_SOURCE_MISMATCH`). A staging or dev-branch preflight never authorizes a production write; run the preflight against the database and branch you will write.

   It adds one `egghead_ErasureSuppression` row per request, with `source = cb_native_request`, in one transaction, and reads each one back. In the same transaction it checks the recorded email changes again, and that a named account still has the address. It writes nothing if one since the preflight could mean someone else: `NATIVE_REQUEST_FORMER_ADDRESS`, `NATIVE_REQUEST_ACCOUNT_UNPROVEN`, or `NATIVE_REQUEST_ACCOUNT_MISMATCH` when a named account no longer has the address. From then on, sign-in, signup starts and fulfilment refuse the address. If the request names an account, **don't move anyone onto or off the address first asked about until the pass has finished**: that address gets no row, so nothing stops the move, and the pass would then refuse. **Any existing row for a request's HMAC, lifted or not, refuses the whole batch** (`NATIVE_REQUEST_ALREADY_SUPPRESSED`). An existing row means Rails or an earlier request already owns the subject, and a lifted row needs the shared re-arm operation above, never an upsert.

5. **If anyone says before the apply that they want to stay, take them out of the file and page Piston, even if the run doesn't hold them.** The run can't see a message. Look for one right before the apply.

   **Run the pass as usual,** adding `--native-requests <file> --native-requests-sha <sha>` to the dry run and the identical pair to apply. The SHA is recorded in the receipt (`nativeRequestSha256`, `nativeRequests`) and sealed into the plan. A changed or removed file refuses apply with `NATIVE_REQUEST_CHANGED` or `SEALED_NATIVE_REQUEST_CHANGED`. A wrong pin refuses with `NATIVE_REQUEST_PIN_REQUIRED`, and non-canonical bytes with `NATIVE_REQUEST_FILE_NONCANONICAL`.

**Without `oldMember`, only a subject Rails never knew qualifies.** The Rails evidence for its HMAC must count exactly zero Rails users (`railsUserCount: 0`) and be otherwise empty. The exporter reports `coverage: partial` whenever it doesn't find exactly one user, so for a native subject `partial` is expected and accepted only with a zero count; one user, or several with no other trace, still holds. Also required: no erasure time or authority source, no conflict, no binding, no resolved Rails id, no Rails creation, sign-in or import date, and no Rails customers, subscriptions or purchases. On the CourseBuilder side:

- its suppression row is unlifted, with `source = cb_native_request`;
- its user has no `legacyRailsUserId`;
- the index has no other old account at the address that [holds them](#a-shared-address).

There are three people whose address Rails does have, under another account. The facts are then that account's, and the subject counts as unknown to Rails: the new owner of [a released address](#a-released-address), whoever has the address of a member who is deleted already, and whoever has an address where the index has an old account, which ["A shared address"](#a-shared-address) then settles.

Anything else holds that subject with `NATIVE_REQUEST_INELIGIBLE`, and other subjects continue. A request naming no selected candidate, or dated after the run, refuses the run (`NATIVE_REQUEST_SUBJECT_NOT_DISCOVERED`, `NATIVE_REQUEST_DATE_INVALID`).

**A request that could mean someone other than who has its address now** refuses the run with `NATIVE_REQUEST_FORMER_ADDRESS`. The pass only finds people by the address they have now, and addresses are reassigned, so it won't guess. It refuses when an operator:

- moved a member off the address, and nobody has it now;
- opened the address again for somebody new, and the request names no account. See ["A released address"](#a-released-address);
- moved a member off the address after the request was made;
- moved anyone onto the address after the request was made. Whoever has it now got it then or later, so they can't be who asked.

A change at the very moment of the request counts as after it. A request made after those changes is the new owner's and carries on, unless the address was released.

It also refuses when a change to or from the address, or the one first asked about, was undone and the undo has no `moved_back` row of its own. Two undos need two. The record is incomplete, so filing again won't help: page Piston.

Find every account that used to have the address, each with its newest recorded hash and when that was set:

```sql
SELECT latest.userId, latest.newHmac, latest.createdAt
FROM egghead_MemberEmailChange latest
WHERE latest.state NOT IN ('undo_pending', 'undone')
  AND EXISTS (
    SELECT 1 FROM egghead_MemberEmailChange former
    WHERE former.userId = latest.userId
      AND former.oldHmac = '<suppression HMAC of the address in the request>'
      AND former.state NOT IN ('undo_pending', 'undone')
  )
  AND NOT EXISTS (
    SELECT 1 FROM egghead_MemberEmailChange later
    WHERE later.userId = latest.userId
      AND later.createdAt > latest.createdAt
      AND later.state NOT IN ('undo_pending', 'undone')
  )
ORDER BY latest.createdAt;
```

- **No row: stop.** No member has left this address, so there is nobody to name. Whoever has it now came after the request, or came back to it after an undo. That includes a member who asked before a move that was later undone: the request may well be theirs, but the run can't tell. Support must find out who asked, and file a fresh request with its own date if that person still wants it.
- **A row whose `newHmac` is the request's own hash, with `createdAt` at or after `requestedAt`: stop,** as for no row. That member came back to the address after the request was made.
- **More than one row: stop.** Usually two members had the same address at different times, and Support must work out who is asking before anyone files again. Never pick the newest. Two rows for one account mean two changes recorded at the same moment, so a person has to find its current address.
- **One row:** confirm with Support that the request comes from that member. Then file it again with the same `requestedAt`, `newHmac` as its `hmac`, and two fields added at the end, in this order: the account's `userId`, and `askedHmac`, the `hmac` of the original request. **Withdraw the refused file at the same time,** so nobody runs it again: move it out of the run folder and mark its case as replaced. If it holds other people's requests, put them in the new file unchanged. Before you file, check that the case has no finished erasure already.

**`requestedAt` then needs the exact time the message arrived,** to the second, like `2026-12-01T15:04:00Z`. Copy it from the `Received` header our own mail provider added, normally the top one, and **convert it to UTC**: 15:00 in Los Angeles in December is `23:00:00Z`. A date alone, exact midnight UTC or a time without seconds refuses with `NATIVE_REQUEST_TIME_REQUIRED`. If the first filing had only the date, use the time in the header. If nobody has it, or it really was midnight, the member makes a fresh request.

With a `userId`, the preflight, dry run and apply all refuse with `NATIVE_REQUEST_ACCOUNT_MISMATCH` unless that account exists and is the only one with that address now. So a recorded hash that is out of date, because the account is gone or its email changed some other way, stops here and can't reach someone else. If it refuses, go back to Support.

**A member who moved more than once since the request:** the query gives their newest recorded address, which is normally the one they have now. If the run still says `NATIVE_REQUEST_ACCOUNT_MISMATCH`, that record is out of date. Don't look for another hash to try. The member makes a fresh request from the address they have now, and it needs neither field.

**The run checks that the account had the address asked about.** The first change recorded for that account after `requestedAt` must have moved it off the `askedHmac` address, and no other member may have moved off or onto that address at or after `requestedAt`. Otherwise it refuses with `NATIVE_REQUEST_ACCOUNT_UNPROVEN`: the account got there later, had already left, or never had it, or the request may be the other member's. Another member's move before the request doesn't count. **Don't change `askedHmac` or `requestedAt` to get past that.** Go back to Support. If the member still wants it, they make a fresh request from the address they have now, and it needs neither field.

`userId` and `askedHmac` go together; one without the other refuses with `NATIVE_REQUEST_FILE_INVALID`. A request filed earlier with only `userId` must be filed again with `askedHmac`, and its new file hash used.

**This check doesn't replace Support's.** Before anyone files with a `userId`, Support confirms separately that the account belongs to the person who asked.

**The account must be older than the request.** One created after `requestedAt` holds as `returned` and is never erased for it.

**A member who came from Rails needs `oldMember`,** with or without a `userId`. Without it they hold with `NATIVE_REQUEST_INELIGIBLE`. See ["An old member"](#an-old-member) for when to use it.

**Never add the new owner's `userId` to someone else's request.** Only ever use a `userId` that the query returned, or the new owner's own for [a released address](#a-released-address). The run also refuses with `NATIVE_REQUEST_FORMER_ADDRESS` if any other member left the address, or was moved onto it, after `requestedAt`. If the new owner wants to be erased too, they make their own request, with its own date.

**A refiled request can refuse again.** If another member left the asking member's _new_ address, or was moved onto it, after the original `requestedAt`, the run refuses for good, however often it is filed. Don't run the query again on the new address. Go back to Support for a fresh request from the member, and file that with its own date.

**What the check can't see:**

- `egghead_MemberEmailChange` holds only changes made with the operator script. Earlier changes, and any made by a member, a provider or the Rails import, aren't in it. No refusal isn't proof that an address never moved, so Support still checks who is asking.

**What an erasure leaves of a former address:**

- **Private folders.** Every email change, undo and refused attempt has one, and its files hold both addresses, the account id and Stripe customer ids. After a clean readback, Lockjaw deletes **every folder for that member** at once, as ["What to keep, and when to delete it"](member-email-change.md#what-to-keep-and-when-to-delete-it) says. It has how to find them.
- The pass deletes the member's own `egghead_MemberEmailChange` rows with the rest of the account, by `userId`.
- **A change that stopped partway doesn't hold the erasure.** `stripe_pending` and `undo_pending` rows go with the others. The email change script refuses to finish them once the address is suppressed, so don't wait for it. The member's Stripe customer can still have the other address. The pass finds it by its saved id, so a live subscription on it still holds the erasure, and it never changes the customer.
- **`unfinishedEmailChanges` in the dry run's receipt counts those rows,** in total and for each person to be erased. If it isn't zero, that person's other address can stay in Stripe, and the rows that said so are deleted. Lockjaw takes the Stripe customer ids from `plan.json` and gives them to Piston privately, before deleting the private folders. The address is normally removed there too, like the rest of that person's data. Piston confirms each one before Lockjaw changes it.
- Former addresses get no suppression row. Nothing recreates an account under one by itself: the Rails import uses the address Rails has now, and a paid sign-up needs its own saved sign-up row. Someone else may own the address by then, and suppressing it would lock them out.
- Another member's row can still hold the same hash, if they had the address at a different time. That is intended: it is their record, and `egghead_ErasureSuppression` keeps the erased address's hash anyway.

**A qualifying request is the erasure time.** Its `requestedAt` becomes the subject's erasure boundary for Stripe evidence and activity checks, and its authority source is `cb-native-request`. The person's own life before the request is not treated as a return:

- their sessions, tokens and native signup rows are deleted, with the markers that limit email to their address;
- one of those markers is never activity, because anyone can start one by typing the address;
- a future expiry is not activity;
- their earlier purchases and charges stay as de-linked money rows under the policy below.

Activity or payment after the request still holds, as `returned` or `charged after erasure`. A `cb_native_request` row with no reviewed request has no erasure time, so it waits as `erasure-time-unknown` and is never deleted.

### An old member

The account says who they are, by its own Rails id. Their request is filed like any other, with `"oldMember":true`. The run then needs Rails evidence that is one whole account's, and that account's id has to be the one on the account here. Several accounts at the address, incomplete evidence or another id holds with `NATIVE_REQUEST_INELIGIBLE`. A running plan holds them as `paid`, and a sign-in on the old site after the request as `returned`.

**The order, for as long as Rails runs:**

1. **Look up first whether they ever changed their address here:** their rows in `egghead_MemberEmailChange`, by their account id. Write down in the case whether one of them is `released`. Step 2 deletes these rows, and afterwards nothing says it any more.
2. Delete them here, by all the steps of a direct request, up to a readback that ends with `clean_readback`.
3. Then delete them in Rails, on the same day, **unless step 1 found a released address.** Right before that, check that no account here has their address, or another address that Rails has for them: Rails opts all of those out, and the next load blocks them here. If one does, don't delete them in Rails either. Put whoever isn't deleted in Rails on the list below.
4. The next load of the sign-up index leaves them out by their deletion mark, whether Rails is done by then or not.

**Don't turn it around.** Once Rails has deleted them, that deletion decides: the direct request holds or is refused, and only the ordinary path is left. There, any session row here, even an expired one, holds them as `returned`.

Once the block is written, their sessions here stop working and no new link is sent to them. So finish on the same day. A load of the index can't open the block either. **But don't load it between the dry run and the apply:** the row of a member who changed their address here can change with it, and the apply then refuses with `DELETE_SET_DRIFT`. After the apply, the next load needs an export taken more than five minutes later.

**If their address was on the block list before any of this, lifted or not, don't file them and don't delete them in Rails. Page Piston.** Only somebody whom Rails has just deleted, and whose block isn't lifted, is different, see the next paragraph. The others had an account deleted before and came back, or asked never to be contacted, or have an address that Rails blocked for somebody else. A direct request refuses with `NATIVE_REQUEST_ALREADY_SUPPRESSED`.

**If Rails has deleted them already,** take the ordinary path. If that holds them as `returned` for any reason, page Piston. It can be no more than a session row here, and nobody can tell when a session was last used.

**If somebody deleted this way makes a new account on the old site,** the sign-up index leaves it out, because the block came from here. Page Piston with the case.

**A member who changed their address here is still under the old one in Rails.** Rails never hears of it. So:

- **Never delete them in Rails once the address they left is [released](member-email-change.md#when-someone-else-needs-the-old-address)**, also if nobody has it yet. Rails would block that address and lock its new owner out. File them with `oldMember`, and leave out step 3 above.
- **If Rails deleted one of them anyway,** whoever has the address now holds with `RAILS_ACCOUNT_LEFT_ADDRESS`: they didn't ask for that, and the pass never deletes them for it. But their address is on the block list now. **The way out is theirs:** they ask for a sign-in link on the login page and open it. That proves the address and [takes it off the list](erasure-suppression.md#sign-in-and-re-registration), and the pass doesn't look at them again. Marketing mail stays off. Nobody lifts it for them. The member who left holds with `NATIVE_REQUEST_INELIGIBLE`, and no run deletes them. Page Piston with both.
- **The same code comes when nothing says whose old account the member who left had:** their account here has no Rails id, or it was deleted by hand. The deleted one may have been theirs, so whoever has the address now holds, unless Rails deleted exactly the account they have here. Their way out is the same. Page Piston as well.
- **The Rails evidence has to cover every address they had.** Give the [first handoff](#first-handoff-schema-and-hashed-candidates) the request file, with `--native-requests`, `--native-requests-sha` and `--native-preflight`. Its candidates file then lists those addresses too. Once the block is written, leave out `--native-preflight`. Without these addresses the run refuses `RAILS_CANDIDATE_SET_MISMATCH`.
- A customer or plan that Rails has under the old address counts for them, and never for whoever has the address now.
- **Rails can know both addresses,** the login at one and a contact at the other. Both sets of facts are theirs then, and the ones at the login count. If they don't say the same about a deletion, a plan or a customer, they hold with `NATIVE_REQUEST_INELIGIBLE`. Page Piston with the case.
- **Rails can have somebody else under the address they have now.** Their own facts are then the ones with their own Rails id. ["A shared address"](#a-shared-address) says what becomes of the other account.

**The pass changes nothing in Rails.** Whoever isn't deleted there by hand as well stays in Rails, with their old address, until its database goes. So the desk keeps **a private list of who is still in Rails**: everybody deleted by a direct request whose deletion in Rails didn't follow, and any other account that [went with them](#a-shared-address). For each, write down the Rails id, the case reference and the day of the deletion, never the address, and give the list to Piston. It is what is still to do when the database goes.

**The list is for us, never for the person.** If they ask what we still have about them, Support answers about their own account only, never about another one on the list.

### Deleted in Rails before they came here

When Rails deletes somebody, it puts `user_<id>_<8 hex>@example.com` in place of their address. An account that was imported here after that has this address, and can still have a name and progress. **The pass doesn't find it by itself,** because it goes by the block list, and that has their old address. `pnpm erasure:kept-file --build` lists these accounts as `scrambledHere`.

**File them as an old member, with `"provenBy":"deleted-in-rails","oldMember":true`.** `hmac` is the hash of the scrambled address, exactly as for any other address. `requestedAt` is the time you write the file, as nobody asked. `supportReference` is the desk's own reference for the list. Everything after that is as for any direct request, with its preflight, block and approvals. A file holds at most 100 people.

- **The address has to be the scrambled one of their own Rails account, and the Rails evidence has to say that exactly this account has it.**
- **The whole file is refused** with `NATIVE_REQUEST_PROOF_WRONG_FOR_ADDRESS` if one address in it isn't a scrambled one, or if Rails names another account at the address than the address does. So it is the other way round, for a scrambled address with another `provenBy`: nobody can write to us from one.
- **Only that person holds,** with `NATIVE_REQUEST_INELIGIBLE`, if Rails has nobody at the address or more than one account, or if the account here isn't the one the address names. The first also happens if Rails deleted them a second time since, because the address there is another one then. Page Piston with the case.
- **The evidence has to come from Rails itself.** The [kept file](erasure-kept-file.md) has only the ids of people Rails deleted. So this has to be done before Rails goes off.
- **A plan that still runs holds them as `paid`.** Rails often never heard that one ended, so its word alone doesn't hold these people. The rule is the kept file's: Stripe answers for a plan that has an id there, and one it can't find holds. A plan that Stripe never had, such as a gift, runs until the time it was paid for, and without that time it holds. For everybody else a plan that runs in Rails holds as before.
- **A plan Stripe can't find, and a gift without a date, hold on every run.** Running it again changes nothing. Page Piston with the case.
- **If somebody signed in to such an account, it holds as `returned`.** Nobody should be able to. Page Piston.
- Rails has deleted them already, so they aren't on the private list of who is still in Rails.

### A shared address

The index can have another old account at the address of the person to be deleted. Normally that is only so if an operator moved the person to an address that already had an old account. Its row can be the only thing we know about somebody else, and once the index is sealed, no load brings it back.

**Whoever has the address asked us to delete what we have under it. So the evidence decides, and nobody is asked.** What the pass does with the other account, by the first line that fits:

| The other old account                                                                            | What happens                                                                |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| is deleted already: it has a deletion mark                                                       | Its row at this address goes                                                |
| left this address, which was [released](#a-released-address)                                     | Its row stays                                                               |
| isn't at this address in Rails any more, or was made after Rails deleted the person              | Its row stays                                                               |
| has an account here, under another address                                                       | `SHARED_ADDRESS_NEEDS_OWN_REQUEST`: the person holds                        |
| can't be told from the evidence, or somebody left this address and the record no longer says who | `SHARED_ADDRESS_UNCLEAR`: the person holds                                  |
| pays by the index, which was loaded after the evidence was taken                                 | `SHARED_ADDRESS_UNCLEAR`: the person holds                                  |
| pays: Rails has a running plan                                                                   | `SHARED_ADDRESS_STILL_PAYS`: the person holds                               |
| was made, or signed in to, after the request                                                     | `SHARED_ADDRESS_USED_SINCE`: the person holds                               |
| was deleted by Rails itself, at this address, and has no mark yet                                | All its rows go, and it gets a mark. That is Rails' deletion, finished here |
| anything else: Rails has its login at this address today                                         | All its rows go, and it gets a deletion mark of its own, as the person does |

If it goes, its Stripe customers and plans are checked together with the person's. A running plan holds the person as `paid`, and a plan that Stripe doesn't have, or an answer that didn't come, holds too: that isn't a plan that is over.

**Rails and Stripe say whether it pays, not the index.** The index can still have it as paying from before its plan ended, and sealed, it always will. **Only an index that is newer than the evidence counts:** the plan may have begun in between.

**Its opt-outs from marketing mail** are kept by address, so the ones at this address go with the person. If it had others elsewhere, we can't find them: the index has no addresses.

**Whenever there is another old account,** also if nobody holds, the dry run writes `<out>.shared-addresses.json` next to the receipt. For each it has the person's address as a hash, whether the person goes (`personGoes`), the other account's Rails id, what becomes of it (`goes`), the code if the person holds, whether it has an account here (`hasAccountHere`), and who says that it pays on the old site: Rails (`paysInRails`, `null` if the evidence can't say) and the index (`paysInIndex`).

- `goes` is `account` if all of it goes, `address` if only its row at this address does, and `nothing` if its row stays.
- **Whoever approves the plan reads this file first.** Each entry with `personGoes` and `goes: "account"` is one more account that the plan deletes. The receipt says how many entries there are, and the file's SHA-256 (`sharedAddresses`).
- `paysInRails: false` with `paysInIndex: true` usually is a plan that has ended since the index was loaded. Look it up in Rails before you approve, or page Piston once Rails is off.
- After the apply, put those accounts on [the list of who is still in Rails](#an-old-member).
- The file is private, like the candidates file, and is deleted with it.

**Never tell the person that there is another account, and never hint at it, before the deletion or after it.** It can be somebody else's. If they ask why it takes longer, or what was deleted, and Support has no approved sentence for that, ask Piston. Don't write one.

| Code                               | What to do                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `SHARED_ADDRESS_NEEDS_OWN_REQUEST` | See below                                                                                                           |
| `SHARED_ADDRESS_UNCLEAR`           | See below                                                                                                           |
| `SHARED_ADDRESS_STILL_PAYS`        | Wait until that plan is over in Rails, then take the evidence again. Page Piston if the person can't wait that long |
| `SHARED_ADDRESS_USED_SINCE`        | See below                                                                                                           |

**For `SHARED_ADDRESS_UNCLEAR`, take the Rails evidence again,** after the last load of the index and with the exporter from the newest `main`: only that one says whose login has the address (`loginAtAddress`). If it still holds, page Piston with the case.

**Newer evidence doesn't help if the record of a move is the cause:** a member left this address, their account here was then deleted by hand, and nothing says any more who they were. Rails still has their login here, so every run holds. Don't try again. It goes to Piston.

- **What settles it is a deletion mark for that member,** as the pass would have left. Then their row here is nobody's, and this person goes.
- **Somebody has to prove who that member was:** by the case of the deletion by hand, or by the plan file of [their address change](member-email-change.md#what-to-keep-and-when-to-delete-it) if it still exists. That Rails has an account at the address isn't proof.
- **Piston approves it, and Lockjaw adds it** in one reviewed transaction, under the lock of the index: the mark for that Rails id (`legacyRailsIdMarker`, with the key's fingerprint), and all that member's rows in the index deleted. There is no command for it. Then run [`--check-seal`](#sealing-the-index) if the index is sealed: it expects one row less for each mark, so take new counts if there were none or several.
- **Without that proof the person keeps holding.** Never delete the record of the move to get past it.

**`SHARED_ADDRESS_NEEDS_OWN_REQUEST` ends in one of three ways:**

1. That account's own member asks for its deletion. It goes first, in a run of its own, and then this person. Never ask them to.
2. While Rails still takes address changes: that member gets the address in Rails that they have here, as for [any address change](member-email-change.md). Take the evidence again. The row then stays, and this person goes.
3. After that: if the member doesn't use this address any more, it can be [released](member-email-change.md#when-someone-else-needs-the-old-address). Withdraw this person's request first. They ask again after the release, and are filed as [its new owner](#a-released-address).

If none of them fits, page Piston with the case.

**`SHARED_ADDRESS_USED_SINCE` ends only with a new request.** Somebody used that account after the person asked, so the old request no longer covers it, and every run with it holds. **Never file the old request with a later `requestedAt`.** Only a message that arrived later has a later time: the person asks again, from this address, and [proves it again](#reviewed-direct-requests). File that one with its own time, and withdraw the old one. If they don't, page Piston with the case.

**"Today" is the time the evidence was taken.** Once Rails is off, it is the day the file of old members was made. Address changes made here since then count on top: the pass reads them itself.

**A row that stays,** stays by its id. The readback lets exactly that row stand and no other, and `legacyIndexStays` counts it.

**If the block on that address is lifted later,** nobody is taken for the other account: a lifted address only opens for the account it has here, and otherwise sign-up stays closed. Page Piston with the case.

### A released address

An operator can [open a former address again](member-email-change.md#when-someone-else-needs-the-old-address) for somebody new. Two people have had it then, and a request that names it can come from either. So it always refuses with `NATIVE_REQUEST_FORMER_ADDRESS` until it is filed for one of the two. **Run the pass from the newest `main`:** an older copy doesn't know a released address.

Support finds out who is asking. **Reply to the address the request came from,** whichever it is. **If Support can't tell, stop.**

- **The member who left, and asked before they moved:** file it as under "One row" above, with their account's `userId`, the hash of the address they have now as `hmac`, and the released address as `askedHmac`.
- **The member who left, and asked after they moved:** file only the hash of the address they have now, with neither `userId` nor `askedHmac`. With them the run refuses, because the account no longer had the released address when they asked.
- **In both cases:** if they came from Rails, add `oldMember`, and put them on [the list of people who are still in Rails](#an-old-member). **Don't delete them in Rails:** that would block the released address, and lock its new owner out.
- **The new owner:** only if they also answer a mail that we send to the released address, and say there that they want **their own** account erased. An answer that doesn't say so isn't enough: the request may be from the member who left. A request from before the release can't be the new owner's. Then find the account that has the address now, and file the request with that account's `userId`. `hmac` and `askedHmac` are both the hash of this address, and `requestedAt` is the exact time their own message arrived.

**The other of the two keeps everything.** The new owner's deletion leaves the old member's account, row, plan and mark alone. The old member's leaves the new owner alone. Once the old member is deleted, the record of their move is gone too, so the new owner's own request is then an ordinary one, without `userId`.

The run then checks that nobody was moved off or onto the address since the request, that the named account is the only one that has it, and that the account is older than the request. Withdraw the refused file, as above.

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
  "livenessTable": "GrantEventReceipt",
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

**Once Rails is off, this evidence comes from [the kept file](erasure-kept-file.md).** One command makes it for the same candidates, and nothing else in this runbook changes. The rest of this section is about the time while Rails runs.

The desk confirmed Axiom dataset `egghead-rails` begins on 2026-02-04. Deletion events use top-level CloudWatch-flattened columns `['unknown.event']`, `['unknown.email']`, and `['unknown.timestamp']`, not assumed root `email`/`event` fields. The Rails worker and service can both log `user.deletion_started` before scrambling. The service logs `user.deletion_completed` with `user_id` but without email. Authority queries both events and joins them by the same Rails `user_id` in memory; IDs are never written to authority or receipts. The timestamp is a string and must parse strictly with a timezone. Missing email cannot authorize anyone's erasure; it is counted as `no_email`. This code lane has not queried production Axiom.

Axiom-only authority remains **version 2**, byte-for-byte unchanged. Mixed Axiom/custody authority is **version 3**. Both strict contracts live in `scripts/erasure-cb-authority-contract.ts`; `scripts/fixtures/erasure-cb/authority.json` remains the complete synthetic v2 example, not custody approval.

- The root contains `version`, `approval`, `receipt` and `records`.
- Authority and external receipt files use one exact canonical wire form: UTF-8 without a BOM; recursively ascending ASCII object keys; preserved array order; two-space JSON indentation; a colon followed by one space; commas followed by a newline between entries; no trailing commas; empty arrays/objects as `[]`/`{}`; and exactly one trailing LF. Non-empty containers put each entry on its own indented line. Strings use standard JSON escaping; all strings in the validated authority schema are ASCII. Node and Ruby must produce identical bytes. Node sealing, Ruby bootstrap/direct export and the receipt requery reader compare the original file bytes to this serialization after parsing/validation. Duplicate members, reordered keys, extra whitespace and alternate spellings refuse rather than being silently normalized. Generators write this form directly. Regenerate old noncanonical v2 files; do not hand-edit custody bytes. The separate compact fixed-order query-descriptor hash format is unchanged. Legacy v1 authority retains its explicit refusal code before canonical checking.
- Every record contains HMAC, `account`, canonical `erasedAt` and `completedAt`, and source `axiom-completed-deletion-start`. `account` is a keyed hash of the Rails id that the log names with the address. Completion must follow the start and precede the query end. `firstStartedAt` and `lastCompletedAt` cover everything logged for that account: its first start and its last completion. They go into the Rails evidence as `firstDeletionStartedAt` and `lastDeletionCompletedAt`.
- `withoutAddress` lists finished deletions that name no address, and `heldByAddress` the candidate addresses that the log names without one clear date. Both are described below.
- The embedded completion receipt is version 2 with policy `completed-deletion-start-v5`. A file with an older policy refuses: collect the dates again. Every file from before policy v5 is one, because it doesn't name the account beside the address. Custody files stay valid. It carries the exact dataset, pinned API host, both APL queries, start/end bounds, query-descriptor SHA, candidate-file SHA, row/start/record counts and hold counters. The separate receipt adds the authority-file SHA, avoiding a self-referential digest.
- The Node task sealer, Ruby bootstrap before boot, and direct Ruby exporter validate this contract and its query/candidate bindings. A real v1 start-only file refuses with `AUTHORITY_V1_START_ONLY_REFUSED`; regenerate it through the collector. Adding a label or a completion-looking field to old bytes is not an upgrade.

There is **no signature or invented issuer scheme**. `pnpm erasure:cb:authority` reads the exact preparatory candidate file and its SHA, queries Axiom with the custody token in `AXIOM_QUERY_TOKEN`, normalizes/HMACs start-event email in memory using the shared contract, selects only completed deletion episodes, sorts by HMAC and writes canonical version-2 authority bytes with the embedded completion receipt.

The chosen date is the **start** of the last completed deletion that names the address, not its completion, so activity during deletion cannot be hidden by a later timestamp.

- **Two starts are one deletion** only for the same Rails id, the same address and less than a second apart. Two workers can pick up the same deletion. The first start counts. Different addresses at the same time remain distinct starts and force review.
- **A later deletion under the account's own scrambled address** (`user_<own id>_<8 hex>@example.com`) doesn't move the date or cancel it: there was nothing left to erase. A later deletion under any other address, or under none, holds.

**Deletions without an address.** Rails stopped logging the address in late November 2026, on purpose, so the log alone can't say whose deletion that was. The collector lists every finished one under `withoutAddress`, by a keyed hash of the Rails id, and only if none of that account's starts names an address. The Rails reader then gives its date to a candidate only when all of this holds:

- the log never names the candidate's address (it isn't in `heldByAddress`), and no custody receipt speaks for it;
- its opt-outs in Rails all name one existing account;
- that account is scrambled under its own id;
- one of those opt-outs is the login's own (`user_type` is `User`) and was made by the account's first logged deletion: it has a stored `email_hmac`, and its `created_at` is between `firstStartedAt` and `firstCompletedAt`. Rails opts the account out during the deletion, before it replaces the address. A contact's opt-out doesn't count, because somebody else can be using that address.

The date is then the account's **first** start, so nothing that happened between two deletions is hidden. Anything else stays without a date. That includes someone who had already opted out before they deleted their account: Rails makes no new opt-out then, and an old one could belong to an earlier deletion or an earlier address. For them, a custody receipt can give the date, after somebody has read the case. These people still count under `held.noCompletedDeletion` in the collector's receipt, because the collector can't know.

Completion duplicates deduplicate by user ID and time; an extra completion before a later start cannot complete that start. Omit the subject's authority record and increment its aggregate `held` reason when:

- Different starts, a second or more apart, precede one completion.
- A new deletion starts, and fewer completions than workers have been logged so far. A late completion could pass for the new one's. Two workers often log one completion between them, so this holds nearly everybody who was deleted twice under a real address. That's rare, and somebody should read those cases. It never holds a single deletion, and a new start under the scrambled address doesn't count either: it never gives the date.
- The same address is deleted again within a minute of the last completion. That could be a slow second worker instead of a return.
- One HMAC maps to different Rails user IDs, or a start has no valid user ID.
- No completed deletion can be matched.
- The latest start has no completion. The collector has no CB activity input, so a possible return must hold.

A completion must be strictly after its start and within the fixed query window; equal timestamps cannot prove ordering. Starts under other or scrubbed addresses for the same user also participate in ambiguity checks, so their completions cannot close an unrelated earlier start. A later retry without completion never advances the date.

No tombstone-to-deletion-instance custody source exists in the current schema: its `createdAt` is a load time, not erasure evidence. This completed-episode rule is the owner-approved fallback, not proof of a tombstone instance binding. The subsequent CB dry read and custody review must still check every activity/sign-in signal after the chosen start; returned users must remain held, never erased.

The collector never prints or persists raw query rows/emails/IDs. Rails ids appear only as the keyed hashes above. Starts without email increment `no_email`; completions need no email. Invalid/out-of-window timestamps refuse. Absence of an event means unknown time, never a synthesized date.

The fixed start is `2026-02-04T00:00:00.000Z`. Choose an explicit UTC end once and retain it for the re-query; do not use a moving `now()` in APL. Exact APL for an example frozen end of `2026-12-02T18:00:00.000Z`:

```apl
['egghead-rails']
| where _time >= datetime(2026-02-04T00:00:00.000Z) and _time < datetime(2026-12-02T18:00:00.000Z)
| where ['unknown.event'] in ("user.deletion_started", "user.deletion_completed")
| project _time, event_time = ['unknown.timestamp'], email = ['unknown.email'], event = ['unknown.event'], user_id = ['unknown.user_id']
| order by _time asc
| limit 50000
```

The companion completeness query uses the identical dataset, time filter and event filter, replacing the final three lines with `| summarize row_count = count()`. The script records **both actual APL strings and exact start/end** in `authority.receipt.json`. It requests uncached tabular results, refuses partial/estimated data and requires returned row count to match the separate count query. Truncation is a refusal, not missing authority silently interpreted as zero. Axiom cuts an answer at 1,000 rows unless the query asks for more, so it asks for 50,000, Axiom's maximum. An answer or a count that long refuses with `AXIOM_RESULT_AT_ROW_LIMIT`. Then no file is written, and running it again gives the same result: stop and page Piston. There is no hard-coded expected event count; missing-email and matching counts are measured on each read.

After preparation, lease `AXIOM_QUERY_TOKEN` and the unchanged suppression key into the custody process. The API host is pinned to `us-east-1.aws.edge.axiom.co`, the region the `egghead-rails` dataset is in; any different `AXIOM_API_HOST` refuses before HTTP. The old `api.axiom.co` query address closes on December 31, 2026. Node tools accept `ERASURE_SUPPRESSION_HMAC_KEY` or the existing prefixed name, rejecting different dual values. The CB CLI itself still needs `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`. Use fresh output names for the verification read:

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

The canonical v3 authority has `version`, `approval`, `receipt`, `records`, and `sources`. `sources.axiom` is the original complete canonical v2 authority; `sources.custody` is the pinned custody input. `records` contains **one resolved record per HMAC**, never one record per source. Both Node and Ruby independently reconstruct resolution from those retained sources before accepting the file. The embedded receipt retains the original query descriptor and Axiom event counts, switches to policy `completed-deletion-or-custody-v5`, adds `custodySha256`, and records:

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

Task overrides also force `HONEYBADGER_REPORT_DATA=false` and `SCOUT_MONITOR=false`, so this read does not send model data to those monitoring paths. The whole overrides JSON still must fit **8192 bytes**, including the one-string command, expiring URL and public key. Oversize/invalid/expired URL refuses before writing a launch artifact, with required/limit bytes on oversize. The inline bootstrap enforces HTTPS certificate/hostname checks and TLS 1.2, rejects redirects/fetch errors, checks the bundle SHA **pinned in the command** before parsing/loading code, and verifies source-file hashes. Only then can it access the shared key, authenticate the input and read models. It suppresses raw boot/model output before Rails loads, forces read-only PG defaults before boot plus the existing read-only transaction, and writes only a versioned header plus numbered recipient-ciphertext chunk lines to saved stdout. Every line, including its newline, stays within 150,000 bytes. Other failures emit one non-subject event with an allowlisted stage, monotonic elapsed milliseconds, an allowlisted exception class (unknown values become `other`), and a required fact family: the allowlisted family during the read, or the fixed value `none` at every other stage. Stderr remains suppressed except for that sanitized event. Before the verified task loads, the inline loader has a separate boundary: HTTPS fetch or bundle/source verification failure emits only `rails_bundle_failed` with code `RAILS_BUNDLE_FETCH_OR_SHA_INVALID`. Task stages and allowlists are unavailable before trusted task code loads, so that pre-task event intentionally has no task diagnostic fields. Neither structured event includes an exception message or plaintext evidence. The bundle rescue ends after verification and file restore; loading the task is outside it, so a failure before the task installs its own handlers exits nonzero without a misleading bundle-failure event.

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

After successful task exit and authenticated local decryption, retain the printed `RAILS_EVIDENCE_SHA`. The decrypt helper verifies OAEP/GCM, the recipient fingerprint and the SHA of the restored **inner sealed bytes**, then writes exclusively mode 0600; it never prints facts. Authenticate the inner Rails evidence with the existing key and check candidate/authority bindings before the CB dry read (the CLI enforces these too). Collect **all** `rails_evidence_transport` header and `rails_evidence_chunk` lines from this exact task stream, with normal pagination, into the same private capture; never select only the first log event or combine different tasks. The header declares the format version, chunk count, total envelope bytes and whole-envelope SHA256. Chunks are reassembled by index, not line order, because CloudWatch may reorder same-millisecond records. The decrypt helper ignores unrelated startup noise, orders chunks by their zero-based index, and checks the unique header, every index/count, complete coverage, byte count and SHA before decrypting anything. Missing, duplicate, extra or malformed chunks refuse with distinct non-subject codes; preserve the capture and retrieve that same task's remaining logs rather than relaunching or guessing missing bytes. Old single-line captures are refused. Framing changes neither the inner sealed file nor the authenticated decrypted output.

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
| `EGGHEAD_LEGACY_IDENTITY_HMAC_KEY`                   | The legacy identity index key, leased into environment, once the index DDL is applied, even while the table is empty (every erasure writes a marker). Not needed before the DDL. See "Legacy identity index" below.                                                                              |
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

**Do not add** `--apply`, receipt/sealed-plan inputs, backup-proof flags, `--sentinel-guard-live` or readback-only flags. None is required for this dry run. Add `--grant-writer-paused` only if the grant writer will be off during the apply: the receipt records it, and the apply has to match. Do not run the later apply example as a follow-up. A creation-cluster refusal is not permission to invent an exception: only after the desk reviews it may a fresh attempt add `--creation-exceptions "$PRIVATE_RUN/creation-exceptions.json" --creation-exceptions-sha "$CREATION_EXCEPTIONS_SHA"` with the verified pin. A smaller window/cap or `--max-delete-users <count>` also needs a separately reviewed fresh attempt; do not silently batch away the initial full-set counts.

Outputs stay inside `PRIVATE_RUN`: `dry.json` (receipt/diagnostic), `dry.json.candidates.json` (private full HMAC handoff), `dry.json.shared-addresses.json` (private) when there is [another old account at an address](#a-shared-address), `dry.json.live-schema.sql`, `dry.json.sealed-plan` when emitted, and `dry.json.faults.jsonl` only when support faults occur. Captures are `dry.stdout.log`, `dry.stderr.log`, `dry.exit-code` and, if a receipt exists, `dry.json.sha256`. The sealed plan is a dry-run artifact, **not permission to apply**. Shell captures use the private umask; CLI artifacts are exclusive-create mode 0600.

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

**`RAILS_EVIDENCE_OUTDATED`** means that the Rails read came from an older exporter, which didn't ask yet whether the login is at the address, or for each plan's Stripe id and the date it was paid until. A dry run and an apply both refuse it before anybody is read. Take the Rails read again with the exporter from the commit you run. Only recording the suppression key still takes an older file, as proof of the key.

**Choices saved before somebody's marketing mail was stopped** (`egghead_MarketingSavedChoice`) go with the person. They hold only a mail profile's number, so the refusal they were saved for and that profile say whose they are. `MARKETING_SAVED_CHOICE_UNPROVEN` holds the person if those two may be different people's: see [the list's own notes](../../apps/web/src/marketing/README.md#before-completing-erasure). Some refusals don't name the person at all, so [link both of their mail numbers first](#link-both-mail-numbers-before-the-dry-run).

### Link both mail numbers before the dry run

A person has two numbers at Customer.io: the **contact number** (`co_…`, Customer.io's `id`) and the **profile number** (`cio_id`). The list of who gets no marketing mail (`egghead_MarketingOptOut`) can hold either one without saying whose it is. That happens when:

- somebody unsubscribed from a link in a mail without being signed in, or
- a member came back after an earlier deletion and unsubscribed at Customer.io. Their address stays out of the list, so only the two numbers are saved.

| Linked to the person | What the pass does                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Neither number       | **It can delete the person, end with exit 0 and leave those rows behind.** Nothing in the receipt says so                                                                       |
| Only one             | If both numbers stand in the same unsubscribe, it holds the person with `MARKETING_PROFILE_OWNERSHIP_UNPROVEN`. **Otherwise it leaves the other number's row behind, as above** |
| Both                 | It deletes the rows with the person                                                                                                                                             |

Do this for **every** person before the dry run, while their account here and their profile at Customer.io still exist. No profile at Customer.io is a good answer, but still do steps 1 and 3 with the contact number.

1. **Contact number:** `legacyContactId` on their `egghead_User` row.
2. **Profile number:** look them up with Customer.io's App API, with `GET` requests only. Keep the key and the address out of the command line and the logs.
   - By contact number: `GET /v1/customers/<contact number>/attributes`. The profile number is `customer.identifiers.cio_id`.
   - By address: `GET /v1/customers?email=<address>`, once as they typed it and once in lower case. Each result has a `cio_id`. Do this even if the contact number found somebody, because a person can have more than one profile.
   - From a profile number back to its contact number: `GET /v1/customers/<profile number>/attributes?id_type=cio_id`. The contact number is `customer.identifiers.id`.

   Check that every profile you find is theirs: its address and its history have to fit the account. Somebody else can have had the address before.

3. **What the list has.** Contact numbers are stored in lower case.

   ```sql
   SELECT id, eventKey, kind, identifier, source, refusedAt, endedAt FROM egghead_MarketingOptOut
    WHERE (kind = 'contact' AND identifier IN (<contact numbers>))
       OR (kind = 'cio' AND identifier IN (<profile numbers>));
   SELECT cioId, refusalId, readAt FROM egghead_MarketingSavedChoice WHERE cioId IN (<profile numbers>);
   ```

   Rows of one unsubscribe usually share an `eventKey`. If Customer.io has no profile any more, a contact's row can still lead to the profile number that way, and the other way round:

   ```sql
   SELECT kind, identifier FROM egghead_MarketingOptOut
    WHERE eventKey IN (<eventKey of the rows above>) AND kind IN ('contact', 'cio');
   ```

4. **No row for either number:** nothing to link. **A row for one of them:** link both, each with its own command. See [the list's own notes](../../apps/web/src/marketing/README.md#before-completing-erasure). First without `--apply`:

   ```sh
   pnpm --silent marketing:link --user "$member" --contact "$contact" --refused-at "$utc"
   pnpm --silent marketing:link --user "$member" --profile "$profile" --refused-at "$utc"
   ```

   `--refused-at` is the `refusedAt` of that number's row, or of the other number's row if it has none. `LINK_CONFLICT`: the number is already linked to somebody else, so stop and page Piston. **A wrong link can't be taken back.** A link also counts as an unsubscribe: if the person isn't deleted after all, they get no marketing mail.

5. **Keep both numbers** in a private file until after the apply. The account is gone then, so nobody can look them up here any more. At least 15 minutes after the apply, run the first two queries again. Right: no rows. The later scan looks for them too, but only for the numbers the deletion knew: the contact number on the account, and every number whose rows it deleted. It can't know a profile number that was never linked. If there is a row that the scan doesn't list under `later`, change nothing and page Piston: it can also be an unsubscribe from after the deletion. The scan names a row by its kind, `source` and time, and a saved choice by its `readAt`. Delete the file once every row that is left is one that the scan lists under `later`, but not before the second scan if [there has to be one](#the-writers-stay-on).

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

**A table change leaves a copy of the whole table behind for about a day.** PlanetScale swaps the changed table in and keeps the old one as `_vt_…`, with everybody who was in it at the time. The pass ignores it, and its receipt only names it. So before a deletion, look whether there is one of a table with data about people. If there is, the person would still be in that copy: wait until PlanetScale has removed it, or ask them how to. Never delete it by hand.

## Row policies and finance

The fixed policy list lives in `erasure-cb-model.ts`. Target-owned authentication, profile/preferences, grants, device/feed/personal tokens, progress, roles, comments and survey rows are removed. Membership roles follow only the target's own membership keys. Any purchase or related membership in a non-personal organization blocks for human review, including team/bulk purchases. The only exception is a membership in an organization from our Rails import that the person can leave. Shared personal organizations, seller/authorship contributions, unknown columns/payloads and overlapping target rows also block.

Invites to other people remain, with only the erased inviter/user/email fields anonymized. Purchase transfer history remains for retained purchases, with only the erased source/target user link anonymized. It is not deleted as a side effect of keeping the money record.

Money rows keep amounts, dates, status/refund state, product/seller attribution, tax geography and **all Stripe `cus_`, charge, subscription and checkout-session identifiers**. Only personal fields/links are nulled or tombstoned. Money `fields`/`payload`/`metadata` are cleared only for the reviewed scalar identity-only key set, retaining an embedded `stripeCustomerId` if present. Readback compares these JSON fields by their decoded value so MySQL whitespace normalization cannot create a false failure. Unknown finance keys or malformed JSON hold that user, never crash the whole run. Merchant event payloads require field-level review. Nonempty retained Invite or another member's OrganizationMembership `fields`/`payload`/`metadata` are blocked for review rather than silently left behind.

**`egghead_Subscription.fields` has its own reviewed scrub** (`scripts/erasure-cb-subscription-fields.ts`; Piston, 2026-12-15). CourseBuilder's checkout writes `{ ownerId, seats, membershipKind, membershipState }`, and `membershipState` carries user ids in `ownerId`, `assignments[].userId` and `reduction.retainedUserIds`:

- The subject's `ownerId`, at the top level and in `membershipState`, becomes the erasure sentinel.
- The subject's own entries leave `assignments` and `retainedUserIds`.
- Seats, kind, status, period end, the Stripe revision event and the rest of `reduction` stay as the accounting record.
- **Any other user's id holds** the subject as `shared money ownership: egghead_Subscription`, so a team owner with members is never silently scrubbed.
- A team's invite key (`teamInviteKey`) stays. It's random and names nobody. Without it, the team would take invitations from before teams had keys.
- What a team bought (`teamCheckout`, `teamActivated`) stays: the price, the seats, the country, the paid period and a hash.
  - The hash is a SHA-256 over the Stripe ids of the checkout, customer, subscription and invoice, and what our checkout noted in Stripe: the offer, and the buyer's account id or the number of their checkout here.
  - **It names nobody, but it isn't anonymous.** Whoever already has all of those can work it out again and see that it matches.
- The ownership marker of a customer deleted in Stripe (`deletedStripeCustomerMarker`) stays. Its late events still need it, and it names nobody.
- Another shape of any of these holds, and so does a kind other than `individual` or `team`.
- **Any key or shape outside that schema holds** as `unreviewed financial metadata: egghead_Subscription`.

**A team that moved here from the old site holds on `handover`, and that's right.** The record names everybody who was on the team on the day it moved, and it's the only way to give the team back exactly as it was.

- It also holds somebody who was on the team that day and left long ago.
- **Nobody edits the record.** With one name taken out the team can't be given back, and a damaged record makes the site treat the team as not ours.
- **The release owner decides each case within 30 days of the request,** together with Support. Support answers the person while it waits.
- The record can go as a whole once no team can move back to the old site any more. That's a change of its own. It never applies to a team that was given back.

This applies on every path, Rails-erased pilot buyers included. Before it existed, every CourseBuilder-checkout subscriber held on these fields.

`Purchase.userId = NULL` is supported by the published CourseBuilder purchase schema, including nullable nested `user`. The contract suite executes that schema. The installed adapter's charge lookup/status update resolves the charge and purchase IDs without requiring the buyer. Its **bulk coupon** reader requires a real nested user, which is another reason bulk/team cases block. This is source/schema evidence, not a promise that every future consumer is tested.

Non-null buyer references use a fixed synthetic erased-user row, with no accounts, sessions, grants or deliverable email. The apply creates/verifies that sentinel only when non-null references actually need it, checks that it has no authentication/grant/membership bindings, and refuses a collision. The receipt explicitly counts an expected auxiliary User insert; the journal verifies its actual count. Unchanged money fields do not cause no-op updates. It is not a real person's dangling user ID. **Runtime guard gate:** apply requires `--sentinel-guard-live <full-40-hex-SHA>`. `--grant-writer-paused <Lockjaw-env-readback-id>` is optional and is only about the **grant** writer. Leave it out when that writer is on, which is the normal case. The receipt, journal and readback plan then record `writers: { "state": "running" }`. If the grant writer really is off, Lockjaw supplies the readback reference that shows it, and they record `grant-writer-paused` with that reference. It is an evidence reference, not a boolean or a credential; the CLI validates its shape (`GRANT_WRITER_PAUSE_REFERENCE_INVALID`) and records it, not the remote environment itself. The CLI fetches `origin main`, resolves that SHA as a local commit, requires it to be an ancestor of refreshed `origin/main`, and inspects guard content **at that SHA**, not only touched files. One constant in `scripts/erasure-cb-guard.ts` lists the required web guard module, parked-resolution migration and five checkout/grant consumers. Each consumer must have a TypeScript value import of `isErasureSentinelUser` or a named function guard exported by the web sentinel module, and a call to that imported local binding. Type-only imports, re-exports, comments and unused imports fail. Fetch, unresolved SHA, non-main commit, missing files, missing import and missing call retain distinct refusal codes. Core-only commits refuse. The SHA and the writers' state are journaled. Dry run needs neither flag; without them it records a null SHA and running writers. Deployment remains the desk's attestation; Git ancestry and import presence do not prove runtime deployment or correct guard behavior. Schema changes still have to wait for the run to end; no global cross-runtime lock-order claim is made.

**Known limit:** the sentinel inherits multiple erased customers' non-null money rows. A future webhook or returning checkout must not resolve those retained customer IDs through the sentinel to a person or grant access to it. Schema/adapter parsing is not proof of that runtime behavior; the owning webhook/auth flow needs its own proof before activation. This erasure pass does not silently re-link a returning account. Retained provider IDs remain resolvable by privileged Stripe operators; this is the requested financial retention, not irreversible anonymization across Stripe or a legal-compliance certification.

**Desk decision on IP:** egghead's Stripe Tax is off and has no registrations; Stripe retains its own billing location. Nulling `ip_address` on retained CB money rows therefore stands. Keep the other approved financial/geography/provider facts. This records the desk's decision, not a production settings read or a general VAT-compliance claim.

### Legacy identity index (CB sign-up)

`egghead_LegacyIdentityIndex` maps an email HMAC under the **index key** to a Rails user id. For each deletable subject the pass deletes every index row whose `railsUserId` is the subject's bound Rails id (the CB user's `legacyRailsUserId`, or the Rails evidence's resolved id) **or** whose `emailHmac` is one of the subject's addresses digested under the index key. The policy lives in `scripts/erasure-cb-legacy-index.ts`. The suppression key and the index key are never compared with each other.

**Another old account at the address goes with the person only if Rails has its login there today.** Otherwise its row stays, or the person holds. See ["A shared address"](#a-shared-address). Before the seal the row was derived data that the next load could repair, and both went. Sealed, it can be the only thing we know about somebody.

The same transaction records an **erased-Rails-id marker** for each of the subject's Rails ids in `egghead_LegacyIdentityErasure`: `railsIdHmac` is an index-key HMAC of the Rails id under its own label (`legacyRailsIdMarker`), with the key's fingerprint. The loader withholds every export row whose Rails id carries a marker, so a stale export that still lists the erased Rails user under a scrambled or changed address cannot bring the mapping back. Markers are never purged.

- **Counts, sealed.** The receipt carries only per-subject and per-table delete counts for the index (`tables.egghead_LegacyIdentityIndex`), the custody state `legacyIdentityIndex` (`absent` or `keyed`), marker counts (`legacyIndexMarkers`) and how many other accounts keep their row (`legacyIndexStays`), both in total and per target. No digest, key or fingerprint appears in a receipt, journal or error.
- **Custody.** None of the four tables there: no key, nothing to do. Only the index table gone: the pass refuses `LEGACY_INDEX_TABLE_MISSING`, because it would leave no mark. See "After a restore" below. Table present: the key is required, even with no rows, and its fingerprint must match every run that wrote a stored row, the newest completed run and every stored marker. Otherwise the pass refuses before any read, with `LEGACY_INDEX_KEY_MISSING`, `LEGACY_INDEX_KEY_INVALID`, `LEGACY_INDEX_KEY_MISMATCH` (also for rows left by a rotated key) or `LEGACY_INDEX_ROW_RUN_UNKNOWN`. Partial DDL refuses with `LEGACY_INDEX_RUN_TABLE_MISSING`, `LEGACY_INDEX_LOCK_TABLE_MISSING` or `LEGACY_INDEX_MARKER_TABLE_MISSING`. **Key rotation:** first re-digest the markers: `scripts/legacy-identity-index.ts --rotate-markers --sealed-run none --max-rails-user-id <above the largest Rails id> --confirm-target <target>`, approved like apply, with the new key in `EGGHEAD_LEGACY_IDENTITY_HMAC_KEY` and the old one in `EGGHEAD_LEGACY_IDENTITY_HMAC_KEY_PREVIOUS`. Markers are one-way, so it digests every Rails id up to the bound under the old key; it refuses `marker_rotation_incomplete` and writes nothing unless every stored marker matched, then swaps the generations in one transaction under the loader lock and prints only a count. Until markers rotate, a load under the new key refuses `index_marker_key_mismatch`; after, erasure passes refuse `LEGACY_INDEX_KEY_MISMATCH` until the index is reloaded and purged. Then load the whole index under the new key until its run completes. Then, in one transaction, take `SELECT id FROM egghead_LegacyIdentityIndexLock WHERE id = 1 FOR UPDATE` and run `LEGACY_INDEX_ROTATION_PURGE_SQL` from `scripts/erasure-cb-legacy-index.ts`, then commit. The purge deletes every row written under any other key, and every row whose run is unknown. It reads the newest completed run's fingerprint from the table, so no value is handled. Erasure passes between the marker rotation and the purge refuse `LEGACY_INDEX_KEY_MISMATCH`: a delay, not a skip.
- **Loader fence.** Each apply transaction takes the loader's lock row (`egghead_LegacyIdentityIndexLock`) before reading index rows and repeats the custody check, then writes the markers after the delete readback and counts them inside the transaction (`LEGACY_INDEX_MARKER_WRITE_FAILED`). A loader batch therefore lands either before that read (its rows change the sealed plan, so apply refuses as drift) or after the commit, when it sees the markers.
- **Readback.** After commit, zero index rows may still select each deleted subject, by Rails id or index HMAC, except the rows that stay by their id, or the run stops with `LEGACY_INDEX_READBACK_FAILED`, and every marker must be present, or `LEGACY_INDEX_MARKER_READBACK_FAILED`. Readback-only continuation repeats both from the sealed readback plan, inside one read-only transaction that holds the loader's lock row (`FOR SHARE`) and repeats the key-generation custody check under it. No loader batch, rotation reload or purge can land between that check and the last index or marker query. The continuation's database credential therefore needs locking reads on `egghead_LegacyIdentityIndexLock` (in MySQL 8, `SELECT` plus one of `UPDATE`, `DELETE` or `LOCK TABLES`). A continuation can wait behind a running loader batch, up to its read budget, and then stays pending.
- **Sealed pending plan.** A pending readback plan (`*.readback-sealed`) holds each subject's Rails ids, index HMACs and the index key's fingerprint, inside the existing AES-GCM seal under the suppression key: on disk it is only `iv`, `tag` and `ciphertext`.
- **Continuation across a key rotation refuses.** The sealed HMACs and markers belong to the index key in use at apply. A continuation under any other key refuses `LEGACY_INDEX_CONTINUATION_KEY_ROTATED` (or `LEGACY_INDEX_CONTINUATION_KEY_UNKNOWN` for a plan that has HMACs but no sealed key generation) instead of reading a zero that proves nothing. Finish every pending continuation before `--rotate-markers`.
- **DDL landing mid-pass.** With the index decided absent at custody, every apply transaction checks the table is still absent and refuses `LEGACY_INDEX_APPEARED` if not, so no subject commits without its markers. If it lands after a subject's commit, the readback (or a continuation's index readback) refuses `LEGACY_INDEX_APPEARED_DURING_APPLY` and never reports clean: no address row or marker was planned, so zero cannot be proved. Rerun the pass with the index key. A continuation started after the DDL already refuses `READBACK_SOURCE_OR_SCHEMA_CHANGED`.
- **Suppression key proof.** The lock row holds the fingerprint of the pass's suppression key (`egghead_LegacyIdentityIndexLock.suppressionKeyFingerprint`). The pass's key is proven the moment it opens Rails evidence sealed under it. Each apply transaction records the fingerprint the first time, under the loader lock. To record it without an erasure, run the pass with `--record-index-suppression-key` plus the dry-run arguments, a read-write source proof, fresh pinned Rails evidence (at most 15 minutes old) and `EGGHEAD_ERASURE_OPERATOR=Lockjaw`. It deletes nothing, writes only that lock row, and prints `{"event":"index_suppression_key_recorded","recorded":true|false}`. The same key again records nothing. Custody, the fence and the record command refuse `LEGACY_INDEX_SUPPRESSION_KEY_MISMATCH` if a different one is recorded; changing it is a rotation. The loader refuses `index_suppression_key_unproven` until one is recorded and `index_suppression_key_mismatch` if its own key differs, so a wrong but non-empty key can never silently miss every tombstone.
- **Erasure stamp and stale exports.** Every apply transaction (and the first key record) stamps `lastErasureAppliedAt`, by the database clock, and `lastErasureRunSha256` (the apply's pinned receipt SHA, or the Rails evidence SHA for the record command) on the lock row. A loader run refuses `index_export_predates_erasure` unless its export was captured more than `EXPORT_CAPTURE_SKEW_MS` (5 minutes) after the stamp. It checks this at run start and again on every batch, under the lock, against the capture time stored on the run. So a stale export can never restore anyone erased before it was captured, including people erased before the index DDL, and with or without a marker or tombstone. The record command sets this capture floor too: its first record stamps `lastErasureAppliedAt`, so the first load's export must be captured more than 5 minutes after the key record. **Before the DDL:** no CB erasure apply or readback-only continuation pending or running when the index DDL is applied; finish or settle them first. **Order after the DDL:** run `--record-index-suppression-key` (or any erasure apply), then capture the export for the first load.
- **Export manifest (Lockjaw produces it).** The loader's `--apply` needs `--manifest <path> --expect-manifest-sha256 <sha256 of its bytes>`, or it refuses `manifest_unpinned` / `manifest_sha_mismatch`. The manifest is strict JSON with exactly `{"version":1,"exportSha256":"<sha256 of the export file>","capturedAt":"<YYYY-MM-DDTHH:MM:SS.mmmZ>","capturedBy":"Lockjaw"}`. `capturedAt` is the Rails database clock when the export's read **began**: the earliest moment the export can reflect, so an erasure at or after it may be missing from the export. Another export's SHA refuses `manifest_export_mismatch`; any other shape, extra field or non-canonical timestamp refuses `manifest_invalid`. Today's exports carry no trustworthy capture stamp, so this field is new and Lockjaw must write it at capture.
- **No resurrection.** The loader needs `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` (proven as above). It refuses any export captured before the last recorded erasure, and under its lock withholds every row whose Rails id has a marker, or whose address has an unlifted tombstone (`erasedWithheld` in its summary). The one exception is [another, living account at a blocked address](#accounts-at-a-blocked-address). Markers exist only for erasures made after the index DDL. A Rails user erased before it is covered by the capture-time rule, because every export the loader accepts was captured after the first stamp.

#### Accounts at a blocked address

Somebody can have had an account deleted on Rails and have another one with the same address. The load takes that one in, so that [its owner can come back](./erasure-suppression.md#somebody-whose-address-is-still-blocked). **The row opens nothing by itself:** the address stays blocked, and everything that reads the index asks the block list first.

**Somebody whose deletion on Rails has begun and isn't finished must never come in.** Rails first adds an opt-out, then turns contact off, and only at the end replaces the address. So each line of the export needs two more fields:

- `canContact`: `users.can_contact`, and an empty value counts as `false`.
- `ownOptOut`: whether the account has an active row of its own in `mailkick_opt_outs` (`user_type = 'User'`).

The load counts why a row at a blocked address stays out, in `blocked`:

| Count          | Why                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| `comeIn`       | It doesn't: the block is from a finished deletion, and nothing says that another one has begun                  |
| `notStated`    | The export lacks one of the two fields                                                                          |
| `contactOff`   | `canContact` is `false`, on this line or a linked one (below)                                                   |
| `ownOptOut`    | `ownOptOut` is `true`, the same way                                                                             |
| `otherBlock`   | The block isn't from the old site's list or a confirmed deletion: a request made here, or a wish for no contact |
| `blockedSince` | Blocked, or deleted again, less than five minutes before the export was taken or after it                       |
| `deletionMark` | The account has a deletion mark, blocked or not                                                                 |

**One doubt keeps every account at the address out.** Otherwise the index would show a single, clean account there. If a file has the same account on two lines, a doubt on one counts for both. The reason is then the same for all of them.

**Look at these numbers before the load.** The dry run prints them, with three more:

- `sharedAddresses`: the blocked addresses where more than one account would come in.
- `comeInWithPlan`: accounts that would come in marked as still paying on the old site (`hasLiveRailsSubscription`). They get no link at sign-in and can't buy, so check every one. **The export needs the same check of that mark against Stripe as every daily load.** Without it, people whose plan is long over stay locked out.
- `stayOutWithPlan`: accounts at blocked addresses that stay out, marked the same way. **Look at every one before `EGGHEAD_BLOCKED_PEOPLE_BACK` goes on, and whenever the number isn't 0 later.** The site doesn't know these accounts. If their owner buys with a first account, only Stripe can say that the old plan still runs, and only if its customer has the same address. The tool prints no ids. Whoever makes the export finds them: the accounts it marks as paying whose address, hashed with the erasure key, is on the list without a `liftedAt`. `--apply` doesn't print this number, so run the dry run with its target before every load.

The dry run also refuses where the load would, such as at a deletion mark under another key. It needs the load's own manifest arguments and a target, and it only reads. It keeps no transaction open, because it takes minutes and PlanetScale ends one after 20 seconds. So its numbers aren't from one single moment; the load decides every row again under its lock. If the database refuses, the error ends with its number, such as `(database error 1105)`. That one is PlanetScale's own for anything MySQL has no number for, so it doesn't say what went wrong:

```sh
node --import tsx scripts/legacy-identity-index.ts --file <export> \
  --manifest <manifest> --expect-manifest-sha256 <sha256> --confirm-target <target>
```

**Every load after that needs the two fields as well.** Only rows from the newest finished load count. One without the fields leaves these people out again, and then they are strangers to the site.

**A block opens for an old account only once a load was taken after it,** by more than five minutes. Until then the index can still list the account that is being deleted, so its owner gets no link. The next daily load settles it. With the index sealed no load counts any more, so an old account at an address that is blocked after that stays shut.

### Sealing the index

Once Rails is off, nothing can load the index again: addresses aren't stored in it, so it can't be made from itself either. The seal lets one load count for good. `EGGHEAD_LEGACY_IDENTITY_SEALED_RUN` on web names that load by its run id, and `CHECKOUT.md` ("The index without Rails") says what sign-up and checkout do then.

`--check-seal` only reads, in a read-only transaction, and prints counts, fixed words and the time the export was taken (`exportTakenAt`). It needs the index key, but no approval and no suppression key, and it takes a login that can only read:

```sh
node --import tsx scripts/legacy-identity-index.ts --check-seal <run id> --confirm-target <target>
```

It exits 0 when that load may seal the index, and then also prints `setting` (the line for web) and `daily` (the arguments for the daily check, with that day's counts). It exits 1 with `problems`:

| Problem                                | What it means                                                                                                     |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `run_unknown`, `run_not_completed`     | There is no such load, or it never finished. Never name it                                                        |
| `key_mismatch`, `erasure_key_mismatch` | The load, or a deletion mark, was made under another key than this one                                            |
| `rows_missing`                         | Rows are gone that nothing explains, or the table is empty                                                        |
| `marks_missing`                        | Fewer people are marked as paying on Rails than on the day of the seal. They could buy a second plan              |
| `marks_unconfirmed`                    | Nobody said how many people are marked, or said another number                                                    |
| `marks_changed`                        | In a trial, a newer load took marks away: plans ended, or its export lost them                                    |
| `people_left_out`                      | Older loads know people this one doesn't. Sealed, they would be strangers                                         |
| `people_left_out_since_last_load`      | The load before this one still had some of them                                                                   |
| `newer_run`                            | A later load was started, finished or not. Its rows count too, so this one isn't the last                         |
| `erasures_missing`                     | There are fewer deletion marks than on the day of the seal. Nothing ever removes one                              |
| `deleted_people_back`                  | People with a deletion mark have rows again. Only a restore of an old copy does that. See "After a restore" below |

**The first check, on the day of the seal, needs four numbers from you.** It exits 1 until you confirm them, and each has to match exactly. Find out first what each should be, and only then compare. Typing back what the check printed confirms nothing:

- **`marked`**: people marked as paying on Rails. Always confirm it, with `--expect-marked <number>`. Compare it with Rails' own count of people whose plan runs, taken at the time of the export, and with `liveSubscriptionRows` in the summary of the load before. An export that lost its marks is whole in every other way, and everybody who still pays on Rails could then buy a second plan. Don't seal while you can't explain a difference.
- **`missing`**: rows the load planned and the table doesn't have. Compare it with `erasedWithheld` in that load's own summary, plus the people deleted since. If it matches, add `--expect-missing <number>`. If not, find out why first: the daily check takes this day's table as its measure and would never mention those rows again.
- **`leftOut`**: people who only have rows from older loads, because Rails has deleted them or emptied their address since. Compare it with the check of the load before. If it is plausible, add `--expect-left-out <number>`. A cut-off or wrong export shows up here and nowhere else: it is whole by its own count.
- **`leftOutSinceLastLoad`**: those of them whom the completed load before this one still had, or one that never finished in between. It should be about as many as Rails deleted since that load. If it is, add `--expect-left-out-since-last-load <number>`. If not, the export is cut off. After a second cut-off export this number is 0 again and only `leftOut` still shows it, so look at both.

Nobody who joined Rails or started to pay there after `exportTakenAt` is in the load.

**Before the seal, settle everyone it would let in by mistake.** Do this while the marks are fresh, and again with the last load, for a rehearsal too. For every marked person, whether or not they have an account here or a customer at Stripe, ask the three questions from `CHECKOUT.md` ("The index without Rails"), read-only:

- **Three times no:** sealed, they could buy. Look at Rails whether they still pay there, for example under another address, and settle each one before the setting goes on live.
- **A question that couldn't be answered:** count it separately and ask again until there is an answer. It is never a no.

**Order at the end:**

1. Rails takes no new accounts, and nobody changes an address there any more. Nobody can start a plan there either: whoever does after the export has no mark. Finish every open email change and undo first, also for members whose address Rails has changed already: ["Once the index is sealed"](member-email-change.md#once-the-index-is-sealed) says why.
2. The last load, then the three questions for everyone marked, then `--check-seal` on that load.
3. Set the variable on web to **that last load**, and deploy.
4. Back up the key and all four tables together (`egghead_LegacyIdentityIndex`, `…IndexRun`, `…IndexLock`, `…Erasure`). Run `--check-seal` on a restored copy.
5. Stop the daily load and the alarm on its age, and take the write login away from the load. A load after the seal could change marks and addresses, and `newer_run` would stay for good.
6. Run `--check-seal` with the `daily` arguments every day instead, and raise the alarm on any exit code but 0.

**A trial, while the daily load still runs,** needs `--trial`, and the `daily` line then has it too. A newer load is only a warning (`newer_run`). Marks that a newer finished load took away are a problem of their own, `marks_changed`, and the check exits 1: plans that ended on Rails look the same as an export that lost its marks. Compare `marked` with Rails' own count, then take new counts as below. Everything else is a problem as before. The final seal has no `--trial`.

**The seal has to name the last load.** A trial keeps working: rows of later loads count too, so a short or an old file can hide nobody. But a row an older load wrote also still counts. If someone changed their address on Rails after that load and another person took the old one, the address then belongs to two people, and neither can buy (`ambiguous_index`). If a later load didn't finish, run a full one and name that.

**The daily check is the only one that sees a damaged table.** Before the seal the next load repaired it. An empty table makes every old member look new without a single error. Each deletion mark made since that day explains one missing row and one missing mark. Some deletions take two rows and one mark, and then raise the alarm: the person's address changed during a trial, so they have a row from each load, or a row of somebody deleted earlier was at their address. Look, then take new counts. After such a look, run `--check-seal` again without that day's counts, confirm the four numbers as above, and use its new `daily` arguments.

**Never rotate the index key after the seal.** A new key would need a new load. `--rotate-markers` refuses `index_sealed` while the variable is in its environment. The variable is on web and maybe not where you are, so look there first. `--sealed-run none` says that web has none, and without it the command refuses `sealed_run_unstated`.

**The pass works on a sealed index as before.** It needs the key and not a fresh load. Run `--check-seal` with the `daily` arguments right before every pass, and don't start the pass unless it exits 0: on a damaged table it can't see a row that is gone.

**After a restore, deleted people must stay deleted.** A copy still has everybody who was deleted after it was made. **From the moment the table is lost or damaged until step 5 has passed:**

- **Don't run the pass.** With the whole index table gone it refuses `LEGACY_INDEX_TABLE_MISSING` by itself. On a damaged one it runs, but a row that is gone comes back with the copy.
- **Keep web from reading the table.** Take `EGGHEAD_LEGACY_IDENTITY_HMAC_KEY` off web and deploy. The key itself stays where it is kept: never make a new one. Web then logs `alert=signup-index-unavailable` with `key_refused`. Until the key is back nobody new can buy, and a new buyer who was already at checkout and pays is parked for Support. A table with rows missing is worse: it makes old members look new. Taking `EGGHEAD_LEGACY_IDENTITY_SEALED_RUN` out instead is not enough, because web keeps reading the table until the newest load is 72 hours old.

**Did the pass run after the last good daily check?** Then list everybody it deleted since. It leaves a mark for everybody whose Rails id it knew, and step 3 takes those out again. Anybody else whose row was gone at the time has none. After the restore, and before web reads the table, none of them may have a row. No command looks up one person, so if you can't show it, stop and ask Piston.

Then:

1. Restore only `egghead_LegacyIdentityIndex`, and `egghead_LegacyIdentityIndexRun` if that is lost too. Everything else stays as it is on live, above all these three, which are newer there than in the copy: the deletion marks (`egghead_LegacyIdentityErasure`), the block list (`egghead_ErasureSuppression`), and the date of the last deletion (`egghead_LegacyIdentityIndexLock`). If the marks are lost too, stop and page Piston: only they say who has to go again.
2. Run `--check-seal` with the last `daily` arguments. It stops at `deleted_people_back` and prints `deletedPeople`, the people with a mark who have rows again, and `deletedRows`, how many rows those are.
3. Compare the people: `deletedPeople` can't be more than `erasures` now minus the number of marks in the copy. Fewer is right only as far as some of those people had no row in the copy: find out who. Then, with Piston's go, take them out:

   ```sh
   EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED=true node --import tsx scripts/legacy-identity-index.ts \
     --delete-deleted-rows <deletedRows> --confirm-target <target>
   ```

   It deletes in one transaction, under the lock that loads and deletions use, and only if there are exactly that many. Otherwise it refuses `deleted_rows_changed` or `index_deleted_rows_changed` and deletes nothing: check again. It also refuses `index_marker_key_mismatch` when a mark was made under another key, because it can't tell whose that is.

4. Run `--check-seal` with the `daily` arguments once more. It has to exit 0, and `rows` has to be right too. Take `rows` from the last good daily check, minus the rows the pass has deleted since (`tables.egghead_LegacyIdentityIndex` in its receipts). If there are more now, a deleted row is back: stop and ask Piston. Go by `rows` and not by `missing`, which stays 0 when there are too many. The check can't say so itself: that row has no mark.

5. Put the key back on web and deploy. `signup-index-unavailable` has to stop.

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

1. Confirm the reviewed code, date/schema/finance findings and exact dry-run SHA. Do the [checks by hand](#paid-before-the-deletion) for everybody with `clearedDespiteEarlierPayment` and for native requests.
2. Restore a real data-bearing PlanetScale backup into `erasure-backup-...`. A schema-only branch is not a backup. Custody verifies data readback and recovery counts. Use the real backup snapshot creation time, not an invented cutoff.
3. Observe a naturally newer production liveness witness after that snapshot. Leave every writer on, and **never pause the subscription writer** (see [The writers stay on](#the-writers-stay-on)). Ask the owning desks to hold schema changes until the run ends; the script does not stop them. Capture the fresh read-only Rails evidence.
4. Mint a short-lived, branch-scoped **readwriter**, never admin/app credentials. Its source attestation binds its branch, actual provider credential ID and exact URL commitment, and sets `livenessTable` (see step 6). Revoke it immediately after the run.
5. The backup proof binds `sourceBranch` and `sourceCredentialId` to that writer, not to the backup's password. Fields: `verifiedBy: Lockjaw`, distinct backup `branch`, actual backup `createdAt` no older than 24 hours at each apply check (`BACKUP_TOO_OLD` otherwise), fresh `verifiedAt` no older than one hour, `restoredFromBackup: true`, `dataReadbackSha256`, `approval`, `destroyPolicy: 7 days after clean readback`.
6. Before it scans anything, the apply reads the backup proof and checks a production liveness fact: a wrong proof or witness ends the run in seconds, not after the scan. Age is checked again after the scan and before each person. Set `verifiedAt` in both files just before starting, and use a backup that stays under 24 hours old until the run ends. What is written during the scan doesn't matter for this check; a change that alters somebody's approved plan stops the run (for example `DELETE_SET_DRIFT`) or holds that person. The newest timestamp in the attested table must be **strictly newer than backup creation**, not more than five minutes ahead. An apply takes only two tables, the two with an index on their time: `egghead_MerchantEvents.createdAt`, or `GrantEventReceipt.observedAt` in epoch **milliseconds** (the grant handler's `Date.now()` clock, stored unchanged, not a `createdAt` column). Any other, or none, refuses with `LIVENESS_TABLE_NOT_ALLOWED` before it connects. Observe a genuine receipt strictly after the backup. Never fabricate a receipt or adjust its timestamp. Seconds are not auto-detected or multiplied: a seconds value read as milliseconds is stale; a milliseconds value incorrectly multiplied by 1,000 is future-dated and refuses. Lockjaw chooses and verifies an appropriate live table; an empty/stale witness refuses. The query has five seconds. The dry run doesn't read the witness, so run the query once by hand first: `SELECT MAX(observedAt) FROM GrantEventReceipt`, or `SELECT MAX(createdAt) FROM egghead_MerchantEvents`. The result must be later than the backup's `createdAt`; `observedAt` is in epoch milliseconds. Do not create a fake witness or change timestamps to pass. Capture naturally occurring production activity after backup creation. **After an interrupted apply, run `--readback-only` on the `.readback-sealed` file first,** whatever code a restart gives.

```sh
EGGHEAD_ERASURE_OPERATOR=Lockjaw pnpm erasure:cb --apply \
  --sentinel-guard-live "<full-PR-110-merge-sha>" \
  --source-proof "$PRIVATE_RUN/writer.json" --source-sha "$WRITER_PROOF_SHA" \
  --schema-file "$PRIVATE_RUN/approved-live-schema.sql" \
  --rails-evidence "$PRIVATE_RUN/fresh-rails.sealed" --rails-sha "$FRESH_RAILS_EVIDENCE_SHA" \
  --receipt "$PRIVATE_RUN/dry.json" --receipt-sha "$APPROVED_DRY_SHA" \
  --sealed-plan "$PRIVATE_RUN/dry.json.sealed-plan" \
  --backup-proof "$PRIVATE_RUN/backup.json" --backup-sha "$BACKUP_PROOF_SHA" \
  --out "$PRIVATE_RUN/apply.jsonl"
```

Add `--grant-writer-paused "<Lockjaw-env-readback-id>"` only if the grant writer is off during this run. The dry run must have had the same flag with the same id; otherwise the apply refuses with `WRITERS_STATE_CHANGED`.

Each mutation uses a fixed-policy table and complete primary keys with bound values. Deletes batch at most 100 keys with `LIMIT 100` and require the exact batch affected-row count; anonymizing updates retain exact-key `LIMIT 1` and individual affected/readback verification. Deleted-key absence checks use the same bounded batches; the only auxiliary insert is the counted synthetic sentinel. Expected affected rows are exactly the number of distinct selected delete keys, or one for an individual update. One transaction per user checks targeted drift and every planned mutation/readback, ordered children before parents using real FK dependencies read from `information_schema.REFERENTIAL_CONSTRAINTS`. This is not a fixed User-last order. FK cycles refuse rather than disabling checks. Dry planning reads both DELETE_RULE and UPDATE_RULE, including cross-schema references touching the current schema. CASCADE or SET NULL touching a planned table refuses with `UNREVIEWED_REFERENTIAL_ACTION:<table>:<constraint>`; no hidden side effect is accepted. Before apply, resolve the named constraint with the desk.

Dry planning checks unique index definitions and NOT NULL for every written column, including the sentinel insert and required missing columns. It checks unchanged rows and planned replacement values using live string collations. NULL conflicts and collisions refuse with the table/column or index name. Prefix/expression unique indexes require review instead of approximate comparison. Known sentinel legacy-field generated projections are NULL under its empty fields object; unknown generated writes require review. DEFAULT_GENERATED defaults the plan actually relies on require literal CURRENT_TIMESTAMP or CURRENT_TIMESTAMP(n), with precision 0–6 (case-insensitive, no whitespace, wrappers or other expressions). Metadata selects a fixed SQL allowlist statement; default expression text is never executed. Other implicit generated defaults refuse during dry planning with PLAN_DEFAULT_REQUIRES_REVIEW. An explicitly bound value bypasses this check because it never executes its default. These are conservative preflights, not permission to change constraints.

BLOB and VARBINARY payloads on owned tables are scanned as UTF-8 for email and user-ID copies in both discovery and rediscovery. Binary columns serialize only as SHA-256 and byte length in snapshots/commitments; their bytes are not printed or copied to receipts. Binary keys/SQL parameters are explicitly unsupported, never silently expanded into a predicate. A failure is journaled with its specific code **before rollback**. A rollback/journal/commit transport failure does not falsely certify that nothing committed. **A COMMIT timeout means outcome unknown: never replay.** No rollback is sent after it. The later scan says how it ended. Earlier users may already be committed. There is no blind mutation retry or resume. Any per-user SQL error before COMMIT rolls the user back and holds them after acknowledgment, rather than terminating unrelated users. `ER_LOCK_DEADLOCK`/1213 uses `DEADLOCK_RETRY`; `ER_LOCK_WAIT_TIMEOUT`/1205 uses `LOCK_WAIT_RETRY`; other SQL errors use `SQL_ERROR_HELD` with the original code. Stripe read timeouts before the transaction also hold locally. Only a proven rollback permits continuation from an open transaction. Normally MySQL acknowledges it. The one other case is a connection the pass closed itself after its own query timer ran out, with COMMIT never sent: that transaction can never commit, because the server rolls back a session that ends without one. The pass still proves it, by taking the person's own row lock on a new connection for up to 60 seconds, and journals `closed_connection_rolled_back`. If it can't, the run stops. No partial victim write is accepted. A failed rollback on a live connection, or any error once COMMIT has been sent, still stops for recount. Retry users need a fresh reviewed dry/apply; the readback-only command below does not retry their deletion.

Final data readback re-inventories/pins the schema, repeats the full HMAC/email/payload census with every original deleted HMAC forced into the search set, and requires zero remaining identity or email-bearing payload hits. A lifted tombstone cannot hide a deleted person's residual email. Incomplete rediscovery or schema drift fails; retained financial provider identifiers are not email matches to erase. It also requires zero original delete-set users. Held-user readback compares that user's own User, direct ownership, membership/customer-linked rows and suppression records, not unrelated rows fetched into its closure. Expected changes already committed by approved deletes are applied to that comparison, for example anonymizing a deleted inviter on the held user's membership. A held person's rows can also change because a writer did its job, such as a renewal. The pass decides which it was from its own record of the statements it sent. A row it never sent a statement for was changed by something else: that is journaled as `held_data_changed` with the tables, counted as `heldDataChanged` in `clean_readback`, and the run carries on. A row that differs from what the pass committed, or that shows a change the pass rolled back, stops the run with `HELD_DATA_READBACK_DRIFT`. For a held user who was too large, or too slow to read before the first transaction, only the bounded User/suppression anchors are compared; there is **no full heavy-closure equality claim**. The pass never sent a statement for either. Someone who ran out of time inside their own transaction, after a write, is compared in full. Its rows are excluded from all deletion writes. Held billing transitions are journaled, not fatal to completed deletes; billing unavailability is explicit. Auth, exhausted rate-limit and 5xx failures still fail the run, including here, and prevent clean certification even if some commits were acknowledged. Only clean data readback starts the backup's **7-day** destruction clock, recorded as `destroyAfter`. Failed/partial runs keep the backup. Destruction is a later custody action, never automatic here.

Lifecycle: `evidence-required -> dates-reviewed -> dry-run-pinned -> backup/branch-verified -> delete-set-recount -> per-user-lock/read/write/readback -> commit -> final-readback`. Refusal never promotes a held user. Errors go to `journal-cause -> rollback-requested -> stopped`. After an uncertain COMMIT no ROLLBACK is sent: the connection is closed, the run stops, and the later scan says how it ended. Never replay it.

## Recovery after partial apply

There is no old-receipt replay or automatic resume. Users committed before a failure stay committed; failure of user N does not imply users 1 through N−1 rolled back. Keep the backup and journal, and do not start its destruction clock on a stopped run.

1. Verify journal commit acknowledgments and actual DB readback, including uncertain commits. Rediscover with the prior deleted HMACs as well as current active tombstones; any residual personal payload requires review, not just a zero User count. Record already-erased users from the prior plan/journal separately, never add them back to the remainder.
2. Capture fresh Rails evidence bound to the newly discovered candidate handoff. An old receipt must refuse: it no longer matches the candidate/delete set.
3. Produce and review a new receipt for only the remainder. Its delete count plus the prior journal's verified committed count must equal the original approved set, or explain the changed hold/drift before asking for approval.
4. After the new specific go and custody/backup checks, apply only that remainder. Reuse the existing valid synthetic sentinel if required; do not count or touch already-erased users again. Keep the original journal, old receipt and new receipt together.

### Readback-only continuation, never deletion replay

Every apply that got as far as `apply_started` saves a SHA-pinned `<out>.readback-sealed` plan (mode 0600), whether it ended clean, pending or stopped. It contains, encrypted, the deleted rows and the expected held snapshots. Retain it with the original receipt and journal until the later scan is done. Then destroy it with the backup, no later than `destroyAfter`: it is a copy of what was erased. If [a second scan](#the-writers-stay-on) is due, it stays until that one. **Before it goes, all of this has to be true, or Piston has agreed in writing:** the last scan says done for everybody, every row that any scan ever listed under `left`, `links` or `disputed` is settled, and somebody has looked for the address of everybody counted in `addressNotSearched`. That goes for the private number file too. Then both go right away.

With a fresh read-only source proof, rerun **only checks**, not the old apply:

```sh
pnpm erasure:cb --readback-only "<apply.jsonl.readback-sealed>" \
  --readback-sha "<exact-file-sha>" \
  --source-proof "<fresh-reader.json>" --source-sha "<reader-file-sha>" \
  --out "<new-readback.jsonl>"
```

The version-3 authenticated readback plan binds source/schema, original receipt SHA, prior guard evidence, the writers' state, every change that was rolled back, the one person whose COMMIT got no answer, and a captured journal. Plans from earlier versions are refused. Resume validates that its approved subjects and commit acknowledgments account for the exact saved deleted set. It computes `remainingDeleteUsers` from those journal events, not a hard-coded zero. Deferred, retry-held and vanished approved subjects without a commit acknowledgment still count. They produce `readback_incomplete`, exit 2 (or fault exit 4), no `clean_readback`, no cleanup permission and no destruction date, even if all completed deletes verify cleanly. Resume verifies deleted-key absence, current full email/user-ID rediscovery and held data, by the same rule as above. Budget expiry stays pending, as does a held person whose rows change while they are being read. This path opens read-only, has no mutation calls and does not retry deferred deletes. If one person's COMMIT got no answer, it first reads that person's `egghead_User` row and says how it ended in `unanswered_commit`. With `"deleted":true` they get every check a deleted person gets, including the sealed keys. With `false` they count as not deleted, and the scan goes on with the others. Neither `HELD_DATA_READBACK_DRIFT` nor `readback_incomplete` answers that question. `--readback-only` refuses `--rails-evidence` or `--rails-sha` with `READBACK_RAILS_EVIDENCE_NOT_USED`: it verifies the saved plan and current database state, not fresh Rails or billing facts. Successful resumed DB readback records `heldBillingChecked:false`; it does not invent a new Stripe proof. Deferred/rolled-back subjects need a fresh dry plan and specific authorization to delete. A new full data-discovery pass can still exhaust a global source/scan window; per-user holding does not certify a partial global census.

The native partial-failure test commits user 1, fails user 2, proves old receipt refusal and the count reconciliation, then applies only user 2 through a fresh receipt. Both need non-null financial buyer references: the sentinel is inserted once, then verified rather than duplicated. This proves the local recovery protocol, not a live recovery authorization.

## Custody dry-run limits and owning systems

A native 500-progress-row user now passes the default cap and actual apply; low round-trip caps hold that same size. Native composite-key tests also prove ≤100-key batching, unchanged/missing-row drift refusal, exact affected-row and absence verification, rollback after partial batch mismatch, and an unrelated user's row remaining writable while the batch locks are held. This is local proof, not a remote latency guarantee.

- **Paging/query plans (Q2.3):** native fixtures are not Vitess proof. Lockjaw measures first/middle/later keyset pages, examined rows versus returned rows, range/index use (including composite row-constructor predicates), per-target lock cost and complete scan time on the actual read-only dry run. Record findings and lower the row cap/stop for a revised plan if the assumptions fail; no production-scale paging performance is claimed here.
- **Outside this scanner (Q2.10):** unprefixed tables other than the six named owned writer tables, opaque/hashed view identities, Redis/outboxes, Typesense and analytics are not certified by CB clean readback. The desk assigns their coverage to the Rails erasure path and suppression owner. Obtain their own coverage/unlink receipts; do not interpret this app-scoped receipt as proof of those stores. The existing suppress → drain → outbox purge → view unlink dependency still belongs to those owners.
- **Writers on (Q2.11):** the pass no longer depends on quiet writers. Row locks can't prevent inserts after a snapshot, so a second connection reads each person again before COMMIT and the final scan covers the rest. Local tests prove this on MySQL 8. On PlanetScale, Lockjaw first checks that the second connection's session reads committed rows. Its behaviour under PlanetScale's own query time limit is unproven. Schema changes still have to wait.
- **Custody authenticity/transport (Q1.6/Q1.7):** a JSON `role`, `verifiedBy` or environment operator label is not authentication. Lockjaw independently verifies the actual credential grants/branch, TLS, backup/restore/readback existence and binding, and the re-query-verified source authority. Lockjaw also prepares and verifies the documented encrypted private-bundle/ECS transport during the dry-run rehearsal. These have not been performed by this code lane; file SHA checks alone do not prove them.
- **Shared runtime guard (Q2.7):** Gratis owns PR 110's sentinel checkout/webhook/grant integration. The desk allows this lane's verified local import of `11abd4e` while PR 110 is still in review. At landing, **whichever PR merges second** merges main without rewriting history and proves an empty diff for `packages/core/src/erasure-sentinel.ts`, its test and `packages/core/package.json`. The desk enforces this; do not wait for PR 110 merely to report the code packet. No runtime guard implementation belongs to this erasure lane.

## Verification and boundaries

`pnpm erasure:cb:mysql-test` runs native MySQL table-policy tests and the CLI suite. It requires a dedicated local Unix socket or an explicitly loopback-only disposable URL. It never consumes `DATABASE_URL`. Fixtures create/drop only uniquely named fixture databases. The CLI happy-path test launches the actual entry point in a child process with a test-only fetch preload; it never calls Stripe. The existing `db-tests` MySQL-service job runs the core sentinel Vitest test, contracts and this native suite. Its paths include all `packages/core/**`, subscription guard/migration consumers and workshop checkout, along with erasure code/schema/config changes.

`pnpm erasure:test` includes Stripe/schema/receipt contracts and a plain-Ruby fixture run of the actual exporter, Ruby syntax checks, shared normalization/HMAC vectors for case/whitespace/plus tags/Unicode, Node decryption of fresh Ruby output and a committed Ruby-generated encrypted fixture, plus sanitized association-failure/logger-restoration proof. These model stubs do not prove live Rails scope/schema. CI ensures Ruby is available and triggers on helper/vector/fixture changes. Run `pnpm check`, native tests, Ruby syntax and workflow lint before commit. Live PlanetScale scale/TLS/grants, real Stripe response/rate behavior, concurrent writers and the Rails/Axiom read still require the routed operator proof. Fixtures do not certify those.

The provider-copy and restore findings remain in the first packet's report. Customer.io suppression is conditional; Kit's directly enqueued sync is disabled; Typesense, historical analytics and log purge are not guaranteed by Rails deletion. The Rails archive's latest-erasure scrub gate does not enforce arbitrary RDS/PlanetScale restores. Restore-rule owner: **Sieve, `egghead/suppress`**. The proposed Rails-to-CB notification/access-delta follow-up is still separate work, not built or deployed by this packet.

View identity retention is a separate activation boundary. The approved view writer retains anonymous lesson/time/delta/paid facts, but viewer key, source-view key and identity fingerprint must be removed. Its activation sequence is: suppress both sides, stop/drain in-flight captures, purge the source Redis outbox (queued and held operation IDs), then call destination `unlinkViewIdentity`. This CLI does not wire or invoke those new privileged actions. Production activation remains off until the desk has proof of the whole sequence; distinct viewer counts may drop.
