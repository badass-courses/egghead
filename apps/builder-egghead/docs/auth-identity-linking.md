# Builder staff sign-in

Builder uses Auth.js email links for existing CourseBuilder users with an active `contributor` or `admin` role. Signing in never creates a user, links another account or changes a stored email address.

## Requesting and using a link

1. Enter the staff address at `/login`. The confirmation page is the same whether the address has access or not. If no email arrives, check spam or write to [support@egghead.io](mailto:support@egghead.io).
2. Open the link once within 15 minutes. Each link belongs to the user and address that requested it. For a device sign-in, continue to `/activate` and confirm the code.
3. Builder checks the active role again when the link is used and on each session read. Removing the role also ends access through an existing session.

## How Builder checks the account

`src/server/auth.ts` shares the session reader and creates a fresh sign-in configuration for each request. This keeps pending links and identities separate when requests overlap.

`src/server/staff-sign-in.ts` checks the address with `isSafeSignInEmail` and `normalizeSuppressionEmail`. It requires exactly one matching user and agreement with the adapter on both ID and email. It refuses suppressed addresses, erased users and ambiguous matches. It checks the role again after storing the token and before sending mail.

`EGGHEAD_BUILDER_STAFF_PAUSED=true` pauses new sign-ins and link redemption. It leaves existing sessions subject to the same role checks.

## Temporary exact-email backport

The installed `@coursebuilder/adapter-drizzle` remains 3.1.3. A pnpm patch backports only the MySQL `getUserByEmail` behavior from 3.3.1 / CB #1324: select every collation candidate using the trimmed, NFC, lowercased input, then accept exactly one candidate with that same normalized email. Accent-only and compatibility-only twins do not authenticate; ambiguous exact candidates return null. Builder also checks the stored address against the normalized sign-in address as described above.

The backport changes the published ESM identity chunk and both CJS identity copies, not source-only code. The helpers live inside `getUserByEmail` so unrelated adapter paths do not change. The helper logic, including ambiguous-match warning, matches upstream; only helper placement, emitted bundler names and removal of TypeScript types differ. It still uses `select().from(users).where(...)`, not relational `findMany`, exactly as upstream does. SQL shape is unchanged; only the bound email is normalized. The web fingerprint allowlist and its independent compiler-equality test therefore need no new statement.

Web email sign-in uses `getBetaAuthStorage` → `getAuthCourseBuilderAdapter` in `apps/web/src/db/adapter.ts` → the installed `mySqlDrizzleAdapter`. The erasure wrapper forwards `getUserByEmail`; it does not replace the lookup. Builder uses its guarded `courseBuilderAdapter` → installed `DrizzleAdapter` → the same MySQL identity port. Installed-build guard tests exercise both complete database/adapter boundaries with synthetic driver results, including an exact match after a collation twin and two normalized-exact candidates. They fail without the patch. These tests do not claim a live MySQL collation integration test.

Issue [100](https://github.com/badass-courses/egghead/issues/100): remove this patch when the CB stack moves to adapter 3.3.x; the guard test must keep passing.

The full 3.3.1 upgrade is separate: that adapter imports coupon constants/errors missing from core 3.1.2 and dispute-lifecycle functions missing from commerce 0.2.3. Pinning its dependencies back to the shipped stack cannot satisfy those imports. This patch adds no replacement APIs or wider package upgrade.

## Verification

`test/auth/staff-sign-in.test.ts` uses the Auth.js handlers with synthetic storage and mail. It checks overlapping requests for different staff members, single use, expiration, role changes, the sign-in pause and the confirmation page.

`test/auth/staff-sign-in.mysql.test.ts` checks that two attempts to use one link yield one successful claim and leave another user's link intact. `test/switchb/whole-way.test.ts` follows sign-in through device approval and publishing on local MySQL.
