# Free-mode follow-up evidence

This follows `FREE-MODE.md`. It adds a real `server-only` import, real-MySQL publication proof, and the complete purchase/price-read inventory. No live writes, Mux asset changes or Stripe account calls were used. The beta reader was used only for the aggregate null-state count below.

## Real-reader publication proof

`test/content/free-mode-readers.mysql.test.ts` seeds synthetic rows into a disposable, loopback MySQL schema stamped by the existing `feeds:mysql-test` runner. It refuses any database without that ownership marker. Cleanup removes only its own synthetic IDs. It runs the shipped lesson/course/feed SQL and actual route handlers. Next request/cache boundaries, auth/progress seams and child UI are replaced; the actual player decides retired playback. No content reader, database connection, SQL response, publication predicate or not-found function is mocked.

With `EGGHEAD_FREE_MODE=1`, seven tests passed against MySQL, including the actual player on a retired row:

| Stored row                    | Standalone root + legacy lesson + course-linked lesson + embed        | Course curriculum/feed                   | Anonymous pro feed                  |
| ----------------------------- | --------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------- |
| Draft                         | Not found, actual Next 404 sentinel                                   | Absent                                   | Absent                              |
| Published, private visibility | Not found                                                             | Absent                                   | Absent                              |
| Published, deleted timestamp  | Not found                                                             | Absent                                   | Absent                              |
| Explicit JSON `state: null`   | Not found                                                             | Absent                                   | Absent after the pro-feed exclusion |
| Retired (`state: retired`)    | Metadata remains routeable; actual free-mode player returns no markup | Retained in curriculum, absent from feed | Absent                              |
| Published control             | Real reader and course/embed route succeed                            | Present                                  | MP4 enclosure present               |
| Missing legacy state          | Real reader and embed route succeed                                   | Present                                  | Present                             |

**Null-state fix:** missing state retains the published legacy default. Literal JSON null was excluded by page readers but admitted by the pro feed. The new real-MySQL assertion first failed on that row (one failure, five passes), then passed after adding an explicit JSON-type exclusion to the pro-feed SQL. Per desk instruction, the exclusion applies with the flag both on and off; this deliberately closes that inherited inconsistency rather than preserving it. A read-only transaction using the beta reader counted **0 lesson rows with literal JSON-null state, 0 not-deleted** on 2026-11-30. The count includes native lessons and CB post-type lessons, not customer rows. Reproduce with `BETA_DATABASE_URL` leased into `pnpm exec tsx --tsconfig apps/web/tsconfig.json apps/web/scripts/free-mode-null-state-count.ts`. Private, draft and deleted rows remain excluded.

Reproduce after using the existing runner to create the disposable schema:

```sh
FEEDS_MYSQL_TEST_URL='<disposable loopback URL ending _feeds_test>' \
  pnpm --filter @egghead/web exec vitest run test/content/free-mode-readers.mysql.test.ts
```

The broader pre-existing MySQL feed suite ran too: 18 passed, one token-import test failed because it expects `no valid rows` while the current importer refuses earlier with `Feed source HMAC missing or invalid`. This is outside the free-mode change; the new real-reader suite passes independently. No database assertions were weakened to hide it.

## CourseBuilder config import before the route guard

The guard runs before **commerce requests**, not before **module initialization**. Importing `src/coursebuilder/config.ts` does construct objects, even with free mode on:

1. `src/coursebuilder/auth-config.ts` constructs the Auth.js adapter by calling `getCourseBuilderAdapter()`. In `src/db/adapter.ts`, this creates a Drizzle wrapper over `getEggheadMysqlPool()` and composes the published MySQL adapter. `src/db/local-docker.ts` validates the database URL/runtime and calls `mysql.createPool(...)`. mysql2 pools are lazy: the constructor sets up queues; connections open in `getConnection`, reached by queries/execute. No SQL is issued by these composition functions. The later call in `config.ts` reuses the cached adapter. Erasure checks are callbacks, not import-time reads.
2. `config.ts:9` calls `getStripeProvider()`. If either Stripe token or webhook secret is absent, it returns null. With both present, `src/coursebuilder/stripe-provider.ts` calls `getSiteUrl()` (including production HTTPS validation), constructs `EggheadStripePaymentAdapter` and returns the provider object. Its inherited constructor in `@coursebuilder/commerce` 0.2.3, `src/stripe-provider.ts:125-146`, calls `new Stripe(token, { apiVersion })`. **Yes, importing config can construct a Stripe client while free mode is on.** Stripe 16.9.0's constructor initializes its resources, HTTP-client object and request sender; it makes no API request. The provider factory returns callbacks for product/price/checkout operations; it does not invoke them.
3. `src/inngest/client.ts` constructs an Inngest client. `src/server/auth.ts` constructs NextAuth handlers; its current-user/session functions are not called by config import. No event is sent by these constructors.
4. `config.ts:37` calls `NextCourseBuilder(courseBuilderConfig)`. In `@coursebuilder/next` 0.0.42, `src/index.tsx:30-50`, object-config initialization sets environment defaults and returns GET/POST and session-handler closures. `src/lib/index.ts` returns the session function; it does not call it. Server environment defaults normalize paths/providers and do not retrieve catalog data.
5. On the incoming checkout/price request, our GET/POST guard returns 403 before invoking those SDK handler closures or `workshopCheckoutBypass`. Therefore it does not invoke their product, price, checkout or DB operations. Existing route tests spy on that delegation boundary; they do not independently prove import side effects.

