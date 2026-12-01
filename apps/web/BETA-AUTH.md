# Beta auth capability

This capability enables sign-in, not a paid-service launch or a commerce cutover.

## Modes

```text
beta/read-only -- EGGHEAD_AUTH_ENABLED=1 --> beta/auth-only
beta/auth-only -- flag absent or not exactly 1 --> beta/read-only
```

The runtime remains `beta`. The production-runtime refusal on the beta Vercel project remains unchanged. Local-on-Vercel remains read-only. Existing local and production auth behavior is unchanged when the capability is off.

## Boundaries

- Read the exact opt-in through Effect Config. Default off; `true`, `0`, whitespace and missing values do not enable it.
- Keep the ordinary `DATABASE_URL` connection read-only. Use a separate `AUTH_DATABASE_URL` for the auth adapter only, with a write allowlist for User, Account, Session and VerificationToken. Other application adapters keep their existing reader.
- Existing users only: the facade always refuses user creation, and the writer refuses User INSERT. GitHub requires either an already-linked Account or an exact-email existing user; a verified GitHub email alone cannot create an account. Unknown magic-link requests receive the same check-your-email response but send no email and persist no token. A previously issued token cannot create a now-unknown user.
- Allow verified-email updates, account linking for existing identities, sessions and existing-user verification tokens. Writer SELECT is limited to User, Account, Session, VerificationToken and ErasureSuppression. Do not expose user deletion, profile edits, last-seen updates, entitlement writes or progress import.
- In this new capability, refuse every erased OAuth or magic-link identity independently of `EGGHEAD_ERASURE_BLOCK_REGISTRATION`. That older optional flag cannot relax the beta capability's stricter erasure boundary; its existing behavior outside this capability is unchanged. Check both a requested email and the actual target returned by collation/alias lookup. Require their Ruby-normalized addresses to be equal before returning an email lookup: collation-only local-part or IDN-domain twins must not link/sign in as a different mailbox, even if neither identity is erased. Case and Ruby-compatible trimming remain allowed. Recheck the stored user's email before linking an account, creating a session or verifying an email.
- A retained erased-user session resolves to null. Missing keys, failed suppression lookups and unproved sessions also resolve to null. This read does not delete/revoke the stored session or update a profile. Existing sessions are not a prerequisite: fresh sign-in creates a new session.
- Preserve the Ruby-compatible identity before Auth.js can normalize it: beta Postmark, verified GitHub email selection and the own form share the same parser. Do not use whole-string JavaScript lowercase, which changes the HMAC identity for Greek final sigma. Reject malformed/multiple addresses without logging the input. Other runtimes retain their existing provider normalization.
- Missing HMAC configuration must refuse auth mutations and delivery, not warn and send.
- Disable the own-form erasure-reclaim allowance in auth-enabled beta. Support must lift a tombstone before the person can receive a link. Do not lift tombstones on verified sign-in.
- Enable only sign-in delivery through Postmark. The general email helper remains disabled in beta. GitHub requires its existing verified-email rule.
- Keep generic CourseBuilder checkout/prices, workshop checkout, Inngest, progress, reviews, profile writes, billing portal and ordinary Stripe webhook processing fenced exactly as in beta today. The isolated subscription-shadow route is unchanged.
- Keep new membership checkout closed. With free mode off, closed pricing says “New memberships are closed.” It adds “Existing members can sign in.” and a sign-in link only when auth is enabled, without sales or Stripe billing copy.
- Beta auth emits fixed authentication error/warning log events, never Auth.js's raw Error causes or adapter arguments. Debug output is disabled. A real failed-callback regression injects sensitive fixture values into an adapter error and verifies that no token, credential, secret or mailbox reaches the application logger. Other runtimes retain their existing logger.

## Exact prepared queries

