// One person on or off a team the old site bills, on real MySQL 8 with a fake Stripe.
// The access rule, the sign-up rules and the owner lookup are the real ones. Creates and
// drops its own loopback *_test schema from the live-schema fixture.
// OLD_TEAM_MEMBER_MYSQL_URL=mysql://root@127.0.0.1:3306/ pnpm old-team:member:mysql-test
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, before as beforeAll, test } from "node:test";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import mysql, { type Connection } from "mysql2/promise";
import { z } from "zod";
import { ACCESS_ENTITLEMENT_ROWS_SQL } from "../apps/web/src/access/evaluate";
import { bridgeHash } from "../apps/web/src/access/access-bridge-model";
import { oldTeamMarkSchema } from "../apps/web/src/access/old-team-mark";
import { changedByHandPeople } from "../apps/web/src/access/rails-access-delta";
import { newCursor, planSha256 } from "../apps/web/src/access/rails-access-delta-plan";
import { captureUndo } from "../apps/web/src/access/rails-access-delta-rollback";
import { readCbSnapshot } from "../apps/web/src/access/rails-access-delta-store";
import { undoImport } from "../apps/web/src/access/rails-access-delta-undo";
import * as tables from "../apps/web/src/db/schema";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  suppressionKeyFingerprint,
} from "../apps/web/src/signup/legacy-identity-hmac";
import { LEGACY_INDEX_SEAL_ENV } from "../apps/web/src/signup/signup-route";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { renewalRecipient } from "../apps/web/src/subscriptions/renewal/recipient";
import { analysisForUsers, analyzeDatabase, applyAndVerify } from "./access-delta-run";
import { railsExport, receipt as importReceipt, type Line } from "./access-delta-scenario.fixtures";
import { ids, member, subscription } from "./access-delta.fixtures";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import type { ChangeDeps } from "./member-email-change";
import { APPROVAL, printOldTeamMember, runOldTeamMember } from "./old-team-member";
import {
  judge,
  OLD_SITE_NOTE,
  oldTeamReceiptSchema,
  OldTeamRefused,
  parsePlanText,
  planText,
  TEAM_FULL_NOTE,
  type OldTeamRefusal,
  type OldTeamRequest,
} from "./old-team-member-model";
import { privateScratchRoot } from "./private-scratch";

const raw = process.env["OLD_TEAM_MEMBER_MYSQL_URL"];
if (!raw) throw new Error("OLD_TEAM_MEMBER_MYSQL_URL must name a disposable loopback MySQL");
const server = new URL(raw);
if (server.protocol !== "mysql:" || !["127.0.0.1", "localhost"].includes(server.hostname))
  throw new Error("The old team suite refuses nonlocal MySQL");
const schema = `old_team_${process.pid}_${Date.now()}_test`;
const schemaUrl = new URL(server.href);
schemaUrl.pathname = `/${schema}`;

const KEY = "synthetic-suppression-key-not-a-real-secret";
process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = schemaUrl.href;
process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = KEY;
process.env["EGGHEAD_LEGACY_IDENTITY_HMAC_KEY"] = "a1".repeat(32);
const hash = (email: string) => suppressionHmac(email, KEY);

const admin = await mysql.createConnection({ uri: server.href, timezone: "Z" });
await admin.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
const db = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
const root = await mkdtemp(join(await privateScratchRoot(), "old-team-"));
after(async () => {
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
  await admin.end();
  await rm(root, { recursive: true });
});

/** Everything the script prints, and every refusal it throws, is checked. */
const PERSONAL = /@|Synthetic|cus_|sub_|person-\d/;
const printed: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug"] as const)
  console[method] = (...values: unknown[]) => {
    printed.push(values.map(String).join(" "));
  };
const namesNobody = (text: string) => assert.doesNotMatch(text, PERSONAL);

const rowsSchema = z.array(z.record(z.string(), z.unknown()));
const readRows = async (sql: string, values: unknown[] = []) =>
  rowsSchema.parse((await db.query(sql, values))[0]);

const RUN_ID = "lii-20261224T000000Z-00000000";
let runSeq = 0;
const file = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
beforeAll(async () => {
  const signup = "../apps/web/src/signup/migrations";
  const migrations = await Promise.all(
    [
      `${signup}/0001-legacy-identity-index.sql`,
      `${signup}/0004-member-email-change.sql`,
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
  await mapInOrder(
    [
      ...fixtureStatements(await file("../apps/builder-egghead/test/fixtures/live-schema.sql")),
      ...ddl,
    ],
    (statement) => db.query(statement),
  );
  await db.query(
    "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ? WHERE id = 1",
    [await suppressionKeyFingerprint(KEY)],
  );
  await db.query(
    "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, completedAt, keyFingerprint) VALUES (?, ?, 1, ?, UTC_TIMESTAMP(3), ?, ?)",
    [
      RUN_ID,
      "0".repeat(64),
      Date.now() - 1000,
      Date.now() - 500,
      await legacyIdentityKeyFingerprint(await legacyIdentityKey(process.env)),
    ],
  );
  const [run] = await readRows("SELECT seq FROM egghead_LegacyIdentityIndexRun");
  runSeq = z.number().parse(run?.["seq"]);
});
const inIndex = async (email: string, railsUserId: string, live = 0) =>
  db.query(
    "INSERT INTO egghead_LegacyIdentityIndex (emailHmac, railsUserId, hasLiveRailsSubscription, refreshedAt, sourceRunId, sourceRunSeq) VALUES (?, ?, ?, 1, ?, ?)",
    [
      await legacyIdentityHmac(email, await legacyIdentityKey(process.env)),
      railsUserId,
      live,
      RUN_ID,
      runSeq,
    ],
  );
const block = async (email: string, lifted = false) =>
  db.query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'fixture', IF(?, UTC_TIMESTAMP(3), NULL))",
    [await hash(email), lifted],
  );

// --- Fake Stripe, which can only be read -------------------------------------

type FakePlan = {
  id: string;
  customer: string;
  status: string;
  livemode: boolean;
  metadata: Record<string, string>;
  items: { price: { id: string; product: string }; quantity: number | undefined }[];
};
const outage = () => new Error("synthetic outage quoting person-1@example.invalid");
function fakeStripe() {
  const customers = new Map<string, Record<string, string>>();
  const plans = new Map<string, FakePlan>();
  const state = { down: false };
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  Object.assign(stripe.customers, {
    retrieve: async (id: string) => {
      const metadata = customers.get(id);
      return metadata ? { id, metadata } : { id, deleted: true };
    },
    update: async () => assert.fail("this command never writes to Stripe"),
  });
  Object.assign(stripe.subscriptions, {
    retrieve: async (id: string) => {
      if (state.down) throw outage();
      const plan = plans.get(id);
      if (!plan)
        throw Object.assign(new Error("No such subscription: sub_gone"), {
          code: "resource_missing",
        });
      return { ...plan, items: { has_more: false, data: plan.items } };
    },
    update: async () => assert.fail("this command never writes to Stripe"),
  });
  return { stripe, customers, plans, state };
}
type Fake = ReturnType<typeof fakeStripe>;
const PRO = z.string().parse(EGGHEAD_STRIPE_CATALOGUE.products[0]);

// --- Teams as the import makes them -------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(Date.now() + days * DAY);
let sequence = 0;
async function person(
  options: { email?: string; role?: string; rails?: boolean; fields?: object } = {},
) {
  const n = ++sequence;
  const userId = `person-${n}`;
  const email = options.email ?? `person-${n}@example.invalid`;
  const railsUserId = options.rails === false ? null : String(5000 + n);
  await db.query(
    "INSERT INTO egghead_User (id, email, name, role, fields) VALUES (?, ?, 'Synthetic', ?, ?)",
    [
      userId,
      email,
      options.role ?? "user",
      JSON.stringify({
        ...options.fields,
        ...(railsUserId ? { legacyRailsUserId: railsUserId } : {}),
      }),
    ],
  );
  return { userId, email, railsUserId };
}
type Person = Awaited<ReturnType<typeof person>>;

