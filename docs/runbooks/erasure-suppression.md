# Erasure suppression after Rails

`egghead_ErasureSuppression` holds HMAC-SHA256 hex digests, their source, load time, sign-in allowance state, and audited lift timestamps. It contains no addresses. The loader appends hashes; the web app can reserve a one-use form allowance and record a verified self-sign-in lift without deleting the row. Apply `scripts/sql/erasure-suppression.sql` manually; builds and deploys do not apply DDL. The table definitions remain explicit subpaths rather than joining the deployed-schema exports, so schema tools do not mistake this pending manual migration for deployed state. A separate contract checks those definitions against the pending DDL; the live-schema snapshot stays unchanged.

## Runtime policy

Lease the existing Rails key into `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` for both apps and every import process. Preserve its bytes. A replacement key would not match existing hashes.

**Never change this key without a plan for the rows already on the list.** They can't be converted, because the list has no addresses. Until every one of them is hashed again from its address, the live site and every import would treat those people as if they had never asked to be deleted. The access import notices part of this: see [People on the block list](../../scripts/access-delta.md#people-on-the-block-list).

Normalization matches Ruby's default `String#strip.downcase`: strip ASCII whitespace and NUL, preserve non-ASCII whitespace, then apply non-contextual Unicode lowercase. This is not JavaScript `trim()` or a new email canonicalization rule. The digest and predicate use async Web Crypto in Node and Edge. Await their results; token and import tests cover both true and false results. Each checker imports its non-extractable HMAC key once per key configuration.

| Condition              | Imports                                                                                                    | Mail                                                                                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Active hash matches    | Skip progress/feed rows; refuse access run; block cold recovery                                            | Refuse delivery and verification tokens, except the one form-scoped allowance below                                                                                       |
| Hash is lifted         | Held, except progress and feed rows of the Rails account the lift names (below)                            | Generic mail and SDK tokens still refuse; an account lift is not mail consent. The exceptions are two emails from the pricing page and those of a team invitation (below) |
| Key missing or empty   | Import no new rows                                                                                         | Refuse with `erasure_suppression_key_missing: send_refused count=1 alert=erasure-suppression-key-missing`                                                                 |
| Table/lookup fails     | Stop before writes                                                                                         | Stop, do not silently allow                                                                                                                                               |
| Import address missing | Progress/cold skip or refuse; access retains unresolved-identity holds and checks current target addresses | Not a supported recipient                                                                                                                                                 |

Generic mail fails closed when the key is missing. Its fixed warning contains a count, never an address, digest, key or provider payload. It ends in `alert=erasure-suppression-key-missing`, so the log monitor that reads `alert=` lines raises it. Refused sign-in and sign-up write the same alert with `access_refused` in place of `send_refused`. On web, login-only sign-in checks its configuration first: `alert=login-only-config-incomplete` means one of `AUTH_SECRET`, `AUTH_DATABASE_URL`, `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`, `SEND_EMAILS` (must be `true`), `POSTMARK_API_KEY` or `POSTMARK_FROM_EMAIL` is missing, and `alert=login-only-database-target-invalid` means `DATABASE_URL` and `AUTH_DATABASE_URL` aren't two different users on the same database. A caller's suppression callback may only add restrictions; it cannot replace the mandatory generic ledger check. A configured key with an unavailable table also fails closed. The named Auth.js requested-link capability is separate: ordinary account access may honour a lift, and only the private nonce-validated self-service flow may use its form allowance. Generic mail cannot select that capability. The separately owned renewal-notice seam is not a general mail exception and is not expanded by this closure. **The self-service follow-up must merge and be deployed before the suppression list is loaded.** Before enabling the list, Lockjaw verifies the matching manual DDL, both lift-aware app versions, the unchanged key, and load/readback. An automatic preview build is not a live load or a live behavior proof.

### Sign-in and re-registration

Re-registration is allowed, as in Rails. **Leave `EGGHEAD_ERASURE_BLOCK_REGISTRATION` off.** A stranger typing an erased person's address must not restart ordinary mail. The approved own-form flow has two steps:

