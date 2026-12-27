// The paid-access Rails export, through the real psql as an operator runs it,
// against a synthetic copy of the tables it reads, parsed by the import's own
// parser. It proves which Rails account each legacy subscription is matched to,
// and that no Stripe id is written.
//
// Needs a throwaway local Postgres database ending in `_test` and `psql`:
//
//   ACCESS_EXPORT_TEST_PG_URL='postgresql://postgres@localhost/rails_export_test' \
//     pnpm access:delta:pg-test
//
// It drops and recreates its own schema, `access_export`, there.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  parseRailsAccessExport,
  splitLegacyByAccountGrant,
} from "../apps/web/src/access/rails-access-delta";

const SCHEMA = "access_export";
const EXPORT = fileURLToPath(new URL("sql/rails-access-export.sql", import.meta.url));
const raw = process.env["ACCESS_EXPORT_TEST_PG_URL"];

/** Only a local database ending in `_test`: this test drops a schema. */
function localTestUrl(rawUrl: string) {
  const url = new URL(rawUrl);
  const host = url.searchParams.get("host");
  const local =
    ["127.0.0.1", "localhost", "::1", ""].includes(url.hostname) &&
    (host === null || host.startsWith("/"));
  if (!local || !url.pathname.endsWith("_test"))
    throw new Error("ACCESS_EXPORT_TEST_PG_URL must be a local database ending in _test");
  return url.href;
}
const psql = (url: string, args: string[], input = "") =>
  execFileSync("psql", ["-X", url, "-v", "ON_ERROR_STOP=1", ...args], {
    encoding: "utf8",
    input,
    env: { ...process.env, PGOPTIONS: `-c search_path=${SCHEMA}` },
  });

