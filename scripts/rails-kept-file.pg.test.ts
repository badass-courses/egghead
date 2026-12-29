// The kept file's Rails export, through the real psql as an operator runs it, against a
// synthetic copy of the tables it reads, parsed by the command's own reader. Its
// session is read only.
//
// Needs a throwaway local Postgres database ending in `_test` and `psql`:
//
//   KEPT_FILE_TEST_PG_URL='postgresql://postgres@localhost/rails_export_test' \
//     pnpm erasure:kept-file:pg-test
//
// It drops and recreates its own schema, `kept_file_export`, there.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { readKeptExport } from "./erasure-cb-kept-file-model";

const SCHEMA = "kept_file_export";
const EXPORT = fileURLToPath(new URL("sql/rails-kept-file.sql", import.meta.url));
const raw = process.env["KEPT_FILE_TEST_PG_URL"];
const key = "synthetic-kept-file-key";

/** Only a local database ending in `_test`: this test drops a schema. */
function localTestUrl(rawUrl: string) {
  const url = new URL(rawUrl);
  const host = url.searchParams.get("host");
  const local =
    ["127.0.0.1", "localhost", "::1", ""].includes(url.hostname) &&
    (host === null || host.startsWith("/"));
  if (!local || !url.pathname.endsWith("_test"))
    throw new Error("KEPT_FILE_TEST_PG_URL must be a local database ending in _test");
  return url.href;
}
const psql = (url: string, args: string[], input = "", path = SCHEMA) =>
  execFileSync("psql", ["-X", url, "-v", "ON_ERROR_STOP=1", ...args], {
    input,
    env: {
      ...process.env,
      // Another time zone than Rails', to show that the times don't move.
      PGOPTIONS: `-c search_path=${path} -c TimeZone=America/New_York`,
      // And another encoding, as a terminal can set it.
      ...(input ? {} : { PGCLIENTENCODING: "LATIN1" }),
    },
  });

const plan = (
  createdAt: string | null,
  stripeId: string | null,
  running: boolean,
  paidUntil: string | null,
) => ({ createdAt, stripeId, running, paidUntil });