type Team = Awaited<ReturnType<typeof teamOf>>;
async function teamOf(fake: Fake, options: { paid?: number; ends?: Date } = {}) {
  const owner = await person();
  const mate = await person();
  const n = ++sequence;
  const team = {
    owner,
    mate,
    n,
    customerId: `cus_team${n}`,
    stripeId: `sub_team${n}`,
    organizationId: `team-${n}`,
    sourceId: String(7000 + n),
    accountId: String(9000 + n),
    grantId: `grant-${n}`,
    ends: options.ends ?? inDays(30),
  };
  fake.customers.set(team.customerId, {});
  fake.plans.set(team.stripeId, {
    id: team.stripeId,
    customer: team.customerId,
    status: "active",
    livemode: true,
    metadata: {},
    items: [
      {
        price: { id: "price_x", product: PRO },
        quantity: options.paid ?? 3,
      },
    ],
  });
  await db.query("INSERT INTO egghead_Organization (id, name, fields) VALUES (?, ?, ?)", [
    team.organizationId,
    "Synthetic Team",
    JSON.stringify({ source: "rails_account_subscription", legacyRailsAccountId: team.accountId }),
  ]);
  await db.query(
    "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
    [team.stripeId, team.sourceId],
  );
  await db.query(
    "INSERT INTO egghead_Entitlement (id, entitlementType, organizationId, sourceType, sourceId, metadata, expiresAt) VALUES (?, 'egghead_all_access_subscription', ?, 'rails_account_subscription', ?, '{\"status\":\"active\"}', ?)",
    [team.grantId, team.organizationId, team.sourceId, team.ends],
  );
  await seat(team, owner, { onTeam: false, owner: true });
  await seat(team, mate, { onTeam: true });
  return team;
}
/** A row of the import, and with a seat its grant of their own. */
async function seat(
  team: Pick<Team, "organizationId" | "accountId" | "sourceId" | "ends">,
  who: Person,
  options: { onTeam: boolean; owner?: boolean },
) {
  await db.query(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, role, invitedById, userId, fields) VALUES (?, ?, ?, ?, ?, ?)",
    [
      `${team.organizationId}-${who.userId}`,
      team.organizationId,
      options.owner ? "owner" : "member",
      who.userId,
      who.userId,
      JSON.stringify({
        source: "rails_account_user",
        legacyRailsAccountId: team.accountId,
        legacyRailsUserId: who.railsUserId,
        hasAccountMemberRole: options.onTeam,
        hasAccountOwnerRole: options.owner === true,
      }),
    ],
  );
  if (options.onTeam) await ownGrant(team, who, `seat-${team.organizationId}-${who.userId}`);
}
const ownGrant = (
  team: Pick<Team, "organizationId" | "sourceId" | "ends">,
  who: Person,
  id: string,
  options: { closed?: boolean; source?: string; ends?: Date } = {},
) =>
  db.query(
    "INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, organizationMembershipId, sourceType, sourceId, metadata, expiresAt, deletedAt) VALUES (?, 'egghead_all_access_subscription', ?, ?, ?, ?, ?, '{\"status\":\"active\"}', ?, ?)",
    [
      id,
      who.userId,
      team.organizationId,
      `${team.organizationId}-${who.userId}`,
      options.source ?? "rails_account_subscription",
      team.sourceId,
      options.ends ?? team.ends,
      options.closed ? inDays(-10) : null,
    ],
  );
const membershipOf = async (team: Team, userId: string) =>
  (
    await readRows(
      "SELECT id, role, invitedById, fields FROM egghead_OrganizationMembership WHERE organizationId = ? AND userId = ?",
      [team.organizationId, userId],
    )
  ).at(0);
const seatFields = async (team: Team, userId: string) =>
  z.record(z.string(), z.unknown()).parse((await membershipOf(team, userId))?.["fields"]);
/** By the statement every lesson page asks with. A seat also joins the colleagues' own
 * grants, so this gives each kind once. */
const opens = async (userId: string) => {
  const rows = await readRows(ACCESS_ENTITLEMENT_ROWS_SQL, [userId, userId, userId]);
  return [...new Set(rows.map((row) => row["sourceType"]))];
};
const TEAM = ["rails_account_subscription"];
const grantOf = async (id: string) =>
  (
    await readRows(
      "SELECT expiresAt, deletedAt IS NULL AS open, metadata FROM egghead_Entitlement WHERE id = ?",
      [id],
    )
  ).at(0);
/** Every row a run could write, but for the ones it names. */
async function everything(...but: string[]) {
  const names = ["User", "Organization", "OrganizationMembership", "Entitlement", "Profile"];
  const all = await mapInOrder(names, (table) =>
    readRows(`SELECT * FROM egghead_${table} ORDER BY id`),
  );
  return all.flat().filter((row) => !but.some((id) => Object.values(row).includes(id)));
}

// --- Running the command --------------------------------------------------------

/** Runs before each statement. */
type Hook = (sql: string, connection: Connection) => Promise<unknown> | undefined;
const connectTo =
  (fake: Fake, hook: Hook = () => undefined, target = "f".repeat(64)) =>
  async (): Promise<ChangeDeps> => {
    const connection = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
    const query = connection.query.bind(connection);
    const said = z.union([z.string(), z.object({ sql: z.string() }).transform(({ sql }) => sql)]);
    Object.assign(connection, {
      query: async (...input: Parameters<Connection["query"]>) => {
        await hook(said.parse(input[0]), connection);
        return query(...input);
      },
    });
    return { db: connection, stripe: fake.stripe, target, live: true, hash };
  };
const outcome = z.looseObject({
  mode: z.string(),
  refusals: z.array(z.string()).optional(),
  planSha256: z.string().nullish(),
  state: z.string().optional(),
  already: z.boolean().optional(),
});
async function runOf(
  fake: Fake,
  team: Team,
  input:
    | { action: OldTeamRequest["action"]; email: string; ownerEmail?: string }
    | { undo: string },
) {
  const folder = await mkdtemp(join(root, "run-"));
  const request = join(folder, "request.json");
  const plan = join(folder, "plan.json");
  const receipt = join(folder, "receipt.json");
  if (!("undo" in input))
    await writeFile(
      request,
      JSON.stringify({
        version: 1,
        action: input.action,
        stripeSubscriptionId: team.stripeId,
        ownerEmail: input.ownerEmail ?? team.owner.email,
        email: input.email,
        supportReference: "case-1",
        reviewer: "Synthetic Reviewer",
      }),
      { mode: 0o600 },
    );
  const base = [
    ...("undo" in input ? ["--undo", input.undo] : ["--request", request]),
    "--plan",
    plan,
    "--database",
    schema,
    "--branch",
    "local",
  ];
  const run = async (argv: string[], connect = connectTo(fake)) => {
    const result = outcome.parse(await runOldTeamMember(argv, connect));
    namesNobody(JSON.stringify(result));
    printed.forEach(namesNobody);
    return result;
  };
  const dry = await run(base);
  const argv = [
    ...base,
    "--apply",
    "--expect-plan",
    dry.planSha256 ?? "0".repeat(64),
    ...("undo" in input ? [] : ["--receipt", receipt]),
  ];
  return {
    dry,
    argv,
    plan,
    receipt,
    refusals: dry.refusals ?? [],
    apply: (connect = connectTo(fake)) => run(argv, connect),
    read: async () => parsePlanText(await readFile(plan, "utf8"), dry.planSha256 ?? undefined),
  };
}
const refuses = (work: Promise<unknown>, ...codes: OldTeamRefusal[]) =>
  assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof OldTeamRefused, String(error));
    assert.deepEqual(error.codes, codes);
    namesNobody(`${error.message} ${JSON.stringify(error)}`);
    assert.equal(error.cause, undefined);
    return true;
  });
