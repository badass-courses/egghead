# Free-mode follow-up evidence

This follows `FREE-MODE.md`. It adds a real `server-only` import, real-MySQL publication proof, and the complete purchase/price-read inventory. No live writes, Mux asset changes or Stripe account calls were used. The beta reader was used only for the aggregate null-state count below.

## Real-reader publication proof

`test/content/free-mode-readers.mysql.test.ts` seeds synthetic rows into a disposable, loopback MySQL schema stamped by the existing `feeds:mysql-test` runner. It refuses any database without that ownership marker. Cleanup removes only its own synthetic IDs. It runs the shipped lesson/course/feed SQL and actual route handlers. Only Next request/cache boundaries and page presentation are replaced; no reader, database connection, SQL response, publication predicate or not-found function is mocked.

With `EGGHEAD_FREE_MODE=1`, six tests passed against MySQL:

| Stored row                    | Standalone root + legacy lesson + course-linked lesson + embed | Course curriculum/feed | Anonymous pro feed                  |
| ----------------------------- | -------------------------------------------------------------- | ---------------------- | ----------------------------------- |
| Draft                         | Not found, actual Next 404 sentinel                            | Absent                 | Absent                              |
| Published, private visibility | Not found                                                      | Absent                 | Absent                              |
| Published, deleted timestamp  | Not found                                                      | Absent                 | Absent                              |
| Explicit JSON `state: null`   | Not found                                                      | Absent                 | Absent after the pro-feed exclusion |
| Published control             | Real reader and course/embed route succeed                     | Present                | MP4 enclosure present               |
| Missing legacy state          | Real reader and embed route succeed                            | Present                | Present                             |

**Null-state fix:** missing state retains the published legacy default. Literal JSON null was excluded by page readers but admitted by the pro feed. The new real-MySQL assertion first failed on that row (one failure, five passes), then passed after adding an explicit JSON-type exclusion to the pro-feed SQL. Per desk instruction, the exclusion applies with the flag both on and off; this deliberately closes that inherited inconsistency rather than preserving it. A read-only transaction using the beta reader counted **0 lesson rows with literal JSON-null state, 0 not-deleted** on 2026-11-30. The count includes native lessons and CB post-type lessons, not customer rows. Reproduce with `BETA_DATABASE_URL` leased into `pnpm exec tsx --tsconfig apps/web/tsconfig.json apps/web/scripts/free-mode-null-state-count.ts`. Private, draft and deleted rows remain excluded.

Reproduce after using the existing runner to create the disposable schema:

```sh
FEEDS_MYSQL_TEST_URL='<disposable loopback URL ending _feeds_test>' \
  pnpm --filter @egghead/web exec vitest run test/content/free-mode-readers.mysql.test.ts
```

The broader pre-existing MySQL feed suite ran too: 18 passed, one token-import test failed because it expects `no valid rows` while the current importer refuses earlier with `Feed source HMAC missing or invalid`. This is outside the free-mode change; the new real-reader suite passes independently. No database assertions were weakened to hide it.

## Checkout and price-read inventory

Searched app code for `checkout.sessions.create`, `createCheckoutSession`, `resolveCheckoutPrice`, `getActiveMembershipProduct(s)`, `getWorkshopOffer`, `getLocalMembership`, `getProduct`, Stripe price reads, and every caller of those helpers. Also inspected the installed published CourseBuilder server action router: `checkout` creates a session, while `prices-formatted` reads/formats product prices. The catch-all SDK endpoint was a gap in the first packet and is now guarded before provider initialization or product lookup.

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

## The 51 previously skipped tests

Exactly **30 progress-import local-MySQL tests + 19 feed-MySQL tests + 1 saved Rails-feed parity fixture + 1 read-only MySQL lesson-access SQL-twin test = 51**. Thus **20 feed tests and one access-SQL test were skipped**, but **no playback or checkout tests were skipped**. The progress file also contains one pre-existing pending/todo PostgreSQL export case, separate from the 51 skipped count. The new six real-reader tests skip without their disposable URL, but were explicitly run with it and passed; their skip in the ordinary no-database suite is not the real-reader evidence. The follow-up no-database web suite reports **437 passed, 57 skipped** (the prior 51 plus those six), with that separate pre-existing pending/todo case.