This is a source-path audit of the installed, lockfile-pinned code, **not** a new real-config import spy test. It deliberately does not claim zero client/pool construction or that the guard bypasses invalid-environment startup errors. No implementation change is needed to prevent commerce network reads at this boundary.

## Checkout and price-read inventory

Searched app code for `checkout.sessions.create`, `createCheckoutSession`, `resolveCheckoutPrice`, `getActiveMembershipProduct(s)`, `getWorkshopOffer`, `getLocalMembership`, `getProduct`, Stripe price reads, and every caller of those helpers. Also inspected the installed published CourseBuilder server action router: `checkout` creates a session, while `prices-formatted` reads/formats product prices. The catch-all SDK endpoint was a gap in the first packet and is now guarded before SDK handler execution or product lookup. Client/pool construction at import time is distinct, as audited above.

“Guarded” means the flag prevents that entry from starting checkout or reading offered prices. “Unreachable” means it is an internal helper behind those guarded entries, not a separately exposed route/action.

| Entry                                                     | Purchase/price operation                                               | Free-mode disposition                                                                                        |
| --------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `/pricing`                                                | Active membership products, prices and offers                          | **Guarded:** redirect before rendering its price-reading child                                               |
| `startSubscriptionCheckout` in `app/pricing/actions.ts`   | Calls membership checkout                                              | **Guarded:** redirect before identity/commerce                                                               |
| `createMembershipCheckout` in `subscriptions/checkout.ts` | Product/merchant price resolution and Stripe session creation          | **Unreachable:** its only app caller is the guarded action above                                             |
| GET/POST `/api/coursebuilder/checkout[/provider]`         | Published SDK session creation                                         | **Guarded:** 403 before SDK handlers or workshop product lookup                                              |
| GET/POST `/api/coursebuilder/prices-formatted[/provider]` | Published SDK product-price formatting                                 | **Guarded:** same early 403; GET is also closed even though the SDK price action is POST-only                |
| `/workshops/[id]`                                         | `getWorkshopOffer`, payment-service lookup                             | **Guarded:** skip both; render the published workshop without an offer                                       |
| `/local/workshops/[id]`                                   | Same offer/payment lookup after staff/local preview checks             | **Guarded:** skip both, without opening the preview permission gate                                          |
| `startWorkshopCheckout` in `workshops/checkout.ts`        | Offer, merchant price resolution, Stripe session creation              | **Guarded:** redirect before any of them                                                                     |
| `getWorkshopOffer` in `workshops/catalog.ts`              | Reads stored product/price                                             | **Unreachable:** all three callers above skip it or redirect                                                 |
| `/local/membership` (including its configuration view)    | Local product, prices, test checkout status                            | **Guarded:** shared `MembershipPage` redirects before these reads                                            |
| `checkoutMembership` in local membership actions          | Test price resolution and Stripe session creation                      | **Guarded:** redirect before local services                                                                  |
| `saveMembershipOffers` in local membership actions        | Reads product prices before configuring offers                         | **Guarded:** redirect before local services/product read                                                     |
| `refreshMembershipPrices` in local membership actions     | Syncs test product/price catalogue                                     | **Guarded:** redirect before local services/sync                                                             |
| `getLocalMembership` / `syncLocalMembership`              | Local catalogue helper reads/sync                                      | **Unreachable as a page/action:** guarded callers above; setup/CLI maintenance is not an HTTP purchase entry |
| `/thanks/subscription`                                    | Existing checkout session and product/price readback                   | **Guarded:** redirect before the async readback child                                                        |
| `/workshops/[id]/thanks`                                  | Existing Stripe session readback                                       | **Guarded:** redirect before the async readback child                                                        |
| `/profile`                                                | Current subscription item price used for bill display, not a new offer | **Guarded:** free mode skips `getMembershipBillingSummary`; support remains available                        |