const SETUP = `
DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
CREATE SCHEMA ${SCHEMA};
CREATE TABLE users (
  id serial PRIMARY KEY, email text, first_name text, last_name text, avatar_url text,
  confirmed_at timestamp, created_at timestamp DEFAULT now(), is_banned boolean,
  sign_in_count integer, authentication_token text, current_sign_in_at timestamp,
  last_sign_in_at timestamp, managed_subscription_id integer
);
CREATE TABLE roles (id serial PRIMARY KEY, name text, resource_type text, resource_id bigint);
CREATE TABLE users_roles (user_id integer, role_id integer);
CREATE TABLE accounts (
  -- Unique in Rails. Not here, so the export's own check for a shared customer runs.
  id bigserial PRIMARY KEY, name text, slug text, guid text, stripe_customer_id text
);
CREATE TABLE account_subscriptions (
  id bigserial PRIMARY KEY, account_id bigint, status text, quantity integer,
  current_period_start integer, current_period_end integer, cancel_at_period_end boolean,
  created_at timestamp DEFAULT now(), stripe_subscription_id text UNIQUE
);
CREATE TABLE account_users (
  id bigserial PRIMARY KEY, account_id bigint, user_id bigint, created_at timestamp DEFAULT now()
);
CREATE TABLE sellable_purchases (
  id serial PRIMARY KEY, user_id integer, sellable_type text, sellable_id integer,
  purchase_state text, bulk boolean, expires_at timestamp, created_at timestamp,
  application_id integer, coupon_id integer
);
CREATE TABLE coupons (id serial PRIMARY KEY, conditions json);
CREATE TABLE gifts (
  id serial PRIMARY KEY, user_id integer, created_at timestamp, claimed_at timestamp,
  duration_months integer
);
CREATE TABLE managed_subscriptions (
  id serial PRIMARY KEY, subscription_id integer, is_active boolean, created_at timestamp
);
CREATE TABLE subscriptions (
  id serial PRIMARY KEY, user_id integer, created_at timestamp DEFAULT now(),
  "currentPeriodEnd" date, cancelled_on date, "willCancelAfterPeriod" boolean DEFAULT false,
  stripe_id text, stripe_subscription_id text
);

INSERT INTO users (id, email) SELECT n, 'member-' || n || '@example.test' FROM generate_series(1, 16) n;
INSERT INTO roles (id, name) VALUES (1, 'pro');
INSERT INTO users_roles SELECT n, 1 FROM generate_series(1, 16) n WHERE n <> 12;
INSERT INTO accounts (id, stripe_customer_id) VALUES
  (71, 'cus_FixtureOne'), (72, 'cus_FixtureTwo'), (73, 'cus_FixtureThree'),
  (74, 'cus_not_in_fixture'), (75, NULL), (76, 'cus_FixtureSix'), (77, ''),
  -- One customer, two accounts, each with a running plan. Member 13 has a seat on the first.
  (78, 'cus_FixtureShared'), (79, 'cus_FixtureShared'),
  -- One account with two running plans. Member 14 has a seat.
  (80, 'cus_FixtureDouble'),
  -- Two spellings of one customer: a unique index lets both in. Member 15 has a seat on the first.
  (82, 'cus_FixturePadded'), (83, 'cus_FixturePadded '),
  (84, ' cus_FixtureSpaced ');
INSERT INTO account_subscriptions (id, account_id, status, quantity, stripe_subscription_id) VALUES
  (91, 71, 'active', 1, 'sub_FixtureOne'),
  (92, 72, 'canceled', 1, 'sub_FixtureTwo'),
  (93, 74, 'active', 1, 'sub_FixtureFour'),
  (94, 76, 'active', 1, 'sub_FixtureSix'),
  (95, 76, 'canceled', 1, 'sub_FixtureSixOld'),
  (96, 78, 'active', 1, 'sub_FixtureShared'),
  (97, 79, 'active', 1, 'sub_FixtureSharedToo'),
  (98, 80, 'active', 1, 'sub_FixtureDouble'),
  (99, 80, 'active', 1, 'sub_FixtureDoubleToo'),
  (100, 82, 'active', 1, 'sub_FixturePadded'),
  (101, 83, 'canceled', 1, 'sub_FixturePaddedOld'),
  (102, 84, 'active', 1, ' sub_FixtureSpaced ');
UPDATE account_subscriptions
SET current_period_start = EXTRACT(EPOCH FROM now() - interval '5 days')::integer,
    current_period_end = EXTRACT(EPOCH FROM now() + interval '25 days')::integer
WHERE id >= 96;
INSERT INTO account_users (id, account_id, user_id) VALUES
  (81, 78, 13), (82, 80, 14), (83, 82, 15), (84, 84, 16);
INSERT INTO roles (id, name, resource_type, resource_id) VALUES
  (2, 'account_member', 'Account', 78), (3, 'account_member', 'Account', 80),
  (4, 'account_member', 'Account', 82), (5, 'account_member', 'Account', 84);
INSERT INTO users_roles VALUES (13, 2), (14, 3), (15, 4), (16, 5);
INSERT INTO subscriptions (id, user_id, "currentPeriodEnd", stripe_id, stripe_subscription_id) VALUES
  (1, 1, '2026-12-31', 'cus_FixtureOne', NULL),
  (2, 2, '2026-12-31', 'cus_FixtureTwo', ''),
  (3, 3, '2026-12-31', 'cus_FixtureThree', NULL),
  -- Stand-ins and empty values are not customers, even when both sides hold one.
  (4, 4, '2026-12-31', 'cus_not_in_fixture', NULL),
  (5, 5, '2026-12-31', NULL, NULL),
  (6, 6, '2026-12-31', '', NULL),
  (7, 7, '2026-12-31', 'cus_fixtureone', NULL),
  -- A stored subscription id: the running plan's, the ended one's, another account's.
  (8, 8, '2026-12-31', 'cus_FixtureSix', 'sub_FixtureSix'),
  (9, 9, '2026-12-31', 'cus_FixtureSix', 'sub_FixtureSixOld'),
  (10, 10, '2026-12-31', 'cus_FixtureSix', 'sub_FixtureOne'),
  (13, 13, '2026-12-31', 'cus_FixtureShared', NULL),
  (14, 14, '2026-12-31', 'cus_FixtureDouble', NULL),
  (15, 15, '2026-12-31', 'cus_FixturePadded', 'sub_FixturePaddedOld'),
  (16, 16, '2026-12-31', 'cus_FixtureSpaced ', 'sub_FixtureSpaced');
-- Cancelled in Rails, and one for somebody without pro: neither is exported.
INSERT INTO subscriptions (id, user_id, cancelled_on, stripe_id) VALUES
  (11, 11, '2026-01-01', 'cus_FixtureOne');
INSERT INTO subscriptions (id, user_id, stripe_id) VALUES (12, 12, 'cus_FixtureOne');
INSERT INTO gifts (id, user_id, claimed_at) VALUES (1, 11, now());
-- Managed teams, one member each: paid, late, cancelled and late, cancelled without a
-- date, no date, no subscription, and one that is switched off.
INSERT INTO subscriptions (id, "currentPeriodEnd", cancelled_on) VALUES
  (201, current_date, NULL), (202, current_date - 40, NULL),
  (203, current_date - 40, current_date - 45), (204, NULL, current_date - 45),
  (205, NULL, NULL), (207, current_date, NULL);
INSERT INTO managed_subscriptions (id, subscription_id, is_active)
  SELECT n, CASE WHEN n <> 306 THEN n - 100 END, n <> 307 FROM generate_series(301, 307) n;
INSERT INTO users (id, email, managed_subscription_id)
  SELECT n + 100, 'member-' || (n + 100) || '@example.test', n FROM generate_series(301, 307) n;
INSERT INTO users_roles SELECT n, 1 FROM generate_series(401, 407) n;
`;

