// Access given, ended or dated by hand, on real MySQL 8. The access rule, the block list and
// the login are the real ones. Creates and drops its own loopback *_test schema from the
// live-schema fixture.
// MEMBER_ACCESS_MYSQL_URL=mysql://root@127.0.0.1:3306/ pnpm member:access:mysql-test
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before as beforeAll, mock, test } from "node:test";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { bridgeHash } from "../apps/web/src/access/access-bridge-model";
import {
  ACCESS_ENTITLEMENT_ROWS_SQL,
  evaluateAccessEntitlementRows,
  type AccessEntitlementRow,
} from "../apps/web/src/access/evaluate";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import { checkoutSubscriptionId } from "../apps/web/src/subscriptions/checkout-row";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import { APPROVAL, printMemberAccess, runMemberAccess } from "./member-access";
import { accessReceiptSchema, draftPlan, parsePlanText, planText } from "./member-access-model";
import { connectWithoutStripe } from "./member-email-change";
import { privateScratchRoot } from "./private-scratch";

const raw = process.env["MEMBER_ACCESS_MYSQL_URL"];
if (!raw) throw new Error("MEMBER_ACCESS_MYSQL_URL must name a disposable loopback MySQL");
const server = new URL(raw);
if (server.protocol !== "mysql:" || !["127.0.0.1", "localhost"].includes(server.hostname))
  throw new Error("The member access suite refuses nonlocal MySQL");
const schema = `member_access_${process.pid}_${Date.now()}_test`;
const schemaUrl = new URL(server.href);
schemaUrl.pathname = `/${schema}`;

const KEY = "synthetic-suppression-key-not-a-real-secret";
process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = schemaUrl.href;
process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = KEY;
// Only the end of a plan has business with Stripe. Nothing else may ask for a key.
delete process.env["STRIPE_SECRET_TOKEN"];

const admin = await mysql.createConnection({ uri: server.href, timezone: "Z" });
await admin.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
const db = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
const root = await mkdtemp(join(await privateScratchRoot(), "member-access-"));
after(async () => {
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
  await admin.end();
  await rm(root, { recursive: true });
});

const printed: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug"] as const)
  console[method] = (...values: unknown[]) => {
    printed.push(values.map(String).join(" "));
  };

const file = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
beforeAll(async () => {
  const migrations = await Promise.all(
    [
      "../apps/web/src/signup/migrations/0001-legacy-identity-index.sql",
      "./sql/returned-payer-lift.sql",
    ].map(file),
  );
  const ddl = migrations.flatMap((sql) =>
    sql
      .replaceAll(/^\s*--.*$/gm, "")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean),
  );
  const fixture = await file("../apps/builder-egghead/test/fixtures/live-schema.sql");
  await mapInOrder([...fixtureStatements(fixture), ...ddl], (statement) => db.query(statement));
  await db.query(
    "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ? WHERE id = 1",
    [await suppressionKeyFingerprint(KEY)],
  );
  await course("900", "published");
  await course("901", "draft");
});

// --- People and rows -----------------------------------------------------------

const course = (number: string, state: string) =>
  db.query(
    "INSERT INTO egghead_ContentResource (id, type, createdById, fields) VALUES (?, 'course', 'x', ?)",
    [`course-${number}`, JSON.stringify({ state, legacyRailsPlaylistId: Number(number) })],
  );
let sequence = 0;
async function person(options: { email?: string; role?: string } = {}) {
  const n = ++sequence;
  const userId = `person-${n}`;
  const email = options.email ?? `person-${n}@example.invalid`;
  await db.query(
    "INSERT INTO egghead_User (id, email, name, role, fields) VALUES (?, ?, 'Synthetic', ?, ?)",
    [
      userId,
      email,
      options.role ?? "user",
      JSON.stringify({ legacyRailsUserId: String(5000 + n) }),
    ],
  );
  return { userId, email, rails: String(5000 + n) };
}
type Person = Awaited<ReturnType<typeof person>>;

const PRO = "egghead_all_access_subscription";
const COURSE = "egghead_playlist_access";
const LIFETIME = "egghead_membership_access";
type RowInput = {
  type?: string;
  ends?: Date | null;
  closed?: boolean;
  metadata?: object;
  organizationId?: string;
};
async function row(who: Person | null, source: string, sourceId: string, options: RowInput = {}) {
  const id = `row-${++sequence}`;
  await db.query(
    "INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, sourceType, sourceId, metadata, expiresAt, deletedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      options.type ?? PRO,
      who?.userId ?? null,
      options.organizationId ?? null,
      source,
      sourceId,
      JSON.stringify(options.metadata ?? {}),
      options.ends ?? null,
      options.closed ? new Date("2026-01-01T00:00:00Z") : null,
    ],
  );
  return id;
}
const bought = (who: Person, sourceId: string, courseId: string, options: RowInput = {}) =>
  row(who, "rails_sellable_purchase", sourceId, {
    type: COURSE,
    ...options,
    metadata: { sellableType: "Playlist", sellableId: courseId, railsUserId: who.rails },
  });
const secondRow = (
  who: Person,
  sourceId: string,
  courseId: string,
  first: string,
  options: RowInput = {},
) =>
  row(who, "course_copy_merge", sourceId, {
    type: COURSE,
    ...options,
    metadata: { sellableType: "Playlist", sellableId: courseId, fromEntitlementId: first },
  });
const seat = (who: Person, team: string, options: RowInput = {}) =>
  row(who, "rails_managed_subscription", `${team}:${who.rails}`, options);

const stateOf = async (id: string) => {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT expiresAt, deletedAt, metadata, sourceType, userId, entitlementType FROM egghead_Entitlement WHERE id = ?",
    [id],
  );
  const [found] = z
    .array(
      z.object({
        expiresAt: z.date().nullable(),
        deletedAt: z.date().nullable(),
        metadata: z.record(z.string(), z.unknown()),
        sourceType: z.string(),
        userId: z.string().nullable(),
        entitlementType: z.string(),
      }),
    )
    .parse(rows);
  assert(found);
  return found;
};
const ends = async (id: string) => (await stateOf(id)).expiresAt?.toISOString() ?? null;
const isClosed = async (id: string) => (await stateOf(id)).deletedAt !== null;
/** By the statement and the rule every lesson page asks with. */
const opens = async (who: Person, courseId: number | null = null) => {
  const [rows] = await db.query<AccessEntitlementRow[]>(ACCESS_ENTITLEMENT_ROWS_SQL, [
    who.userId,
    who.userId,
    who.userId,
  ]);
  return evaluateAccessEntitlementRows(rows, { legacyRailsPlaylistId: courseId }).granted;
};

// --- Running it ----------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(Math.floor(Date.now() / DAY + days) * DAY);
const dayIn = (days: number) => inDays(days).toISOString().slice(0, 10);
const CASE = {
  version: 1,
  reason: "Refunded in full",
  supportReference: "case-1",
  reviewer: "Desk",
};

type Files = { folder: string; plan: string; receipt: string };
async function files(): Promise<Files> {
  const folder = await mkdtemp(join(root, "case-"));
  return { folder, plan: join(folder, "plan.json"), receipt: join(folder, "receipt.json") };
}
const save = async (folder: string, content: object) => {
  const path = join(folder, "request.json");
  await writeFile(path, JSON.stringify(content), { mode: 0o600 });
  return path;
};
const target = ["--database", schema, "--branch", "main"];
type Connect = Parameters<typeof runMemberAccess>[1];
const connect: Connect = ({ stripe, ...options }) => {
  assert.equal(stripe, false);
  return connectWithoutStripe({ ...options, approval: APPROVAL });
};
const outcome = z.record(z.string(), z.unknown());
type Outcome = Record<string, unknown> & { readonly refused: string | null };
/** Exactly what the command prints and how it exits, and never anything personal in it. */
async function run(args: string[], how: Connect = connect): Promise<Outcome> {
  printed.length = 0;
  process.env[APPROVAL] = "true";
  const code = await printMemberAccess([...args, ...target], how);
  const [line, ...more] = printed;
  assert(line);
  for (const text of printed) assert.doesNotMatch(text, /@|Synthetic|person-\d|\bsub_|row-\d/);
  const result = outcome.parse(JSON.parse(line));
  const codes = z.array(z.string()).optional().parse(result["codes"]);
  assert.equal(code, codes ? 1 : 0);
  assert.equal(more.length, codes?.includes("INPUT_INVALID") ? 1 : 0);
  return { ...result, refused: codes?.join() ?? null };
}
type Dry = { files: Files; result: Outcome; sha: string; confirm: string };

async function dry(from: string[], at?: Files, how?: Connect): Promise<Dry> {
  const where = at ?? (await files());
  const result = await run([...from, "--plan", where.plan], how);
  assert.equal(result.refused, null);
  return {
    files: where,
    result,
    sha: z.string().parse(result["planSha256"]),
    confirm: z.string().parse(result["confirm"]),
  };
}
async function dryRun(request: object, how?: Connect) {
  const where = await files();
  return dry(["--request", await save(where.folder, { ...CASE, ...request })], where, how);
}
const applyArgs = (plan: Dry, confirm: string | null = plan.confirm) => [
  "--request",
  join(plan.files.folder, "request.json"),
  "--plan",
  plan.files.plan,
  "--apply",
  "--expect-plan",
  plan.sha,
  "--receipt",
  plan.files.receipt,
  ...(confirm === null ? [] : ["--confirm", confirm]),
];
const apply = (plan: Dry, confirm?: string | null, how?: Connect) =>
  run(applyArgs(plan, confirm === undefined ? plan.confirm : confirm), how);
async function done(request: object) {
  const plan = await dryRun(request);
  assert.deepEqual(await apply(plan), {
    mode: "apply",
    state: "done",
    already: false,
    refused: null,
  });
  return plan;
}
const undoArgs = (plan: Dry) => ["--undo", plan.files.receipt];
const applyUndo = (plan: Dry, undo: Dry, confirm: string | null = undo.confirm) =>
  run([
    ...undoArgs(plan),
    "--plan",
    undo.files.plan,
    "--apply",
    "--expect-plan",
    undo.sha,
    ...(confirm === null ? [] : ["--confirm", confirm]),
  ]);
