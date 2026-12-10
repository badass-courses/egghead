# Returned account access and confirmed re-erasure

Implementation and synthetic tests do not authorize a live query, lift, erasure, DDL change or credential lease. An approved operator owns those actions. Switchboard reviews the private lift set before apply. Keep source proof, HMAC lists, plans and receipts outside the repository and Brain, in private directories. Files are created exclusively with mode 0600. Reports contain counts and bounded reasons, never addresses, HMACs, tokens or source rows.

## Permission boundaries

An account lift restores requested sign-in and eligible bridge access. It does not remove the tombstone or permit marketing, ordinary mail, imports, invitations or Customer.io identify. Generic adapters remain send-strict. The named Auth.js sender retains the provider's validated nonce-bound self-service permission; ordinary requested links use account-access suppression. Generic delivery, SDK and producer/import guards remain separate from account access.

The named renewal notice is separate. Its fixed renewal template can deliver only when the subscription was created strictly after an effective lift. A re-erasure, missing key, unreadable state, invalid clock, or an older/equal subscription suppresses it. This exception never reaches generic mail or a caller-supplied template. Its capability manifest is `scripts/contracts/renewal-capabilities.json`: only the named renewal runtime job may directly call `sendRenewalNotice` and its contained transport. The send-capable factory `renewalDependencies` is restricted to the Inngest renewal job. The dry-run command can acquire only `renewalReadDependencies`, which exposes read ports, a suppression predicate and close, never a sender, journal or raw database. Each caller needs a review reason. `pnpm renewal:fence` uses PR 123's shared AST fence to reject acquisition by other production modules, aliasing, forwarding, re-exports, returned capabilities, dynamic/namespace access and `.call`/`.apply`/`.bind`. Returning an ordinary delivery receipt is not returning the capability.

## Reviewed manual schema

Apply `scripts/sql/returned-payer-lift.sql` only after checking the target's existing columns and obtaining DDL approval. It adds nullable `railsReturnedAt`, `railsReturnedUserId`, `reErasedAt` and the audit table. Do not rerun an ALTER already applied. Builds and CLIs never apply DDL. For a new suppression table, the existing base/self-service schema must exist first.

Before applying **any lift**, the operator erase script from Dummy's migrate-egghead packet must be integrated and verified to call the read-only `lift-check`, stop on active/unreadable state, and require explicit approved re-arm before erasing. Until that dependency is deployed and checked, no lift is applied. This prevents a later confirmed erasure from leaving restored access active; merging this code is not proof the dependency is ready.

Private plans retain opaque CB account IDs and old/new Rails account IDs. They are customer-linked identifiers, not anonymous telemetry, and stay in mode-0600 custody outside the repo and Brain. Plans contain a row-state fingerprint for exact drift detection, never raw free-text suppression or lift provenance. Regenerate pre-review plans with the new shape. Never copy plan contents into outputs: Rails IDs and pre-HMAC normalised addresses are forbidden in receipts, journals, other output artifacts, stdout/stderr and rejection messages/stacks.

Deploy the schema before enabling code that reads the new columns. A missing column fails closed, including renewal notices. That is not a successful migration or evidence that mail works. Beta commerce and the builder production write block are unchanged.

## Reader snapshot, proof and frozen lift plan

The operator configures separate reader/writer username pins and an approved `RETURNED_LIFT_DATABASE_URL`. Read commands must use the reader identity; apply must use the writer identity. The target fingerprint binds host, database and both username pins. Keep values in approved credential injection, not shell history. The existing erasure HMAC key must retain its original bytes.

1. With a reader lease, export the listed scope:

   ```sh
   pnpm returned:lift --command candidates --candidates "$PRIVATE/candidates.json"
   ```

2. The approved Rails reader wrapper runs `scripts/rails-returned-payer-proof.rb` in Rails, with `RETURNED_LIFT_CANDIDATES_FILE` pointing at that file and an initial `RETURNED_LIFT_PROOF_CHALLENGE`. It must capture stdout directly to a mode-0600 private proof file, never a log. The collector uses a repeatable-read, read-only transaction and SELECTs only. It scans Users, Mailkick bindings, Contact owner links and OAuth provider observations. It prioritizes Rails active, unexpired account-subscription links through scoped owner/member roles; that flag is not an independent Stripe billing attestation.

   Return proof requires one linked scrubbed owner and a different live Rails account created strictly after the old owner's conservative deletion upper bound. Missing/conflicting links, IDs, clocks, identity or bans hold. Contact collisions and OAuth alone never lift. Canonical proof JSON is compact, recursively sorted and LF-terminated; it is deliberately different from the pretty-printed completed-authority v2 wire format.

3. Produce a plan with a reader lease:

   ```sh
   pnpm returned:lift --proof "$PRIVATE/proof.json" \
     --plan "$PRIVATE/lift-plan.json" --held "$PRIVATE/held.json"
   ```

   The report separates current Rails payer counts. The private held list contains source IDs and bounded reasons, not addresses. No users, grants or consent are created. Plans include at most 100 reviewed operations, paying subjects first; overflow is held with a reason and can be reviewed in a later plan. Historical counts are never hard-coded acceptance criteria.