const applied = (already = false) => ({
  mode: "apply",
  state: "done",
  already,
  note: OLD_SITE_NOTE,
});
/** `still`: another mark keeps the import away from them. */
const undone = ({ already = false, still = false } = {}) => ({
  mode: "apply",
  state: "undone",
  already,
  stillLeftAlone: still,
});
const add = (fake: Fake, team: Team, email: string) => runOf(fake, team, { action: "add", email });
const remove = (fake: Fake, team: Team, email: string) =>
  runOf(fake, team, { action: "remove", email });
const recipientOf = (team: Team) => renewalRecipient(db, team.stripeId, team.customerId);

// --- Adding -------------------------------------------------------------------------

void test("somebody without an account gets one, a seat, and everything the team opens", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const before = await everything();
  const run = await add(fake, team, "Newcomer@Example.invalid");
  assert.deepEqual(run.refusals, []);
  assert.deepEqual(run.dry["seats"], { paid: 3, taken: 1 });
  assert.equal(run.dry["createsAccount"], true);
  assert.equal(run.dry["knownToOldSite"], false);
  assert.deepEqual(await everything(), before, "a dry run writes nothing");
  const plan = await run.read();
  assert.equal(plan.person.email, "newcomer@example.invalid");
  assert.equal(plan.person.railsUserId, null);
  assert.equal(plan.team.ownerEmail, team.owner.email);
  const { userId } = plan.person;

  assert.deepEqual(await run.apply(), applied());
  assert.deepEqual(await opens(userId), TEAM);
  const row = await membershipOf(team, userId);
  assert.equal(row?.["role"], "member");
  assert.equal(row?.["invitedById"], userId);
  const { oldTeamChange, ...fields } = await seatFields(team, userId);
  assert.deepEqual(fields, {
    source: "old_team_member",
    legacyRailsAccountId: team.accountId,
    hasAccountMemberRole: true,
    hasAccountOwnerRole: false,
  });
  const { at, ...mark } = oldTeamMarkSchema.parse(oldTeamChange);
  assert.ok(Date.now() - Date.parse(at) < 60_000);
  assert.deepEqual(mark, {
    state: "added",
    planSha256: run.dry.planSha256,
    supportReference: "case-1",
  });
  // A personal organization, as with an accepted invitation, and nobody else changed.
  const [personal] = await readRows("SELECT id FROM egghead_Organization WHERE name = ?", [
    `egghead-personal:${userId}`,
  ]);
  assert.ok(personal);
  assert.deepEqual(await everything(userId, z.string().parse(personal["id"])), before);
  assert.equal((await recipientOf(team))?.userId, team.owner.userId);

  // Once more changes nothing, not even the mark.
  const done = await everything();
  assert.deepEqual(await run.apply(), applied(true));
  assert.deepEqual(await everything(), done);
  await refuses(run.apply(connectTo(fake, undefined, "e".repeat(64))), "PLAN_MISMATCH");

  const undo = await runOf(fake, team, { undo: run.receipt });
  assert.deepEqual(undo.refusals, []);
  assert.deepEqual(await undo.apply(), undone());
  assert.deepEqual(await opens(userId), []);
  const left = await seatFields(team, userId);
  assert.equal("oldTeamChange" in left, false, "the import takes care of them again");
  assert.equal(left["hasAccountMemberRole"], false);
  assert.deepEqual(await undo.apply(), undone({ already: true }));
  await refuses(run.apply(), "ALREADY_UNDONE");
  // Put back on by a new request: the row is there already.
  const again = await add(fake, team, "newcomer@example.invalid");
  assert.equal((await again.read()).createsMembership, false);
  await again.apply();
  assert.deepEqual(await opens(userId), TEAM);
});

void test("somebody the old site knows gets an account with their number, on both rows", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  await inIndex("known@example.invalid", "4711");
  const run = await add(fake, team, "known@example.invalid");
  const { userId, railsUserId } = (await run.read()).person;
  // Whoever approves the plan sees which old account the new one is linked to.
  assert.equal(railsUserId, "4711");
  assert.equal(run.dry["knownToOldSite"], true);
  await run.apply();
  const [user] = await readRows("SELECT legacyRailsUserId FROM egghead_User WHERE id = ?", [
    userId,
  ]);
  assert.equal(user?.["legacyRailsUserId"], "4711");
  assert.equal((await seatFields(team, userId))["legacyRailsUserId"], "4711");
});

void test("somebody who was on the team before gets their old row's seat back", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const former = await person();
  await seat(team, former, { onTeam: false });
  await ownGrant(team, former, "ended-by-the-import", { closed: true });
  const before = await seatFields(team, former.userId);
  const run = await add(fake, team, former.email);
  assert.equal((await run.read()).createsMembership, false);
  await run.apply();
  assert.deepEqual(await opens(former.userId), TEAM);
  const { oldTeamChange: _, ...fields } = await seatFields(team, former.userId);
  assert.deepEqual(fields, { ...before, hasAccountMemberRole: true });
  assert.equal((await grantOf("ended-by-the-import"))?.["open"], 0);
  await (await runOf(fake, team, { undo: run.receipt })).apply();
  assert.deepEqual(await seatFields(team, former.userId), before);
});

void test("the owner can take a seat of their own team", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const run = await add(fake, team, team.owner.email);
  await run.apply();
  assert.deepEqual(await opens(team.owner.userId), TEAM);
  assert.equal((await recipientOf(team))?.userId, team.owner.userId);
  assert.deepEqual((await remove(fake, team, team.owner.email)).refusals, ["IS_THE_OWNER"]);
  // An undo only takes back the seat. They still run the team.
  const undo = await runOf(fake, team, { undo: run.receipt });
  assert.deepEqual(undo.refusals, []);
  await undo.apply();
  assert.deepEqual(await opens(team.owner.userId), []);
  assert.equal((await seatFields(team, team.owner.userId))["hasAccountOwnerRole"], true);
});

void test("an owner can't be taken off, by the records or by their row", () => {
  const boss = { userId: "boss", email: "boss@example.invalid" };
  const request: OldTeamRequest = {
    version: 1,
    action: "remove",
    stripeSubscriptionId: "sub_x",
    ownerEmail: boss.email,
    email: boss.email,
    supportReference: "case-1",
    reviewer: "Synthetic Reviewer",
  };
  const judged = (userId: string, isOwner = false) =>
    judge(
      { request, receipt: null, stripe: { running: true, paid: 3 } },
      { organizationId: "team", railsPlanId: "1", owner: boss, grantOpen: true, taken: 1 },
      {
        userId,
        createsAccount: false,
        railsUserId: null,
        unavailable: false,
        blocked: false,
        seat: { membershipId: "seat", onTeam: true, isOwner, mark: null },
        grants: [],
        alsoHas: [],
        reached: true,
      },
    );
  assert.deepEqual(judged("boss"), ["IS_THE_OWNER"]);
  assert.deepEqual(judged("somebody else", true), ["IS_THE_OWNER"]);
  assert.deepEqual(judged("somebody else"), []);
});

void test("a full team, and a team that has room again", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, { paid: 1 });
  const next = await person();
  assert.deepEqual((await add(fake, team, next.email)).refusals, ["TEAM_FULL"]);
  await (await remove(fake, team, team.mate.email)).apply();
  await (await add(fake, team, next.email)).apply();
  assert.deepEqual(await opens(next.userId), TEAM);
});