async function undone(plan: Dry) {
  const undo = await dry(undoArgs(plan));
  const answer = await applyUndo(plan, undo);
  assert.deepEqual(answer, { mode: "apply", state: "undone", already: false, refused: null });
  return undo;
}
async function refused(request: object, code: string, how?: Connect) {
  const { folder, plan } = await files();
  const result = await run(
    ["--request", await save(folder, { ...CASE, ...request }), "--plan", plan],
    how,
  );
  assert.equal(result.refused, code, JSON.stringify(request));
  await assert.rejects(readFile(plan), { code: "ENOENT" });
  return result;
}
async function undoRefused(plan: Dry, code: string) {
  const result = await run([...undoArgs(plan), "--plan", (await files()).plan]);
  assert.equal(result.refused, code);
}
const block = async (email: string, lifted = false) =>
  db.query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'fixture', IF(?, UTC_TIMESTAMP(3), NULL))",
    [await suppressionHmac(email, KEY), lifted],
  );
const purchase = (who: Person, sourceId: string) => ({
  email: who.email,
  source: "rails_sellable_purchase",
  sourceId,
});

// --- Ending --------------------------------------------------------------------

void test("a refunded bundle closes with every course it opened, and nothing else", async () => {
  const buyer = await person();
  const first = await bought(buyer, "1001", "10");
  const seconds = [
    await secondRow(buyer, "1001", "11", first),
    await secondRow(buyer, "1001", "12", first),
  ];
  const other = await bought(buyer, "1002", "20");
  const metadata = (await stateOf(first)).metadata;

  const plan = await dryRun({ action: "end", ...purchase(buyer, "1001") });
  assert.deepEqual(plan.result, {
    mode: "dry-run",
    action: "end",
    undo: false,
    planSha256: plan.sha,
    takesAway: true,
    confirm: bridgeHash(buyer.userId).slice(0, 12),
    people: 1,
    leftOut: 0,
    rows: ["rails_sellable_purchase", "course_copy_merge", "course_copy_merge"].map((source) => ({
      source,
      from: "no end",
      to: "closed",
    })),
    alsoHas: ["rails_sellable_purchase"],
    refused: null,
  });
  // Nobody loses anything until the person is named again.
  assert.equal((await apply(plan, null)).refused, "CONFIRMATION_MISSING");
  assert.equal((await apply(plan, "0".repeat(12))).refused, "CONFIRMATION_MISSING");
  assert.equal(await opens(buyer, 11), true);

  assert.equal((await apply(plan))["already"], false);
  assert.deepEqual(
    [
      await opens(buyer, 10),
      await opens(buyer, 11),
      await opens(buyer, 12),
      await opens(buyer, 20),
    ],
    [false, false, false, true],
  );
  const closed = await stateOf(first);
  const note = z.record(z.string(), z.unknown()).parse(closed.metadata["byHand"]);
  assert.deepEqual(
    { ...note, change: 0, at: 0 },
    { action: "end", reason: "Refunded in full", supportReference: "case-1", change: 0, at: 0 },
  );
  assert.deepEqual({ ...closed.metadata, byHand: 0 }, { ...metadata, byHand: 0 });

  // A second time it says so, and the row keeps the moment it was closed.
  assert.equal((await apply(plan))["already"], true);
  assert.deepEqual((await stateOf(first)).deletedAt, closed.deletedAt);

  const undo = await undone(plan);
  assert.equal(undo.result["takesAway"], false);
  assert.deepEqual(
    [await opens(buyer, 10), await opens(buyer, 11), await opens(buyer, 12)],
    [true, true, true],
  );
  const open = await stateOf(first);
  assert.equal(
    z.object({ undoes: z.string() }).parse(open.metadata["byHand"]).undoes,
    note["change"],
  );
  assert.deepEqual({ ...open.metadata, byHand: 0 }, { ...metadata, byHand: 0 });
  // The undone change is over for good, and so is its undo.
  assert.equal((await apply(plan)).refused, "PLAN_MISMATCH");
  assert.equal((await applyUndo(plan, undo))["already"], true);
  await undoRefused(plan, "CHANGED_SINCE");
  assert.equal(await opens(buyer, 11), true);
  assert.deepEqual([await isClosed(seconds[0] ?? ""), await isClosed(other)], [false, false]);
});

void test("a second row somebody forgot closes too", async () => {
  const buyer = await person();
  const first = await bought(buyer, "1101", "10", { closed: true });
  await secondRow(buyer, "1101", "11", first);
  assert.equal(await opens(buyer, 11), true);
  // A new date would only help one half.
  await refused(
    { action: "move", ...purchase(buyer, "1101"), lastDay: dayIn(9) },
    "RECORDS_DISAGREE",
  );
  await done({ action: "end", ...purchase(buyer, "1101") });
  assert.equal(await opens(buyer, 11), false);
  await refused({ action: "end", ...purchase(buyer, "1101") }, "NOTHING_OPEN");
});

void test("a second row that names another first row stops it", async () => {
  const buyer = await person();
  await bought(buyer, "1201", "10");
  await secondRow(buyer, "1201", "11", "row-of-somebody-else");
  await refused({ action: "end", ...purchase(buyer, "1201") }, "RECORDS_DISAGREE");
});

void test("a lifetime membership closes with its role, whichever of the two is named", async () => {
  const [one, two] = [await person(), await person()];
  const role = (who: Person) =>
    row(who, "rails_user_role", `lifetime_subscriber:${who.rails}`, {
      type: "egghead_lifetime_access",
    });
  const pairs = await mapInOrder([one, two], async (who) => ({
    buys: await row(who, "rails_sellable_purchase", `20${who.rails}`, { type: LIFETIME }),
    role: await role(who),
    // Another role of theirs has nothing to do with it.
    teaches: await row(who, "rails_user_role", `instructor:${who.rails}`, {
      type: "egghead_staff_special_access",
    }),
  }));
  await done({ action: "end", ...purchase(one, `20${one.rails}`) });
  await done({
    action: "end",
    email: two.email,
    source: "rails_user_role",
    sourceId: `lifetime_subscriber:${two.rails}`,
  });
  assert.deepEqual(
    await mapInOrder(
      pairs.flatMap((pair) => [pair.buys, pair.role, pair.teaches]),
      isClosed,
    ),
    [true, true, false, true, true, false],
  );

  const three = await person();
  const alone = await role(three);
  await done({
    action: "end",
    email: three.email,
    source: "rails_user_role",
    sourceId: `lifetime_subscriber:${three.rails}`,
  });
  assert.equal(await isClosed(alone), true);

  // Bought twice, one of them refunded: a person has to say what the role stands for.
  const four = await person();
  await role(four);
  await row(four, "rails_sellable_purchase", "2901", { type: LIFETIME });
  await row(four, "rails_sellable_purchase", "2902", { type: LIFETIME });
  await refused({ action: "end", ...purchase(four, "2901") }, "SEVERAL_PURCHASES");
});

void test("a closed lifetime purchase never takes an open one with it", async () => {
  const buyer = await person();
  const role = `lifetime_subscriber:${buyer.rails}`;
  const lifetime = { type: LIFETIME };
  await row(buyer, "rails_sellable_purchase", "2911", { ...lifetime, closed: true });
  const paid = await row(buyer, "rails_sellable_purchase", "2912", lifetime);
  const roleRow = await row(buyer, "rails_user_role", role, { type: "egghead_lifetime_access" });
  await refused({ action: "end", ...purchase(buyer, "2911") }, "SEVERAL_PURCHASES");
  // Which one the role should go with, nobody can say.
  const byRole = { email: buyer.email, source: "rails_user_role", sourceId: role };
  await refused({ action: "end", ...byRole }, "SEVERAL_PURCHASES");
  await refused({ action: "move", ...byRole, lastDay: dayIn(9) }, "SEVERAL_PURCHASES");
  assert.deepEqual([await isClosed(paid), await isClosed(roleRow)], [false, false]);
  // The open one named: the role stands for it now, and both go.
  await done({ action: "end", ...purchase(buyer, "2912") });
  assert.deepEqual([await isClosed(paid), await isClosed(roleRow)], [true, true]);
});

void test("a role left behind by closed purchases can be ended", async () => {
  const buyer = await person();
  const sourceId = `lifetime_subscriber:${buyer.rails}`;
  await row(buyer, "rails_sellable_purchase", "2921", { type: LIFETIME, closed: true });
  await row(buyer, "rails_sellable_purchase", "2922", { type: LIFETIME, closed: true });
  const roleRow = await row(buyer, "rails_user_role", sourceId, {
    type: "egghead_lifetime_access",
  });
  await done({ action: "end", email: buyer.email, source: "rails_user_role", sourceId });
  assert.equal(await isClosed(roleRow), true);
});

void test("what a plan keeps is never touched, and the plan is named", async () => {
  const member = await person();
  const plans = [
    ["rails_account_subscription", "3001"],
    // The row of a new plan has a hash of Stripe's id, so that may be printed.
    ["stripe_subscription", checkoutSubscriptionId("sub_1Synthetic3002")],
  ] as const;
  const rows = await mapInOrder(plans, ([source, sourceId]) =>
    row(member, source, sourceId, { ends: inDays(20) }),
  );
  await mapInOrder(
    plans.flatMap(([source, sourceId]) => [
      { action: "end", source, sourceId },
      { action: "move", lastDay: dayIn(90), source, sourceId },
    ]),
    async (request) => {
      const result = await refused({ ...request, email: member.email }, "KEPT_BY_A_PLAN");
      assert.deepEqual(result["keptBy"], { source: request.source, sourceId: request.sourceId });
    },
  );
  await refused(
    { action: "end", email: member.email, source: "stripe_subscription", sourceId: "nobody's" },
    "NOTHING_OPEN",
  );
  assert.deepEqual(
    await mapInOrder(rows, ends),
    rows.map(() => inDays(20).toISOString()),
  );
});

