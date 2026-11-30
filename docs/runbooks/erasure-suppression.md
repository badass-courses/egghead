# Erasure suppression after Rails

`egghead_ErasureSuppression` holds HMAC-SHA256 hex digests, their source, and their load time. It contains no addresses. The app never writes this table. Apply `scripts/sql/erasure-suppression.sql` manually; builds and deploys do not apply DDL. The table definitions remain explicit subpaths rather than joining the deployed-schema exports, so schema tools do not mistake this pending manual migration for deployed state. A separate contract checks those definitions against the pending DDL; the live-schema snapshot stays unchanged.

## Runtime policy

Lease the existing Rails key into `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` for both apps and every import process. Preserve its bytes. A replacement key would not match existing hashes.

Normalization matches Ruby's default `String#strip.downcase`: strip ASCII whitespace and NUL, preserve non-ASCII whitespace, then apply non-contextual Unicode lowercase. This is not JavaScript `trim()` or a new email canonicalization rule. The digest and predicate use async Web Crypto in Node and Edge. Await their results; token and import tests cover both true and false results. Each checker imports its non-extractable HMAC key once per key configuration.

| Condition              | Imports                                                                                                    | Mail                                     |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Hash matches           | Skip progress/feed rows; refuse access run; block cold recovery                                            | Refuse delivery and verification tokens  |
| Key missing or empty   | Import no new rows                                                                                         | Allow and warn without an address or key |
| Table/lookup fails     | Stop before writes                                                                                         | Stop, do not silently allow              |
| Import address missing | Progress/cold skip or refuse; access retains unresolved-identity holds and checks current target addresses | Not a supported recipient                |

Missing-key mail deliberately fails open so a configuration error cannot break everyone's login links. This is degraded operation, not proof that suppression works. A configured key with an unavailable table fails closed. Deploy only after DDL, load, readback, and key verification.

### Sign-in and re-registration

Suppressed addresses cannot receive magic links or create new verification tokens. **They cannot sign in by magic link**, even when registration is allowed. This follows the existing suppression of all mail, but needs a product decision alongside re-registration policy.

`EGGHEAD_ERASURE_BLOCK_REGISTRATION` defaults to false. User lookup and creation remain unchanged unless the switch is exactly `true`. Enabling it also refuses the adapter's `getUserByEmail` and `findOrCreateUser` for suppressed addresses. Missing-key behavior still fails open and warns. Recommendation: leave this switch off until the owner approves a registration ban. It does not control mail suppression.

## Audited paths

- Web Postmark: `apps/web/src/coursebuilder/email-delivery.ts`, including team invitations in `app/team/actions.ts`.
- Web Auth.js: `apps/web/src/coursebuilder/email-provider.ts`, checked before user lookup and rendering.
- Builder Auth.js SMTP: `apps/builder-egghead/src/coursebuilder/email-provider.ts`.
- Builder Inngest signup and instructor invitations: `user-created.ts` and `instructor-invite-created.ts`, through `coursebuilder/send-email.ts`. The check runs inside the send step, not a cached earlier step.
- Published CourseBuilder server/commerce/subscriber mail: verification-token guards in both DB adapters. The pinned `@coursebuilder/email/send-server-email` creates a token before sending directly to Postmark, bypassing the provider's custom callback. A regression test exercises its published token-creation path.
- Access delta, identity pass, top-up, and resume: `scripts/access-delta-run.ts` checks source addresses before apply; `apps/web/src/access/rails-access-delta-store.ts` checks mutation recipients inside each transaction. A match refuses the reviewed run rather than silently changing its signed plan or dropping dependent grants.
- Progress CLI and per-user import: `apps/web/src/progress/import.ts` filters the Rails source before matching, then checks both that address and the matched CourseBuilder address before planning progress. Matching by legacy Rails id does not bypass the target check. The receipt reports `users.suppressedByErasure`.
- Cold recovery: `apps/web/src/access/cold-projector.ts` checks current and archived addresses before reading or inserting grants. Its store must supply the current proved address inside the claim transaction.
- Legacy feed-token import: `apps/web/src/feeds/token-import-run.ts` checks the Rails source email HMAC and the matched CourseBuilder address before upserts. An unset key, old export without source HMACs or malformed source HMAC refuses the sync before any target connection, upserts or absent-row revocation.

Every path uses `isImportIdentitySuppressed` in the shared core. A match on either side refuses that identity. A missing required email or source HMAC also refuses it. Null, empty and whitespace-only addresses after Ruby-compatible normalization are missing evidence, not a digest candidate. They are held before progress identity matching or any grant/token writes; the shared HMAC primitive refuses an empty normalized address. Access source preflight still leaves null or blank source-email identities held by its planner; each actual mutation checks its current recipient in the write transaction.

Imports read one hash-list snapshot per source run or batch, not one query per source row. Access mutation guards and mail lookups read the current table. Existing rollback commands are not fresh imports.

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

4. Apply `scripts/sql/erasure-suppression.sql` manually to the approved target after review. Verify the schema separately. Do not use production `drizzle push`.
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
8. Before stopping Rails, repeat export and append-only load after intervening erasures. Rails-off waits on a fresh final sync, verified keys, and the sign-in policy decision. Future erasures must append the same normalized HMAC through an approved privacy workflow. This change adds no public erasure endpoint.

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

Keep the table and every hash. Never delete privacy tombstones to roll back code. If deployment fails, revert the app commit, pause Rails imports, and retain Rails enforcement until the replacement is verified. Disable the optional registration switch independently if unapproved. Removing the HMAC key is not rollback: it deliberately makes mail fail open.
