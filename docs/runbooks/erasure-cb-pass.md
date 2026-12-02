# CourseBuilder erasure pass

Status: built for review and native MySQL fixtures. **No production dry run or apply has run in this packet.** The egghead desk routes the judge and Bastion review, then asks Lockjaw to run the production dry run. Switchboard decides apply after seeing those counts.

## What it does

`pnpm erasure:cb --out <new-private-receipt>` defaults to dry run. It reads MySQL in a consistent, read-only transaction and calls Stripe with GET only. It imports `suppressionHmac` and `normalizeSuppressionEmail` from `@egghead/core/erasure-suppression`. No SQL email comparison decides identity.

An active `egghead_ErasureSuppression` row (`liftedAt IS NULL`) matches a user by the Rails-normalized email HMAC. The mutually exclusive groups, in order, are:

1. **Returned:** user creation or observed activity after the tombstone. An extant session has no creation timestamp in the deployed schema, so it is conservatively held here too. Progress creation/update/completion, device/personal-token activity, dated user fields, purchase/charge/subscription dates and Stripe subscription dates are checked.
2. **Paid:** a nonterminal Stripe subscription, or a purchase not marked `Refunded` within the preceding 365 days. Nonterminal includes trials and delinquency; this is a preservation rule, not proof a payment was collected. A live-subscription alert is printed immediately, even when the person falls in group 1. The desk must investigate charging as a support fault.
3. **Delete:** neither of the above. Apply also requires zero unresolved coverage findings for this set.

The dry-run census defaults to an expected 113 matches. It is only a census sanity check. **The apply pins the actual dry-run delete-set count and exact target set, not 113 deletes.** A census mismatch returns exit 2 with a receipt, not a proposed write.

The public-form receipt has counts, table names, keyed HMAC prefixes and keyed commitments. It has no emails, names, database addresses, provider identifiers or raw user IDs. `<receipt>.sealed-plan` contains the exact user IDs and HMACs, encrypted with AES-256-GCM and a domain-separated key derived from the suppression key. Both files are created exclusively with mode 0600; use a private 0700 parent outside Git. Keep the pair together. The sealed file is operator input, never an outward report.

The receipt SHA is the standard SHA-256 of its exact bytes. The plan commitment covers each target's full observed rows, primary keys, proposed changes, group and coverage findings. Schema and source fingerprints are pinned separately. Receipts expire after 24 hours. Apply fixes the 365-day cutoff at the original receipt time, so the clock alone does not change the plan.

## Table map

The live schema, not only the checked-in schema fixture, is inventoried. Reads inspect every table in this database, including non-`egghead_` tables. Unknown identity columns or matched identity payloads stop apply. This is intentionally a maintenance scan; do not run it with the application writer credential.

| Policy                                          | Tables                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delete target-owned rows                        | `egghead_User`, `Account`, `Session`, `Profile`, `UserPrefs`, `UserRole`, `UserPermission`, `CommunicationPreference`, `LessonProgress`, `ResourceProgress`, `DeviceAccessToken`, `DeviceVerification`, `PersonalAccessToken`, `LegacyFeedToken`, `Entitlement`, `QuestionResponse`, `Comment` |
| Delete exact matched token/transfer/invite keys | `VerificationToken`, `PurchaseUserTransfer`, `Invite`; invite and accepted-email columns use in-memory HMAC matching; transfers also follow the retained purchase ID                                                                                                                           |
| Delete membership and its role rows             | `OrganizationMembership`, `OrganizationMembershipRole`; references to the target as another member's inviter are anonymized instead of deleting that member                                                                                                                                    |
| Preserve money, anonymize buyer                 | `Purchase`, `MerchantCustomer`, `MerchantCharge`, `MerchantSubscription`, `Subscription`, `MerchantSession`                                                                                                                                                                                    |
| Hold for field-level finance review             | Matching `MerchantEvents` payloads; their payload cannot simply be cleared without a verified finance contract                                                                                                                                                                                 |
| Preserve shared content, hold for review        | `ContentResource`, `ContentResourceVersion`, `ContentContribution`; seller/authorship attribution is not disposable buyer data                                                                                                                                                                 |
| Scrub personal organization, hold if shared     | `Organization`; no other member's organization or membership is deleted                                                                                                                                                                                                                        |
| Never remove                                    | `ErasureSuppression`, including lift and self-service audit state                                                                                                                                                                                                                              |

