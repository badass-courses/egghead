# Erasure suppression after Rails

`egghead_ErasureSuppression` holds HMAC-SHA256 hex digests, their source, load time, sign-in allowance state, and audited lift timestamps. It contains no addresses. The loader appends hashes; the web app can reserve a one-use form allowance and record a verified self-sign-in lift without deleting the row. Apply `scripts/sql/erasure-suppression.sql` manually; builds and deploys do not apply DDL. The table definitions remain explicit subpaths rather than joining the deployed-schema exports, so schema tools do not mistake this pending manual migration for deployed state. A separate contract checks those definitions against the pending DDL; the live-schema snapshot stays unchanged.

## Runtime policy

Lease the existing Rails key into `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` for both apps and every import process. Preserve its bytes. A replacement key would not match existing hashes.

Normalization matches Ruby's default `String#strip.downcase`: strip ASCII whitespace and NUL, preserve non-ASCII whitespace, then apply non-contextual Unicode lowercase. This is not JavaScript `trim()` or a new email canonicalization rule. The digest and predicate use async Web Crypto in Node and Edge. Await their results; token and import tests cover both true and false results. Each checker imports its non-extractable HMAC key once per key configuration.

| Condition              | Imports                                                                                                    | Mail                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Active hash matches    | Skip progress/feed rows; refuse access run; block cold recovery                                            | Refuse delivery and verification tokens, except the one form-scoped allowance below                                   |
| Hash is lifted         | Exclude and count access identities; progress/feed/cold still skip or refuse                               | Only requested sign-in links may resume; marketing/lifecycle/invitations/identify stay refused                        |
| Key missing or empty   | Import no new rows                                                                                         | Non-transactional mail/identify refuse with `count=1` warning; requested links retain compatibility outside beta auth |
| Table/lookup fails     | Stop before writes                                                                                         | Stop, do not silently allow                                                                                           |
| Import address missing | Progress/cold skip or refuse; access retains unresolved-identity holds and checks current target addresses | Not a supported recipient                                                                                             |

Only standard-mode requested sign-in links retain missing-key compatibility for an existing, normalized-exact user. The full request, token, send, verified callback and session path may run; no new user may be created. OAuth and webhook creation refuse with an address-free reason. Startup raises a production/beta alarm instead of turning an existing user's standard email login into a general outage. Opted-in beta auth retains its stricter writer/facade and still requires the key. This is degraded operation, not proof that suppression works. All non-transactional sends and Customer.io identify refuse on a missing key and emit one address-free `erasure_suppression_key_missing: non_transactional_refused count=1` event per refused check. Aggregate these events as a refusal counter; never log addresses, hashes or tokens. A configured key with an unavailable table fails closed. **The self-service follow-up must merge and be deployed before the suppression list is loaded.** Before enabling the list, Lockjaw verifies the matching manual DDL, both lift-aware app versions, the unchanged key, and load/readback. An automatic preview build is not a live load or a live behavior proof.

### Sign-in and re-registration

Re-registration is allowed, as in Rails. **Leave `EGGHEAD_ERASURE_BLOCK_REGISTRATION` off.** A stranger typing an erased person's address must not restart ordinary mail. The approved own-form flow has two steps:

1. The validated `signInWithEmail` server action reserves an allowance for an active suppressed address, valid for 15 minutes. An atomic conditional update limits reservations to one per address per rolling 24 hours, whether or not the email is opened. Repeated attempts send nothing. They run the same Auth.js server action in a private no-persist/no-deliver instance, producing the same redirect status, target, serialized cookie headers and redirect payload shape as an ordinary send. A separate direct redirect would expose the limit through a different URL and missing callback cookie. Missing-key standard requested mail retains only the existing-user degraded allowance; it does not permit new-user registration or an opted-in beta-auth bypass.
2. Only that form request receives an in-memory capability bound to its nonce. Its private Auth.js instance can claim the allowance and insert exactly one verification token in one transaction, then send exactly one verification email. The link also expires after 15 minutes. Auth.js normally runs token persistence and provider delivery concurrently; the capability memoizes the same token operation and waits for persistence before delivery. No nonce or capability is sent to the browser or put in the URL.

The generic token adapter, public Auth.js email endpoint, invites, lifecycle mail, broadcasts and imports never consult or consume the allowance. Invites, lifecycle mail, broadcasts, generic SDK token creation and imports stay blocked even after an account lift. The allowance is **not** an address-wide suppression bypass.

Only Auth.js's completed email sign-in callback, after verifying and consuming the link, sets `liftedAt` and `liftedSource = 'self sign-in'`. Its `verificationRequest` callback cannot lift. The row, original source and load timestamp remain. A structured `erasure_suppression_lifted` log contains only time and source, no address, hash, token or nonce. Replayed or invalid links do not add a lift. Only the named requested-sign-in-link paths respect an existing account lift. Marketing/lifecycle/invitations, external identify, generic SDK mail and all import lookups retain every tombstone, including lifted rows. This packet grants no new lift authority, consent or live execution permission.