void test("two people for the last seat: one gets it", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, { paid: 2 });
  const [first, second] = [await person(), await person()];
  const runs = [await add(fake, team, first.email), await add(fake, team, second.email)];
  const results = await Promise.allSettled(runs.map((run) => run.apply()));
  assert.deepEqual(results.map((result) => result.status).toSorted(), ["fulfilled", "rejected"]);
  // The second one waits for the first and then counts its seat.
  const lost = results.find((result) => result.status === "rejected");
  assert.ok(lost?.reason instanceof OldTeamRefused);
  assert.deepEqual(lost.reason.codes, ["TEAM_FULL"]);
  assert.deepEqual(lost.reason.seats, { paid: 2, taken: 2 });
  const [one, two] = [await opens(first.userId), await opens(second.userId)];
  assert.deepEqual([...one, ...two], TEAM);
});

// --- Taking out ------------------------------------------------------------------------

void test("taking somebody out ends the team's access and nothing else, and an undo brings it back", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const { mate } = team;
  const seatGrant = `seat-${team.organizationId}-${mate.userId}`;
  await ownGrant(team, mate, `closed-${team.n}`, { closed: true });
  await db.query(
    "INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, metadata) VALUES (?, 'egghead_playlist_access', ?, 'rails_sellable_purchase', '1', '{\"sellableId\":\"555\"}')",
    [`course-${team.n}`, mate.userId],
  );
  const beforeSeat = await seatFields(team, mate.userId);
  const others = await everything(mate.userId);
  const run = await remove(fake, team, mate.email);
  assert.deepEqual(run.dry["alsoHas"], ["rails_sellable_purchase"]);
  assert.equal(run.dry["ownGrants"], 1);
  await run.apply();
  assert.deepEqual(await opens(mate.userId), ["rails_sellable_purchase"]);
  const closed = await grantOf(seatGrant);
  assert.equal(closed?.["open"], 0);
  assert.deepEqual(closed["metadata"], {
    status: "active",
    revokedBy: "old_team_member",
    revokedReason: "taken_off_team",
    revokedPlan: run.dry.planSha256,
  });
  assert.deepEqual(await everything(mate.userId), others);
  const { oldTeamChange } = await seatFields(team, mate.userId);
  assert.equal(oldTeamMarkSchema.parse(oldTeamChange).state, "removed");

  // The team renews meanwhile. Whoever comes back gets the team's date.
  const renewed = inDays(395);
  await db.query("UPDATE egghead_Entitlement SET expiresAt = ? WHERE id = ?", [
    renewed,
    team.grantId,
  ]);
  const undo = await runOf(fake, team, { undo: run.receipt });
  await undo.apply();
  assert.deepEqual(await seatFields(team, mate.userId), beforeSeat);
  const back = await grantOf(seatGrant);
  assert.deepEqual(back?.["metadata"], { status: "active" });
  assert.equal(back["open"], 1);
  assert.ok(back["expiresAt"] instanceof Date);
  assert.ok(Math.abs(back["expiresAt"].getTime() - renewed.getTime()) < 1000);
  // What the import had closed long before stays closed.
  assert.equal((await grantOf(`closed-${team.n}`))?.["open"], 0);
});

void test("somebody on another team keeps that one", async () => {
  const fake = fakeStripe();
  const [team, other] = [await teamOf(fake), await teamOf(fake)];
  await seat(other, team.mate, { onTeam: true });
  const run = await remove(fake, team, team.mate.email);
  assert.deepEqual(run.dry["alsoHas"], ["rails_account_subscription"]);
  await run.apply();
  assert.deepEqual(await opens(team.mate.userId), TEAM);
  await (await remove(fake, other, team.mate.email)).apply();
  assert.deepEqual(await opens(team.mate.userId), []);
});

void test("taking somebody out also works once the plan has ended or they are blocked", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, { ends: inDays(-1) });
  fake.plans.set(
    team.stripeId,
    Object.assign({}, fake.plans.get(team.stripeId), { status: "canceled" }),
  );
  await block(team.mate.email);
  await (await remove(fake, team, team.mate.email)).apply();
  assert.equal((await seatFields(team, team.mate.userId))["hasAccountMemberRole"], false);
});

void test("a change after a change: each undo goes back one step, and only the newest", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const out = await remove(fake, team, team.mate.email);
  await out.apply();
  const back = await add(fake, team, team.mate.email);
  await back.apply();
  assert.deepEqual((await runOf(fake, team, { undo: out.receipt })).refusals, [
    "CHANGED_SINCE",
    "ALREADY_ON_TEAM",
  ]);
  // The first change's mark is back, so the import still leaves them alone.
  const first = await runOf(fake, team, { undo: back.receipt });
  assert.deepEqual(await first.apply(), undone({ still: true }));
  assert.deepEqual(await opens(team.mate.userId), []);
  assert.deepEqual(await (await runOf(fake, team, { undo: out.receipt })).apply(), undone());
  assert.deepEqual(await opens(team.mate.userId), TEAM);
  assert.equal((await grantOf(`seat-${team.organizationId}-${team.mate.userId}`))?.["open"], 1);
});

void test("an undo says when a change on another team still keeps the import away", async () => {
  const fake = fakeStripe();
  const [team, other] = [await teamOf(fake), await teamOf(fake)];
  const out = await remove(fake, team, team.mate.email);
  await out.apply();
  const into = await add(fake, other, team.mate.email);
  await into.apply();
  const undo = await runOf(fake, team, { undo: out.receipt });
  assert.deepEqual(await undo.apply(), undone({ still: true }));
  // The change is saved whatever comes of the question after it.
  const silent = connectTo(fake, (sql) =>
    sql.includes("OrganizationMembership WHERE userId = ?")
      ? Promise.reject(new Error("synthetic failure"))
      : undefined,
  );
  const last = await runOf(fake, other, { undo: into.receipt });
  assert.deepEqual(await last.apply(silent), { ...undone(), stillLeftAlone: null });
  assert.deepEqual(await last.apply(), undone({ already: true }));
});

void test("an undone change can't be made again with another receipt", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const run = await remove(fake, team, team.mate.email);
  await run.apply();
  await (await runOf(fake, team, { undo: run.receipt })).apply();
  const before = await everything();
  const withReceipt = (path: string) =>
    runOldTeamMember(run.argv.toSpliced(-1, 1, path), connectTo(fake));
  await refuses(withReceipt(join(dirname(run.plan), "second.json")), "ALREADY_UNDONE");
  // Anywhere else, the undo's mark couldn't be found.
  const elsewhere = await mkdtemp(join(root, "elsewhere-"));
  await refuses(withReceipt(join(elsewhere, "receipt.json")), "INPUT_INVALID");
  assert.deepEqual(await everything(), before);
});

void test("the import finds whoever this command changed, and nobody else", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const joined = await person();
  const known = [team.owner, team.mate, joined].map((who) => z.string().parse(who.railsUserId));
  const source = railsExport([], Date.now(), known);
  const held = async () => {
    const snapshot = await readCbSnapshot(drizzle(db, { mode: "default", schema: tables }), source);
    // Other tests leave people here, too.
    return [...changedByHandPeople(source, snapshot)]
      .filter((id) => known.includes(id))
      .toSorted((a, b) => Number(a) - Number(b));
  };
  assert.deepEqual(await held(), []);
  const out = await remove(fake, team, team.mate.email);
  await out.apply();
  const into = await add(fake, team, joined.email);
  await into.apply();
  assert.deepEqual(await held(), [team.mate.railsUserId, joined.railsUserId]);
  await (await runOf(fake, team, { undo: into.receipt })).apply();
  assert.deepEqual(await held(), [team.mate.railsUserId]);
});

// --- The access import, for real ----------------------------------------------------

const importStore = () => drizzle(db, { mode: "default", schema: tables });
const importFrom = async (lines: readonly Line[], people: readonly string[]) =>
  (await runImport(lines, people)).changedByHand;