Names in the table after the first row use the `egghead_` prefix. Relation traversal includes organization membership IDs, merchant customer IDs, charges, subscriptions, purchases and purchase-linked merchant sessions. Email columns, verification identifiers and JSON string identities are scanned for exact matches in memory. Unknown JSON copies, another user's ownership, missing primary keys, overlapping target rows, undocumented money metadata, undated OAuth evidence and absent Stripe evidence refuse apply rather than silently dropping coverage.

This is a bounded policy, not a claim that arbitrary free text can be proven anonymous. Unrelated free-text mentions and copies outside this database need their own reviewed erasure paths. The production dry run must expose unknown tables/fields before any apply approval.

## Money contract checked

Rails `TaxReportService` reads transaction amount/fee/date and subscription Stripe ID, with city/state/country from the user for legacy subscriptions. Gifts and sellable purchases supply their own city/state/country, Stripe charge ID, product and net transaction amount. `AdminMailer#all_states_tax_report` discovers states from `User`, `Gift` and `SellablePurchase`. This pass touches none of those Rails tables or Stripe records.

Tally confirmed the payout input producer currently reads **Rails, not CB purchases** (Rat King `3n3olwcosgzkx`). Source checked in the crons clone: `scripts/egghead-source.sql`, especially `tx`, `sellables`, `licensors` and `sales`. Amount, fee, time, transaction/provider lineage and product/seller attribution matter. The revenue/sales query does not join buyer identity. There is no verified future CB royalty adapter or CB tax adapter to invent a contract for.

Accordingly, CB `Purchase` retains its amount, date, status/refund state, product/coupon/charge/session IDs and city/state/country. It clears `userId`, membership/organization links and IP. Buyer-only fields are cleared; undocumented JSON keys stop apply instead of being discarded. Merchant customer provider identifiers become keyed pseudonyms; buyer `userId` becomes a fixed tombstone where SQL disallows NULL. Subscription labels become a fixed tombstone. Charge and subscription provider transaction identifiers remain as financial lineage. They are still resolvable by privileged Stripe operators: this is buyer-link anonymization with financial retention, **not** a claim of irreversible anonymization across Stripe.

Do not approve removing retained geography or transaction lineage without the tax/finance owners' replacement contract. Do not retain buyer names/emails merely on a hypothetical royalty dependency.

## Lockjaw dry run

The desk's order is native fixtures, packet, judge and Bastion, then the live dry run. This command is for Lockjaw after that route, not permission for a worker to execute it.

Inject these through the approved secret path, never CLI values or printed lease output:

- `ERASURE_CB_DATABASE_URL` from `egghead-cb::live_reader_url`.
- `ERASURE_STRIPE_READ_KEY` from `egghead::stripe_read_key`, with read-only grants verified by custody. The client permits only GET to the fixed Stripe API host, refuses redirects and pins API `2024-06-20`.
- `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` with the existing Rails/gate key bytes.

```sh
pnpm erasure:cb --out "$PRIVATE_RUN/dry-run.json"
sha256sum "$PRIVATE_RUN/dry-run.json"
```

Do not publish the sealed plan or source connection. Send the desk only aggregate receipt location/hash, group counts, table counts, findings and live-subscription count. A Stripe/read failure stops instead of pretending paid access is absent. Customer discovery includes all Stripe customers matched by HMAC and CB merchant-customer links, so an email changed on Stripe does not bypass the paid hold.

## Apply prerequisites, later

Only Lockjaw executes apply, after Switchboard approves the specific dry-run receipt. No production mutation, backup creation, password minting, cancellation, mail or other send occurs during this build packet.