`src/db/auth-query-fingerprints.ts` is the single reviewed list for both SELECT and mutation SQL. Only whitespace layout is normalized. Identifiers, column order, predicates, joins and `?` placeholders must match a listed query exactly. Arbitrary queries, including otherwise valid auth-table queries, are refused. Comment/multi-statement, UNION, STRAIGHT_JOIN, TABLE, LATERAL, SELECT INTO/VALUES and nested-SELECT checks remain defense in depth, not a substitute for membership in this list.

The independent `test/auth/auth-query-shapes.ts` compiler uses the published adapter's default table set, not the web app's extended User projection. Its equality test pins every listed query. A second test drives the published adapter through a guarded fake mysql2 driver, including token deletion; this catches adapter changes that a hand-built query test could miss. The runtime and tests import the same fingerprint list. Dependency upgrades must pass these contracts before shipping; do not regenerate or widen the list just to silence a mismatch.

The guard accepts only plain query-option records with own data properties; accessors are refused without invocation. It sends a fresh data-property object to mysql2. Bind values must have exactly Array.prototype as their prototype and no extra own keys beyond indices and length. Every index must be an own data property; holes, inherited slots, getters and setters are refused. Length is captured once from its data descriptor, values are copied into a fresh dense array, and placeholder arity is checked against that copy. Valid Date/Buffer binds are cloned. Drizzle's rowsAsArray/typeCast data options are retained.

The guard also requires one scalar, valid Date or Buffer bind per placeholder; nested arrays/objects, undefined values and ambiguous direct/embedded bind sources are refused. The verification UPDATE must bind the same user id in its SET and WHERE positions, so the fingerprint cannot be used to move an id.

Account linking explicitly fills every nullable token column with a value or null at the beta-only CourseBuilder storage boundary. This preserves one prepared INSERT fingerprint whether GitHub returns optional tokens or not. It does not add profile or user-creation writes. Normal Auth.js session renewal uses the pinned sessionToken/expires update; other update shapes are refused.

## Deployment inputs

Names only; no values belong in this document or a report:

- `EGGHEAD_RUNTIME=beta`, `EGGHEAD_AUTH_ENABLED=1`, `EGGHEAD_BETA_DB_APPROVED=true`.
- Ordinary approved main-reader `DATABASE_URL` and separately minted auth-writer `AUTH_DATABASE_URL`, verified by the operator to target the same intended PlanetScale branch. URL shape alone cannot prove branch identity.
- `AUTH_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and the matching GitHub OAuth callback URL. Set/verify `AUTH_URL` and `NEXT_PUBLIC_APP_URL` for the intended public origin.
- `SEND_EMAILS=true`, `POSTMARK_API_KEY`, `POSTMARK_FROM_EMAIL` and the matching public app/auth origin.
- `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` matching the imported suppression list; a readable suppression table.
- `EGGHEAD_ERASURE_BLOCK_REGISTRATION` retains its existing exact `true` opt-in outside the new facade. Neither value permits erased-user sign-in/session reads within beta auth.
- Leave `EGGHEAD_FREE_MODE` unset when the intended UI is gated content with visible sign-in. This capability does not override free mode's login redirects.

Mint `AUTH_DATABASE_URL` with PlanetScale role `readwriter`, never `admin`. Store it only in the beta Vercel project's environment, never the builder, production student project or a shared/global environment. Record its PlanetScale password id in the private activation/custody receipt as the first revoke target. Never put a password value in a receipt or this document.

Prefer narrower table/column permissions if available within that role. Otherwise reserve the readwriter credential for this auth adapter and retain its application-level read and write allowlists. Do not replace the content reader with it. The auth writer does not need entitlement, progress, profile, product, purchase, subscription, suppression-write or DDL permissions.

Rollback: disable `EGGHEAD_AUTH_ENABLED`, redeploy and verify the original signed-out auth/session responses and absent providers. No subscription/entitlement migration or replay is part of this change. Existing sessions remain readable internally under the original beta session adapter; the public beta session endpoint returns signed out when the capability is off.