1. The validated `signInWithEmail` server action reserves an allowance for an active suppressed address, valid for 15 minutes. An atomic conditional update limits reservations to one per address per rolling 24 hours, whether or not the email is opened. Repeated attempts send nothing. They run the same Auth.js server action in a private no-persist/no-deliver instance, producing the same redirect status, target, serialized cookie headers and redirect payload shape as an ordinary send. A separate direct redirect would expose the limit through a different URL and missing callback cookie. A missing key does not authorize generic mail or an unproved account-access operation.
2. Only that form request receives an in-memory capability bound to its nonce. Its private Auth.js instance can claim the allowance and insert exactly one verification token in one transaction, then send exactly one verification email. The link also expires after 15 minutes. Auth.js normally runs token persistence and provider delivery concurrently; the capability memoizes the same token operation and waits for persistence before delivery. No nonce or capability is sent to the browser or put in the URL.

The generic token adapter, public Auth.js email endpoint, invites, lifecycle mail, broadcasts and imports never consult or consume the allowance. They remain blocked while the entry is active. The allowance is **not** an address-wide suppression bypass.

Only Auth.js's completed email sign-in callback, after verifying and consuming the link, sets `liftedAt` and `liftedSource = 'self sign-in'`. Its `verificationRequest` callback cannot lift. The row, original source and load timestamp remain. A structured `erasure_suppression_lifted` log contains only time and source, no address, hash, token or nonce. Replayed or invalid links do not add a lift. Only explicitly named account-access lookups may honour the lift. Generic sends, SDK verification tokens and imports retain the tombstone; a lift timestamp alone is not source-bound import proof.

**The one exception is the progress and feed-token imports.** They take a lifted address's row when the lift names the Rails account the row belongs to (`railsReturnedUserId`), by the same rule as the access bridge (`apps/web/src/access/account-lift.ts`). The Rails address and the matched CourseBuilder address must each be unlisted or lifted for that account. A lift for another account, one from a sign-in, a future lift, or a new erasure since keeps the row out. The deleted account's own rows stay out. Cold recovery and the access run still hold every lifted address.

**Checkout and the pricing page's form treat a lifted address as open for the account it has here, and for nobody new.** Without an account, or after a new erasure, it stays suppressed. With one, every ordinary rule applies: a running plan elsewhere, an unpaid invoice or a dispute refuses as it does for anyone. Someone buying for themselves on egghead.io then gets one of two emails from the form, the sign-in link or the note that we have their payment. Both go through `sendAccountEmail`, which reads the row again just before the mail and also refuses an address whose `source` is `support_do_not_contact`, lifted or not. A team purchase we hold, or the old checkout selling again after a rollback, still sends a lifted person nothing.

**A team invitation follows the same rule.** The invitation a team owner sends, and the sign-in link or the short note someone gets when they ask for a link on it, also go through `sendAccountEmail` when the lifted address has an account here. The owner's page says the invitation was sent even when the block list refused it. If the mail service or the look for the account fails, it says the invitation couldn't be sent.

Every other email keeps the generic check. Use `sendAccountEmail` for nothing else.

### Somebody whose address is still blocked

Somebody can have had an account deleted and have another one with the same address, or want one. The block is on the address, so it keeps them out too. **`EGGHEAD_BLOCKED_PEOPLE_BACK=1` on egghead.io lets whoever reads the address's mail lift it.** It also needs `EGGHEAD_OLD_ACCOUNTS_BACK=1`. Any other value is off: a request then reads and sends what it did before, and a link already sent does nothing.

**Only the emailed button lifts, never the request.** The email is the ordinary sign-in email, and it goes in three cases:

| They ask                   | and have                                                | The button                                             |
| -------------------------- | ------------------------------------------------------- | ------------------------------------------------------ |
| on our sign-in form        | an account here that the old site lists at this address | lifts the block and signs them in                      |
| on our sign-in form        | no account here, and one free one on the old site       | also makes their account here, with its old number     |
| on the pricing page's form | either of those, or no account anywhere                 | does the same, and goes on to the plan they had chosen |

Everybody else at a blocked address hears nothing, as before:

