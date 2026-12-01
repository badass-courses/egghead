# Builder Rails identity bridge

The builder's `egghead` OAuth provider authenticates a Rails user id. Email alone must never authorize the first Account link.

`src/server/egghead-sign-in.ts` supplies the production `authOptions.callbacks.signIn` callback. Dangerous email account linking is disabled in `src/server/auth.ts`.

## Decisions before Auth.js registration

- Keep the PR97 stopgap: every provided profile/user email must pass the existing ASCII/IDN guard. Missing or conflicting identity evidence refuses a first link. This change does not remove or relax that guard.
- Require the `egghead` OAuth provider, a positive canonical decimal providerAccountId, and the same id in trusted provider userinfo. Numeric JSON ids must be positive safe integers.
- An existing provider-id Account authenticates its existing CB user. A different safe Rails email does not create another user, rewrite the CB email or require a new migration link.
- An unlinked identity can first-link only when the stored `legacyRailsUserId` lookup and the email lookup return the same CB user, that row contains the exact Rails id, and both returned emails equal the incoming Ruby-normalized email. The incoming profile and Auth.js user email must also agree. Ruby normalization is the existing shared `normalizeSuppressionEmail`, not whole-string JavaScript lowercase.
- If neither lookup matches, preserve normal new-instructor registration. The callback creates neither a user nor an Account in this case; Auth.js performs its existing registration flow.
- A Rails-id match with a changed email is not a new instructor. Refuse it without creating a duplicate. An email match with a null/different Rails id, different returned users, or a collation-only email match also refuses. Support must resolve these conflicts; there is no email-only fallback.
- Storage failures fail closed. The callback never repairs or writes User.email or legacyRailsUserId. First linking inserts only the proved Account; Account primary-key uniqueness remains the storage backstop.

The callback runs after OAuth userinfo and before Auth.js registration. Inserting the proved Account lets Auth.js take its existing provider-id path even though dangerous email linking is off. Existing create-user events, token refresh and contributor-role handling remain unchanged.

## Temporary exact-email backport

The installed `@coursebuilder/adapter-drizzle` remains 3.1.3. A pnpm patch backports only the MySQL `getUserByEmail` behavior from 3.3.1 / CB #1324: select every collation candidate using the trimmed, NFC, lowercased input, then accept exactly one candidate with that same normalized email. Accent-only and compatibility-only twins do not authenticate; ambiguous exact candidates return null. The app-level Ruby-normalized rechecks above remain in place.

The backport changes the published ESM identity chunk and both CJS identity copies, not source-only code. The helpers live inside `getUserByEmail` so unrelated adapter paths do not change. The helper logic, including ambiguous-match warning, matches upstream; only helper placement, emitted bundler names and removal of TypeScript types differ. It still uses `select().from(users).where(...)`, not relational `findMany`, exactly as upstream does. SQL shape is unchanged; only the bound email is normalized. The web fingerprint allowlist and its independent compiler-equality test therefore need no new statement.

Web email sign-in uses `getBetaAuthStorage` → `getAuthCourseBuilderAdapter` in `apps/web/src/db/adapter.ts` → the installed `mySqlDrizzleAdapter`. The erasure wrapper forwards `getUserByEmail`; it does not replace the lookup. Builder uses its guarded `courseBuilderAdapter` → installed `DrizzleAdapter` → the same MySQL identity port. Installed-build guard tests exercise both complete database/adapter boundaries with synthetic driver results, including an exact match after a collation twin and two normalized-exact candidates. They fail without the patch. These tests do not claim a live MySQL collation integration test.

Issue [100](https://github.com/badass-courses/egghead/issues/100): remove this patch when the CB stack moves to adapter 3.3.x; the guard test must keep passing.

The full 3.3.1 upgrade is separate: that adapter imports coupon constants/errors missing from core 3.1.2 and dispute-lifecycle functions missing from commerce 0.2.3. Pinning its dependencies back to the shipped stack cannot satisfy those imports. This patch adds no replacement APIs or wider package upgrade.

## Verification

`test/auth/egghead-sign-in.test.ts` tests the callback directly, then executes the real Auth.js OAuth protocol with the shipped callback and provider. The protocol harness uses CSRF, cookies, PKCE, callback/registration and real in-memory session persistence. Only Rails transport and storage are synthetic. It proves first links, ordinary provider-id sign-in, safe changed email on an existing Account, refusal of changed-email duplicate creation, missing Rails-id refusal, and genuine new-instructor creation. A source assertion separately pins the production callback wiring and disabled dangerous linking. The harness does not import the full production auth module or execute role/Inngest side effects.

The concurrent protocol test starts two independent CSRF, cookie, PKCE and state flows, then holds both callbacks at the legacy lookup after each observed no Account. Account uniqueness permits one link and session; Auth.js redirects the losing callback to its error page with `AccessDenied`, and that browser remains signed out. Exactly one User and one Account remain. The lower-level callback race test separately checks the duplicate-key exception before Auth.js translates it.