State model: `suppressed → allowance → link_pending → lifted`. Allowance expiry returns to suppression but does not reset the daily quota. Token-insert failure rolls back its claim; delivery failure does not authorize another email that day. The builder currently exposes Egghead OAuth rather than its own email-entry form and gets no allowance path. Its SMTP requested-link provider uses account-lift-aware checks, but the generic SDK token path remains all-tombstone and fail-closed; this change does not install a new public SMTP sign-in route.

Production wiring proof: `pnpm auth:wiring:contract` calls the real form function, NextAuth, `getCourseBuilderAdapter`, the app's `courseBuilderConfig` plus published `@coursebuilder/email/send-server-email`, and `importProgressBatch` without an injected suppression predicate. Only external request context and HTTP/database transport boundaries are replaced locally. The access CI job runs the same harness on a newly created disposable MySQL database, including the actual `inviteTeamMember` action with real auth/session/team/ownership/store code and an ordinary-send positive control. No app module or suppression guard is mocked. The test setup refuses existing/shared databases and never contacts live mail or Stripe services.

### Transactional allowlist and beta exception

Exactly two send implementations are transactional here: the web Postmark requested-link provider (`sendSignInEmail`, including the existing nonce-bound own-form capability), and the builder SMTP requested-link provider. Generic `sendEmail`, the builder utility, invitations, user-created lifecycle/broadcast mail, and published SDK sends have no such capability. This generic transport has no receipt or renewal exception. A separate named receipt/reminder transport needs its own tests and approval; it must not override the mandatory generic check. No email has been sent to prove this change.

Flag-off read-only beta sends nothing, including when a caller passes `deliveryEnabled: true`; local-on-Vercel also stays read-only. Explicitly opted-in beta auth keeps its stronger default-off, existing-members-only policy: no erasure reclaim or missing-key allowance, and every tombstone is refused even after a lift. Sign-in sends require both `SEND_EMAILS` and the key. It uses its already reviewed auth writer/facade. The coarse `isReadOnlyBeta()` runtime predicate is also true during this explicitly enabled auth capability; `isAuthEnabled()` distinguishes the two. Tests use the real runtime functions, not mocks. This packet does not enable that capability or broaden its writes.

### Account identity is not mail permission

Both apps' default SDK adapters require the key for `getUserByEmail` and `findOrCreateUser` before lookup/write, even when `EGGHEAD_ERASURE_BLOCK_REGISTRATION` is off. With the key configured, that historical registration flag still determines whether an active tombstone blocks standard-mode registration; a lifted buyer may find or create their account. The `identity` predicate reads current lift state but never uses the requested-link missing-key allowance. Buyer identity permission grants neither marketing nor import authority. Beta's facade adds its stricter existing-member/every-tombstone policy.

Web `getCourseBuilderAdapter` is the default SDK/commerce adapter with all-tombstone token checks. `getAuthCourseBuilderAdapter` is called outside Auth.js only by `server/beta-auth-storage.ts`, the separately guarded beta facade; outside beta it falls back to the strict default adapter, not a requested-link adapter. Only `coursebuilder/auth-config.ts` and `coursebuilder/email-provider.ts` use `getSignInCourseBuilderAdapter`. That named adapter permits the standard existing-user requested-email lookup without the key, checks normalized-exact identity, and refuses new-user creation at its last boundary. Its keyed path permits account-lift-aware requested tokens. Builder uses its equivalent named adapter only in Auth.js, not SDK commerce. No public SMTP provider is added. Default generic adapters remain strict without the key; other purchase/product/session ports retain the original published adapter factory.

Generic `sendEmail` always checks the all-tombstone predicate. `options.isSuppressed` is an additional restriction combined with OR, never an override or exception. `app/team/actions.ts` supplies no custom predicate. The independently approved subscription-renewal sender owns its own named transport and context-bound predicate in another packet; there is no renewal export or override in generic delivery here.

### Installed SDK producers

Builder replaces only the registered `send-post-purchase-email` producer, preserving its workflow id, event, idempotency and step names. The owned handler checks the all-tombstone fence in the actual send step before entering the published sender; a late privacy refusal becomes a logged skipped result. The installed auth configuration is OAuth-only and its middleware supplies no email provider. A clean recipient therefore remains provider-unavailable, not newly enabled for mail. Synthetic positive controls supply only a test provider/transport; they do not register one in production.