Profile/team identity, support records, webhook lifecycle and historical purchase readbacks are not new checkout offers. They are not rewritten into free paid memberships. Billing portal actions manage an existing account; they do not call checkout session creation. Free mode does not pause or cancel billing itself.

Tests: `free-mode-api.test.ts` covers SDK GET/POST price/checkout paths, trailing slashes, the flag-off delegation and unaffected session endpoint. `free-mode-entrypoints.test.ts` covers checkout, local offer/refresh actions and both stale thanks pages. `free-mode-workshop-prices.test.ts` renders the real public/local page components and proves no offer or payment-service lookup when free, with flag-off controls. `free-mode-profile-billing.test.ts` drives the actual profile component past its billing decision and proves its current-price read is skipped only in free mode.

## Server-only boundary

`src/free-mode.ts` now imports the real `server-only` package, pinned at `0.0.1`. Next keeps the package's client-import poison. The ordinary Vitest config aliases only that marker to a test stub because those tests run server modules outside Next's `react-server` resolution condition. The existing Node webhook-route test likewise replaces only the marker; its real flag predicate and route run. There is no production alias or global rule weakening.

### Production-build verification

Ran the real apps/web production command, `pnpm --filter @egghead/web exec next build`, under `sloat-worker-scope` with `EGGHEAD_FREE_MODE=1`, local runtime, a synthetic auth secret and the disposable loopback database. No Vitest configuration or alias participates in this command. Next 16.2.5 compiled, typechecked and generated **72 of 72 static pages**, then completed route optimization with exit **0**. This proves the actual production module graph accepts the server-only boundary.

The first attempt had compiled/typechecked successfully but failed static-parameter validation because the test cleanup had left the database empty. The successful unchanged build used five owned synthetic published rows (course, lesson, article, case study, podcast) and a course-to-lesson link. No application config was weakened, and no live database was used. Build artifacts are proof only, not deployable production content.

## The 51 previously skipped tests

Exactly **30 progress-import local-MySQL tests + 19 feed-MySQL tests + 1 saved Rails-feed parity fixture + 1 read-only MySQL lesson-access SQL-twin test = 51**. Thus **20 feed tests and one access-SQL test were skipped**, but **no playback or checkout tests were skipped**. The progress file also contains one pre-existing pending/todo PostgreSQL export case, separate from the 51 skipped count. The new seven real-reader tests skip without their disposable URL, but were explicitly run with it and passed; their skip in the ordinary no-database suite is not the real-reader evidence. The final no-database web suite reports **437 passed, 58 skipped** (the prior 51 plus those seven), with that separate pre-existing pending/todo case.

The playback tests explicitly assert zero calls to the entitlement reader/evaluator, Stripe-provider adapter factory and network `fetch` transport for every published free-mode viewer, draft refusal and legacy free-lesson control. They also retain zero calls to the current-user/session and anonymous-cap seams. There is no live Rails client module in this app; the transport tripwire covers any attempted Rails/network fetch rather than inventing a client just for a mock. These assertions accompany the real-MySQL retired player proof, not a claim that every DB operation is forbidden during content reading.

### Baseline reproduction of the token-import failure

Ran the unmodified feed integration suite from an isolated checkout at **`2e7a24bc0bb7e11aa0a1f25f81e78bd975114862`**, before the free-mode changes, against the stamped disposable MySQL schema with the runner's synthetic suppression key. Result: **18 passed, 1 failed**, matching the follow-up branch. The selected test alone depends on token rows created by earlier tests, so its isolated run fails earlier with an absent-row-count mismatch. Running all 19 tests supplies that existing ordered setup and reproduces the exact reported failure:

```text
FAIL src/feeds/mysql.integration.test.ts
  > feeds against MySQL > token import and token store
  > refuses a mass revoke without --allow-mass-revoke, and an empty export outright
Expected: /no valid rows/
Received: "Feed source HMAC missing or invalid; create a fresh Rails export before syncing"
Location: src/feeds/mysql.integration.test.ts:1004
Tests: 1 failed | 18 passed (19)
Exit: 1
```

No source files or expectations were changed in that baseline checkout. The empty-export assertion mismatch is proven pre-existing and remains unchanged.
