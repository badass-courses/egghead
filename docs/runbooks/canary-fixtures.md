# Sign-in canary fixture cleanup

Use the same `--run-id` for plan, create and cleanup. The custodian supplies `EGGHEAD_CANARY_DATABASE_URL` and its exact `EGGHEAD_CANARY_TARGET`; `DATABASE_URL` is not a fallback.

```sh
pnpm canary:fixtures plan --run-id "$RUN_ID"
pnpm canary:fixtures create --apply --run-id "$RUN_ID"
# Run the sign-in proof.
pnpm canary:fixtures cleanup --apply --run-id "$RUN_ID"
```

Offline plan lists the fixture IDs and auth-row selectors. A named-target plan also checks the cleanup schema and reports current session, account and verification-token counts without exposing token values or writing rows.

Cleanup validates all fixture ownership markers and foreign references before deleting anything. In the same transaction it deletes:

1. `egghead_Session` and `egghead_Account` rows whose `userId` is one of this run's four exact fixture IDs.
2. `egghead_VerificationToken` rows whose `identifier` is one of the four exact fixture email addresses.
3. The marked fixture grants, membership, organization and users in dependency order.

Verification tokens are email-keyed, and fixture addresses are reused between runs. Plan and cleanup refuse if a matching address belongs to another run, or if an expected fixture user's email has changed. Never replace that refusal with a domain-wide delete. Create refuses stale auth rows; clean them using their original run ID first.

Both in-transaction and fresh post-commit readback count all seven tables. Cleanup succeeds only when every owned count is zero, including sessions whose fixture user was already deleted by an older cleanup. Other users' auth rows remain untouched.

The standing `eh-erased` suppression is deliberately **not** a cleanup target. This CLI never creates, deletes or lifts an `egghead_ErasureSuppression` row. Suppression remains the custodian's separate operation.

Native regression: point `CANARY_MYSQL_TEST_URL` at an installed-schema, disposable loopback `*_test` database and run `pnpm canary:fixtures:test`. It covers four authenticated fixture users, foreign-row preservation, suppression preservation, zero-row readback and orphan-session recovery. The suppression assertion uses the canonical suppression DDL in that disposable database, not production.