const match = (
  customer: boolean,
  accounts: readonly string[],
  onRecord: boolean,
  storedId = false,
  plan: string | null = null,
) => ({
  stripeCustomerIdPresent: customer,
  railsAccountIds: accounts,
  accountSubscriptionOnRecord: onRecord,
  stripeSubscriptionIdPresent: storedId,
  railsAccountSubscriptionId: plan,
});

const covered = (from: ReturnType<typeof splitLegacyByAccountGrant>) =>
  from.covered.map(({ entry }) => [entry.railsUserId, entry.railsAccountSubscriptionId]);

await test(
  "the export (real psql) matches each old subscription to its Stripe customer's account, and writes no Stripe id",
  { skip: raw === undefined ? "ACCESS_EXPORT_TEST_PG_URL is not set" : false },
  () => {
    const url = localTestUrl(raw ?? "");
    psql(url, ["-q"], SETUP);
    const text = psql(url, ["-q", "-A", "-t", "-f", EXPORT]);
    assert.doesNotMatch(text, /cus_|sub_/);
    const parsed = parseRailsAccessExport(text);
    assert.deepEqual(
      new Map(
        parsed.backingGrants
          .filter((grant) => grant.source === "legacy_subscription")
          .map((grant) => [grant.railsSourceId, grant.accountMatch]),
      ),
      new Map([
        ["1", match(true, ["71"], true)],
        ["2", match(true, ["72"], true)],
        ["3", match(true, ["73"], false)],
        ["4", match(false, [], false)],
        ["5", match(false, [], false)],
        ["6", match(false, [], false)],
        ["7", match(true, [], false)],
        ["8", match(true, ["76"], true, true, "94")],
        ["9", match(true, ["76"], true, true, "95")],
        ["10", match(true, ["76"], true, true)],
        ["13", match(true, ["78", "79"], true)],
        ["14", match(true, ["80"], true)],
        ["15", match(true, ["82", "83"], true, true, "101")],
        ["16", match(true, ["84"], true, true, "102")],
      ]),
    );
    assert.deepEqual(
      parsed.backingGrants
        .filter((grant) => grant.source === "gift")
        .map((grant) => [grant.railsUserId, grant.accountMatch]),
      [["11", null]],
    );
    assert.equal(parsed.manifest.backedWithoutPro?.legacy_subscription, 1);
    // A team that cancelled says so even when its date is long past or missing.
    assert.deepEqual(
      new Map(
        parsed.backingGrants
          .filter((grant) => grant.source === "managed_subscription")
          .map((grant) => [grant.railsUserId, grant.heldReason]),
      ),
      new Map([
        ["401", null],
        ["402", "period_end_stale"],
        ["403", "cancelled"],
        ["404", "cancelled"],
        ["405", "no_period_end"],
        ["406", "no_subscription"],
      ]),
    );

    // The second running plan is under another account of the same customer, so
    // counting only this account's plans would cover the old grant. It stays,
    // and the person is listed.
    const split = splitLegacyByAccountGrant(parsed, Date.parse(parsed.manifest.exportedAt), {
      rowState: () => "live",
      handedOver: [],
    });
    // Only the plain case is covered: spaces around either id don't hide the match.
    assert.deepEqual(covered(split), [["16", "102"]]);
    const listed = new Map(
      split.review.map((entry) => [entry.railsSourceId, [entry.reason, entry.row]] as const),
    );
    assert.deepEqual(listed.get("13"), ["shared_customer", "kept"]);
    assert.deepEqual(listed.get("14"), ["several_running_plans", "kept"]);
    // The plan this record names has ended, on the other spelling of the customer.
    assert.deepEqual(listed.get("15"), ["account_plan_ended", "kept"]);
    // With the other account or plan gone, the same people are covered: only those kept them.
    psql(
      url,
      ["-q"],
      "DELETE FROM accounts WHERE id IN (79, 83); DELETE FROM account_subscriptions WHERE id = 99; " +
        "UPDATE subscriptions SET stripe_subscription_id = NULL WHERE id = 15;",
    );
    const alone = parseRailsAccessExport(psql(url, ["-q", "-A", "-t", "-f", EXPORT]));
    assert.deepEqual(
      covered(
        splitLegacyByAccountGrant(alone, Date.parse(alone.manifest.exportedAt), {
          rowState: () => "live",
          handedOver: [],
        }),
      ),
      [
        ["13", "96"],
        ["14", "98"],
        ["15", "100"],
        ["16", "102"],
      ],
    );
  },
);
