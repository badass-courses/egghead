// Who may lead to a question to Stripe right after a plan's date, on real MySQL 8 with the live
// schema. The access read is the real one. Creates and drops its own loopback *_test schema.
// SUBSCRIPTION_MYSQL_URL=mysql://root@127.0.0.1:3306/ pnpm subscription:mysql-test
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";
import mysql from "mysql2/promise";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";

const raw = process.env["SUBSCRIPTION_MYSQL_URL"];
if (!raw) throw new Error("SUBSCRIPTION_MYSQL_URL must name a disposable loopback MySQL");
const server = new URL(raw);
if (server.protocol !== "mysql:" || !["127.0.0.1", "localhost"].includes(server.hostname))
  throw new Error("The renewal bridge suite refuses nonlocal MySQL");
const schema = `renewal_bridge_${process.pid}_${Date.now()}_test`;
const schemaUrl = new URL(server.href);
schemaUrl.pathname = `/${schema}`;
process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = schemaUrl.href;
process.env["SUBSCRIPTION_STRIPE_READ_KEY"] = "rk_test_synthetic";
delete process.env["EGGHEAD_RENEWAL_BRIDGE"];

server.pathname = "/";
const admin = await mysql.createConnection({ uri: server.href, timezone: "Z" });
await admin.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
const db = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
const { evaluateContentAccessForUser } = await import("../apps/web/src/access/evaluate");

const realFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = realFetch;
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
  await admin.end();
});
before(async () => {
  const fixture = new URL("../apps/builder-egghead/test/fixtures/live-schema.sql", import.meta.url);
  await mapInOrder(fixtureStatements(await readFile(fixture, "utf8")), (statement) =>
    db.query(statement),
  );
});

