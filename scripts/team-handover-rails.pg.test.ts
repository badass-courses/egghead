// Team seats S5 runner, chunk 3 r1 item 17: the Rails facts query through the
// real psql child, against a synthetic copy of the three Rails tables it reads,
// parsed by the runner's own parser. It proves psql prints one JSON row per line
// (`-q` drops the BEGIN and COMMIT tags), the counts follow the scoped roles,
// and the read-only session refuses a write.
//
// Needs a throwaway local Postgres database ending in `_test` and `psql`:
//
//   HANDOVER_RAILS_TEST_PG_URL='postgresql://postgres@localhost/rails_export_test' \
//     pnpm subscription:rails-pg-test
//
// It drops and recreates its own schema, `handover_rails`, there.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRailsFacts, railsFactsSql, railsPsql } from "./team-handover-rails";

const SCHEMA = "handover_rails";
const raw = process.env["HANDOVER_RAILS_TEST_PG_URL"];

/** Only a local database ending in `_test`: this test drops a schema. */
function localTestUrl(rawUrl: string) {
  const url = new URL(rawUrl);
  const database = decodeURIComponent(url.pathname.slice(1));
  const socket = url.searchParams.get("host");
  const local =
    ["127.0.0.1", "localhost", "::1", ""].includes(url.hostname) &&
    (socket === null || socket.startsWith("/"));
  if (!local || !database.endsWith("_test"))
    throw new Error(
      `HANDOVER_RAILS_TEST_PG_URL must be a local database ending in _test, got host=${url.hostname} database=${database}`,
    );
  return url;
}

/** libpq's fields for the test database; the runner's own TLS is for Rails. */
function connection(url: URL, options: string): Record<string, string> {
  return {
    PGHOST: url.searchParams.get("host") ?? url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: "disable",
    PGCONNECT_TIMEOUT: "10",
    PGOPTIONS: options,
  };
}

// Account 1: a live team of three members, one of them its owner; a second
// owner who isn't a member; a member role on another account and an
// `account_member` role scoped to something else. Account 2: an ended team.
const SETUP = `
DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
CREATE SCHEMA ${SCHEMA};
SET search_path = ${SCHEMA};
CREATE TABLE account_subscriptions (
  id bigint PRIMARY KEY,
  account_id bigint NOT NULL,
  stripe_subscription_id text,
  status text
);
CREATE TABLE roles (id bigint PRIMARY KEY, name text, resource_type text, resource_id bigint);
CREATE TABLE users_roles (user_id bigint, role_id bigint);
INSERT INTO account_subscriptions VALUES
  (101, 1, 'sub_team', 'active'),
  (102, 2, 'sub_old', 'canceled'),
  (103, 3, 'sub_other', 'active');
INSERT INTO roles VALUES
  (11, 'account_member', 'Account', 1),
  (12, 'account_owner', 'Account', 1),
  (21, 'account_member', 'Account', 3),
  (31, 'account_member', 'Course', 1);
INSERT INTO users_roles VALUES
  (1, 11), (2, 11), (3, 11), (1, 11),
  (1, 12), (4, 12),
  (5, 21),
  (6, 31);
`;

await test(
  "rails (real psql): one JSON row per line, scoped counts, and a read-only session (chunk 3 r1 item 17)",
  { skip: raw === undefined ? "HANDOVER_RAILS_TEST_PG_URL is not set" : false },
  async () => {
    const url = localTestUrl(raw ?? "");
    await railsPsql(SETUP, connection(url, ""));
    // The production session options, plus the test schema.
    const readOnly = connection(
      url,
      `-c default_transaction_read_only=on -c search_path=${SCHEMA}`,
    );
    const ids = ["sub_team", "sub_old"];
    const output = await railsPsql(railsFactsSql(ids), readOnly);
    const lines = output.split("\n").filter((line) => line.trim().length > 0);
    assert.equal(lines.length, 2, output);
    for (const line of lines) assert.ok(line.startsWith("{"), `not a row: ${line}`);
    assert.deepEqual(
      parseRailsFacts(output, ids),
      new Map([
        [
          "sub_team",
          {
            sourceId: "101",
            stripeSubscriptionId: "sub_team",
            railsEnabled: true,
            holders: 3,
            holderIds: ["1", "2", "3"],
            ownerHolders: 1,
          },
        ],
        [
          "sub_old",
          {
            sourceId: "102",
            stripeSubscriptionId: "sub_old",
            railsEnabled: false,
            holders: 0,
            holderIds: [],
            ownerHolders: 0,
          },
        ],
      ]),
    );
    await assert.rejects(
      railsPsql("INSERT INTO users_roles VALUES (7, 11);", readOnly),
      "the session the runner opens can't write",
    );
    await railsPsql(`DROP SCHEMA ${SCHEMA} CASCADE;`, connection(url, ""));
  },
);