void test("every other kind can be ended, one at a time", async () => {
  const member = await person();
  const kinds = [
    "rails_gift",
    "rails_bare_pro_active",
    "rails_legacy_basic_role",
    "rails_legacy_subscription",
  ];
  const rows = await mapInOrder(kinds, (source) => row(member, source, "1"));
  await mapInOrder([0, 1, 2, 3], async (at) => {
    await done({ action: "end", email: member.email, source: kinds[at], sourceId: "1" });
    assert.deepEqual(
      await mapInOrder(rows, isClosed),
      rows.map((_, index) => index <= at),
    );
  });
  assert.equal(await opens(member), false);
});

// --- Company teams ---------------------------------------------------------------

void test("a company team that paid again gets its new day, everybody at once", async () => {
  const [one, two, left, neighbour, joined] = await mapInOrder([1, 2, 3, 4, 5], () => person());
  assert(one && two && left && neighbour && joined);
  const old = new Date("2036-02-16T00:00:00.000Z");
  const rows = [await seat(one, "7", { ends: old }), await seat(two, "7", { ends: old })];
  const gone = await seat(left, "7", { ends: old, closed: true });
  // Its number only starts like theirs.
  const other = await seat(neighbour, "71", { ends: old });
  const give = await done({
    action: "give",
    email: joined.email,
    opens: "company_team",
    companyTeam: "7",
  });
  const { plan: given } = accessReceiptSchema.parse(
    JSON.parse(await readFile(give.files.receipt, "utf8")),
  );
  rows.push(given.changes[0]?.row.id ?? "");
  assert.equal(await opens(joined), true);
  assert.equal(await ends(rows[2] ?? ""), old.toISOString());

  const renewal = await done({ action: "move", companyTeam: "7", paidTo: "2037-01-16" });
  assert.deepEqual(
    [renewal.confirm, renewal.result["takesAway"], renewal.result["people"]],
    ["7", false, 3],
  );
  // The whole paid day, and 30 days of grace, in UTC.
  assert.deepEqual(
    await mapInOrder(rows, ends),
    rows.map(() => "2037-02-16T00:00:00.000Z"),
  );
  assert.equal(await ends(gone), old.toISOString());
  assert.equal(await isClosed(gone), true);
  assert.equal(await ends(other), old.toISOString());
  await refused({ action: "move", companyTeam: "7", paidTo: "2037-01-16" }, "NOTHING_TO_CHANGE");

  // Earlier takes something away, so the team has to be named again.
  const shorter = await dryRun({ action: "move", companyTeam: "7", lastDay: "2037-01-16" });
  assert.equal(shorter.result["takesAway"], true);
  assert.equal((await apply(shorter, null)).refused, "CONFIRMATION_MISSING");
  assert.equal((await apply(shorter, "71")).refused, "CONFIRMATION_MISSING");
  assert.equal((await apply(shorter, "7")).refused, null);
  assert.equal(await ends(rows[0] ?? ""), "2037-01-17T00:00:00.000Z");
  const undo = await undone(shorter);
  assert.equal(undo.result["takesAway"], false);
  assert.equal(await ends(rows[0] ?? ""), "2037-02-16T00:00:00.000Z");

  // One seat never gets a day of its own: the next renewal would stop on it.
  await refused(
    {
      action: "move",
      email: one.email,
      source: "rails_managed_subscription",
      sourceId: `7:${one.rails}`,
      lastDay: "2037-05-01",
    },
    "MOVE_THE_WHOLE_TEAM",
  );
  await refused(
    {
      action: "move",
      email: joined.email,
      source: "given_by_hand",
      sourceId: given.changes[0]?.row.sourceId,
      lastDay: "2037-05-01",
    },
    "MOVE_THE_WHOLE_TEAM",
  );

  await done({ action: "end", companyTeam: "7" });
  assert.deepEqual(
    [await opens(one), await opens(two), await opens(joined), await opens(neighbour)],
    [false, false, false, true],
  );
  await refused({ action: "end", companyTeam: "7" }, "TEAM_NOT_FOUND");
  await refused({ action: "end", companyTeam: "8" }, "TEAM_NOT_FOUND");
});

void test("a company team whose day is over comes back when it pays", async () => {
  const member = await person();
  const id = await seat(member, "72", { ends: inDays(-3) });
  assert.equal(await opens(member), false);
  await refused({ action: "end", companyTeam: "72" }, "NOTHING_OPEN");
  await done({ action: "move", companyTeam: "72", paidTo: "2037-01-16" });
  assert.equal(await opens(member), true);
  assert.equal(await isClosed(id), false);
});

void test("a seat that ends on another day than its team stops the renewal", async () => {
  await seat(await person(), "73", { ends: inDays(30) });
  await seat(await person(), "73", { ends: inDays(31) });
  await refused({ action: "move", companyTeam: "73", paidTo: "2037-01-16" }, "RECORDS_DISAGREE");
  const newcomer = { email: (await person()).email, opens: "company_team", companyTeam: "73" };
  await refused({ action: "give", ...newcomer }, "RECORDS_DISAGREE");
  await seat(await person(), "74");
  await refused({ action: "give", ...newcomer, companyTeam: "74" }, "RECORDS_DISAGREE");
  await refused({ action: "give", ...newcomer, companyTeam: "75" }, "TEAM_NOT_FOUND");
});

void test("somebody put back on a company team gets the day it has by now", async () => {
  const [stays, leaves] = [await person(), await person()];
  await seat(stays, "76", { ends: inDays(30) });
  const id = await seat(leaves, "76", { ends: inDays(30) });
  const taken = await done({
    action: "end",
    email: leaves.email,
    source: "rails_managed_subscription",
    sourceId: `76:${leaves.rails}`,
  });
  assert.equal(await opens(stays), true);
  await done({ action: "move", companyTeam: "76", paidTo: "2037-01-16" });
  await undone(taken);
  assert.equal(await ends(id), "2037-02-16T00:00:00.000Z");
  await done({ action: "move", companyTeam: "76", paidTo: "2037-02-16" });
});

void test("a company team that ended by mistake comes back as it was", async () => {
  const [one, two, before] = [await person(), await person(), await person()];
  const rows = [await seat(one, "79"), await seat(two, "79")];
  const gone = await seat(before, "79", { closed: true });
  const ended = await done({ action: "end", companyTeam: "79" });
  assert.deepEqual([await opens(one), await opens(two)], [false, false]);
  const undo = await undone(ended);
  assert.deepEqual([undo.confirm, undo.result["people"]], ["79", 2]);
  assert.deepEqual([await opens(one), await opens(two)], [true, true]);
  assert.deepEqual(await mapInOrder(rows, ends), [null, null]);
  assert.equal(await isClosed(gone), true);
});

void test("a team comes back without those who may not have access any more", async () => {
  const [stays, blocked, banned, gone] = await mapInOrder([1, 2, 3, 4], () => person());
  assert(stays && blocked && banned && gone);
  const rows = await mapInOrder([stays, blocked, banned, gone], (who) => seat(who, "81"));
  const ended = await done({ action: "end", companyTeam: "81" });
  await block(blocked.email);
  await db.query("UPDATE egghead_User SET role = 'banned' WHERE id = ?", [banned.userId]);
  await db.query("DELETE FROM egghead_User WHERE id = ?", [gone.userId]);
  const undo = await undone(ended);
  assert.deepEqual([undo.result["people"], undo.result["leftOut"]], [1, 3]);
  const plan = parsePlanText(await readFile(undo.files.plan, "utf8"), undo.sha);
  assert.deepEqual(plan.leftOut, [
    { userId: blocked.userId, email: blocked.email },
    { userId: banned.userId, email: banned.email },
    { userId: gone.userId, email: "" },
  ]);
  assert.deepEqual(await mapInOrder(rows, isClosed), [false, true, true, true]);
  assert.equal((await applyUndo(ended, undo))["already"], true);
});

void test("a team comes back by whose rows they are today", async () => {
  const [left, blocked, joined] = [await person(), await person(), await person()];
  const team = (n: number, who: Person | null) => row(who, "rails_managed_subscription", `87:${n}`);
  const nobody = await team(1, null);
  const hers = await team(2, left);
  const theirs = await team(3, null);
  const blockedNow = await team(4, await person());
  const ended = await done({ action: "end", companyTeam: "87" });
  const now = (id: string, who: Person | null) =>
    db.query("UPDATE egghead_Entitlement SET userId = ? WHERE id = ?", [who?.userId ?? null, id]);
  await now(hers, null);
  await now(theirs, joined);
  await now(blockedNow, blocked);
  await block(blocked.email);
  const undo = await undone(ended);
  const plan = parsePlanText(await readFile(undo.files.plan, "utf8"), undo.sha);
  assert.deepEqual(plan.people, [{ userId: joined.userId, email: joined.email }]);
  assert.deepEqual(plan.leftOut, [
    { userId: left.userId, email: "" },
    { userId: blocked.userId, email: blocked.email },
  ]);
  assert.deepEqual(await mapInOrder([nobody, hers, theirs, blockedNow], isClosed), [
    false,
    true,
    false,
    true,
  ]);
  assert.deepEqual([await opens(joined), await opens(blocked)], [true, false]);
});

void test("somebody blocked between an undo's dry run and its apply stops it", async () => {
  const [one, two] = [await person(), await person()];
  const rows = [await seat(one, "82"), await seat(two, "82")];
  const ended = await done({ action: "end", companyTeam: "82" });
  const undo = await dry(undoArgs(ended));
  await block(one.email);
  assert.equal((await applyUndo(ended, undo)).refused, "PLAN_MISMATCH");
  assert.deepEqual(await mapInOrder(rows, isClosed), [true, true]);
  // Nobody left who may: there is nothing to undo.
  await block(two.email);
  await undoRefused(ended, "PERSON_BLOCKED");
});

void test("a team's new day is for everybody on it, blocked or not", async () => {
  const [one, blocked] = [await person(), await person()];
  await block(blocked.email);
  const rows = await mapInOrder([one, blocked], (who) => seat(who, "83", { ends: inDays(30) }));
  const moved = await done({ action: "move", companyTeam: "83", paidTo: "2037-01-16" });
  assert.equal(moved.result["leftOut"], 0);
  assert.deepEqual(
    await mapInOrder(rows, ends),
    rows.map(() => "2037-02-16T00:00:00.000Z"),
  );
  await undone(moved);
  assert.deepEqual(
    await mapInOrder(rows, ends),
    rows.map(() => inDays(30).toISOString()),
  );
});