- **Somebody who asked never to be contacted** (`support_do_not_contact`). They get no email, and no link lifts that row.
- **An account here that the old site doesn't list at this address.** That is what is left of the deleted one until the deletion pass takes it.
- **An old account, here or not, when the last list from the old site was taken before the block.** It can be the very one that is being deleted. [The next load](./erasure-cb-pass.md#accounts-at-a-blocked-address) settles it.
- **Several old accounts and none here, or a plan that still runs on the old site.** On the sign-in form nothing goes. The pricing page's form sends its usual short note, which names Support.
- **Whoever paid and waits for Support.**

What holds it together:

- **The page tells nobody.** Everything about a block is read after the response, so the page, its status and its timing are the same for every address. The public Auth.js route offers nothing.
- **The link names the block it is for**, by the block's `createdAt` and `reErasedAt`. A later deletion changes those, so every link from before it is dead. The pass also deletes the link's row.
- **One transaction** locks the account, holds the link's row, and lifts the block (`liftedSource = 'self sign-in'`). If any of it fails, nothing has changed. A deletion that runs at the same time comes either before all of it or after.
- **`railsReturnedUserId` and `railsReturnedAt`** are set only when exactly one old account is at the address and it is theirs. Only then does the lift count for imports.
- **It is no yes to marketing email.** A no from before moves to a new account, as at any sign-up.
- **Three emails a day** for one address, counted with those of [an old free account](../../apps/web/LOGIN-ONLY-CANARY.md#old-free-accounts). The log has `{"event":"auth.blocked_address","outcome":"…"}` with the same outcomes and nothing about the person.

**If they ask to be deleted again, page Piston first. Until Piston answers, don't re-arm and don't delete them in Rails.** Their lift has to end before the deletion, as after any other: [the check, then `erasure:rearm`](./returned-payer-lift.md#once-a-lift-is-active-every-later-deletion). It works the same for a lift from this button. It closes the address again and ends every link. **If they came back with a first account here, ask first which account they mean:** the re-arm locks them out of the new one ([what to do](./returned-payer-lift.md#a-first-account-here)). **A [direct request](./erasure-cb-pass.md#reviewed-direct-requests) can't follow it yet:** the address already has a row on the block list, so it refuses with `NATIVE_REQUEST_ALREADY_SUPPRESSED`. A deletion in Rails doesn't help an old member either: any session row here, even an expired one, holds them.

**Before switching it on:** load the list of old accounts with `canContact` and `ownOptOut` in the export ([how](./erasure-cb-pass.md#accounts-at-a-blocked-address)). Without that load, everybody with only an old account still looks like a stranger. **To take it back,** take the setting out and deploy. Accounts and lifts that were made stay.

State model: `suppressed → allowance → link_pending → lifted`. Allowance expiry returns to suppression but does not reset the daily quota. Token-insert failure rolls back its claim; delivery failure does not authorize another email that day. The builder currently exposes Egghead OAuth rather than its own email-entry form and gets no allowance path; its generic mail lookup retains all tombstones, while its separately named account-access predicate may honour a lift.

Production wiring proof: `pnpm auth:wiring:contract` calls the real form function, NextAuth, `getCourseBuilderAdapter`, the app's `courseBuilderConfig` plus published `@coursebuilder/email/send-server-email`, and `importProgressBatch` without an injected suppression predicate. Only external request context and HTTP/database transport boundaries are replaced locally. The access CI job runs the same harness on a newly created disposable MySQL database, including the actual `inviteTeamMember` action with real auth/session/team/ownership/store code and an ordinary-send positive control. No app module or suppression guard is mocked. The test setup refuses existing/shared databases and never contacts live mail or Stripe services.

Generic mail closure proof: `pnpm email:contract` checks the actual sender and published SDK with only external SQL/HTTP boundaries replaced, including missing-key refusal, callback composition, NFC-resolved stored recipients and PII-free previews. `pnpm erasure:test` includes the Customer.io producer fence and the reviewed dynamic-transport inventory in `scripts/contracts/dynamic-outbound-transports.json`. New dynamic-transport files need a reviewed reason. Changes inside an inventoried file still rely on code review, not a whole-file hash. No Customer.io producer is enabled; future identify adapters must enter the guarded `apps/web/src/coursebuilder/customer-io.ts` seam.

The requested-link sender is private to the Auth.js provider closure. It takes only recipient and magic link; its subject/template and suppression authority cannot be supplied by a general caller. `scripts/contracts/auth-capabilities.json` lists the three Auth-owned access-adapter callers and the narrower provider/facade callers, each with a reason. The checker-backed gate accepts only explicit capability references at reviewed Auth consumers. A TypeScript Program resolves declaration and consumer symbols, including local declarations exported later; a same-name local or destructured parameter is not the consumer. Supplied caller source overlays disk, but cannot replace trusted producer or consumer declarations; those declaration texts, including exported implementations, must match disk. Installed-package overlays are refused. Synthetic fixture producers use nonexistent paths. Shorthand object values and local export specifiers resolve to their value symbols, not property or export-label symbols. Unknown identities fail rather than relying on a list of leak patterns. It rejects aliases, indirect calls, forwarding and unknown module acquisition across production app and package source. Full Auth.js configs and their factories are fenced too. Exact, uniquely matched AST statements in `scripts/contracts/auth-capability-reviewed-sites.json` preserve the existing own-form and identity-lookup sites that PR 121 owns. These are not file-wide exemptions: changed or duplicated statements fail, imported dependencies retain their checked symbol identities, and reviewed local aliases remain fenced outside those statements. The exact four build/test configs in `scripts/contracts/auth-capability-config-exclusions.json` are excluded from runtime loader syntax checks only after a checker dependency-graph proof rejects direct or transitive access to capability definitions or consumers. New configs remain fenced by default. In excluded configs, module globals may only write `module.exports`, and bare `require` may only take a literal module. Other references to `module`, `require` or `globalThis` fail, including aliases and computed access. The two test configs use `import.meta.resolve` to locate the SDK and a constant path-only loader solely for literal `.resolve` calls; that loader cannot be aliased, exported or executed. The inventory records each excluded config and its reason. Tighten the temporary sites after PR 121 lands. The web and builder SDKs and builder Inngest middleware receive only the shared secret, never the Auth.js adapter, provider callbacks or full config. The builder projects the actual secret selected by Auth.js, including rotation arrays, rather than reimplementing its environment precedence. The installed-runtime scan and real SDK magic-link action regression require review before broadening that contract. Token persistence and awaited enqueue hooks do not preserve permission: the generic boundaries recheck before handing control to delivery. The SQL-backed self-service regression reserves and persists the allowance, uses the real private provider and real lift writer, then proves access is restored while generic mail remains refused.

## Audited paths

- Web Postmark: `apps/web/src/coursebuilder/email-delivery.ts`, including team invitations in `app/team/actions.ts`. `sendAccountEmail` in the same file is for the pricing page's form (`signup/native-signup-defer.ts`), the sign-in link or the short note someone gets when they ask for a link on a team invitation (`subscriptions/team-invite-signin.ts`) and the invitation itself (`app/team/actions.ts`). `sendReturnEmail` is only for the link that lifts a block and the pricing page's note instead of it (`signup/old-account.ts`, `signup/native-signup-defer.ts`). It refuses nobody but `support_do_not_contact`, so its caller has to have found a block that its owner may lift.
- Web Auth.js: `apps/web/src/coursebuilder/email-provider.ts`, checked before user lookup and rendering.
- Builder staff sign-in checks the recipient in `apps/builder-egghead/src/server/staff-sign-in.ts` and again in `coursebuilder/send-email.ts` before delivery.
- The unregistered Builder signup handler sends mail through `user-created.ts` and `coursebuilder/send-email.ts`. The check runs inside the send step on every attempt.
- Published CourseBuilder server/commerce/subscriber mail: verification-token guards in both DB adapters. The pinned `@coursebuilder/email/send-server-email` creates a token before sending directly to Postmark, bypassing the provider's custom callback. A regression test exercises its published token-creation path.
- Access delta, identity pass, top-up, and resume: `scripts/access-delta-run.ts` checks source addresses before apply; `apps/web/src/access/rails-access-delta-store.ts` checks mutation recipients inside each transaction. A match refuses the reviewed run rather than silently changing its signed plan or dropping dependent grants.
- Progress CLI and per-user import: `apps/web/src/progress/import.ts` filters the Rails source before matching, then checks both that address and the matched CourseBuilder address before planning progress. Matching by legacy Rails id does not bypass the target check. The receipt reports `users.suppressedByErasure`.
- Cold recovery: `apps/web/src/access/cold-projector.ts` checks current and archived addresses before reading or inserting grants. Its store must supply the current proved address inside the claim transaction.
- Legacy feed-token import: `apps/web/src/feeds/token-import-run.ts` checks the Rails source email HMAC and the matched CourseBuilder address before upserts. An unset key, old export without source HMACs or malformed source HMAC refuses the sync before any target connection, upserts or absent-row revocation.

Every path uses `isImportIdentitySuppressed` in the shared core. A match on either side refuses that identity. A missing required email or source HMAC also refuses it. Null, empty and whitespace-only addresses after Ruby-compatible normalization are missing evidence, not a digest candidate. They are held before progress identity matching or any grant/token writes; the shared HMAC primitive refuses an empty normalized address. Access source preflight still leaves null or blank source-email identities held by its planner; each actual mutation checks its current recipient in the write transaction.

Imports read one hash-list snapshot per source run or batch, not one query per source row. If someone in it is listed, progress and feed imports read the lifts once as well; a missing column or an unreadable lift stops them before writes. Access mutation guards and mail lookups read the current table. Existing rollback commands are not fresh imports.

## Operator export and load

Do not run these steps during implementation. An approved operator owns the live export, manual DDL, load, and readback. Never attach the hash file to a PR or print its contents.

1. Create a mode-700 private output directory outside every checkout. Use a new file name for each export.
2. Load the Rails read-only URL from the migration investigation's `.env` through Node, not a shell. From this repository:

   ```sh
   node --env-file="$MIGRATION_ROOT/investigation/.env" --import tsx \
     scripts/erasure-suppression-export.ts "$PRIVATE_OUTPUT/suppression-hashes.txt"
   ```

   The subprocess receives connection variables only, not unrelated secrets. It uses `default_transaction_read_only=on`, `BEGIN READ ONLY`, and a local read-only setting. It selects only distinct `email_hmac` values, skipping null/empty legacy hashes. Malformed/empty output fails. The hash-only file is mode 600 and cannot overwrite an existing file. Output is a count only.

3. Validate locally. This dry-run opens **no database connection**:

   ```sh
   pnpm exec tsx scripts/erasure-suppression-load.ts \
     --file "$PRIVATE_OUTPUT/suppression-hashes.txt"
   ```

   Record the count and canonical-file SHA256. Compare the count with the fresh read-only Rails export. Investigate differences; a historical count is not freshness proof.

4. **Do not load until the self-service follow-up has merged and both app versions are deployed.** Inspect the approved target's columns. For a new table apply `scripts/sql/erasure-suppression.sql` manually. For a table already created from PR 88's original three-column DDL, apply the separate additive `scripts/sql/erasure-self-service.sql` instead. Do not apply both scripts to a new table or rerun an ALTER whose columns already exist. Verify all six allowance/lift columns separately. Do not use production `drizzle push`.
5. Lease the target `DATABASE_URL` into a fresh process, separate from the Rails export environment. Set the actual `EGGHEAD_RUNTIME`; beta also needs `EGGHEAD_BETA_DB_APPROVED=true`. Do not change runtimes to bypass guards.
6. After explicit load approval:

   ```sh
   EGGHEAD_ERASURE_SUPPRESSION_LOAD_APPROVED=true \
     pnpm exec tsx scripts/erasure-suppression-load.ts \
       --file "$PRIVATE_OUTPUT/suppression-hashes.txt" \
       --apply --confirm-database "$APPROVED_DATABASE_NAME" \
       --expect-sha256 "$REVIEWED_FILE_SHA256"
   ```

   The loader preserves the target allowlist and database confirmation. Its separately approved maintenance connection writes only the suppression table, including on application beta. It does not enable commerce writes. An explicit `EGGHEAD_DB_READ_ONLY=true` still refuses the load. Inserts and readback run in one transaction, in serial batches of 500. Duplicates retain their source/date and every lift/allowance field. The receipt includes `liftedInReplay`, a count of lifted HMACs present in the historical replay, without values. The loader never deletes rows, clears a lift or treats omissions as unsuppression.

7. Require the committed loader receipt with matching digest and verified count. Reruns are idempotent. Lease the same existing key into both apps and import jobs. Privately verify Ruby/Node digest agreement with an invented known-answer address; do not print a key or real address, or send live mail as a probe.
8. Before stopping Rails, repeat export and append-only load after intervening erasures. Rails-off waits on a fresh final sync, verified keys, and the deployed two-step self-sign-in behavior. Future erasures append the same normalized HMAC through an approved privacy workflow. Before erasing a newly confirmed subject, run `pnpm erasure:lift-check --hashes <private-subject-hashes-file>` with a reader lease; active lifts cause nonzero exit and require the [explicit approved re-arm](./returned-payer-lift.md#explicit-approved-re-arm). Its completed Axiom/custody receipt event must be strictly after the lift. Historical bootstrap/top-up never re-arms; capture time proves no new erasure. Re-erasure produces the same HMAC, so top-up alone cannot detect it. [Once a lift is active](./returned-payer-lift.md#once-a-lift-is-active-every-later-deletion), every deletion by hand needs that check first, and lifted rows are compared with new deletions once a day. Unconfirmed asks and a missed check remain residuals. This adds no public erasure endpoint.

## Imports and erasures

**Don't start a progress or feed import while an erasure runs, or the other way round.** An import reads the list once per batch, so it can write back someone whose address was added after that read.

For a member with a lift, the import checks for itself: it reads the lift again in the write transaction and locks it. If the lift has ended, it stops with "A lift ended during this import". Run it again.

## Fresh feed-token export after this change

**Old feed exports cannot be used for the next import.** The importer requires the current four-column source-HMAC header independently of row validation. Every nonempty data row must contain valid source-HMAC proof before any other validation can reject it. A missing or malformed HMAC on an invalid-token row refuses the whole sync before the target connection or absent-row revocation. Header-only legacy exports and headerless files are refused; an empty current-format export is separately refused as having no valid rows. They have token/email SHA256 but no Rails source email HMAC. A SHA256 cannot be converted back to the address or to the keyed suppression digest. Obtain a fresh export even if an old file otherwise parses successfully.

Lockjaw runs `scripts/rails-export-feed-tokens.rb` **inside the Rails application** under its existing approved environment. The script reads `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` from the Rails process environment, applies Ruby `email.strip.downcase`, and computes `OpenSSL::HMAC.hexdigest('SHA256', key, normalized)` there. The key stays in that process; it is not an argument, CSV field, log or transferred output. Do not run this script against a live system as part of implementation or preview verification.

After review and explicit export approval, in the Rails application:

```sh
bin/rails runner /approved/path/rails-export-feed-tokens.rb /private/new-feed-export.csv
```

The export runs in a repeatable-read, explicitly read-only Rails transaction. The output columns are `rails_user_id,token_sha256,email_sha256,email_hmac`. Only the Rails id and hashes leave Rails. The exclusive mode-600 file never overwrites a file; missing source emails or an export failure remove this attempt's partial file. Require the successful count-only completion receipt before using it. Transfer the completed file through the approved private channel, never attach it to a PR. The historical SQL export constant and old two/three-column CSVs are diagnostic references only, not valid input for a new sync.

Run the existing feed-token dry run on the fresh file, review its match/revocation counts, and obtain the existing live-load approval before `--apply`. Source HMAC evidence uses the same unchanged key as the target suppression list. Suppressed rows are excluded from matches; existing full-sync absent-row revocation and its mass-revoke guard remain in force.

**Read two counts in the dry run before `--apply`:**

- `suppressedByErasure`: members the suppression list keeps out. The sync revokes their token, which is right for someone erased.
- `liftedButHeld`: members with a lift that isn't enough for the import. Either it covers only one of their two addresses, the one in Rails or the one here, or it came from a sign-in, which names no Rails account. **If `activeTokens` is above 0, stop.** The sync would switch off a working feed for that many members. Run `pnpm returned:lift` for the address that is missing a lift, or that has one from a sign-in. If the sync already ran, do that and import again: the same feed URL then works again.

A listed member can still have a working feed. An erasure deletes the token only when it deletes the account, and the pass holds some accounts back.

Offline exporter verification: `ruby scripts/rails-export-feed-tokens.test.rb` uses synthetic users with no Rails/database and checks HMAC parity, private output, overwrite refusal, incomplete-file cleanup and missing-key refusal.

## Rollback

Keep the table and every hash. Never delete privacy tombstones to roll back code. If deployment fails, revert the app commit, pause Rails imports, and retain Rails enforcement until the replacement is verified. Keep the registration switch off. Do not roll back to the earlier all-magic-links-blocked behavior while the list is active; pause the load or coordinate an approved privacy-safe rollback first. Removing the HMAC key is not rollback: it refuses generic mail, SDK tokens and imports rather than granting permission.