/** One import as its own command runs it: read, plan, apply, read again. */
async function runImport(lines: readonly Line[], people: readonly string[]) {
  const nowMs = Date.now();
  const source = railsExport(lines, nowMs, people, []);
  const store = importStore();
  const analysis = await analyzeDatabase(store, source, nowMs);
  const { plan, changedByHand } = analysis;
  // What stops the import's own command.
  assert.deepEqual(importReceipt({ source, analysis }).gate.failures, []);
  const undoRows = await captureUndo(store, plan.ops);
  const { verify, cursor } = await applyAndVerify(
    store,
    source,
    plan.ops,
    newCursor(
      {
        exportSha256: source.sha256,
        database: schema,
        planSha256: planSha256(plan.ops),
        ops: plan.ops,
      },
      new Date(nowMs).toISOString(),
    ),
    {
      batchSize: 50,
      analysisNowMs: nowMs,
      now: () => new Date(),
      saveCursor: () => Promise.resolve(),
      undoRows,
    },
  );
  assert.deepEqual([verify.remainingOps, verify.underGrantUsers], [0, 0]);
  return { changedByHand, ops: plan.ops, undoRows: cursor.undoRows ?? [] };
}

const BOSS = "302";
const MATE = "301";
const JOINER = "303";
const RAILS_PEOPLE = [MATE, BOSS, JOINER];
/** The team as the old site has it. It never hears of what the command does. */
const onOldSite = (days: number, on: readonly string[]) =>
  subscription(
    "9501",
    "7501",
    "active",
    4,
    inDays(days).toISOString(),
    on.map((who) => member(`85${who}`, who, { member: true, owner: who === BOSS })),
  );
const accountOf = (id: string) => ({
  userId: ids.user(id),
  email: `u${id}@example.test`,
  railsUserId: id,
});
/** From here on the plan's dates are the grant writer's. */
const inMap = (stripeId: string) =>
  db.query("INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)", [
    stripeId,
    "9501",
  ]);
/** The team after a first import, with nothing else in the database. */
async function importedTeam(fake: Fake) {
  const base = await teamOf(fake, { paid: 4 });
  await mapInOrder(
    [
      "egghead_Entitlement",
      "egghead_OrganizationMembership",
      "egghead_ErasureSuppression",
      "GrantSubscriptionMap",
    ],
    (table) => db.query(`DELETE FROM ${table}`),
  );
  await importFrom([onOldSite(30, [MATE, BOSS])], RAILS_PEOPLE);
  await inMap(base.stripeId);
  const team: Team = {
    ...base,
    owner: accountOf(BOSS),
    mate: accountOf(MATE),
    organizationId: ids.org("7501"),
    accountId: "7501",
    sourceId: "9501",
  };
  assert.deepEqual(await opens(team.owner.userId), TEAM);
  assert.deepEqual(await opens(team.mate.userId), TEAM);
  return team;
}
/** The grant writer moves every open grant of the plan. */
const writerSays = (days: number) =>
  db.query(
    "UPDATE egghead_Entitlement SET expiresAt = ? WHERE sourceId = '9501' AND deletedAt IS NULL",
    [inDays(days)],
  );
/** The team's own grant still has the renewal's date after an import. */
const teamRenewed = async () => {
  const grant = await grantOf(ids.subOrgEntitlement("9501", "7501"));
  assert.ok(z.date().parse(grant?.["expiresAt"]) > inDays(45));
};

void test("somebody taken off stays off, though the old site still has them on the team", async () => {
  const fake = fakeStripe();
  const team = await importedTeam(fake);
  const out = await remove(fake, team, team.mate.email);
  assert.deepEqual(await out.apply(), applied());
  const left = await seatFields(team, team.mate.userId);
  // The team renews, and the old site still lists both.
  await writerSays(60);
  const renewed = [onOldSite(60, [MATE, BOSS])];
  assert.deepEqual(await importFrom(renewed, RAILS_PEOPLE), [MATE]);
  assert.deepEqual(await opens(team.mate.userId), []);
  assert.deepEqual(await seatFields(team, team.mate.userId), left);
  assert.deepEqual(await opens(team.owner.userId), TEAM);
  await teamRenewed();
  // Without the mark the same import gives the access back. That's what an undo is for.
  await db.query(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_REMOVE(fields, '$.oldTeamChange') WHERE userId = ?",
    [team.mate.userId],
  );
  assert.deepEqual(await importFrom(renewed, RAILS_PEOPLE), []);
  assert.deepEqual(await opens(team.mate.userId), TEAM);
});

void test("somebody put on stays on, though the old site doesn't have them on the team", async () => {
  const fake = fakeStripe();
  const team = await importedTeam(fake);
  await inIndex(`u${JOINER}@example.test`, JOINER);
  const known = await add(fake, team, `u${JOINER}@example.test`);
  await known.apply();
  const unknown = await add(fake, team, "never-there@example.invalid");
  await unknown.apply();
  const joined = [(await known.read()).person.userId, (await unknown.read()).person.userId];
  const seats = await mapInOrder(joined, (userId) => seatFields(team, userId));
  assert.equal(seats[0]?.["legacyRailsUserId"], JOINER);
  // The team renews without them. Only the one the old site knows can be on a list of it.
  await writerSays(60);
  assert.deepEqual(await importFrom([onOldSite(60, [MATE, BOSS])], RAILS_PEOPLE), [JOINER]);
  await mapInOrder(joined, async (userId) => assert.deepEqual(await opens(userId), TEAM));
  await teamRenewed();
  assert.deepEqual(await mapInOrder(joined, (userId) => seatFields(team, userId)), seats);
  // The plan ends, for them too.
  await writerSays(-1);
  await importFrom([], RAILS_PEOPLE);
  await mapInOrder([...joined, team.owner.userId], async (userId) =>
    assert.deepEqual(await opens(userId), []),
  );
});

void test("somebody put back on stays on, though the old site's list doesn't name them at all", async () => {
  const fake = fakeStripe();
  const team = await importedTeam(fake);
  // The old site takes them off, and they have nothing else there: no line in its export.
  const without = [BOSS, JOINER];
  await importFrom([onOldSite(30, [BOSS])], without);
  assert.deepEqual(await opens(team.mate.userId), []);
  await inIndex(team.mate.email, MATE);
  const back = await add(fake, team, team.mate.email);
  assert.deepEqual(await back.apply(), applied());
  assert.deepEqual(await opens(team.mate.userId), TEAM);
  await writerSays(60);
  assert.deepEqual(await importFrom([onOldSite(60, [BOSS])], without), [MATE]);
  assert.deepEqual(await opens(team.mate.userId), TEAM);
  // And with the change undone, the next import finds nothing to do.
  await (await runOf(fake, team, { undo: back.receipt })).apply();
  assert.deepEqual(await opens(team.mate.userId), []);
  assert.deepEqual(await importFrom([onOldSite(60, [BOSS])], without), []);
});

void test("an identity import and one for some people see the marks too", async () => {
  const fake = fakeStripe();
  const team = await importedTeam(fake);
  await (await remove(fake, team, team.mate.email)).apply();
  const address = (email: string) =>
    db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [email, team.mate.userId]);
  await address("moved-here@example.test");
  try {
    const nowMs = Date.now();
    const source = railsExport([onOldSite(30, [MATE, BOSS])], nowMs, RAILS_PEOPLE, []);
    const planned = (pass: "full" | "identity") =>
      analyzeDatabase(importStore(), source, nowMs, undefined, { pass });
    const [identity, full] = [await planned("identity"), await planned("full")];
    for (const analysis of [identity, full, analysisForUsers(full, [MATE])]) {
      assert.deepEqual(analysis.changedByHand, [MATE]);
      assert.deepEqual(analysis.plan.ops, []);
      assert.deepEqual(
        analysis.missedChanges.map(({ kind, railsUserId }) => [kind, railsUserId]),
        [["user_email_update", MATE]],
      );
    }
    // A colleague's run has nothing to say about them.
    assert.deepEqual(analysisForUsers(full, [BOSS]).changedByHand, []);
    // Without the mark, the same pass plans their address.
    await db.query(
      "UPDATE egghead_OrganizationMembership SET fields = JSON_REMOVE(fields, '$.oldTeamChange') WHERE userId = ?",
      [team.mate.userId],
    );
    const unmarked = await planned("identity");
    assert.deepEqual(
      unmarked.plan.ops.map((op) => op.kind),
      ["user_email_update"],
    );
  } finally {
    await address(team.mate.email);
  }
});