void test("a seat doesn't come back once its team has ended", async () => {
  const [ann, stays] = [await person(), await person()];
  const id = await seat(ann, "84", { ends: inDays(30) });
  await seat(stays, "84", { ends: inDays(30) });
  const seatOfAnn = {
    email: ann.email,
    source: "rails_managed_subscription",
    sourceId: `84:${ann.rails}`,
  };
  const taken = await done({ action: "end", ...seatOfAnn });
  await done({ action: "end", companyTeam: "84" });
  await undoRefused(taken, "CHANGED_SINCE");
  assert.equal(await isClosed(id), true);

  // Somebody who was the whole team gets the old day.
  const alone = await person();
  const only = await seat(alone, "85", { ends: inDays(30) });
  const left = await done({
    action: "end",
    email: alone.email,
    source: "rails_managed_subscription",
    sourceId: `85:${alone.rails}`,
  });
  await undone(left);
  assert.deepEqual([await isClosed(only), await ends(only)], [false, inDays(30).toISOString()]);
});

void test("somebody who joined an ended team can still be taken off by an undo", async () => {
  await seat(await person(), "86", { ends: inDays(30) });
  const guest = await person();
  const joined = await done({
    action: "give",
    email: guest.email,
    opens: "company_team",
    companyTeam: "86",
  });
  // The team's own row was closed by somebody else since.
  await db.query(
    "UPDATE egghead_Entitlement SET deletedAt = UTC_TIMESTAMP(3) WHERE sourceType = 'rails_managed_subscription' AND sourceId LIKE '86:%'",
  );
  await undone(joined);
  assert.equal(await opens(guest), false);
});

void test("a team's change can't be undone once somebody joined", async () => {
  await seat(await person(), "77", { ends: inDays(30) });
  const moved = await done({ action: "move", companyTeam: "77", paidTo: "2037-01-16" });
  await done({
    action: "give",
    email: (await person()).email,
    opens: "company_team",
    companyTeam: "77",
  });
  await undoRefused(moved, "CHANGED_SINCE");
});

// --- Giving -----------------------------------------------------------------------

void test("everything until a day, everything for good, and one course", async () => {
  const guest = await person();
  const give = { action: "give", email: guest.email, opens: "everything" };
  const plan = await done({ ...give, lastDay: "2036-03-31" });
  assert.equal(await opens(guest), true);
  const { plan: made } = accessReceiptSchema.parse(
    JSON.parse(await readFile(plan.files.receipt, "utf8")),
  );
  const id = made.changes[0]?.row.id ?? "";
  // The whole last day counts.
  assert.equal(await ends(id), "2036-04-01T00:00:00.000Z");
  assert.equal((await stateOf(id)).sourceType, "given_by_hand");
  await refused({ ...give, lastDay: "2036-03-31" }, "ALREADY_HAS_ACCESS");
  await refused({ ...give, lastDay: "2036-02-01" }, "ALREADY_HAS_ACCESS");

  const longer = {
    email: guest.email,
    source: "given_by_hand",
    sourceId: made.changes[0]?.row.sourceId,
  };
  await done({ action: "move", ...longer, lastDay: "none" });
  assert.equal(await ends(id), null);
  await refused({ ...give, lastDay: "none" }, "ALREADY_HAS_ACCESS");
  // The first change isn't the last one any more.
  await undoRefused(plan, "CHANGED_SINCE");
  await done({ action: "end", ...longer });
  assert.equal(await opens(guest), false);

  // Another course of theirs has nothing to do with it.
  await bought(guest, "1999", "20");
  const single = { action: "give", email: guest.email, opens: "course", course: "900" };
  const one = await done({ ...single, lastDay: "none" });
  assert.deepEqual(
    [await opens(guest, 900), await opens(guest, 21), await opens(guest)],
    [true, false, false],
  );
  await refused({ ...single, lastDay: "2036-03-31" }, "ALREADY_HAS_ACCESS");
  await refused({ ...single, course: "901", lastDay: "none" }, "COURSE_NOT_FOUND");
  await refused({ ...single, course: "902", lastDay: "none" }, "COURSE_NOT_FOUND");

  // Taking back what was given takes something away.
  const undo = await dry(undoArgs(one));
  assert.equal(undo.result["takesAway"], true);
  assert.equal((await applyUndo(one, undo, null)).refused, "CONFIRMATION_MISSING");
  assert.equal((await applyUndo(one, undo)).refused, null);
  assert.equal(await opens(guest, 900), false);
  // Its row is still there, closed. The same plan doesn't make a second one.
  assert.equal((await apply(one)).refused, "PLAN_MISMATCH");
});

void test("somebody with a seat on a running team already has everything", async () => {
  const mate = await person();
  await db.query("INSERT INTO egghead_Organization (id, name, fields) VALUES ('o1', 'T', '{}')");
  await db.query(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, role, invitedById, userId, fields) VALUES ('m1', 'o1', 'member', 'x', ?, '{\"hasAccountMemberRole\": true}')",
    [mate.userId],
  );
  await row(null, "rails_account_subscription", "4001", { ends: inDays(30), organizationId: "o1" });
  const give = { action: "give", email: mate.email, opens: "everything" };
  await refused({ ...give, lastDay: dayIn(20) }, "ALREADY_HAS_ACCESS");
  // Longer than the team's: the team is named, and it's given.
  const longer = await done({ ...give, lastDay: dayIn(60) });
  assert.deepEqual(longer.result["alsoHas"], ["rails_account_subscription"]);
});

void test("nobody blocked, banned or unknown gets access, also not by an undo", async () => {
  const give = { action: "give", opens: "everything", lastDay: "none" };
  const [blocked, lifted, buyer] = [await person(), await person(), await person()];
  await block(blocked.email);
  await block(lifted.email, true);
  await refused({ ...give, email: blocked.email }, "PERSON_BLOCKED");
  await done({ ...give, email: lifted.email });
  await refused({ ...give, email: (await person({ role: "banned" })).email }, "PERSON_UNAVAILABLE");
  await refused({ ...give, email: "nobody@example.invalid" }, "PERSON_NOT_FOUND");
  // The column takes these two for the same.
  await person({ email: "jose@example.invalid" });
  await refused({ ...give, email: "josé@example.invalid" }, "INPUT_INVALID");
  await person({ email: "strasse@example.invalid" });
  await refused({ ...give, email: "STRASSE@example.invalid.example" }, "PERSON_NOT_FOUND");

  await bought(buyer, "1301", "10");
  const closed = await done({ action: "end", ...purchase(buyer, "1301") });
  await block(buyer.email);
  await undoRefused(closed, "PERSON_BLOCKED");
  // Ending something works all the same.
  const gift = await row(blocked, "rails_gift", "1:1");
  await done({ action: "end", email: blocked.email, source: "rails_gift", sourceId: "1:1" });
  assert.equal(await isClosed(gift), true);
});

void test("a later end counts as giving, and so does none at all", async () => {
  const guest = await person();
  const row1 = { email: guest.email, source: "rails_gift", sourceId: "7:1" };
  const id = await row(guest, "rails_gift", "7:1");
  const shorter = await done({ action: "move", ...row1, lastDay: dayIn(5) });
  await block(guest.email);
  // Also once the day is over: the row was never closed.
  await undoRefused(shorter, "PERSON_BLOCKED");
  mock.timers.enable({ apis: ["Date"], now: inDays(10).getTime() });
  try {
    await undoRefused(shorter, "PERSON_BLOCKED");
  } finally {
    mock.timers.reset();
  }
  await refused({ action: "move", ...row1, lastDay: dayIn(9) }, "PERSON_BLOCKED");
  await refused({ action: "move", ...row1, lastDay: "none" }, "PERSON_BLOCKED");
  // Less is always possible.
  await done({ action: "move", ...row1, lastDay: dayIn(2) });
  assert.equal(await ends(id), inDays(3).toISOString());

  const banned = await person({ role: "banned" });
  await row(banned, "rails_gift", "7:2", { ends: inDays(-3) });
  const over = { email: banned.email, source: "rails_gift", sourceId: "7:2" };
  await refused({ action: "move", ...over, lastDay: dayIn(9) }, "PERSON_UNAVAILABLE");
});

void test("an undo finds the account after its address changed", async () => {
  const buyer = await person();
  await bought(buyer, "1401", "10");
  const plan = await done({ action: "end", ...purchase(buyer, "1401") });
  await db.query("UPDATE egghead_User SET email = 'moved@example.invalid' WHERE id = ?", [
    buyer.userId,
  ]);
  await undone(plan);
  assert.equal(await opens(buyer, 10), true);
});

// --- What is refused before anything is read ----------------------------------------

void test("days and words nobody can use", async () => {
  const guest = await person();
  const gift = await row(guest, "rails_gift", "5:1", { ends: inDays(30) });
  const move = { action: "move", email: guest.email, source: "rails_gift", sourceId: "5:1" };
  await refused({ ...move, lastDay: dayIn(-1) }, "DATE_UNUSABLE");
  await refused({ ...move, lastDay: "2038-01-17" }, "DATE_UNUSABLE");
  await refused({ ...move, lastDay: "2036-02-30" }, "INPUT_INVALID");
  const reasons = [
    "no",
    "asked by person@example.invalid",
    "refund of ch_3ABCDEFGH",
    "ended sub_1ABCDEFGH today",
  ];
  await mapInOrder(reasons, (reason) =>
    refused({ ...move, lastDay: dayIn(60), reason }, "INPUT_INVALID"),
  );
  await refused({ ...move, lastDay: dayIn(60), supportReference: "a b" }, "INPUT_INVALID");
  // Never a list, and never both.
  await refused({ ...move, lastDay: dayIn(60), companyTeam: "7" }, "INPUT_INVALID");
  await refused({ action: "end", companyTeam: ["7", "8"] }, "INPUT_INVALID");
  await refused({ action: "end", email: guest.email }, "INPUT_INVALID");
  await refused({ ...move, action: "end", source: "course_copy_merge" }, "INPUT_INVALID");
  assert.equal(await ends(gift), inDays(30).toISOString());
  // It had no end, so any day is less than that.
  await bought(guest, "1998", "10");
  const dated = await dryRun({
    action: "move",
    ...purchase(guest, "1998"),
    lastDay: "2037-12-31",
  });
  assert.equal(dated.result["takesAway"], true);
  assert.equal((await apply(dated, null)).refused, "CONFIRMATION_MISSING");
  // Today still counts: they have it to the end of the day.
  await done({ ...move, lastDay: dayIn(0) });
  assert.equal(await ends(gift), inDays(1).toISOString());
});

