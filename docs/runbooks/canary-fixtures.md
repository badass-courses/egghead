# Sign-in canary fixture cleanup

Use the same `--run-id` for plan, create and cleanup. The custodian supplies `EGGHEAD_CANARY_DATABASE_URL` and its exact `EGGHEAD_CANARY_TARGET`; `DATABASE_URL` is not a fallback.

```sh
pnpm canary:fixtures plan --run-id "$RUN_ID"
pnpm canary:fixtures create --apply --run-id "$RUN_ID"
# Run the sign-in proof.
pnpm canary:fixtures cleanup --apply --run-id "$RUN_ID"
# If plan reports pending tokens: first confirm no other fixture window is open.
pnpm canary:fixtures plan --purge-fixture-tokens --run-id "$RUN_ID"
pnpm canary:fixtures cleanup --apply --purge-fixture-tokens --run-id "$RUN_ID"
```

Offline plan lists the fixture IDs, auth-row selectors and whether token purge was requested. A named-target plan also checks the cleanup schema and reports current session, account and verification-token counts without exposing token values or writing rows. It prints the purge count and the sole-window attestation. Passing the flag to plan does not persist permission: cleanup must also receive it.

Cleanup validates all fixture ownership markers and foreign references before deleting anything. In the same transaction it deletes:

1. `egghead_Session` and `egghead_Account` rows whose `userId` is one of this run's four exact fixture IDs.
2. **Only with `--purge-fixture-tokens`:** `egghead_VerificationToken` rows whose `identifier` is one of the four exact fixture email addresses. Without the flag, matching tokens cause refusal before any deletion, and the cleanup path never deletes tokens.
3. The marked fixture grants, membership, organization and users in dependency order.

Verification tokens are email-keyed, and fixture addresses are reused between runs. Neither an absent user nor `createdAt` proves which run issued a token. Default cleanup therefore refuses unattributed pending tokens, including when the old run's users are already gone. Readback cannot report zero while matching tokens remain.

The purge flag is an explicit operator attestation that **no other fixture window is open**. It authorizes deletion at all four exact identifiers, including another synthetic run's pending links. That bounded risk is accepted only with the flag. Finish or close other windows before using it. The flag never extends to another identifier or the entire fixture domain. Unclicked links can leave token rows, including expired rows. Expiry does not establish run provenance or grant purge permission.

Plan and cleanup still refuse if a matching address belongs to another active run, or if an expected fixture user's email has changed, even with the purge flag. Create refuses stale auth rows. Do not bypass these ownership refusals with a domain-wide delete.

Both in-transaction and fresh post-commit readback count all seven tables. Cleanup succeeds only when exact-user-ID counts and all matching verification-token counts are zero, including sessions whose fixture user was already deleted by an older cleanup. Token counts are conservatively identifier-scoped, not claimed to be per-run provenance. Other identifiers and other users' sessions/accounts remain untouched.

The standing `eh-erased` suppression is deliberately **not** a cleanup target. This CLI never creates, deletes or lifts an `egghead_ErasureSuppression` row. Suppression remains the custodian's separate operation.

Native regression: point `CANARY_MYSQL_TEST_URL` at an installed-schema, disposable loopback `*_test` database and run `pnpm canary:fixtures:test`. It covers default refusal with fixture and peer tokens intact, an old run with no users, explicit purge to zero, non-fixture identifier preservation, four authenticated fixture users, suppression preservation, zero-row readback and orphan-session recovery. The suppression assertion uses the canonical suppression DDL in that disposable database, not production.
