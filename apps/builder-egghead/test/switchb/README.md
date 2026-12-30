# Builder Switch B rehearsal

`builder-schema.yml` runs this for every pull request that changes the builder or
a package it uses, with both databases. To run it yourself, start from
the repository root with a disposable local MySQL 8.0.37 database.
Use UTC for both MySQL and the test process so that the expiry clock matches.
The staff race creates randomly prefixed tables and drops them on exit.
The invite tests use temporary tables. `whole-way.test.ts` makes a database of its
own beside the staff one and drops it on exit, so that user may create databases.
Both URLs must use loopback and a database name ending in `_test`.

```sh
TZ=UTC STAFF_MYSQL_TEST_URL="$LOCAL_TEST_URL" INVITE_MYSQL_TEST_URL="$LOCAL_TEST_URL" \
  pnpm --filter @egghead/builder test:switchb
pnpm --filter @egghead/builder typecheck:workshops
```

Check that both MySQL files ran, including the double redemption race. Without
the two URLs, Vitest skips nine database cases and the run is only a quick
local check. The separate `pnpm --filter @egghead/builder test` gate includes
the legacy comparisons filtered out of the outage window.

Each isolated test file first denies a fetch, a Next redirect, both Postgres
helpers, the pool constructor and a socket. The counters must match exactly
before the worker clears them and starts the measured run. After that, even a
caught attempt fails the run. Only the declared local MySQL endpoints are
allowed. The settings are the ones Production has, from `modes.ts`: change them
there together. Two of the suites, `builder-create-index` and
`builder-publication`, add a second search collection and use the first form of
`/api/posts`, from before `BUILDER_HEADLESS_PUBLISHING`.

A signed checkout runs alongside each case. Cases prefixed `rollback:` run their
own full payment matrix, including the separately configured portal setup route.
Leave the legacy writer away from CB-only records during rollback.

The tests use synthetic identities, simulated delivery, Stripe and Typesense,
and in-process route handlers. Replaying saved Inngest steps proves local
retry behavior. Operators still need to verify live queue drain, read targets,
staff recovery, hosted payment delivery and the deployed rollback before
stopping Rails. This command changes no production setting.