void test("the list says what there is, in a private file only", async () => {
  const member = await person();
  await bought(member, "1501", "10");
  await row(member, "rails_gift", "6:1", { closed: true });
  await seat(member, "78", { ends: inDays(30) });
  const { folder, plan } = await files();
  const look = (request: object) => save(folder, { version: 1, action: "look", ...request });
  const path = await look({ email: member.email });
  assert.deepEqual(await run(["--request", path, "--plan", plan]), {
    mode: "look",
    people: 1,
    rows: 3,
    seats: 0,
    refused: null,
  });
  const listed = z
    .object({ rows: z.array(z.object({ sourceType: z.string(), sourceId: z.string() })) })
    .parse(JSON.parse(await readFile(plan, "utf8")));
  assert.deepEqual(
    listed.rows.map((found) => found.sourceId).toSorted((a, b) => a.localeCompare(b)),
    [`78:${member.rails}`, "1501", "6:1"].toSorted((a, b) => a.localeCompare(b)),
  );
  const team = await files();
  await look({ companyTeam: "78" });
  assert.equal((await run(["--request", path, "--plan", team.plan])).refused, null);
  assert.equal(
    (await run(["--request", path, "--plan", team.plan, "--apply"])).refused,
    "INPUT_INVALID",
  );
});

void test("only with the approval, and only the plan somebody read", async () => {
  const buyer = await person();
  const id = await bought(buyer, "1601", "10");
  const plan = await dryRun({ action: "end", ...purchase(buyer, "1601") });
  const args = applyArgs(plan);
  delete process.env[APPROVAL];
  await assert.rejects(runMemberAccess([...args, ...target], connect), /APPROVAL_REQUIRED/);
  await assert.rejects(
    runMemberAccess([...args, "--database", "another", "--branch", "main"], connect),
    /WRONG_DATABASE/,
  );
  const wrong = args.map((arg) => (arg === plan.sha ? "0".repeat(64) : arg));
  assert.equal((await run(wrong)).refused, "PLAN_MISMATCH");
  // Another plan for the same request, a day later.
  const text = await readFile(plan.files.plan, "utf8");
  const old = { ...parsePlanText(text, plan.sha), createdAt: "2026-01-01T00:00:00.000Z" };
  await writeFile(plan.files.plan, planText(old));
  const late = args.map((arg) => (arg === plan.sha ? bridgeHash(planText(old)) : arg));
  assert.equal((await run(late)).refused, "PLAN_EXPIRED");
  assert.equal(await isClosed(id), false);
});

void test("a last day that is over by the time it would be written", async () => {
  const guest = await person();
  const gift = { email: guest.email, source: "rails_gift", sourceId: "8:1" };
  const id = await row(guest, "rails_gift", "8:1", { ends: inDays(30) });
  const midnight = inDays(1).getTime();
  const [evening, morning] = [midnight - 600_000, midnight + 600_000];
  mock.timers.enable({ apis: ["Date"], now: evening });
  try {
    const today = await dryRun({ action: "move", ...gift, lastDay: dayIn(0) });
    // Midnight comes while it waits for the locks.
    const slow: Connect = async (options) => {
      const deps = await connect(options);
      const query = deps.db.query.bind(deps.db);
      Reflect.set(deps.db, "query", (sql: string, values: unknown[]) => {
        if (sql.includes("FOR UPDATE")) mock.timers.setTime(morning);
        return query(sql, values);
      });
      return deps;
    };
    assert.equal((await apply(today, undefined, slow)).refused, "DATE_UNUSABLE");
    assert.equal((await apply(today)).refused, "DATE_UNUSABLE");
  } finally {
    mock.timers.reset();
  }
  assert.equal(await ends(id), inDays(30).toISOString());

  // An undo puts back a day that is over, too. That is what was there.
  const old = await row(guest, "rails_gift", "8:2", { ends: inDays(-3) });
  const longer = await done({ action: "move", ...gift, sourceId: "8:2", lastDay: dayIn(9) });
  await undone(longer);
  assert.equal(await ends(old), inDays(-3).toISOString());
});

void test("something changed since the dry run", async () => {
  const buyer = await person();
  const first = await bought(buyer, "1701", "10");
  const plan = await dryRun({ action: "end", ...purchase(buyer, "1701") });
  const second = await secondRow(buyer, "1701", "11", first);
  assert.equal((await apply(plan)).refused, "PLAN_MISMATCH");
  assert.deepEqual([await isClosed(first), await isClosed(second)], [false, false]);
});

void test("a lost answer to the commit is found out by the same command", async () => {
  const buyer = await person();
  await bought(buyer, "1801", "10");
  const plan = await dryRun({ action: "end", ...purchase(buyer, "1801") });
  const losing =
    (saves: boolean): Connect =>
    async (options) => {
      const deps = await connect(options);
      const commit = deps.db.commit.bind(deps.db);
      deps.db.commit = async () => {
        if (saves) await commit();
        else await deps.db.rollback();
        throw new Error("lost, quoting person-1@example.invalid");
      };
      return deps;
    };
  assert.equal((await apply(plan, undefined, losing(false))).refused, "COMMIT_UNKNOWN");
  assert.equal(await opens(buyer, 10), true);
  assert.equal((await apply(plan, undefined, losing(true))).refused, "COMMIT_UNKNOWN");
  assert.equal(await opens(buyer, 10), false);
  assert.equal((await apply(plan))["already"], true);
});

void test("half a change is never saved", async () => {
  const buyer = await person();
  const first = await bought(buyer, "1901", "10");
  const second = await secondRow(buyer, "1901", "11", first);
  const plan = await dryRun({ action: "end", ...purchase(buyer, "1901") });
  const breaking =
    (error: Error): Connect =>
    async (options) => {
      const deps = await connect(options);
      const query = deps.db.query.bind(deps.db);
      let writes = 0;
      Reflect.set(deps.db, "query", async (sql: string, values: unknown[]) => {
        if (sql.startsWith("UPDATE") && ++writes === 2) throw error;
        return query(sql, values);
      });
      return deps;
    };
  const broken = new Error("the connection is gone, quoting person-1@example.invalid");
  assert.equal((await apply(plan, undefined, breaking(broken))).refused, "UNEXPECTED_FAILURE");
  const deadlock = Object.assign(new Error("Deadlock"), { errno: 1213 });
  assert.equal((await apply(plan, undefined, breaking(deadlock))).refused, "TRY_AGAIN");
  assert.deepEqual([await isClosed(first), await isClosed(second)], [false, false]);
  assert.equal((await apply(plan)).refused, null);
});

void test("a row that turns up while it waits isn't left open", async () => {
  const buyer = await person();
  const first = await bought(buyer, "1961", "10");
  const plan = await dryRun({ action: "end", ...purchase(buyer, "1961") });
  await db.beginTransaction();
  await db.query("SELECT id FROM egghead_User WHERE id = ? FOR UPDATE", [buyer.userId]);
  const waiting = apply(plan);
  await new Promise((resolve) => {
    setTimeout(resolve, 300);
  });
  await secondRow(buyer, "1961", "11", first);
  await db.commit();
  assert.equal((await waiting).refused, "PLAN_MISMATCH");
  assert.equal(await isClosed(first), false);
});

void test("two at once: the second one finds out", async () => {
  const buyer = await person();
  const id = await bought(buyer, "1951", "10", { ends: inDays(30) });
  const longer = await dryRun({
    action: "move",
    ...purchase(buyer, "1951"),
    lastDay: dayIn(90),
  });
  const closing = await dryRun({ action: "end", ...purchase(buyer, "1951") });
  // Somebody else holds the person, and changes the row before letting go.
  await db.beginTransaction();
  await db.query("SELECT id FROM egghead_User WHERE id = ? FOR UPDATE", [buyer.userId]);
  await db.query(
    "UPDATE egghead_Entitlement SET metadata = JSON_SET(metadata, '$.byHand', 'theirs') WHERE id = ?",
    [id],
  );
  const waiting = apply(longer);
  await new Promise((resolve) => {
    setTimeout(resolve, 300);
  });
  await db.commit();
  assert.equal((await waiting).refused, "PLAN_MISMATCH");
  assert.equal((await apply(closing)).refused, "PLAN_MISMATCH");
  assert.equal(await ends(id), inDays(30).toISOString());
});

// --- A plan that is over at Stripe ------------------------------------------------

type StripePlan = {
  id: string;
  customer: string;
  livemode: boolean;
  status: string;
  ended_at: number | null;
  cancel_at_period_end?: boolean;
};
const HOUR_AGO = Math.floor(Date.now() / 1000) - 3600;
const down = () => {
  throw new Error("synthetic outage quoting person-1@example.invalid");
};
const notThere = () => {
  throw Object.assign(new Error("No such customer, quoting person-1@example.invalid"), {
    code: "resource_missing",
  });
};
type Line = { amount: number; end: number; off?: number };
type Invoice = { lines: Line[]; more?: boolean };
/** A Stripe that can only be read: one plan, what was paid for it, and what else its customer
 * and other customers have. Nothing says which product any of them is for. */