void test("undoing an import doesn't give back a seat somebody was taken off since", async () => {
  const fake = fakeStripe();
  const team = await importedTeam(fake);
  // This import puts them on the team, with its own dates.
  await db.query("DELETE FROM GrantSubscriptionMap");
  const run = await runImport([onOldSite(30, [MATE, BOSS, JOINER])], RAILS_PEOPLE);
  await inMap(team.stripeId);
  const out = await remove(fake, team, `u${JOINER}@example.test`);
  const { userId } = (await out.read()).person;
  assert.deepEqual(await opens(userId), TEAM);
  await out.apply();
  const theirs = async () => [
    await membershipOf(team, userId),
    await readRows("SELECT * FROM egghead_Entitlement WHERE userId = ?", [userId]),
  ];
  const before = await theirs();
  const undo = await undoImport(importStore(), run.undoRows, { ops: run.ops });
  assert.deepEqual(undo.start.refused, []);
  const left = undo.end?.left.map(({ table, reason }) => `${table} ${reason}`) ?? [];
  assert.deepEqual(
    left.toSorted((a, b) => a.localeCompare(b)),
    ["egghead_Entitlement changed", "egghead_OrganizationMembership changed"],
  );
  assert.deepEqual(await theirs(), before);
  assert.deepEqual(await opens(userId), []);
  assert.deepEqual(await opens(team.mate.userId), TEAM);
});

// --- Refusals ------------------------------------------------------------------------------

void test("the person: who can't be added", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const banned = await person({ role: "banned" });
  const flaggedBan = await person({ fields: { isBanned: true } });
  const blocked = await person();
  await block(blocked.email);
  const lifted = await person();
  await block(lifted.email, true);
  await block("blocked-stranger@example.invalid");
  await block("lifted-stranger@example.invalid", true);
  const crossed = await person();
  await inIndex(crossed.email, "31337");
  await inIndex("two@example.invalid", "41");
  await inIndex("two@example.invalid", "42");
  await person({ email: "jose@example.invalid" });
  const cases: [string, OldTeamRefusal[]][] = [
    [team.mate.email, ["ALREADY_ON_TEAM"]],
    [banned.email, ["PERSON_UNAVAILABLE"]],
    [flaggedBan.email, ["PERSON_UNAVAILABLE"]],
    [blocked.email, ["PERSON_BLOCKED"]],
    // A lift opens the address for somebody with an account, and for nobody else.
    [lifted.email, []],
  ];
  await mapInOrder(cases, async ([email, codes]) =>
    assert.deepEqual((await add(fake, team, email)).refusals, codes, email),
  );
  const thrown: [string, OldTeamRefusal][] = [
    ["blocked-stranger@example.invalid", "PERSON_BLOCKED"],
    ["lifted-stranger@example.invalid", "PERSON_BLOCKED"],
    [crossed.email, "PERSON_UNCLEAR"],
    ["two@example.invalid", "PERSON_UNCLEAR"],
  ];
  await mapInOrder(thrown, ([email, code]) => refuses(add(fake, team, email), code));
  // The database takes this for the account above; it is another address.
  await refuses(add(fake, team, "josé@example.invalid"), "INPUT_INVALID");
});

void test("an old list of people decides nothing", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const known = await person();
  await db.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = completedAt - 1e9");
  try {
    await refuses(add(fake, team, "stranger@example.invalid"), "INDEX_UNAVAILABLE");
    await refuses(add(fake, team, known.email), "INDEX_UNAVAILABLE");
    assert.deepEqual((await remove(fake, team, team.mate.email)).refusals, []);
  } finally {
    await db.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = completedAt + 1e9");
  }
});

void test("once the list is sealed, its age doesn't matter, and only that one counts", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const known = await person();
  await inIndex("sealed@example.invalid", "4801");
  await inIndex("own-plan@example.invalid", "4802", 1);
  await db.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = completedAt - 1e9");
  try {
    process.env[LEGACY_INDEX_SEAL_ENV] = "lii-20261224T000000Z-11111111";
    await refuses(add(fake, team, "sealed@example.invalid"), "INDEX_UNAVAILABLE");
    process.env[LEGACY_INDEX_SEAL_ENV] = RUN_ID;
    assert.deepEqual((await add(fake, team, known.email)).refusals, []);
    await refuses(add(fake, team, "own-plan@example.invalid"), "PERSON_UNCLEAR");
    const run = await add(fake, team, "sealed@example.invalid");
    await run.apply();
    const { userId } = (await run.read()).person;
    assert.equal((await seatFields(team, userId))["legacyRailsUserId"], "4801");
  } finally {
    delete process.env[LEGACY_INDEX_SEAL_ENV];
    await db.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = completedAt + 1e9");
  }
  await refuses(add(fake, team, "own-plan@example.invalid"), "PERSON_UNCLEAR");
});

void test("the person: who can't be taken out", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const former = await person();
  await seat(team, former, { onTeam: false });
  const stranger = await person();
  assert.deepEqual((await remove(fake, team, former.email)).refusals, ["NOT_ON_TEAM"]);
  assert.deepEqual((await remove(fake, team, stranger.email)).refusals, ["NOT_ON_TEAM"]);
  await refuses(remove(fake, team, "nobody@example.invalid"), "NOT_ON_TEAM");
  assert.deepEqual((await remove(fake, team, team.owner.email)).refusals, [
    "NOT_ON_TEAM",
    "IS_THE_OWNER",
  ]);
  // A grant of their own without a seat: not on the team, and still in.
  await ownGrant(team, former, `half-${team.n}`);
  await mapInOrder([add, remove], async (change) =>
    assert.deepEqual((await change(fake, team, former.email)).refusals, ["TEAM_RECORDS_DISAGREE"]),
  );
  // Something else than the import gave them access through this team.
  await ownGrant(team, team.mate, `odd-${team.n}`, { source: "manual" });
  await refuses(remove(fake, team, team.mate.email), "TEAM_RECORDS_DISAGREE");
});

void test("somebody whose old grant only ran out can come back, and an undo leaves that grant", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const former = await person();
  await seat(team, former, { onTeam: false });
  const [old, gift] = [`over-${team.n}`, `over-gift-${team.n}`];
  await ownGrant(team, former, old, { ends: inDays(-40) });
  assert.deepEqual((await remove(fake, team, former.email)).refusals, ["NOT_ON_TEAM"]);
  await ownGrant(team, former, gift, { ends: inDays(-40), source: "manual" });
  const before = [await grantOf(old), await grantOf(gift)];
  const back = await add(fake, team, former.email);
  assert.deepEqual(back.refusals, []);
  assert.deepEqual(await back.apply(), applied());
  assert.deepEqual(await opens(former.userId), TEAM);
  const undo = await runOf(fake, team, { undo: back.receipt });
  assert.deepEqual(await undo.apply(), undone());
  assert.deepEqual(await opens(former.userId), []);
  assert.deepEqual([await grantOf(old), await grantOf(gift)], before);
});