The registered checkout/invoice creation handlers acknowledge a missing key before invoking SDK work. Their guarded identity operations throw a real `NonRetriableError` inside the SDK step, so privacy refusal does not consume retry attempts. The registered wrapper recognizes that refusal after real SDK serialization and `StepError` replay and returns a logged skip. That deserializer drops unknown subclasses and custom fields; the compatibility boundary recognizes only the exact owned refusal messages, never arbitrary provider-error prefixes. Tests prove unrelated provider faults, including a similar prefix, still propagate. No published SDK package changes here. Other generic SDK mail entry points remain unapproved and their default token adapters stay all-tombstone/key-required; a no-op token result cannot safely stop the sender.

### Customer.io boundary

There is no Customer.io client, identify event producer or CB-row-to-Customer.io scanner in these standalone apps. The separate egghead-next producer documented in `scripts/access-delta-no-sends.md` is not changed or credited as protected here. `apps/web/src/coursebuilder/customer-io.ts` is the named future identify seam: it checks every tombstone and configuration before invoking an injected provider/event callback. Tests prove that callback is never invoked for unlifted/lifted tombstones, missing keys or lookup outages. The source-boundary regression scans both app source trees, `packages/*` and `scripts/` for Customer.io clients/endpoints/identify-event names, including names stored in constants. It excludes tests, installed dependencies and generated build/cache output. This is a regression fence over repository-owned code, not a proof about arbitrary dynamic code or every future published SDK. It also keeps the auto-newsletter workflow unregistered; account creation is not explicit newsletter consent. This is no claim about an unknown external registry or a future provider's delivery behavior.

## Audited paths

- Web generic mail/team invitations: `apps/web/src/coursebuilder/email-delivery.ts` uses all-tombstone marketing checks. The separate requested-link `sendSignInEmail` seam is not used by team invitations.
- Web Auth.js: `apps/web/src/coursebuilder/email-provider.ts`, checked before user lookup and rendering.
- Builder Auth.js SMTP: `apps/builder-egghead/src/coursebuilder/email-provider.ts`.
- Builder Inngest signup and instructor invitations: `user-created.ts` and `instructor-invite-created.ts`, through `coursebuilder/send-email.ts`. The check runs inside the send step, not a cached earlier step.
- Published CourseBuilder server/commerce/subscriber mail: all-tombstone, fail-closed verification-token guards in both default DB adapters; only the named Auth.js adapter has requested-link token permission. The pinned `@coursebuilder/email/send-server-email` creates a token before sending directly to Postmark, bypassing the provider's custom callback. A regression test exercises its published token-creation path.
- Access delta, identity pass and resume: `scripts/access-delta-run.ts` checks source and matched target addresses before apply; an active tombstone refuses before any write. Lifted source/target identities are excluded and counted by suffix. Transactional checks cover creates, updates, revokes and indirect organization reach. Existing rows/access for excluded identities remain intact.
- A lifted person with an existing granting organization seat also holds that shared organization/subscription scope. Only that scope leaves expected-import comparison; no seats are cleared or individual grants synthesized. Receipts include org suffixes and the distinct clean members whose subscription scope is deferred. Non-empty holds fail `erasure_org_holds` until a reviewer passes `--accept-erasure-org-holds <scopeSha256>`. The digest binds full scope identities, not lossy suffixes; the plan records the flag and apply/resume require the same value. Acceptance approves the deferral and other work, never mutation of the held scope. A new shared hold during apply yields a failed final receipt and requires a fresh reviewed plan, even if all remaining non-held operations converged. Today’s lift aggregate is an operator receipt, not a reason to omit the synthetic non-zero test.
- Progress CLI and per-user import: `apps/web/src/progress/import.ts` filters the Rails source before matching, then checks both that address and the matched CourseBuilder address before planning progress. Matching by legacy Rails id does not bypass the target check. The receipt reports `users.suppressedByErasure`.
- Cold recovery: `apps/web/src/access/cold-projector.ts` checks current and archived addresses before reading or inserting grants. Its store must supply the current proved address inside the claim transaction.
- Legacy feed-token import: `apps/web/src/feeds/token-import-run.ts` checks the Rails source email HMAC and the matched CourseBuilder address before upserts. An unset key, old export without source HMACs or malformed source HMAC refuses the sync before any target connection, upserts or absent-row revocation.

Every import path uses `isImportIdentitySuppressed` in the shared core. A match on either side refuses that identity. A missing required email or source HMAC also refuses it. Null, empty and whitespace-only addresses after Ruby-compatible normalization are missing evidence, not a digest candidate. They are held before progress identity matching or any grant/token writes; the shared HMAC primitive refuses an empty normalized address. Access source preflight still leaves null or blank source-email identities held by its planner; each actual mutation checks its current recipient in the write transaction.

