# Free mode

Follow-up reader proof, checkout inventory, server-only guard and skipped-test breakdown: [FREE-MODE-EVIDENCE.md](./FREE-MODE-EVIDENCE.md).

Set **`EGGHEAD_FREE_MODE=1`** on the public `apps/web` deployment to make published content free. This is a server-side flag, not `NEXT_PUBLIC_*`. Any other value, including unset, keeps the existing access rules. Redeploy when changing it so cached course labels and prerendered pages agree with the server. No Vercel configuration or deployment is part of this change.

## Gates changed

- `src/content/lesson-page.tsx`: published lessons return the access reason `free` before session, entitlement or anonymous-completion checks. Covers standalone, course-linked and embedded lessons, both Mux and fallback HLS/DASH players. Bypasses the three-lesson anonymous sign-in wall. Fallback and resolved lesson facts show Free. Non-published lessons cannot play on this public surface in free mode.
- `src/content/course-page.tsx`: published course pages show Free rather than Pro. Their lesson players use the same lesson access decision.
- `src/feeds/response.ts`: existing member feeds, including MP4 download enclosures, no longer require a token or membership in free mode. Publication filters, 404/503 handling and private caching remain intact. Private caching avoids sharing URLs that still carry legacy credentials.
- `src/app/pricing/page.tsx` and `actions.ts`: pricing and direct subscription checkout actions redirect to `/courses` before user, catalog or commerce reads.
- `src/app/profile/page.tsx`: replaces the subscribe pitch with a free-library explanation and hides the Subscribe button. Support remains available. The follow-up skips the billing-price read in free mode; existing billing-management actions remain implemented.
- `src/app/team/page.tsx`: accounts without a team go to courses instead of seeing the team-plan sales pitch. Existing team management remains available.
- `src/workshops/landing-page.tsx` and `checkout.ts`: hide prices and purchase forms; direct checkout actions redirect to courses before commerce code.
- `src/local-membership/membership-page.tsx` and `src/app/local/membership/actions.ts`: local test purchase pages/actions also redirect to courses rather than offering checkout.

## Gates inspected and left

- `apps/builder-egghead` access policy, request abilities, editor actions, uploads, Mux direct-upload route and editor-only download/reprocessing action: untouched. These are staff tools, not the public app. Free mode grants no editing or upload capability.
- Public SQL readers in `src/content/publication.ts`, `lesson.ts`, `course.ts` and `public-resource.ts`: still exclude drafts, private/deleted rows and unpublished courses. Missing legacy state means published, as before. Staff draft previews remain in the authenticated builder. The flag does not expose drafts publicly.
- `src/content/public-resource-page.tsx`: published non-lesson videos already play without a payment or sign-in gate.
- `src/content/lesson-mux-player.tsx`, `lesson.ts` and `src/feeds/feeds.ts`: already use **public, unsigned Mux playback IDs** and unsigned HLS/MP4 URLs. There is no token-minting route to open to anonymous users, and no anonymous JWT test applies. No asset policies or IDs change.
- `src/coursebuilder/current-user.ts`, `src/access/evaluate.ts`, subscription ownership, billing/webhooks and support readbacks: unchanged. Free playback skips their access decision; it does not rewrite membership records or claim that everyone has a paid subscription. Billing pause/cancellation is separate operational work, not performed by this flag.
- Anonymous progress cookies remain bounded to three completions. They no longer restrict playback in free mode; sign-in still lets people save more progress. Authenticated profile/team/progress operations still require identity because they operate on a person's account, not because viewing requires it.
- Legacy-host member feeds still return 410; the public host serves the free feeds. Legacy routing is separate work. The inventory's proposed `/api/lessons/[slug]/download` and course ZIP download routes have no implemented public handler here; existing downloadable media is in RSS enclosures.
- Sign-in, erasure controls and existing billing-management controls remain available. There is no public upgrade/paywall component beyond the lesson gate and the sales surfaces listed above.

## Scraping, hotlinking and cost

An anonymous visitor can extract published playback IDs from page payloads, use the HLS URLs outside egghead, and download MP4 renditions when Mux has generated them. RSS now exposes the existing published download enclosures without membership credentials. Public IDs do not expire. App login checks or a rate limit on a hypothetical token route cannot protect direct Mux requests.

[Mux's published delivery prices](https://www.mux.com/pricing) start at $0.0008 per minute at 720p: **$0.048 per viewer-hour**. The listed resolution multipliers give $0.06 at 1080p, $0.096 at 2K and $0.192 at 4K. That is delivery, not the whole bill; allowances, actual resolution mix, premium quality and account contracts affect the invoice. The current player permits up to 2160p. One thousand downloaded/watched hours at base 720p is $48 before allowances; at 4K it is $192. No account-specific pricing was read.

If a cost alarm fires, the smallest meaningful hotlink guard is **signed playback IDs with short-lived anonymous JWTs**, a per-IP minting limit and optional Mux referrer restrictions. That requires provider-side playback-ID migration and retiring the public IDs; keeping a public ID alive defeats it. It is not a small app-only guard and is intentionally not built in this packet. Monitor Mux spend for the fast free launch. [Mux documents that public playback is unrestricted and playback restrictions are JWT claims](https://www.mux.com/docs/guides/secure-video-playback); attaching a JWT to a public playback ID fails.

## Verification and rollback

New playback/feed tests were run before implementation: 11 failures and 24 passes demonstrated the missing bypass. The same tests passed after implementation. Tests cover anonymous, learner and staff playback, draft refusal, the anonymous cap, exact flag values, free feed downloads, pricing and direct checkout redirects before commerce calls. Existing flag-off access tests remain in place.

After deployment, open a formerly pro standalone lesson, a course-linked lesson and its embed signed out. All must play after more than three completions. Check a free member feed without query credentials, verify its MP4 enclosure, and confirm `/pricing` redirects to `/courses`. Confirm a draft/private slug is still missing and staff editing remains protected. No live asset playback or deployment was checked in this packet. See the follow-up evidence for real MySQL route/publication proof and the beta aggregate null-state count.

Rollback: unset `EGGHEAD_FREE_MODE` and redeploy. No schema, entitlement, asset-policy or customer-data mutation needs undoing.