void test("what comes alive again after an add is closed by its undo", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const former = await person();
  await seat(team, former, { onTeam: false });
  const old = `revived-${team.n}`;
  await ownGrant(team, former, old, { ends: inDays(-40) });
  const back = await add(fake, team, former.email);
  await back.apply();
  // The grant writer gives every open grant of the plan its new date.
  await db.query("UPDATE egghead_Entitlement SET expiresAt = ? WHERE id = ?", [inDays(60), old]);
  await (await runOf(fake, team, { undo: back.receipt })).apply();
  assert.deepEqual(await opens(former.userId), []);
  assert.equal((await grantOf(old))?.["open"], 0);
});

void test("taking somebody out also closes what only ran out, so it can't come alive again", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const old = `ran-out-${team.n}`;
  await ownGrant(team, team.mate, old, { ends: inDays(-40) });
  const out = await remove(fake, team, team.mate.email);
  assert.deepEqual(await out.apply(), applied());
  assert.equal((await grantOf(old))?.["open"], 0);
  assert.deepEqual(await opens(team.mate.userId), []);

  // Not the import's: it can't be closed here, so nobody is taken out over it.
  const other = await teamOf(fake);
  await ownGrant(other, other.mate, `ran-out-gift-${other.n}`, {
    ends: inDays(-40),
    source: "manual",
  });
  await refuses(remove(fake, other, other.mate.email), "TEAM_RECORDS_DISAGREE");
});

void test("the team: every reason it isn't one this command changes", async () => {
  const fake = fakeStripe();
  const next = await person();
  const wrongOwner = await teamOf(fake);
  assert.deepEqual(
    (
      await runOf(fake, wrongOwner, {
        action: "add",
        email: next.email,
        ownerEmail: wrongOwner.mate.email,
      })
    ).refusals,
    ["NOT_THE_OWNER"],
  );
  const plan = (team: Team, change: Partial<FakePlan>) =>
    fake.plans.set(team.stripeId, Object.assign({}, fake.plans.get(team.stripeId), change));
  type Case = [string, OldTeamRefusal, (team: Team) => unknown];
  const moved = { egghead_owner: "cb", egghead_owner_generation: "2" };
  const thrown: Case[] = [
    ["Stripe has no such plan", "TEAM_NOT_FOUND", (team) => fake.plans.delete(team.stripeId)],
    [
      "the import doesn't know the plan",
      "TEAM_NOT_FOUND",
      (team) => db.query("DELETE FROM GrantSubscriptionMap WHERE sourceId = ?", [team.sourceId]),
    ],
    ["another mode", "STRIPE_UNCLEAR", (team) => plan(team, { livemode: false })],
    ["no customer", "STRIPE_UNCLEAR", (team) => fake.customers.delete(team.customerId)],
    ["no items", "STRIPE_UNCLEAR", (team) => plan(team, { items: [] })],
    [
      "no quantity",
      "STRIPE_UNCLEAR",
      (team) =>
        plan(team, {
          items: [
            {
              price: { id: "price_x", product: PRO },
              quantity: undefined,
            },
          ],
        }),
    ],
    [
      "another shop's plan",
      "STRIPE_UNCLEAR",
      (team) =>
        plan(team, { items: [{ price: { id: "price_y", product: "prod_other" }, quantity: 3 }] }),
    ],
    [
      "moved over in Stripe",
      "TEAM_MOVED_OVER",
      (team) =>
        fake.customers.set(team.customerId, {
          ...moved,
          egghead_owner_timeline: "rails@0;cb@1700000000",
        }),
    ],
    [
      "its move is planned",
      "TEAM_MOVED_OVER",
      (team) =>
        fake.customers.set(team.customerId, {
          ...moved,
          egghead_owner_timeline: `rails@0;cb@${Math.floor(Date.now() / 1000) + 86400}`,
        }),
    ],
    [
      "no grant left",
      "NOT_A_RUNNING_TEAM",
      (team) =>
        db.query("UPDATE egghead_Entitlement SET deletedAt = NOW(3) WHERE sourceId = ?", [
          team.sourceId,
        ]),
    ],
    [
      "one person's plan",
      "TEAM_RECORDS_DISAGREE",
      (team) => db.query("DELETE FROM egghead_Entitlement WHERE id = ?", [team.grantId]),
    ],
    [
      "an organization the import didn't make",
      "TEAM_RECORDS_DISAGREE",
      (team) =>
        db.query("UPDATE egghead_Organization SET fields = '{}' WHERE id = ?", [
          team.organizationId,
        ]),
    ],
  ];
  await mapInOrder(thrown, async ([, code, spoil]) => {
    const team = await teamOf(fake);
    await spoil(team);
    await refuses(add(fake, team, next.email), code);
  });
  const judged: Case[] = [
    ["ended in Stripe", "NOT_A_RUNNING_TEAM", (team) => plan(team, { status: "canceled" })],
    [
      "its date is over",
      "NOT_A_RUNNING_TEAM",
      (team) =>
        db.query("UPDATE egghead_Entitlement SET expiresAt = ? WHERE id = ?", [
          inDays(-1),
          team.grantId,
        ]),
    ],
    [
      "nobody owns it",
      "TEAM_RECORDS_DISAGREE",
      (team) =>
        db.query(
          "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.hasAccountOwnerRole', FALSE) WHERE organizationId = ?",
          [team.organizationId],
        ),
    ],
  ];
  await mapInOrder(judged, async ([name, code, spoil]) => {
    const team = await teamOf(fake);
    await spoil(team);
    assert.deepEqual((await add(fake, team, next.email)).refusals, [code], name);
  });
  const team = await teamOf(fake);
  fake.state.down = true;
  await refuses(add(fake, team, next.email), "STRIPE_FAILED");
});

void test("our own billing row: a moved team is refused, the import's copy isn't", async () => {
  const fake = fakeStripe();
  const next = await person();
  const withRow = async (fields: object) => {
    const team = await teamOf(fake);
    await db.query(
      "INSERT INTO egghead_MerchantSubscription (id, merchantAccountId, identifier, merchantCustomerId, merchantProductId, status) VALUES (?, 'account', ?, 'customer', 'product', 1)",
      [`row-${team.stripeId}`, team.stripeId],
    );
    await db.query(
      "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES (?, ?, 'egghead-pro', ?, 'active', ?)",
      [`plan-${team.n}`, team.organizationId, `row-${team.stripeId}`, JSON.stringify(fields)],
    );
    return add(fake, team, next.email);
  };
  await refuses(withRow({ ownerId: "somebody" }), "TEAM_MOVED_OVER");
  await refuses(
    withRow({ ownerId: "somebody", handover: { state: "odd" } }),
    "TEAM_RECORDS_DISAGREE",
  );
  assert.deepEqual((await withRow({ source: "rails_account_subscription" })).refusals, []);
});

// --- When something goes wrong ----------------------------------------------------------------

void test("a failure halfway leaves nothing behind, and the same command finishes", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const joining = await add(fake, team, "halfway@example.invalid");
  const leaving = await remove(fake, team, team.mate.email);
  const before = await everything();
  const failAt = (part: string) =>
    connectTo(fake, (sql) =>
      sql.includes(part) ? Promise.reject(new Error("synthetic failure")) : undefined,
    );
  await assert.rejects(
    joining.apply(failAt("INSERT INTO egghead_OrganizationMembership (")),
    /synthetic failure/,
  );
  await assert.rejects(leaving.apply(failAt("'$.revokedReason'")), /synthetic failure/);
  assert.deepEqual(await everything(), before);
  assert.deepEqual(await joining.apply(), applied());
  // The team has one person more by now, and that is part of what was approved.
  await refuses(leaving.apply(), "PLAN_MISMATCH");
});

