# Standalone Egghead CourseBuilder App

This is the standalone Egghead CourseBuilder integration app for the Rails-exit migration.

Canonical repo:

```txt
/Users/joel/Code/badass-courses/egghead
```

During migration work it is mirrored into:

```txt
/Users/joel/Code/skillrecordings/migrate-egghead/egghead
```

Runtime boundaries:

- published `@coursebuilder/*` packages only
- no `workspace:*` CourseBuilder runtime reach-through
- local web development writes to local Docker MySQL
- beta web runtime reads an explicitly approved PlanetScale database but blocks commerce writes
- production web database configuration requires PlanetScale; the subscription lifecycle capability remains local Docker and Stripe test mode only
- builder production runtime and production imports remain blocked

Run:

```bash
pnpm install
pnpm phase0:imports
pnpm --filter @egghead/web dev
```

## Stripe subscriptions

The subscription flow uses hosted Stripe Checkout. The app verifies delivery, confirms the
signed-in buyer and grants lesson access through Inngest. A purchase of two or more seats starts
a team with the buyer assigned. The owner manages the remaining seats on `/team`.

For a hosted test, use the local database with the existing
[`egghead_ErasureSuppression` table](scripts/sql/erasure-suppression.sql) and a local-only
suppression key. Set the following in `apps/web/.env.local` for the named test catalogue.

```bash
EGGHEAD_RUNTIME=local
EGGHEAD_LOCAL_MEMBERSHIP=true
EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY=<local-test-value>
STRIPE_SECRET_TOKEN=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
INNGEST_EVENT_KEY=
INNGEST_SIGNING_KEY=
EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED=1
```

New sales default to closed. The flag opens checkout only with the webhook and suppression
keys, a local Docker database and a Stripe test key. The local preview uses the existing
`local-multiple-price-membership` merchant mapping in development. Outside that preview, the
reviewed Egghead catalogue applies. Beta and production still block membership writes.
Unset the checkout flag to pause new sales while preserving delivery for paid sessions
and renewals. See the [checkout runbook](apps/web/src/subscriptions/CHECKOUT.md) for
the offline rehearsal, Support lookup and remaining activation checks.

The pricing page discovers active CourseBuilder products whose type is `membership`. Each offered
recurring price must be connected through active `MerchantProduct` and `MerchantPrice` rows. The
price owns its billing interval and currency; the database owns offer visibility, label, order,
and default selection. Legacy single-price memberships remain readable.

Run the app and the Inngest dev server in separate terminals:

```bash
pnpm --filter @egghead/web dev
pnpm dlx inngest-cli@latest dev --no-discovery -u http://localhost:3008/api/inngest
```

Forward Stripe test-mode webhooks to the CourseBuilder endpoint:

```bash
stripe listen --events checkout.session.completed,customer.subscription.created,invoice.paid,invoice.payment_succeeded,customer.subscription.updated,customer.subscription.deleted,customer.deleted,invoice.payment_failed,charge.refunded,charge.dispute.created,charge.dispute.updated,charge.dispute.closed,charge.dispute.funds_withdrawn,charge.dispute.funds_reinstated \
  --forward-to http://localhost:3008/api/coursebuilder/webhook/stripe
```

Copy the `whsec_...` value printed by Stripe CLI into `STRIPE_WEBHOOK_SECRET`, restart the
web app, sign in, and open `/pricing`. Use the **Seats** input to select two or more seats, then
click **Subscribe for {quantity} seats** to send that quantity to Stripe Checkout. The checkout
success page waits for the durable webhook handler to create the
subscription with the buyer already assigned, then links to `/team` for member administration.

Ownership follows the Stripe customer's marker (`docs/adr/0001-subscription-ownership-handover.md`).
Checkout creates new Stripe customers as CourseBuilder-born (`cb@0`), so their events route to
this app. It refuses a reused customer that CourseBuilder does not own now and after every
scheduled flip, including any customer created before checkout stamped the marker, and the
pricing page says billing is managed elsewhere. To test locally with such an older test-mode
customer, use a fresh account or a new Stripe test customer.

Subscriptions keep a validated billing snapshot and a separate seat roster in
`Subscription.fields.membershipState`. Access entitlements are a derived projection,
updated atomically under the subscription row lock. Renewals and final cancellations
use the same reconciliation operation. Payment suspension retains the roster; recovery
restores only members who are still assigned. A team remains a team when its capacity
changes, including a reduction to one seat.

Before reducing seats, the owner selects the retained members and target capacity on
`/team`, then changes billing through `/profile`. The selection takes effect only when
Stripe reports that capacity. An unplanned reduction below the assigned roster pauses
team access until the owner selects retained members. Increasing capacity never restores
members removed by a prior reduction.

The app handles verified final cancellation events because the installed CourseBuilder package
only logs them. Created subscriptions and paid invoices also prompt current-state reconciliation.
With membership writes enabled, subscription events must match the Egghead catalogue and site
metadata before forwarding. Workshop purchases keep their own delivery path.
`pnpm subscription:behaviors` runs lifecycle histories, signed-webhook checks,
blocked-checkout checks, and the Drizzle transaction/batching receipt tests offline.

Then from `migrate-egghead`:

```bash
bun tools/me.ts egghead standalone check --url http://localhost:3008 --json | jq .
```

## Typesense search index

The configured collection selects the read contract explicitly: `TYPESENSE_COLLECTION_NAME`
takes precedence over `NEXT_PUBLIC_TYPESENSE_COLLECTION_NAME`, with
`egghead_content_migration_v1` as the default. There is no schema guessing or field-name retry.

- **`content_production` uses the existing legacy index without rewriting it.** Queries search
  `title`, `description`, `summary`, and `instructor_name`; exact instructor filters use indexed
  `instructor_name` values. App course filters select `type=playlist`, and playlist hits render as
  courses. IDs are preserved, recognized legacy paths such as `/playlists/<slug>` become app
  paths, and already-modern root/nested paths are retained. Results and instructor facets share
  the app-supported content-type scope. Publication eligibility relies on publisher-controlled
  index inclusion, not timestamp filtering: some published courses have zero publication
  timestamps. Legacy read errors propagate rather than silently switching to SQL
  or returning an unrelated catalog. No legacy reindex is required.
- **All other collection names use the canonical migration contract.** Search documents include
  `body`, every content contributor in `instructorNames`, and a normalized `instructorKeys`
  facet. Text queries search instructor display names, while instructor filters use normalized
  keys. SQL remains a search availability fallback when Typesense is not configured or a
  canonical Typesense read errors; it is not a fallback for configured legacy read errors.

Both default and typed dropdown suggestions use `GET /api/instructors`, which returns
`{ "instructors": [{ "name": "John Lindquist", "resourceCount": 33 }] }` (illustrative count).
With configured `content_production`, discovery reads instructor facets from that same index;
canonical and no-Typesense configurations retain SQL instructor discovery. Names are normalized,
encoding variants are merged, and name searches fold accents. The operation returns up to six
default suggestions, or up to eight matching suggestions for `?q=<name>`. Unknown names return
an empty list. Lookup failures propagate as errors, not successful empty results; the dropdown
shows "Unable to load instructors." rather than retaining stale suggestions.

### Stage a canonical search rebuild

Use this only with authorization for the chosen database and cluster. The command builds a
new physical collection. It never replaces a collection, moves an alias or changes app settings.
Bare writes, limited builds, `--create-only` and `--recreate` are disabled.

1. Record the deployed web and Builder settings and previous collection names. Freeze publishing,
   edits, deletes, imports and scheduled writers across all instances. Drain outstanding jobs and
   reconcile incomplete saves. Keep the freeze through cutover. `BUILDER_INDEX_PAUSED` alone
   cannot prevent database changes. The CLI flag acknowledges a freeze, it doesn't acquire one.
   If you cannot hold it, stop.
2. Verify the web database source and run `pnpm search:typesense-index --dry-run`. Compare the
   full document total, type counts, credited documents and unique instructor keys with a trusted
   inventory. Investigate missing resources or credits before continuing. A digest pins the input,
   it cannot establish that the input is complete. Canonical suggestions use SQL contributions,
   so an incomplete migration can lose teachers that the legacy catalog still knows.
3. Set the web Typesense host, port and protocol, actual reader key
   (`NEXT_PUBLIC_TYPESENSE_API_KEY`) and a separate `TYPESENSE_WRITE_API_KEY` with create,
   retrieve and import access for new `egghead_content_<uuid>` collections. Use the reviewed digest.

   ```bash
   EGGHEAD_TYPESENSE_INDEX_APPROVED=true pnpm search:typesense-index --stage="$DIGEST" --publishing-paused
   ```

   Require exit zero and a target name. The command checks Builder schema compatibility,
   every create result, stored and reader counts, a normalized instructor filter and facet,
   then rereads the source. On failure or an interrupted freeze, leave readers unchanged,
   quarantine any partial target and restart from step 1. Never resume an import into it.

4. Before any cutover, test web against the target in isolation. Compare published IDs and
   instructor coverage against the previous catalog (map legacy IDs by resource), account for
   every removal and check default and typed instructor suggestions, filtered lessons and courses.
   Check direct reader queries too, since canonical SQL fallback can mask errors. Stop on unexplained
   differences. Builder's staged projection can use different teacher names from SQL. Verify the
   publishing paths in use can maintain those credits and all required content types.
5. For a separately approved switch, keep Builder's `TYPESENSE_COLLECTION_NAME` on the legacy
   collection. Require `BUILDER_CB_INDEX=true` and deploy `BUILDER_TYPESENSE_STAGED_COLLECTION`
   with the exact physical target to all writers. Verify permissions and deployment before
   switching web's `TYPESENSE_COLLECTION_NAME`. Rerun the dry run and require the same digest.
   Smoke test web and retain the legacy collection before releasing the freeze. Monitor
   `builder_index_refresh_failed` and `SavedIncomplete`, retry affected saves by ID and verify both copies.

**Rollback** Freeze again and drain writes. Verify the legacy index received all intervening
changes, repairing missed saves before routing web back to `content_production`. Verify instructor
discovery and course results, then restore Builder's prior settings and resume publishing.
A previous canonical stage stops receiving saves when replaced. Reconcile it before reuse.
Keep failed and old targets isolated until separately approved cleanup.