Imports read one hash-list snapshot per source run or batch, not one query per source row. In `runtimeSuppressionCheck`, the exact snapshot condition is `purpose === "import"`. No requested-link or account operation selects that branch: those issue a current HMAC query with the lift filter. Marketing issues a current HMAC query without the lift filter. Tests take an import snapshot, then lift the same row and prove that a requested link works while the import snapshot and marketing remain suppressed; native SQL checks run for both apps. Existing rollback commands are not fresh imports.

`pnpm check` includes the generic `email:contract`, separate `email:sign-in-contract` and `erasure:test`. The access-delta CI job explicitly runs all three, the real web wiring suite on fresh MySQL, and the real builder adapter/SMTP SQL tests on that owned wiring fixture. Without a database, explicitly native auth/SQL cases are skipped; CI supplies the fixture and runs them. `auth:wiring:contract` allocates a unique loopback test database, runs the real web Auth.js request/click/session cases, then runs builder's suite twice against it with unique fixture identities. Builder supplies a custom external SMTP transport, not a mocked provider export; production still registers OAuth only. Shared schema columns are compared for SQL type, nullability and primary/unique key shape. No live mail, lift or database change proves these checks.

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

   The loader preserves the target allowlist and database confirmation. Its separately approved maintenance connection writes only the suppression table, including on application beta. It does not enable commerce writes. An explicit `EGGHEAD_DB_READ_ONLY=true` still refuses the load. Inserts and readback run in one transaction, in serial batches of 500. Duplicates retain their source/date. The loader never deletes rows or treats omissions as unsuppression.

7. Require the committed loader receipt with matching digest and verified count. Reruns are idempotent. Lease the same existing key into both apps and import jobs. Privately verify Ruby/Node digest agreement with an invented known-answer address; do not print a key or real address, or send live mail as a probe.
8. Before stopping Rails, repeat export and append-only load after intervening erasures. Rails-off waits on a fresh final sync, verified keys, and the deployed two-step self-sign-in behavior. Future erasures must append the same normalized HMAC through an approved privacy workflow; a new erasure after a lift must explicitly clear the lift and allowance fields. Ordinary idempotent snapshot loads preserve lifts and never reactivate an address just because its old Rails hash is still present. This change adds no public erasure endpoint.

## Fresh feed-token export after this change

**Old feed exports cannot be used for the next import.** The importer requires the current four-column source-HMAC header independently of row validation. Every nonempty data row must contain valid source-HMAC proof before any other validation can reject it. A missing or malformed HMAC on an invalid-token row refuses the whole sync before the target connection or absent-row revocation. Header-only legacy exports and headerless files are refused; an empty current-format export is separately refused as having no valid rows. They have token/email SHA256 but no Rails source email HMAC. A SHA256 cannot be converted back to the address or to the keyed suppression digest. Obtain a fresh export even if an old file otherwise parses successfully.

Lockjaw runs `scripts/rails-export-feed-tokens.rb` **inside the Rails application** under its existing approved environment. The script reads `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` from the Rails process environment, applies Ruby `email.strip.downcase`, and computes `OpenSSL::HMAC.hexdigest('SHA256', key, normalized)` there. The key stays in that process; it is not an argument, CSV field, log or transferred output. Do not run this script against a live system as part of implementation or preview verification.

After review and explicit export approval, in the Rails application:

```sh
bin/rails runner /approved/path/rails-export-feed-tokens.rb /private/new-feed-export.csv
```

The export runs in a repeatable-read, explicitly read-only Rails transaction. The output columns are `rails_user_id,token_sha256,email_sha256,email_hmac`. Only the Rails id and hashes leave Rails. The exclusive mode-600 file never overwrites a file; missing source emails or an export failure remove this attempt's partial file. Require the successful count-only completion receipt before using it. Transfer the completed file through the approved private channel, never attach it to a PR. The historical SQL export constant and old two/three-column CSVs are diagnostic references only, not valid input for a new sync.

Run the existing feed-token dry run on the fresh file, review its match/revocation counts, and obtain the existing live-load approval before `--apply`. Source HMAC evidence uses the same unchanged key as the target suppression list. Suppressed rows are excluded from matches; existing full-sync absent-row revocation and its mass-revoke guard remain in force.

Offline exporter verification: `ruby scripts/rails-export-feed-tokens.test.rb` uses synthetic users with no Rails/database and checks HMAC parity, private output, overwrite refusal, incomplete-file cleanup and missing-key refusal.

## Rollback

Keep the table and every hash. Never delete privacy tombstones to roll back code. If deployment fails, revert the app commit, pause Rails imports, and retain Rails enforcement until the replacement is verified. Keep the registration switch off. Do not roll back to the earlier all-magic-links-blocked behavior while the list is active; pause the load or coordinate an approved privacy-safe rollback first. Removing the HMAC key is not rollback: generic mail and identity operations refuse, while only standard-mode requested-link boundaries retain their degraded compatibility allowance. Keep the key and the privacy guards intact.