function stripeWith(plan: Partial<StripePlan> | null, others: Partial<StripePlan>[] = []) {
  const state = {
    plan,
    others,
    customers: new Map<string, Partial<StripePlan>[]>(),
    /** What was paid for the plan itself, and for any other, by its id. */
    invoices: [] as Invoice[],
    paidFor: new Map<string, Invoice[]>(),
    /** All lines of an invoice with more of them than a list shows. Null: no answer. */
    lines: [] as Line[] | null,
    more: false,
    asked: 0,
    looked: [] as string[],
    plans: [] as string[],
  };
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  const full = (one: Partial<StripePlan>, id: string) => ({
    id,
    customer: "cus_synthetic",
    livemode: false,
    status: "canceled",
    ended_at: HOUR_AGO,
    ...one,
  });
  const asStripe = (lines: Line[]) =>
    lines.map(({ amount, end, off }) => ({
      amount,
      discount_amounts: off === undefined ? null : [{ amount: off, discount: "di_synthetic" }],
      period: { start: HOUR_AGO, end },
    }));
  let itself = "";
  Object.assign(stripe.subscriptions, {
    retrieve: async (id: string) => {
      state.asked += 1;
      itself = id;
      return state.plan ? full(state.plan, id) : down();
    },
    list: async ({ customer, status }: { customer: string; status: string }) => {
      assert.equal(status, "all");
      state.looked.push(customer);
      const own =
        customer === "cus_synthetic" ? [{ id: itself, ...state.plan }, ...state.others] : null;
      const found = own ?? state.customers.get(customer) ?? notThere();
      return { has_more: state.more, data: found.map((one, n) => full(one, `sub_Listed${n}`)) };
    },
    update: async () => assert.fail("this command never writes to Stripe"),
    cancel: async () => assert.fail("this command never writes to Stripe"),
  });
  Object.assign(stripe.invoices, {
    list: async ({ subscription, status }: { subscription: string; status: string }) => {
      assert.match(subscription, /^sub_/);
      assert.equal(status, "paid");
      state.plans.push(subscription);
      const own = subscription === itself ? state.invoices : [];
      const data = (state.paidFor.get(subscription) ?? own).map(({ lines, more }, n) => ({
        id: `in_${n}`,
        total: lines.reduce((sum, line) => sum + line.amount - (line.off ?? 0), 0),
        lines: { has_more: more === true, data: asStripe(lines) },
      }));
      return { has_more: false, data };
    },
    listLineItems: (id: string) => {
      assert.match(id, /^in_\d$/);
      return {
        autoPagingToArray: async ({ limit }: { limit: number }) =>
          asStripe(state.lines ?? down()).slice(0, limit),
      };
    },
  });
  const how: Connect = async ({ stripe: needed, ...options }) => {
    assert.equal(needed, true);
    return { ...(await connectWithoutStripe({ ...options, approval: APPROVAL })), stripe };
  };
  return { how, state };
}

/** Stripe's customer of somebody here. */
const paysAs = (who: Person, customer: string) =>
  db.query(
    "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier) VALUES (?, ?, 'account', ?)",
    [`customer-${++sequence}`, who.userId, customer],
  );
const mapPlan = (sourceId: string, id: string) =>
  db.query("INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)", [
    id,
    sourceId,
  ]);
const leaves = (who: Person) =>
  db.query(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.hasAccountMemberRole', false) WHERE userId = ?",
    [who.userId],
  );
const memberOf = (who: Person, team: string, seated: boolean) =>
  db.query(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, userId, invitedById, fields) VALUES (?, ?, ?, ?, ?)",
    [
      `membership-${++sequence}`,
      team,
      who.userId,
      who.userId,
      JSON.stringify({ hasAccountMemberRole: seated, hasAccountOwnerRole: !seated }),
    ],
  );
/** A team as the import made it: a row for the team, and one for each seat. */
async function oldTeam() {
  const number = String(70_000 + ++sequence);
  const organizationId = `org-${number}`;
  const until = inDays(120);
  const [owner, mate, late] = [await person(), await person(), await person()];
  await mapPlan(number, `sub_Old${number}`);
  const source = "rails_account_subscription";
  const shared = await row(null, source, number, { organizationId, ends: until });
  const own = await row(mate, source, number, { organizationId, ends: until });
  await memberOf(owner, organizationId, false);
  await memberOf(mate, organizationId, true);
  // On the team by the role alone.
  await memberOf(late, organizationId, true);
  return { number, until, owner, mate, late, shared, own, end: { action: "end", oldPlan: number } };
}

void test("a plan that is over at Stripe ends for everybody on it, and an undo puts it back", async () => {
  const team = await oldTeam();
  const other = await oldTeam();
  // The same number, but a plan bought here.
  const here = await person();
  const bystander = await row(here, "stripe_subscription", team.number, { ends: inDays(9) });
  const { how, state } = stripeWith({});
  const plan = await dryRun(team.end, how);
  const line = {
    source: "rails_account_subscription",
    from: team.until.toISOString(),
    to: "closed",
  };
  assert.deepEqual(plan.result, {
    mode: "dry-run",
    action: "end",
    undo: false,
    planSha256: plan.sha,
    takesAway: true,
    confirm: team.number,
    people: 2,
    leftOut: 0,
    rows: [line, line],
    alsoHas: [],
    refused: null,
  });
  const saved = parsePlanText(await readFile(plan.files.plan, "utf8"), plan.sha);
  assert.deepEqual(
    saved.people.map(({ email }) => email).toSorted(),
    [team.mate.email, team.late.email].toSorted(),
  );
  assert.deepEqual(
    [saved.oldPlan, saved.companyTeam, saved.stripe],
    [
      team.number,
      null,
      { status: "canceled", endedAt: new Date(HOUR_AGO * 1000).toISOString(), paidTo: null },
    ],
  );
  // The owner has no seat, so nothing changes for them, and they aren't in the list.
  const access = () => mapInOrder([team.mate, team.late, team.owner], (who) => opens(who));
  assert.equal((await apply(plan, null, how)).refused, "CONFIRMATION_MISSING");
  assert.equal((await apply(plan, other.number, how)).refused, "CONFIRMATION_MISSING");
  assert.deepEqual(await access(), [true, true, false]);

  // Stripe is asked again right before the change.
  const before = state.asked;
  assert.equal((await apply(plan, undefined, how))["state"], "done");
  assert.equal(state.asked, before + 1);
  assert.deepEqual(await access(), [false, false, false]);
  assert.deepEqual([await isClosed(team.shared), await isClosed(team.own)], [true, true]);
  assert.deepEqual([await opens(other.mate), await opens(other.late)], [true, true]);
  assert.equal(await isClosed(bystander), false);
  // Already done: it says so, whatever Stripe says by now.
  state.plan = null;
  assert.equal((await apply(plan, undefined, how))["already"], true);

  // An undo doesn't ask Stripe: `connect` refuses to be asked for it.
  const undo = await undone(plan);
  // It takes nothing away. The command in the runbook has `--confirm` all the same.
  assert.deepEqual([undo.confirm, undo.result["takesAway"]], [team.number, false]);
  assert.deepEqual(await access(), [true, true, false]);
  assert.equal(await ends(team.own), team.until.toISOString());
  await undoRefused(plan, "CHANGED_SINCE");
});

void test("an undo leaves out who was blocked since, and stops when somebody joined since", async () => {
  const team = await oldTeam();
  const { how } = stripeWith({ status: "incomplete_expired", ended_at: null });
  const plan = await dryRun(team.end, how);
  assert.equal((await apply(plan, undefined, how))["state"], "done");
  const joined = await row(await person(), "rails_account_subscription", team.number, {
    ends: inDays(9),
  });
  await undoRefused(plan, "CHANGED_SINCE");
  await db.query("DELETE FROM egghead_Entitlement WHERE id = ?", [joined]);
  await block(team.mate.email);
  const undo = await undone(plan);
  const { people, leftOut, noAccess } = undo.result;
  assert.deepEqual({ people, leftOut, noAccess }, { people: 1, leftOut: 1, noAccess: 1 });
  assert.deepEqual([await isClosed(team.shared), await isClosed(team.own)], [false, true]);
});

const planOf = async (plan: Dry) =>
  parsePlanText(await readFile(plan.files.plan, "utf8"), plan.sha);
const ids = (people: readonly { userId: string }[] | undefined) =>
  people?.map(({ userId }) => userId).toSorted();

void test("somebody blocked who only had a seat isn't said to get access back", async () => {
  const team = await oldTeam();
  const { how } = stripeWith({});
  const plan = await dryRun(team.end, how);
  await apply(plan, undefined, how);
  await block(team.late.email);
  const saved = await planOf(await undone(plan));
  assert.deepEqual(
    [ids(saved.people), ids(saved.leftOut), ids(saved.noAccess)],
    [[team.mate.userId], [], [team.late.userId]],
  );
  assert.deepEqual([await isClosed(team.shared), await isClosed(team.own)], [false, false]);
});

void test("a ban closes somebody's own row, but their seat still counts, and the undo says so", async () => {
  const team = await oldTeam();
  const { how } = stripeWith({});
  const plan = await dryRun(team.end, how);
  await apply(plan, undefined, how);
  await db.query("UPDATE egghead_User SET role = 'banned' WHERE id = ?", [team.mate.userId]);
  const saved = await planOf(await undone(plan));
  assert.deepEqual(
    [ids(saved.people), ids(saved.leftOut), ids(saved.noAccess)],
    [[team.mate.userId, team.late.userId].toSorted(), [team.mate.userId], []],
  );
  // What the lessons ask: a ban doesn't count here.
  assert.deepEqual([await opens(team.mate), await isClosed(team.own)], [true, true]);
});

void test("somebody banned who can't sign in either isn't said to get access back", async () => {
  const team = await oldTeam();
  const { how } = stripeWith({});
  const plan = await dryRun(team.end, how);
  await apply(plan, undefined, how);
  await db.query("UPDATE egghead_User SET role = 'banned', email = 'not an address' WHERE id = ?", [
    team.late.userId,
  ]);
  const saved = await planOf(await undone(plan));
  assert.deepEqual(
    [ids(saved.people), ids(saved.leftOut), ids(saved.noAccess)],
    [[team.mate.userId], [], [team.late.userId]],
  );
});