const SETUP = `
DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
CREATE SCHEMA ${SCHEMA};
CREATE TABLE users (
  id serial PRIMARY KEY, email text, created_at timestamp,
  current_sign_in_at timestamp, last_sign_in_at timestamp
);
CREATE TABLE contacts (id serial PRIMARY KEY, user_id integer, email text);
CREATE TABLE roles (id serial PRIMARY KEY, name text, resource_type text, resource_id integer);
CREATE TABLE users_roles (user_id integer, role_id integer);
CREATE TABLE accounts (id bigserial PRIMARY KEY, stripe_customer_id text);
CREATE TABLE account_users (id bigserial PRIMARY KEY, account_id bigint, user_id bigint);
CREATE TABLE account_subscriptions (
  id bigserial PRIMARY KEY, account_id bigint, status text, current_period_end integer,
  created_at timestamp, stripe_subscription_id text
);
CREATE TABLE subscriptions (
  id serial PRIMARY KEY, user_id integer, created_at timestamp, "currentPeriodEnd" date,
  expires_on timestamp, cancelled_on date, state text, stripe_id text, stripe_subscription_id text
);
CREATE TABLE sellable_purchases (
  id serial PRIMARY KEY, user_id integer, created_at timestamp, purchase_state text, stripe_id text
);
CREATE TABLE gifts (id serial PRIMARY KEY, user_id integer, created_at timestamp);

INSERT INTO users VALUES
  (101, 'Owner@Example.invalid', '2015-01-01 10:00', '2025-02-01 10:00:00.5', '2025-01-01'),
  (102, 'plain@example.invalid', NULL, NULL, NULL),
  (103, 'seat@example.invalid', '2016-01-01', NULL, '2024-01-01'),
  (104, 'user_104_0a1b2c3d@example.com', '2016-01-01', NULL, NULL),
  (105, '', '2016-01-01', NULL, NULL),
  (106, NULL, '2016-01-01', NULL, NULL),
  -- Looks like a deleted one's, and isn't.
  (107, 'user_107_0a1b2c3d@example.org', '2016-01-01', NULL, NULL);
INSERT INTO contacts (user_id, email) VALUES
  (101, 'owner@example.invalid'), (101, 'second@example.invalid'),
  (101, 'second@example.invalid'), (101, NULL), (NULL, 'stray@example.invalid'),
  (103, 'jürgen@example.invalid'),
  (104, 'user_104_contact_9_0a1b2c3d@example.com');
INSERT INTO accounts VALUES (71, 'cus_Account'), (72, 'cus_Other'), (73, NULL);
INSERT INTO roles VALUES
  (1, 'account_owner', 'Account', 71), (2, 'account_owner', 'Account', 73),
  (3, 'pro', NULL, NULL), (4, 'account_owner', 'Team', 72);
-- The same role twice, and one that is no account's.
INSERT INTO users_roles VALUES (101, 1), (101, 1), (101, 2), (101, 3), (101, 4), (103, 3);
INSERT INTO account_users (account_id, user_id) VALUES (71, 101), (71, 103);
INSERT INTO account_subscriptions VALUES
  (1, 71, 'active', 1788220800, '2020-01-01', 'sub_Account'),
  (2, 71, 'canceled', NULL, '2019-01-01', 'sub_Ended'),
  (3, 73, NULL, NULL, NULL, NULL),
  (4, 72, 'active', NULL, '2020-01-01', 'sub_NotTheirs'),
  (5, 73, 'cancelled', 1798761599, '2019-02-01', 'none');
INSERT INTO subscriptions VALUES
  (1, 101, '2016-01-01', '2026-03-01', '2026-02-01', NULL, NULL, 'cus_Legacy', 'sub_Legacy'),
  (2, 101, '2016-02-01', NULL, '2026-04-01 12:00', NULL, 'canceled', 'not a customer', 'odd'),
  (3, 101, '2016-03-01', NULL, NULL, '2017-01-01', NULL, NULL, ''),
  (4, 104, '2016-03-01', NULL, NULL, NULL, NULL, NULL, NULL),
  -- Copies of the account's plan at Stripe, by either date. Then one with a subscription
  -- of its own, one that runs a day longer, a copy of a plan that isn't at Stripe, and one
  -- of somebody who only has a seat there.
  (5, 101, '2017-01-01', '2026-09-01', NULL, NULL, NULL, NULL, 'stand-in'),
  (6, 101, '2017-02-01', '2026-01-01', '2026-09-01 00:00', NULL, NULL, NULL, NULL),
  (7, 101, '2017-03-01', '2026-09-01', NULL, NULL, NULL, NULL, 'sub_Own'),
  (8, 101, '2017-04-01', '2026-09-02', NULL, NULL, NULL, NULL, NULL),
  (9, 101, '2017-05-01', '2026-12-31', NULL, NULL, NULL, NULL, NULL),
  (10, 103, '2017-06-01', '2026-09-01', NULL, NULL, NULL, NULL, NULL);
INSERT INTO sellable_purchases VALUES
  (1, 101, '2018-01-01', 'paid', 'ch_One'), (2, 101, '2018-02-01', 'refunded', 'tok_odd'),
  (3, 101, NULL, NULL, 'py_Two'), (4, NULL, '2018-01-01', 'paid', NULL),
  (5, 104, '2018-01-01', 'paid', NULL);
INSERT INTO gifts VALUES (1, 102, '2019-01-01');
`;