4. Switchboard reads the private plan and held set. Approval names its exact hash and target. `--command apply` without `--apply` is a reader-only report of the frozen plan, not fresh source validation.

5. With the separately approved writer capability, apply that exact plan:

   ```sh
   pnpm returned:lift --command apply --apply \
     --plan "$PRIVATE/lift-plan.json" --hash "$APPROVED_PLAN_SHA" \
     --proof-reader "$APPROVED_READER_WRAPPER" --receipt "$PRIVATE/lift-receipt.json"
   ```

   The reader wrapper receives a fresh random challenge. It must collect new source proof, not replay the plan's file. The target writer URL is removed from its environment. Capture precedes target locks; proof freshness is checked again after locking. Source facts, target identity and row state must still match. The transaction writes only lift/provenance metadata plus audit, reads back exactly and preserves earlier verified self-sign-in time/source. `railsReturnedAt` records the proved Rails account creation time, not proof capture time. A repeated committed plan is an audited no-op; changed/re-armed rows refuse replay.

   Receipt output is reserved before writes. A commit acknowledgment or receipt I/O failure can leave an uncertain outcome. Do not assume rollback: independently read the approved subject state and audit before retrying. Refused runs can leave an empty reserved receipt file; use a new receipt path rather than overwriting it.

## Historical replay is not a new erasure

Bootstrap and top-up add missing HMACs only. They never clear a lift, replace provenance or reset a sign-in allowance. The load receipt reports `liftedInReplay` as a count. A nonzero count is expected for returners and is not permission to re-arm them.

A new erasure produces the **same HMAC**. A full ledger capture and its capture time cannot distinguish it from an old request. There is no runtime Rails open-ask feed. Unconfirmed asks remain invisible; the operational lift check and explicit confirmed-erasure step below are required. The desk's external script is owned by Yolk/Lockjaw; this repo does not edit or install it.

## Before any new erasure: read-only lift check

Use the HMACs of the newly confirmed subject, not the full historical ledger:

```sh
pnpm --silent erasure:lift-check --hashes "$PRIVATE/subject-hashes.txt"
```

The command opens a read-only connection, reads suppression state only and reports counts. Exit 2 means at least one active lift; it names `pnpm erasure:rearm` as the next command. Other errors also refuse. Do not erase until the active lift has been explicitly re-armed with this erasure's authority receipt. The desk must call this check from its external erase wrapper; the CB pass operator must run it before erase apply.

## Explicit approved re-arm

Only two authority adapters are accepted:

- Canonical completed Axiom authority v2, validated by the existing completed-episode parser. Each selected HMAC must have one matching completed episode. Re-arm uses its `completedAt`, never query capture time or the earlier deletion start.
- A custodian-issued canonical `egghead-custody-erasure-receipt/v1`: `approvalRef`, `confirmed: true`, the authority's `confirmedAt` and exact `hmacs` array. An optional target fingerprint must match if supplied; the reviewed re-arm plan always binds the target. This is a receipt of a confirmed erasure, not a claim that data deletion already finished. The custodian must issue it from the real authority event. Do not mint one from a ledger capture or the current clock. The parser is not a cryptographic signature verifier or a live approval lookup; original artifact hash, scope and issuer approval are part of operator custody.

With the reader capability, pin the authority bytes and generate the private scope plan:

```sh
pnpm erasure:rearm --hashes "$PRIVATE/subject-hashes.txt" \
  --authority "$PRIVATE/erase-authority.json" --authority-hash "$AUTHORITY_SHA" \
  --plan "$PRIVATE/rearm-plan.json"
```

The event must be strictly after every active lift in that scope. Equality, older events, ambiguous/missing subjects, future events, wrong targets and source-byte drift refuse. After reviewing the scope and exact plan hash, an approved writer can run:

```sh
pnpm erasure:rearm --apply --plan "$PRIVATE/rearm-plan.json" --hash "$APPROVED_REARM_SHA" \
  --authority "$PRIVATE/erase-authority.json" --authority-hash "$AUTHORITY_SHA" \
  --receipt "$PRIVATE/rearm-receipt.json"
```

Re-arm locks the scope, validates the current lift, clears lift/returned/self-sign-in state, preserves original source/load metadata, and records the authority kind, source/plan hashes and before/after states atomically. A repeated or older already-applied event is a no-op when no newer lift exists. An old event cannot end a newer lift. Run the read-only lift check again before continuing the actual erase.

`reErasedAt` prevents a later new lift plan from reusing return proof older than that confirmed erasure. Merely clearing `liftedAt` would not provide this protection. Future CB-native erasure must use the same reviewed re-arm transaction, not a no-op suppression upsert.

This repo supplies the read-only check, explicit re-arm and runbook guard. Until the desk's external erase wrapper calls them, a missed re-arm remains an operational residual. Neither a top-up nor a successful old lift certifies that no later ask exists.