void test("no answer to the commit: the same command says which it was", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const run = await add(fake, team, "commit@example.invalid");
  const lost = connectTo(fake, async (sql, connection) => {
    if (!/^commit$/i.test(sql.trim())) return;
    Object.assign(connection, { query: () => Promise.reject(new Error("synthetic lost")) });
    await db.query("SELECT 1");
    throw new Error("synthetic lost");
  });
  await refuses(run.apply(lost), "COMMIT_UNKNOWN");
  assert.deepEqual(await run.apply(), applied());
  // And here it had been saved.
  const second = await add(fake, team, "saved@example.invalid");
  const { userId } = (await second.read()).person;
  const saved = connectTo(fake, async (sql, connection) => {
    if (!/^commit$/i.test(sql.trim())) return;
    await connection.commit();
    throw new Error("synthetic lost");
  });
  await refuses(second.apply(saved), "COMMIT_UNKNOWN");
  assert.deepEqual(await opens(userId), TEAM);
  assert.deepEqual(await second.apply(), applied(true));
});

void test("only the approved plan, on the same database, within a day", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const run = await add(fake, team, "approved@example.invalid");
  const at = run.argv.indexOf("--expect-plan") + 1;
  await refuses(
    runOldTeamMember(run.argv.toSpliced(at, 1, "0".repeat(64)), connectTo(fake)),
    "PLAN_MISMATCH",
  );
  await refuses(run.apply(connectTo(fake, undefined, "e".repeat(64))), "PLAN_MISMATCH");
  const old = { ...(await run.read()), createdAt: inDays(-1.01).toISOString() };
  await rm(run.plan);
  await writeFile(run.plan, planText(old), { mode: 0o600 });
  await refuses(
    runOldTeamMember(run.argv.toSpliced(at, 1, bridgeHash(planText(old))), connectTo(fake)),
    "PLAN_EXPIRED",
  );
  assert.deepEqual(
    await readRows("SELECT 1 FROM egghead_User WHERE email = 'approved@example.invalid'"),
    [],
  );
});

void test("what changed since the dry run stops the apply", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const joining = await add(fake, team, "since@example.invalid");
  await block("since@example.invalid");
  await refuses(joining.apply(), "PERSON_BLOCKED");
  const made = await add(fake, team, "made@example.invalid");
  await person({ email: "made@example.invalid", rails: false });
  await refuses(made.apply(), "PLAN_MISMATCH");
  const full = await add(fake, team, "full@example.invalid");
  fake.plans.get(team.stripeId)?.items.forEach((item) => Object.assign(item, { quantity: 1 }));
  await refuses(full.apply(), "TEAM_FULL");
});

void test("the old site's list is asked again at the apply, but not for an undo", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const known = await person();
  const joining = await add(fake, team, known.email);
  await inIndex(known.email, "31338");
  await refuses(joining.apply(), "PERSON_UNCLEAR");
  // Who a new account is linked to is part of what was approved.
  const linked = await add(fake, team, "linked-since@example.invalid");
  await inIndex("linked-since@example.invalid", "31339");
  await refuses(linked.apply(), "PLAN_MISMATCH");
  const leaving = await remove(fake, team, team.mate.email);
  await leaving.apply();
  await inIndex(team.mate.email, "31340");
  assert.deepEqual(await (await runOf(fake, team, { undo: leaving.receipt })).apply(), undone());
});

void test("a grant that comes in while the apply waits is seen", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const run = await remove(fake, team, team.mate.email);
  const before = await seatFields(team, team.mate.userId);
  let isIn = false;
  const late = connectTo(fake, async (sql) => {
    // Right after the apply has the plan's map row.
    if (isIn || !/egghead_MerchantSubscription[\s\S]*FOR UPDATE/.test(sql)) return;
    isIn = true;
    await ownGrant(team, team.mate, `late-${team.n}`);
  });
  await refuses(run.apply(late), "PLAN_MISMATCH");
  assert.equal(isIn, true);
  assert.deepEqual(await seatFields(team, team.mate.userId), before);
  assert.equal((await grantOf(`late-${team.n}`))?.["open"], 1);
});

void test("the apply takes every lock before its first plain read, in a move's order", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const run = await remove(fake, team, team.mate.email);
  const said: string[] = [];
  let mapWasLocked = false;
  await run.apply(
    connectTo(fake, async (sql) => {
      if (/^\s*UPDATE/.test(sql) && !mapWasLocked)
        await assert.rejects(
          db.query(
            "SELECT 1 FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ? FOR SHARE NOWAIT",
            [team.stripeId],
          ),
          () => (mapWasLocked = true),
        );
      said.push(sql);
    }),
  );
  assert.equal(mapWasLocked, true, "an import and a move wait for it");
  const start = said.findLastIndex((sql) => /^\s*(?:begin|start transaction)/i.test(sql));
  const reads = said.slice(
    start + 1,
    said.findIndex((sql) => /^\s*UPDATE/.test(sql)),
  );
  const locks = reads.slice(
    0,
    reads.findIndex((sql) => !sql.includes("FOR UPDATE")),
  );
  assert.deepEqual(
    locks.map((sql) => /FROM (\w+)/.exec(sql)?.[1]),
    [
      "GrantSubscriptionMap",
      "egghead_MerchantSubscription",
      "egghead_Entitlement",
      "egghead_Organization",
      "egghead_OrganizationMembership",
      "egghead_User",
      "egghead_Entitlement",
    ],
  );
  assert.equal(
    reads.slice(locks.length).some((sql) => sql.includes("FOR UPDATE")),
    false,
  );
});

void test("the receipt is there before the first write, and holds what an undo needs", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake);
  const run = await remove(fake, team, team.mate.email);
  let atFirstWrite: string | null = null;
  await run.apply(
    connectTo(fake, async (sql) => {
      if (atFirstWrite === null && /^\s*(?:UPDATE|INSERT)/.test(sql))
        atFirstWrite = await readFile(run.receipt, "utf8");
    }),
  );
  assert.ok(atFirstWrite);
  const receipt = oldTeamReceiptSchema.parse(JSON.parse(atFirstWrite));
  assert.deepEqual(receipt.plan, await run.read());
  assert.deepEqual(receipt.plan.before, { onTeam: true, mark: null });
  assert.match(receipt.note, /old site doesn't know about this change/);
});

void test("the exit code, codes only, and what an apply needs", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, { paid: 1 });
  const run = await add(fake, team, "printed@example.invalid");
  const dry = run.argv.slice(0, run.argv.indexOf("--apply"));
  assert.equal(await printOldTeamMember(dry, connectTo(fake)), 1);
  const full = { seats: { paid: 1, taken: 1 }, note: TEAM_FULL_NOTE };
  assert.deepEqual(JSON.parse(printed.at(-1) ?? ""), {
    mode: "dry-run",
    refusals: ["TEAM_FULL"],
    planSha256: null,
    ...full,
  });
  // After the dry run the old site gave away more seats than the team pays for.
  const late = await teamOf(fake, { paid: 2 });
  const approved = await add(fake, late, "late@example.invalid");
  await seat(late, await person(), { onTeam: true });
  await seat(late, await person(), { onTeam: true });
  assert.equal(await printOldTeamMember(approved.argv, connectTo(fake)), 1);
  assert.deepEqual(JSON.parse(printed.at(-1) ?? ""), {
    event: "old_team_member_refused",
    codes: ["TEAM_FULL"],
    seats: { paid: 2, taken: 3 },
    note: TEAM_FULL_NOTE,
  });
  assert.match(TEAM_FULL_NOTE, /old site may have given away a seat/);
  assert.equal(await printOldTeamMember(["--plan", "x"], connectTo(fake)), 1);
  assert.ok(printed.some((line) => line.includes('"codes":["INPUT_INVALID"]')));
  const broken = printOldTeamMember(dry, () => Promise.reject(outage()));
  assert.equal(await broken, 1);
  assert.match(printed.at(-1) ?? "", /"codes":\["UNEXPECTED_FAILURE"\]/);
  printed.forEach(namesNobody);
  assert.equal(APPROVAL, "EGGHEAD_OLD_TEAM_MEMBER_APPROVED");
});