await test(
  "the export (real psql): each account's plans, purchases and customers, and counts that add up",
  { skip: raw === undefined ? "KEPT_FILE_TEST_PG_URL is not set" : false },
  async () => {
    const url = localTestUrl(raw ?? "");
    psql(url, ["-q"], SETUP);
    const before = Date.now();
    const read = () => psql(url, ["-f", EXPORT]);
    const text = read();
    assert.doesNotMatch(text.toString(), /user_104|sub_NotTheirs|cus_Other|stray@/);
    const { takenAt, people, deleted, counts } = await readKeptExport(text, key);
    assert.deepEqual(deleted, ["104"]);
    // UTC, whatever zone the server and this session use.
    assert.ok(Math.abs(Date.parse(takenAt) - before) < 60_000, takenAt);
    assert.deepEqual(counts, {
      kind: "counts",
      people: 4,
      scrambled: 1,
      withoutAddress: 2,
      users: 7,
      plans: 13,
      purchases: 4,
    });
    const hash = (email: string) => suppressionHmac(email, key);
    const plain = { contacts: [], customerIds: [], plans: [], purchases: [] };
    assert.deepEqual(people, [
      {
        id: "101",
        login: await hash("owner@example.invalid"),
        contacts: [await hash("second@example.invalid")],
        createdAt: "2015-01-01T10:00:00.000Z",
        lastSignInAt: "2025-02-01T10:00:00.500Z",
        customerIds: ["cus_Account", "cus_Legacy"],
        plans: [
          // Paid until the end of the later of the two dates.
          plan("2016-01-01T00:00:00.000Z", "sub_Legacy", true, "2026-03-02T00:00:00.000Z"),
          plan("2016-02-01T00:00:00.000Z", null, false, "2026-04-01T12:00:00.000Z"),
          plan("2016-03-01T00:00:00.000Z", null, false, null),
          plan("2017-01-01T00:00:00.000Z", null, false, "2026-09-02T00:00:00.000Z"),
          plan("2017-02-01T00:00:00.000Z", null, false, "2026-09-01T00:00:00.000Z"),
          plan("2017-03-01T00:00:00.000Z", "sub_Own", true, "2026-09-02T00:00:00.000Z"),
          plan("2017-04-01T00:00:00.000Z", null, true, "2026-09-03T00:00:00.000Z"),
          plan("2017-05-01T00:00:00.000Z", null, true, "2027-01-01T00:00:00.000Z"),
          plan("2020-01-01T00:00:00.000Z", "sub_Account", true, "2026-09-01T00:00:00.000Z"),
          plan("2019-01-01T00:00:00.000Z", "sub_Ended", false, null),
          plan(null, null, true, null),
          plan("2019-02-01T00:00:00.000Z", null, false, "2026-12-31T23:59:59.000Z"),
        ],
        purchases: [
          {
            createdAt: "2018-01-01T00:00:00.000Z",
            unrefunded: true,
            own: true,
            chargeId: "ch_One",
          },
          { createdAt: "2018-02-01T00:00:00.000Z", unrefunded: false, own: true, chargeId: null },
          { createdAt: null, unrefunded: true, own: true, chargeId: "py_Two" },
        ],
      },
      {
        ...plain,
        id: "102",
        login: await hash("plain@example.invalid"),
        createdAt: null,
        lastSignInAt: null,
        purchases: [
          { createdAt: "2019-01-01T00:00:00.000Z", unrefunded: true, own: false, chargeId: null },
        ],
      },
      {
        // A seat in somebody else's account is no plan of theirs.
        ...plain,
        id: "103",
        login: await hash("seat@example.invalid"),
        contacts: [await hash("jürgen@example.invalid")],
        plans: [plan("2017-06-01T00:00:00.000Z", null, true, "2026-09-02T00:00:00.000Z")],
        createdAt: "2016-01-01T00:00:00.000Z",
        lastSignInAt: "2024-01-01T00:00:00.000Z",
      },
      {
        ...plain,
        id: "107",
        login: await hash("user_107_0a1b2c3d@example.org"),
        createdAt: "2016-01-01T00:00:00.000Z",
        lastSignInAt: null,
      },
    ]);
    // Some versions of the table have a customer of its own.
    psql(
      url,
      ["-q"],
      "ALTER TABLE users ADD stripe_customer_id text; UPDATE users SET stripe_customer_id = 'cus_User' WHERE id = 103;",
    );
    // On a copy that follows the primary: nothing at all comes out.
    psql(
      url,
      ["-q"],
      `CREATE FUNCTION ${SCHEMA}.pg_is_in_recovery() RETURNS boolean LANGUAGE sql AS 'SELECT true'`,
    );
    assert.throws(
      () => psql(url, ["-f", EXPORT], "", `${SCHEMA},pg_catalog`),
      (error: Error & { stdout?: Buffer; stderr?: Buffer }) => {
        assert.equal(error.stdout?.toString(), "");
        assert.match(error.stderr?.toString() ?? "", /Run the export on the primary/);
        return true;
      },
    );
    const again = await readKeptExport(read(), key);
    assert.deepEqual(again.people[2]?.customerIds, ["cus_User"]);
    // Rails is read only for it: a read that would write something fails.
    psql(
      url,
      ["-q"],
      `CREATE TABLE written (id integer);
       ALTER TABLE gifts RENAME TO given;
       CREATE FUNCTION writing() RETURNS boolean LANGUAGE sql VOLATILE AS
         'INSERT INTO written VALUES (1) RETURNING true';
       CREATE VIEW gifts AS SELECT id, user_id, created_at FROM given WHERE writing();`,
    );
    assert.throws(read, /read-only transaction/);
  },
);
