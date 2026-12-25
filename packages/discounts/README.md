# Discounted individual Pro rehearsal

Run from the repository root. These commands leave sales settings unchanged.

```sh
pnpm discounts:test
pnpm --filter @egghead/web exec vitest run test/content/discounted-pro-switchon.test.ts test/content/individual-pricing.test.tsx
pnpm exec tsx scripts/discounted-pro-catalog-check.ts < packages/discounts/test/catalog.fixture.json
```

The example checks a $9.99 discount on the first monthly invoice. Expect
`firstCents: 1501` and `renewalCents: 2500`. Those are contract prices before
customer credits. Repeating discounts apply to renewals strictly before the
discount ends, so four months covers the next quarterly payment and expires
before the next annual payment.

## Real Stripe checkout on your machine

Needs the local MySQL container on port 3307, the Stripe CLI, and a current
Stripe **test** key as `STRIPE_SECRET_TOKEN` in `apps/web/.env`.

```sh
pnpm discounts:dev                  # web :3018, Inngest :8298 and Stripe webhooks
pnpm discounts:dev --buyer SAVE20   # in another terminal: sign-in link for a new buyer
```

The first command creates the test product, prices and coupons in that Stripe
account and its own `egghead_discounts_test` database, then prints a pricing link
for each offer. Pay with `4242 4242 4242 4242`. Use `--country IN` to change the
PPP country and `--sale` to apply an automatic 30% sale. This covers signed-in
buyers. Guest signup and Builder's payment route only run in production.

## Comparing test catalogs

Provide JSON on stdin with separate `web` and `builder` objects. For each use
that service's `EGGHEAD_PRO_PRODUCT` as `product` and its parsed
`EGGHEAD_PRO_DISCOUNTS` array as `discounts`. Keep actual references out of
files, logs and commits. The default mode requires synthetic `coupons` and
does no network I/O even when a key is present.

For a read-only Stripe test run, omit `coupons`, supply `STRIPE_TEST_KEY`
through the environment and pipe the two catalogs to
`pnpm exec tsx scripts/discounted-pro-catalog-check.ts --stripe-test`.
Use a restricted test key with coupon read access. The tool only requests
coupons with expanded product restrictions. It rejects live keys and objects.
A failed check exits 1. Row numbers refer to the web array starting at 1.

## Disposable MySQL

Set `SUBSCRIPTION_MYSQL_URL` to a fresh MySQL 8.0.37 database at
`127.0.0.1` with a name ending in `_test`. The suite installs the local
schema and leaves synthetic rows in that database. Discard it afterward.

```sh
TSX_TSCONFIG_PATH=apps/web/tsconfig.json node --import tsx --test scripts/discounted-pro-switchon.mysql.test.ts
```

This exercises checkout, signed webhook delivery, the worker, seat and
course-linked lesson entitlement reads. Stripe responses and Inngest sends
are simulated. The [activation checklist](../../apps/web/src/subscriptions/CHECKOUT.md#discounted-individual-checkout)
still requires a hosted test-mode rehearsal and verification of the deployed
reader permissions, monitoring and routing.