void test("an undo names whoever had access only by a row that stays closed", async () => {
  const { how } = stripeWith({});
  const closeShared = (id: string) =>
    db.query("UPDATE egghead_Entitlement SET deletedAt = '2026-01-01' WHERE id = ?", [id]);
  // The shared row was closed before. The row of one of them opens for the other one.
  const team = await oldTeam();
  await closeShared(team.shared);
  const third = await person();
  const alone = await row(third, "rails_account_subscription", team.number, { ends: team.until });
  const everybody = () => mapInOrder([team.mate, team.late, third], (who) => opens(who));
  assert.deepEqual(await everybody(), [true, true, true]);
  const plan = await dryRun(team.end, how);
  await apply(plan, undefined, how);
  await block(team.mate.email);
  const saved = await planOf(await undone(plan));
  assert.deepEqual(
    [ids(saved.people), ids(saved.leftOut), ids(saved.noAccess)],
    [[third.userId], [team.mate.userId], [team.mate.userId, team.late.userId].toSorted()],
  );
  assert.deepEqual([await isClosed(team.own), await isClosed(alone)], [true, false]);
  assert.deepEqual(await everybody(), [false, false, true]);

  // No other row is left: nothing would come back, and it says so.
  const last = await oldTeam();
  await closeShared(last.shared);
  const ended = await dryRun(last.end, how);
  assert.deepEqual(
    ids((await planOf(ended)).people),
    [last.mate.userId, last.late.userId].toSorted(),
  );
  await apply(ended, undefined, how);
  await block(last.mate.email);
  await undoRefused(ended, "NOBODY_TO_RESTORE");
  assert.equal(await isClosed(last.own), true);
});

void test("a row that opens for others, too, isn't ended or moved for one person", async () => {
  const organizationId = `org-${++sequence}`;
  const [who, other] = [await person(), await person()];
  await memberOf(who, organizationId, true);
  const gift = await row(who, "rails_gift", "88:1", { organizationId, ends: inDays(40) });
  const one = { email: who.email, source: "rails_gift", sourceId: "88:1" };
  // Somebody who only owns the team has nothing from it.
  await memberOf(other, organizationId, false);
  const plan = await dryRun({ action: "end", ...one });
  await db.query(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.hasAccountMemberRole', true) WHERE userId = ?",
    [other.userId],
  );
  assert.equal(await opens(other), true);
  await refused({ action: "end", ...one }, "OPENS_FOR_OTHERS");
  await refused({ action: "move", ...one, lastDay: dayIn(9) }, "OPENS_FOR_OTHERS");
  assert.equal((await apply(plan)).refused, "OPENS_FOR_OTHERS");
  assert.deepEqual([await isClosed(gift), await opens(other)], [false, true]);
  // Their other rows are nobody else's.
  await bought(who, "8801", "10");
  await done({ action: "end", ...purchase(who, "8801") });

  // The same for a whole company team.
  const member = await person();
  const seated = await seat(member, "8800", { ends: inDays(30) });
  await db.query("UPDATE egghead_Entitlement SET organizationId = ? WHERE id = ?", [
    organizationId,
    seated,
  ]);
  await refused({ action: "end", companyTeam: "8800" }, "OPENS_FOR_OTHERS");

  // An undo puts back what was there, whoever has a seat by now.
  await leaves(other);
  const closing = await dryRun({ action: "end", ...one });
  assert.equal((await apply(closing))["state"], "done");
  await memberOf(await person(), organizationId, true);
  await undone(closing);
  assert.equal(await isClosed(gift), false);
});

void test("an undo works when nobody is left to list", async () => {
  // Everybody has left since.
  const gone = await oldTeam();
  const { how } = stripeWith({});
  const ended = await dryRun(gone.end, how);
  await apply(ended, undefined, how);
  await mapInOrder([gone.mate, gone.late], leaves);
  await block(gone.mate.email);
  const undo = await undone(ended);
  const { people, nobodyListed, leftOut, noAccess } = undo.result;
  assert.deepEqual(
    { people, nobodyListed, leftOut, noAccess },
    { people: 0, nobodyListed: true, leftOut: 1, noAccess: 1 },
  );
  assert.deepEqual([await isClosed(gone.shared), await isClosed(gone.own)], [false, true]);

  // A plan with a shared row only, and nobody has a seat: it ends, and comes back.
  const empty = await oldTeam();
  await db.query("DELETE FROM egghead_Entitlement WHERE id = ?", [empty.own]);
  await mapInOrder([empty.mate, empty.late], leaves);
  const plan = await dryRun(empty.end, how);
  assert.deepEqual([plan.result["people"], plan.result["nobodyListed"]], [0, true]);
  assert.equal((await apply(plan, undefined, how))["state"], "done");
  assert.equal(await isClosed(empty.shared), true);
  await undone(plan);
  assert.equal(await isClosed(empty.shared), false);
});

void test("the list has only people whose access changes, and what each of them keeps", async () => {
  const { how } = stripeWith({});
  // The shared row is closed already, and one of the two still has a row of their own. It
  // names the team, so it opens for the other one, too, and both lose access.
  const half = await oldTeam();
  await db.query("UPDATE egghead_Entitlement SET deletedAt = '2026-01-01' WHERE id = ?", [
    half.shared,
  ]);
  const both = () => mapInOrder([half.mate, half.late], (who) => opens(who));
  assert.deepEqual(await both(), [true, true]);
  const rest = await dryRun(half.end, how);
  assert.deepEqual(
    ids((await planOf(rest)).people),
    [half.mate.userId, half.late.userId].toSorted(),
  );
  await apply(rest, undefined, how);
  assert.deepEqual(await both(), [false, false]);
  // Without the team's number, as for somebody who joined since, it opens only for them.
  const alone = await oldTeam();
  await db.query("UPDATE egghead_Entitlement SET deletedAt = '2026-01-01' WHERE id = ?", [
    alone.shared,
  ]);
  await db.query("UPDATE egghead_Entitlement SET organizationId = NULL WHERE id = ?", [alone.own]);
  assert.deepEqual(ids((await planOf(await dryRun(alone.end, how))).people), [alone.mate.userId]);

  // A row whose day is over closes too, and says so. It gave nobody anything.
  const team = await oldTeam();
  const over = await row(await person(), "rails_account_subscription", team.number, {
    ends: inDays(-3),
  });
  // One has a course of their own and a seat elsewhere, and a third row that is over.
  const elsewhere = await oldTeam();
  await memberOf(team.mate, `org-${elsewhere.number}`, true);
  await bought(team.mate, "7701", "10");
  await row(team.mate, "rails_gift", "77:1", { ends: inDays(-1) });
  // A course of theirs that opens in one country only.
  await row(team.mate, "rails_sellable_purchase", "7703", {
    type: COURSE,
    metadata: { sellableType: "Playlist", sellableId: "11", restrictedToCountry: "BR" },
  });
  // None of these opens anything: a team they own and have no seat on, an old role nobody
  // could place, and a purchase without a course.
  await memberOf(team.late, `org-${elsewhere.number}`, false);
  await row(team.late, "rails_user_role", "pro:1", { type: "egghead_legacy_pro_quarantine" });
  await row(team.late, "rails_sellable_purchase", "7702", { type: COURSE });
  const plan = await dryRun(team.end, how);
  const saved = await planOf(plan);
  assert.deepEqual(ids(saved.people), [team.mate.userId, team.late.userId].toSorted());
  assert.deepEqual(
    z.array(z.object({ ranOut: z.boolean().optional() })).parse(plan.result["rows"]),
    saved.changes.map(({ row: changed }) => (changed.id === over ? { ranOut: true } : {})),
  );
  const sources = ["rails_account_subscription", "rails_sellable_purchase"];
  // The other team has a row of its own and one for a seat. That's one thing to keep.
  const keeps = [
    { source: sources[1], type: COURSE, expiresAt: null, country: "BR" },
    { source: sources[0], type: PRO, expiresAt: elsewhere.until.toISOString() },
    { source: sources[1], type: COURSE, expiresAt: null },
  ];
  assert.deepEqual(saved.keeps, [{ userId: team.mate.userId, rows: keeps }]);
  assert.deepEqual(plan.result["alsoHas"], sources);
  await apply(plan, undefined, how);
  assert.deepEqual([await isClosed(over), await opens(team.mate)], [true, true]);
  assert.equal(await opens(team.late), false);
});

void test("any plan that runs stops it, whoever of them pays and whatever it is for", async () => {
  const team = await oldTeam();
  const { how, state } = stripeWith({});
  const left = await person();
  await memberOf(left, `org-${team.number}`, false);
  await leaves(left);
  await db.query(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.hasAccountOwnerRole', false) WHERE userId = ?",
    [left.userId],
  );
  // Not on the team any more, and somebody who never was.
  await paysAs(left, "cus_Left");
  await paysAs(await person(), "cus_Stranger");
  const payers: [Person, string][] = [
    [team.owner, "cus_Owner"],
    [team.mate, "cus_Mate"],
    [team.late, "cus_Late"],
  ];
  await mapInOrder(payers, async ([who, customer]) => {
    await paysAs(who, customer);
    // Stripe doesn't know this customer: that's no answer.
    await refused(team.end, "STRIPE_UNCLEAR", how);
    await mapInOrder(["active", "past_due", "unpaid", "trialing", "paused"], async (status) => {
      state.customers.set(customer, [{ status, ended_at: null }]);
      await refused(team.end, "ANOTHER_PLAN_RUNS", how);
    });
    state.customers.set(customer, [{}, { status: "incomplete_expired", ended_at: null }]);
  });
  state.looked = [];
  await dryRun(team.end, how);
  assert.deepEqual(state.looked.toSorted(), ["cus_Late", "cus_Mate", "cus_Owner", "cus_synthetic"]);
  // The owner is found, too, when only somebody's own row is still open.
  await db.query("UPDATE egghead_Entitlement SET deletedAt = '2026-01-01' WHERE id = ?", [
    team.shared,
  ]);
  await db.query("UPDATE egghead_Entitlement SET organizationId = NULL WHERE id = ?", [team.own]);
  state.customers.set("cus_Owner", [{ status: "active", ended_at: null }]);
  await refused(team.end, "ANOTHER_PLAN_RUNS", how);
});