/** Stripe: every plan renewed at the second it is told, and which plans were asked for. */
const asked: string[] = [];
let renewedAt = 0;
beforeEach(() => {
  asked.length = 0;
  console.info = () => {};
  globalThis.fetch = (url) => {
    asked.push(String(url instanceof Request ? url.url : url).replace(/^.*\//, ""));
    return Promise.resolve(
      Response.json({
        status: "active",
        cancel_at_period_end: false,
        cancel_at: null,
        pause_collection: null,
        current_period_start: renewedAt,
        current_period_end: renewedAt + 2_592_000,
      }),
    );
  };
});

let sequence = 0;
type Row = {
  userId?: string | null;
  organizationId?: string | null;
  source?: string;
  sourceId?: string;
  type?: string;
  stripeId?: string;
  secondsAgo: number;
  deleted?: boolean;
};
/** One row whose date is so many seconds ago. */
async function grant(row: Row) {
  const ends = Math.floor(Date.now() / 1000) - row.secondsAgo;
  await db.query(
    "INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, sourceType, sourceId, metadata, expiresAt, deletedAt) VALUES (?,?,?,?,?,?,?,?,?)",
    [
      `row-${++sequence}`,
      row.type ?? "egghead_all_access_subscription",
      row.userId ?? null,
      row.organizationId ?? null,
      row.source ?? "stripe_subscription",
      row.sourceId ?? `local-${sequence}`,
      JSON.stringify(row.stripeId ? { stripeSubscriptionId: row.stripeId } : {}),
      new Date(ends * 1000),
      row.deleted ? new Date() : null,
    ],
  );
  renewedAt = ends;
}
const map = (sourceId: string, plan: string) =>
  db.query("INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)", [
    plan,
    sourceId,
  ]);
const member = (userId: string, organizationId: string, seat: boolean) =>
  db.query(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, userId, invitedById, fields) VALUES (?,?,?,'x',?)",
    [
      `membership-${++sequence}`,
      organizationId,
      userId,
      JSON.stringify({ hasAccountMemberRole: seat, hasAccountOwnerRole: !seat }),
    ],
  );
const granted = async (userId: string) => (await evaluateContentAccessForUser({ userId })).granted;

void test("a plan bought here opens for 15 minutes after its date, and no longer", async () => {
  await grant({ userId: "new-now", stripeId: "sub_New1", secondsAgo: 2 });
  assert.equal(await granted("new-now"), true);
  await grant({ userId: "new-late", stripeId: "sub_New2", secondsAgo: 14 * 60 + 30 });
  assert.equal(await granted("new-late"), true);
  assert.deepEqual(asked, ["sub_New1", "sub_New2"]);
  await grant({ userId: "new-over", stripeId: "sub_New3", secondsAgo: 15 * 60 + 1 });
  assert.equal(await granted("new-over"), false);
  assert.equal(asked.length, 2);
});

void test("an old plan opens through the map: the payer, a seat of their own, a seat through the team", async () => {
  await map("501", "sub_Old1");
  await grant({
    userId: "old-payer",
    source: "rails_account_subscription",
    sourceId: "501",
    secondsAgo: 3,
  });
  assert.equal(await granted("old-payer"), true);

  await map("502", "sub_Old2");
  await member("old-seat", "team-502", true);
  await member("old-owner", "team-502", false);
  await grant({
    organizationId: "team-502",
    source: "rails_account_subscription",
    sourceId: "502",
    secondsAgo: 3,
  });
  assert.equal(await granted("old-seat"), true);
  const seat = await evaluateContentAccessForUser({ userId: "old-seat" });
  assert.equal(seat.importedTeamSeat, true);
  // Somebody without a seat gets nothing, and nobody is asked on their behalf.
  asked.length = 0;
  assert.equal(await granted("old-owner"), false);
  assert.deepEqual(asked, []);
});

void test("a team plan bought here opens through the organization, and not for who left", async () => {
  await member("new-teammate", "team-new", true);
  await member("new-left", "team-new", true);
  const plan = { organizationId: "team-new", stripeId: "sub_NewTeam1", secondsAgo: 3 };
  await grant(plan);
  assert.equal(await granted("new-teammate"), true);
  assert.equal(await granted("new-left"), true);
  await db.query("DELETE FROM egghead_OrganizationMembership WHERE userId = 'new-left'");
  assert.equal(await granted("new-left"), false);
  // The writer gives every seat a row of its own, and takes it back when they leave.
  await grant({ ...plan, userId: "own-row" });
  assert.equal(await granted("own-row"), true);
  await grant({ ...plan, userId: "own-row-left", deleted: true });
  assert.equal(await granted("own-row-left"), false);
  assert.deepEqual(new Set(asked), new Set(["sub_NewTeam1"]));
});

void test("a seat that was taken away stays closed, also while the answer is kept", async () => {
  const old = "rails_account_subscription";
  await map("503", "sub_Old3");
  // Each with a row of their own, as a team from the old site has it, and one on the team's.
  await grant({ userId: "seat-kept", source: old, sourceId: "503", secondsAgo: 3 });
  await grant({ userId: "seat-gone", source: old, sourceId: "503", secondsAgo: 3 });
  await member("role-gone", "team-503", true);
  await grant({ organizationId: "team-503", source: old, sourceId: "503", secondsAgo: 3 });
  assert.deepEqual(await mapInOrder(["seat-kept", "seat-gone", "role-gone"], granted), [
    true,
    true,
    true,
  ]);
  await db.query("UPDATE egghead_Entitlement SET deletedAt = NOW() WHERE userId = 'seat-gone'");
  await db.query(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.hasAccountMemberRole', FALSE) WHERE userId = 'role-gone'",
  );
  asked.length = 0;
  assert.deepEqual(await mapInOrder(["seat-kept", "seat-gone", "role-gone"], granted), [
    true,
    false,
    false,
  ]);
  assert.deepEqual(asked, []);
});

void test("nothing else leads to a question", async () => {
  await map("601", "sub_gift_not_in_stripe_1");
  const old = "rails_account_subscription";
  const cases: [string, Row][] = [
    ["gift", { source: old, sourceId: "601", secondsAgo: 3 }],
    ["no-map-row", { source: old, sourceId: "602", secondsAgo: 3 }],
    ["fixed-date", { source: "given_by_hand", stripeId: "sub_Not4", secondsAgo: 3 }],
    ["taken-back", { stripeId: "sub_Not1", secondsAgo: 3, deleted: true }],
    ["one-course", { type: "egghead_playlist_access", stripeId: "sub_Not2", secondsAgo: 3 }],
    ["nobody-elses", { userId: "somebody-else", stripeId: "sub_Not3", secondsAgo: 3 }],
  ];
  await mapInOrder(cases, async ([userId, row]) => {
    await grant({ userId, ...row });
    assert.equal(await granted(userId), false, userId);
  });
  assert.equal(await granted("no-rows-at-all"), false);
  assert.deepEqual(asked, []);
});

void test("a date set by hand on a running plan stays as it was set", async () => {
  await grant({ userId: "by-hand", stripeId: "sub_Hand1", secondsAgo: 60 });
  renewedAt -= 3600;
  assert.equal(await granted("by-hand"), false);
  assert.deepEqual(asked, ["sub_Hand1"]);
});

void test("the stored date stays as it is", async () => {
  await grant({ userId: "unchanged", stripeId: "sub_Same1", secondsAgo: 5 });
  const read = async () =>
    JSON.stringify(
      (await db.query("SELECT * FROM egghead_Entitlement WHERE userId = 'unchanged'"))[0],
    );
  const stored = await read();
  assert.equal(await granted("unchanged"), true);
  assert.equal(await read(), stored);
});
