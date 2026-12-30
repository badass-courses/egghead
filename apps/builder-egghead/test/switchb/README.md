# Builder rehearsal without Rails

The builder workflow runs this suite with MySQL. Use an empty local test database on loopback with a name ending in `_test`. Keep both MySQL and the test process on UTC. The staff sign-in race creates and drops its own tables. The publishing test needs permission to create and drop a separate test database on the same server.

```sh
TZ=UTC STAFF_MYSQL_TEST_URL="$LOCAL_TEST_URL" pnpm --filter @egghead/builder test:switchb
pnpm --filter @egghead/builder typecheck:workshops
```

Check that the staff sign-in race and the publishing test ran. Vitest skips the database cases when the URL is missing locally. CI requires it.

The suite clears the former mode settings and Rails credentials. Each test file checks that the worker refuses a request to Rails, a redirect there, a Postgres pool and a socket. After those controls, even a caught attempt fails the run. Only the declared local MySQL endpoint is available.

A signed checkout runs alongside the product tests. The outage cases also check the portal setup route with staff work paused. The publishing test runs the registered video jobs for a lesson with an old lesson number, including the signed callback, the caption fetch and the site refresh after a second transcription.

Identities, delivery, payments, the media services and search are simulated locally. This checks application behavior. It cannot confirm which workers are registered in production or whether earlier runs have finished.