const paid = (...until: number[]) => until.map((end) => ({ amount: 15_000, end }));
void test("a plan that was paid for longer doesn't end", async () => {
  const team = await oldTeam();
  const { how, state } = stripeWith({});
  const seconds = (days: number) => inDays(days).getTime() / 1000;
  const [before, later] = [seconds(-30), seconds(40)];
  const day = inDays(40).toISOString().slice(0, 10);
  state.invoices = [{ lines: paid(before, later) }, { lines: paid(before) }];
  assert.equal((await refused(team.end, "PAID_FOR_LONGER", how))["paidTo"], day);
  // Credit from a bigger plan paid for it: the invoice is over nothing, or less.
  state.invoices = [{ lines: [{ amount: -20_000, end: before }, ...paid(later)] }];
  assert.equal((await refused(team.end, "PAID_FOR_LONGER", how))["paidTo"], day);
  state.invoices = [{ lines: [{ amount: 15_000, end: later, off: 14_999 }] }];
  await refused(team.end, "PAID_FOR_LONGER", how);
  // Nothing was paid for the longer one: a trial, a discount of all of it, a credit.
  state.invoices = [
    {
      lines: [
        { amount: 0, end: later },
        { amount: 15_000, end: later, off: 15_000 },
        { amount: -500, end: later },
      ],
    },
    { lines: paid(before) },
  ];
  const saved = await planOf(await dryRun(team.end, how));
  assert.equal(saved.stripe?.paidTo, inDays(-30).toISOString());
  // An invoice with more lines than the list shows.
  state.invoices = [{ lines: paid(before), more: true }];
  const many = Array.from({ length: 250 }, () => before);
  state.lines = paid(...many, later);
  assert.equal((await refused(team.end, "PAID_FOR_LONGER", how))["paidTo"], day);
  state.lines = null;
  await refused(team.end, "STRIPE_FAILED", how);
  // It doesn't read on for ever.
  state.lines = paid(...Array.from({ length: 10_000 }, () => before));
  await refused(team.end, "STRIPE_UNCLEAR", how);
  // Many lines alone stop nothing.
  state.lines = paid(...many);
  await dryRun(team.end, how);

  // Another plan that is over, and was paid for longer: of the same customer, and of the owner.
  await paysAs(team.owner, "cus_Yearly");
  state.customers.set("cus_Yearly", [{ id: "sub_Yearly" }]);
  state.others = [{ id: "sub_Second" }];
  await mapInOrder(["sub_Yearly", "sub_Second"], async (id) => {
    state.paidFor.set(id, [{ lines: paid(later) }]);
    assert.equal((await refused(team.end, "PAID_FOR_LONGER", how))["paidTo"], day);
    state.paidFor.set(id, [{ lines: paid(before) }]);
  });
  state.plans = [];
  const last = await planOf(await dryRun(team.end, how));
  // Each plan is asked about once, and the file has the day of the one that ends.
  const itself = `sub_Old${team.number}`;
  assert.deepEqual(state.plans.toSorted(), ["sub_Second", "sub_Yearly", itself].toSorted());
  assert.equal(last.stripe?.paidTo, inDays(-30).toISOString());
});

void test("a receipt from before plans could end still loads, with the same hash", async () => {
  const text = await file("./fixtures/member-access-receipt-v1.json");
  const receipt = accessReceiptSchema.parse(JSON.parse(text));
  assert.equal(
    bridgeHash(planText(receipt.plan)),
    "699af9df63129d62b6140787b2b15d9995a3dcda7f972b4666467b1da417031b",
  );
  assert.equal(receipt.planSha256, bridgeHash(planText(receipt.plan)));
  // And the same change of a company team still makes the same plan, to the letter.
  const { plan, request } = receipt;
  const { createdAt, changeId, target: where, live } = plan;
  const draft = { createdAt, changeId, target: where, live };
  const facts = {
    people: plan.people.map((who) => ({
      ...who,
      unavailable: false,
      noSignIn: false,
      blocked: false,
    })),
    rows: plan.changes.map(({ row: one, before }) => {
      assert(before);
      return { ...one, state: before };
    }),
    ended: null,
    seated: [],
    opened: [],
    team: [],
    seats: [],
    courseExists: false,
  };
  assert.equal(planText(draftPlan(draft, request, null, facts)), planText(plan));
  // Only a plan can be without people.
  const nobody = planText({ ...plan, people: [] });
  assert.throws(() => parsePlanText(nobody, bridgeHash(nobody)), { code: "PLAN_MISMATCH" });
});

void test("a plan doesn't end unless Stripe says clearly that it's over", async () => {
  const team = await oldTeam();
  const inAnHour = Math.floor(Date.now() / 1000) + 3600;
  const cases: [string, Partial<StripePlan> | null, Partial<StripePlan>[]?][] = [
    ...["active", "past_due", "unpaid", "trialing", "paused", "incomplete"].map(
      (status): [string, Partial<StripePlan>] => ["PLAN_STILL_RUNS", { status, ended_at: null }],
    ),
    ["PLAN_STILL_RUNS", { status: "active", ended_at: null, cancel_at_period_end: true }],
    ["STRIPE_UNCLEAR", { ended_at: null }],
    ["STRIPE_UNCLEAR", { ended_at: inAnHour }],
    ["STRIPE_UNCLEAR", { livemode: true }],
    ["STRIPE_UNCLEAR", { id: "sub_Another" }],
    ["ANOTHER_PLAN_RUNS", {}, [{ status: "active", ended_at: null }]],
    ["ANOTHER_PLAN_RUNS", {}, [{ status: "past_due", ended_at: null }]],
    ["STRIPE_FAILED", null],
  ];
  await mapInOrder(cases, async ([code, plan, others]) => {
    await refused(team.end, code, stripeWith(plan, others).how);
  });
  const many = stripeWith({});
  many.state.more = true;
  await refused(team.end, "STRIPE_UNCLEAR", many.how);
  // A plan the customer had before, and that is over too, changes nothing.
  await dryRun(team.end, stripeWith({}, [{ ended_at: HOUR_AGO }]).how);
  assert.equal(await opens(team.mate), true);
});

void test("a plan without one real plan at Stripe stops it, and nobody is asked", async () => {
  const { how, state } = stripeWith({});
  const cases: [string, string | null][] = [
    ["61001", null],
    ["61002", "sub_gift_not_in_stripe_9"],
    ["61003", "sub_not_in_stripe_9"],
  ];
  await mapInOrder(cases, async ([number, id]) => {
    const who = await person();
    await row(who, "rails_account_subscription", number, { ends: inDays(9) });
    if (id) await mapPlan(number, id);
    await refused({ action: "end", oldPlan: number }, "STRIPE_UNCLEAR", how);
    assert.equal(await opens(who), true);
  });
  assert.equal(state.asked, 0);
  // It's over, and nobody has anything from it.
  await mapPlan("61004", "sub_Empty1");
  await refused({ action: "end", oldPlan: "61004" }, "NOTHING_OPEN", how);
  const who = await person();
  await row(who, "rails_account_subscription", "61004", { ends: inDays(-1) });
  await refused({ action: "end", oldPlan: "61004" }, "NOTHING_OPEN", how);
});

void test("what changed between the dry run of a plan and its apply stops it", async () => {
  const team = await oldTeam();
  const { how, state } = stripeWith({});
  const plan = await dryRun(team.end, how);
  const stopped = async (code: string) => {
    assert.equal((await apply(plan, undefined, how)).refused, code);
    assert.deepEqual([await isClosed(team.shared), await isClosed(team.own)], [false, false]);
  };
  state.plan = { status: "active", ended_at: null };
  await stopped("PLAN_STILL_RUNS");
  state.plan = { ended_at: HOUR_AGO - 60 };
  await stopped("PLAN_MISMATCH");
  state.plan = {};
  const added = await row(await person(), "rails_account_subscription", team.number, {
    ends: inDays(9),
  });
  await stopped("PLAN_MISMATCH");
  await db.query("DELETE FROM egghead_Entitlement WHERE id = ?", [added]);
  // The number means another plan by the time the rows are locked.
  const meanwhile =
    (sql: string): Connect =>
    async (options) => {
      const deps = await how(options);
      const begin = deps.db.beginTransaction.bind(deps.db);
      deps.db.beginTransaction = async () => {
        await db.query(sql, [team.number]);
        await begin();
      };
      return deps;
    };
  await mapInOrder(
    [
      "UPDATE GrantSubscriptionMap SET stripeSubscriptionId = 'sub_Swapped1' WHERE sourceId = ?",
      "DELETE FROM GrantSubscriptionMap WHERE sourceId = ?",
    ],
    async (sql) => {
      assert.equal((await apply(plan, undefined, meanwhile(sql))).refused, "PLAN_MISMATCH");
      assert.equal(await isClosed(team.own), false);
      // As it was before, for the next one.
      await db.query("DELETE FROM GrantSubscriptionMap WHERE sourceId = ?", [team.number]);
      await mapPlan(team.number, `sub_Old${team.number}`);
    },
  );
});

void test("an old plan can only be looked at or ended, and a look asks nobody", async () => {
  const team = await oldTeam();
  await refused({ action: "move", oldPlan: team.number, lastDay: dayIn(9) }, "INPUT_INVALID");
  await refused({ action: "give", oldPlan: team.number }, "INPUT_INVALID");
  // One person's part of a plan that is over stays Stripe's, too.
  const source = "rails_account_subscription";
  await refused(
    { action: "end", email: team.mate.email, source, sourceId: team.number },
    "KEPT_BY_A_PLAN",
  );
  const { folder, plan } = await files();
  const look = { version: 1, action: "look", oldPlan: team.number };
  const result = await run(["--request", await save(folder, look), "--plan", plan]);
  assert.deepEqual(result, { mode: "look", people: 2, rows: 2, seats: 0, refused: null });
  // The list names the owner, who has no seat and so is in no plan file.
  const people = z.array(z.object({ userId: z.string(), email: z.string() }));
  const list = z.object({ people, owners: people }).parse(JSON.parse(await readFile(plan, "utf8")));
  assert.deepEqual(list.owners, [{ userId: team.owner.userId, email: team.owner.email }]);
  assert.equal(ids(list.people)?.includes(team.owner.userId), false);
  // Their account is gone, and the seat on the team isn't: the list says so, without an address.
  await db.query("DELETE FROM egghead_User WHERE id = ?", [team.owner.userId]);
  const again = await files();
  const path = await save(again.folder, look);
  assert.equal((await run(["--request", path, "--plan", again.plan])).refused, null);
  const gone = z.object({ owners: people }).parse(JSON.parse(await readFile(again.plan, "utf8")));
  assert.deepEqual(gone.owners, [{ userId: team.owner.userId, email: "" }]);
});
