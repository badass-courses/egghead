# egghead.io route parity for the domain flip

Every URL that egghead.io answers today must work on the CourseBuilder app, redirect on purpose, or be retired on purpose. The flip should cause no accidental 404s.

## Where it lives

- `apps/web/src/routing/route-inventory.ts` has one row per egghead-next route file (`pages/**`, `app/**`, API routes), per egghead-next `next.config` redirect (61), per middleware search rule, per egghead-next `public/` file group, and per redirect CourseBuilder already shipped, at egghead-next `992ec9a1`. The full `public/` file list is `apps/web/test/routing/fixtures/egghead-next-public-files.txt`; every file in it must be served, redirected, retired or owned by a build row. Each row has a sample path and a class.
- `apps/web/src/routing/legacy-redirects.ts` is the single rule table. Redirects are 308s, except placeholder mappings a later lane may replace (instructor pages, `/learn` topics, the `/workshop/*` fallback), which are 307s so browsers do not cache them forever. Retired paths go through a `beforeFiles` rewrite to `/api/retired/<id>`, which answers 410 for every method. The reason for each retirement stays in the table; responses name only the rule id. `beforeFilesRewritesForNextConfig()` composes beforeFiles: the retire rules, then content rewrites owned by other lanes (`CONTENT_REWRITES`, today the feeds' `.rss` suffixes from `src/feeds/rewrites.ts`). A test fails if a redirect or retire rule catches a content rewrite.
- `pnpm routing:parity-contract` (part of `pnpm check`) runs three test files under `apps/web/test/routing/`:
  - `route-parity.test.ts` loads the real Next config in a plain Node child and walks every inventory row. Served rows resolve to the named app route with no rule in front; redirect rows hit the named rule first and land on an app route; retire rows hit the named rule and return 410; build rows stay untouched. It also fails on unexplained rules and on rules that shadow a CourseBuilder route.
  - `traffic-replay.test.ts` walks a list of real egghead.io paths (`fixtures/egghead-top-paths.txt`: the most requested paths over seven days, paths only, sorted alphabetically) through the same table and route tree. Every path must be redirected, retired, owned by a build row, or answered by an app route or a `public/` file. A file-like path (an extension, or a dot directory such as `/.well-known`) that only a dynamic page matches counts as unrouted. `/.well-known/assetlinks.json` is listed as absent: egghead.io 404s it today, and egghead has no Android app links file.
  - `not-found-guards.test.ts` keeps unknown content URLs on real 404s: no layout's module tree may read the session, no `loading.tsx` or `<Suspense>` may sit above a `notFound()` (except the listed known soft-404 pages), and no middleware may run outside the route model.
- `pnpm routing:not-found:smoke --base <url>` checks a running server over HTTP: unknown content URLs 404, known URLs 200, every redirect row 308s to its Location, trailing slashes take one hop, an incoming query merges into the destination query, every retire row 410s (HTML for pages, JSON for APIs, also on POST, HEAD and OPTIONS), and `/api/nav-account` answers signed out and, with `--session-cookie`, signed in. It also reports, without failing, what every build row answers today; on the local fixture 40 of 41 build rows 404 and `/feed` answers its one-item placeholder.

  Against egghead-web, include an unknown entry under a known collection:

  ```sh
  pnpm routing:not-found:smoke --base https://egghead-web.vercel.app \
    --known /effective-runtime-type-checks-with-zod-22abf5f9 \
    --known /cloud-infrastructure-fundamentals-with-aws-ee4bb845/aws-write-and-test-your-first-aws-lambda-function \
    --unknown /effective-runtime-type-checks-with-zod-22abf5f9/zz-missing-lesson \
    --redirect /blog/<an-unsuffixed-article-slug>=/<that-article-slug~suffix>
  ```

  Add `--session-cookie 'authjs.session-token=<a test session>'` to check the signed-in nav. Never paste a real customer's session.

- `pnpm routing:redirect-targets --base <url>` fetches every redirect destination that has no `:param` and fails unless each answers 200. The parity test cannot do this, because `/[slug]` matches any slug. Run it against egghead-web (the default) after content changes and before the flip. On 2026-11-19 all 27 targets answered 200 on beta.

## Classes

These counts are asserted against `routeInventoryCounts()` by `route-parity.test.ts`.

| Class    | Rows | Meaning                                                                                                                   |
| -------- | ---: | ------------------------------------------------------------------------------------------------------------------------- |
| served   |   53 | A CourseBuilder route answers the same path. `/privacy`, `/faq` and `/code-of-conduct` were built from egghead-next copy. |
| redirect |  115 | Moved to a CourseBuilder URL, or for old mail links to the same page on the old app.                                      |
| retire   |   60 | 410 on purpose.                                                                                                           |
| build    |   24 | No owner in CourseBuilder yet; see follow-ups.                                                                            |

## Behavior to know before the flip

- Trailing slashes: `next.config.ts` sets `skipTrailingSlashRedirect`, and `legacyRedirectsForNextConfig()` puts the trailing-slash redirect back after a trailing-slash copy of each legacy rule, so `/topics/` reaches `/q` in one hop. Check this on a Vercel preview before the flip; local `next start` is the only proof so far.
- `/signup`, `/signup/<topic>` and `/users/sign_up` go to `/pricing`: `/login` only lets members in. The other `/users/...` pages go to `/login`.
- `/articles`, `/articles/<slug>` and `/articles/<slug>/<anything>` go to `/blog` or `/blog/<slug>`. `/blog/<slug>` redirects to the article, including a unique `~suffix` match; an ambiguous or missing slug is a 404.
- `/blog/<slug>` goes to any public post with that exact slug (article, talk, podcast, case study and so on) at its canonical URL, then to a unique `~suffix` article match. Slugs over 160 characters 404 without a lookup. Suffix misses are cached for minutes, hits for hours.
- Unknown `/workshop/<id>/<anything>` paths go to `/workshops/<id>` with a 307; invoice links go to billing help. Power-user reference pages and their keyframe images stay build rows.
- egghead-next's own static files (icons, `site.webmanifest`, `opensearch.xml`, `/images`, `/emojis`) are copied into `apps/web/public`. `/tags-sitemap-<n>.xml` and `/bitmovin/*` are retired.
- `/redirect` goes to `/`. egghead-next's `/redirect` page read no query parameter: it sent visitors to the path in its last-resource cookie, or `/`.
- Retired APIs answer `OPTIONS` with a 410 and no CORS headers. A browser preflight fails either way; a 204 would only tell non-browser clients the endpoint is alive.
- Malformed percent-encoding (`/%E0%A4%A`) gets a plain 500 from Next's router (still true on 16.5.3) before any app code runs. Next means to answer 400 but cannot render `/400` in this app-router-only build. The smoke reports it.
- The first, uncached render of a page-level `permanentRedirect()` (the `/blog/<slug>` alias) sends the same `Location` header twice. Cached hits send it once. Browsers accept identical duplicates; the smoke reports them.
- Unknown content URLs answer a real 404. A server-side session read in the root layout used to turn every `notFound()` on a `generateStaticParams` route into a 500; the nav now reads account state from `/api/nav-account` in the browser.
- These pages still answer a soft 200 for unknown ids, because they call `notFound()` inside their own `<Suspense>`: `workshops/[id]`, `workshops/[id]/thanks`, `profile/[publicId]`, `profile`, `team/invite/[token]`, the workshop invoices and the `local/workshops` pages.
- Browsers cache 308s indefinitely. Reverting a wrong redirect does not reach visitors who already followed it. Retired 410s are cached for one hour.
- The FAQ still links to `/invoices`. Sign-in returns there. Billing owners can open Stripe through their profile. Support handles older receipts, gift redemption and team ownership transfers.
- The public proxy returns a temporary redirect for old invoice, gift and transfer links before rendering. It drops the ID and query and sets `no-referrer`. The landing pages are excluded from indexing. The lifetime sale is closed. `/pricing/forever` and `/confirm/forever` explain how to check access. `/forever` still goes to pricing and `/forever/email` goes home.
- Mail sent before the move links to `/unsubscribed` and `/confirmed`, with the reader's contact ID in the query. The public proxy sends GET and HEAD to the same path on `https://beta.egghead.io`, where the old app does the work: 307, the query unchanged, `no-store` and `no-referrer`. Other methods get a 405. Don't ship this, or bring it back, while beta.egghead.io sends those paths to egghead.io: the two would redirect to each other forever. The app's own code logs neither the path nor the query. Build both pages here before beta.egghead.io is retired. Owner: the rails-off lane.
- Nine copies of a course, three lessons that were in their course twice and ten lessons that were recorded again go to the full course or the lesson that stays: `src/routing/look-alikes.ts`. The proxy sends a permanent redirect in one step, with the query, for the course (also under `/courses/` and `/playlists/`) and for every lesson under it. The sitemap leaves these addresses out. A lesson name the full course doesn't have ends at its "Page not found".
- Mail about a workshop links to its invoice, `/workshop/invoice/<id>`, `/workshop/claude-code/invoice/<id>` or `/workshop/cursor/invoice/<id>`. One page here answers all three (`src/workshops/invoice-page.tsx`); it reads Stripe and nothing else. The public proxy sends other capitals, a trailing slash or a query to the page's own address with a 307, answers other methods with a 405, and sends any other form of ID to `/invoices`, as it does `/invoices/<id>`. All answers are `noindex` and `no-store`.
- Rolling back: route parity landed as squash merge `4e3af32` (#49). Revert that commit to undo all of it; reverting a later fix commit undoes only that fix.
- The tests prove a URL reaches a route, not that the route has content. Root slugs such as `/some-course~abc12` always match `/[slug]`, so a redirect to a slug that is not in the database passes and 404s live.

## Follow-up lanes (build rows)

| Lane                 | Rows | Size (agent-hours) | Notes                                                                                             |
| -------------------- | ---: | ------------------ | ------------------------------------------------------------------------------------------------- |
| feeds                |    0 | landed             | Rails course, lesson, pro, playlist and instructor feeds, plus their `.rss` suffixes, are served. |
| instructor-feeds     |    2 | 1                  | `/i/:slug/rss.xml` is served; the Atom and JSON forms are not built.                              |
| commerce-paid-paths  |    3 |                    | Legacy transaction receipt redirect, lifetime checkout API and email change.                      |
| commerce-cutover     |    1 | in L3/L4           | `/api/stripe/webhook` is a registered Stripe endpoint.                                            |
| saml-sso             |    4 | 10–16, or drop     | Few logins. Needs a build-or-drop decision.                                                       |
| downloads            |    2 | 4–6                | Member video and course downloads.                                                                |
| workshop-reference   |    7 | 4–6                | Codex and Software Factory power-user reference pages sold with workshops.                        |
| integration-webhooks |    3 | 1–2 plus decisions | Re-point or drop Mux, Deepgram and Transloadit callbacks (L10).                                   |
| short-urls           |    1 | 2–3                | `/s/:id`; needs a Rails short-link export.                                                        |
| static-pages         |    1 | 1–2                | `/write-for-egghead` uses form components.                                                        |