1. Resolve every delete-set finding and repeat the reviewed dry run if the candidate changes. Keep Rails erasure/suppression imports and CB/Stripe commerce writers stopped for the maintenance window. MySQL and Stripe cannot share a transaction.
2. Restore a real PlanetScale backup into a dedicated `erasure-backup-...` branch of this database. A schema-only branch is **not** a backup. Lockjaw verifies branch existence, restored row data and recovery counts through PlanetScale's approved control path, then writes the custody proof below. This script checks the proof, not the PlanetScale control plane; fabricating that proof is not an authorized substitute for a backup.
3. Name the branch in the apply journal. The destruction rule is **7 days after a clean readback**. Do not destroy it after a failed or partial apply. Successful apply writes the exact `destroyAfter` date; the operator owns the later destruction, not this script.
4. Lockjaw mints a short-lived branch-scoped **readwriter** password for the approved source and revokes it immediately after the run. Never use admin or the app's credential. The operator flag is a confirmation, not authentication; credential custody is the authority boundary.
5. Pin the backup-proof file's SHA as well as the dry-run receipt SHA. Custody proof fields: `source` (receipt source fingerprint), `database` (connection database name), `branch`, `restoredFromBackup: true`, `verifiedBy: "Lockjaw"`, timezone-aware `verifiedAt`, `dataReadbackSha256`, `destroyPolicy: "7 days after clean readback"`, and the actual `approval` reference. It must be at most one hour old and match this source/database. Keep this proof private too.

```sh
EGGHEAD_ERASURE_OPERATOR=Lockjaw pnpm erasure:cb --apply \
  --receipt "$PRIVATE_RUN/dry-run.json" \
  --receipt-sha "$APPROVED_DRY_RUN_SHA" \
  --sealed-plan "$PRIVATE_RUN/dry-run.json.sealed-plan" \
  --backup-proof "$PRIVATE_RUN/backup-proof.json" \
  --backup-sha "$APPROVED_BACKUP_PROOF_SHA" \
  --out "$PRIVATE_RUN/new-apply-journal.jsonl"
```

The writer URL goes only in the injected `ERASURE_CB_DATABASE_URL`. Every delete/update has a fixed-policy table, exact primary key, bound values and `LIMIT 1`. Each affected-row count must be 1. Readback checks every planned delete/anonymization and all protected candidates before commit. Each user has its own transaction; an error rolls back that open transaction and stops the run. Earlier committed users stay committed. A transport failure during commit can be ambiguous, so the journal never falsely certifies rollback; recount before deciding what happened.

Per-user recapture locks all database rows and index gaps under repeatable read. This deliberately trades availability for a stable maintenance snapshot. **Do not run while normal writers are active.** Stripe is refreshed before each user's transaction and after the run. A provider transition or changed target set refuses instead of widening the approved set.

Final readback requires zero original delete-set users and unchanged groups 1/2. No-op re-planning is safe: already deleted users do not reappear in the delete set. Replaying an old, now-different receipt is refused with no new writes; a partial run needs a new reviewed receipt, never automatic resume. There is no cross-user all-or-nothing promise.

Lifecycle sketch for the review: `dryRun -> receiptPinned -> backupVerified -> recount -> userTransaction -> userReadback -> nextUser -> finalReadback -> clean`. Any pre-write mismatch goes to `refused`; a transaction fault goes to `rollbackRequested -> stopped`, and a failed commit acknowledgement goes to `outcomeUnknown -> recountRequired`. No automatic retry crosses a mutation boundary.

## Verification

Use a dedicated native MySQL 8 fixture socket. The native suite creates a uniquely named database, applies the checked-in live schema and suppression DDL, and drops only its own database. It never consumes a production URL. It exercises returned, subscription-paid, recent-purchase-paid and delete cases, money anonymization/retained tax fields, accent-sensitive HMAC token selection, unknown identity tables, absent Stripe evidence, shared money ownership, post-erasure progress, transaction rollback and protected readback.

```sh
ERASURE_MYSQL_FIXTURE_SOCKET="$OWNED_MYSQL_SOCKET" pnpm erasure:cb:mysql-test
pnpm erasure:test
pnpm check
```

Stripe contract tests mock GET responses; they do not contact Stripe. A fixture receipt is explicitly **not a production dry-run receipt** and cannot authorize production apply.
