// Operator email changes on real MySQL 8, with a fake Stripe that can fail
// before, during and after its write. Creates and drops its own loopback
// *_test schema from the live-schema fixture and the reviewed sign-up DDL.
// MEMBER_EMAIL_CHANGE_MYSQL_URL=mysql://root@127.0.0.1:3306/ pnpm member:email-change:mysql-test
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before as beforeAll, test } from "node:test";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  membershipCustomerMetadata,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import mysql, { type Connection } from "mysql2/promise";
import { z } from "zod";
import { normalizeEmail } from "../apps/web/src/access/rails-access-delta";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { AUTH_QUERY_FINGERPRINTS } from "../apps/web/src/db/auth-query-fingerprints";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  normalizeLegacyIdentityEmail,
  suppressionKeyFingerprint,
} from "../apps/web/src/signup/legacy-identity-hmac";
import { existingUserId } from "../apps/web/src/signup/signin-link";
import {
  mysqlSignupRouteReaders,
  resolvePaidSignupRoute,
} from "../apps/web/src/signup/signup-route";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import {
  connectFromEnvironment,
  runMemberEmailChange,
  type ChangeDeps,
} from "./member-email-change";
import {
  EmailChangeRefused,
  requestedAddresses,
  type RefusalCode,
} from "./member-email-change-model";
import { privateScratchRoot } from "./private-scratch";

const raw = process.env["MEMBER_EMAIL_CHANGE_MYSQL_URL"];
if (!raw) throw new Error("MEMBER_EMAIL_CHANGE_MYSQL_URL must name a disposable loopback MySQL");
const server = new URL(raw);
if (server.protocol !== "mysql:" || !["127.0.0.1", "localhost"].includes(server.hostname))
  throw new Error("The email change suite refuses nonlocal MySQL");
const schema = `member_email_${process.pid}_${Date.now()}_test`;
const schemaUrl = new URL(server.href);
schemaUrl.pathname = `/${schema}`;

const KEY = "synthetic-suppression-key-not-a-real-secret";
process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = schemaUrl.href;
process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = KEY;
process.env["EGGHEAD_LEGACY_IDENTITY_HMAC_KEY"] = "a1".repeat(32);

const admin = await mysql.createConnection({ uri: server.href, timezone: "Z" });
await admin.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
const db = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
const root = await mkdtemp(join(await privateScratchRoot(), "email-change-"));
after(async () => {
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
  await admin.end();
  await rm(root, { recursive: true });
});

const RUN_ID = "lii-20261224T000000Z-00000000";
const runs = z.array(z.object({ seq: z.number() }));
let runSeq = 0;
const file = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
beforeAll(async () => {
  const migrations = await Promise.all(
    [
      "0001-legacy-identity-index",
      "0002-native-signup-intent",
      "0003-payment-resolution",
      "0004-member-email-change",
    ].map((name) => file(`../apps/web/src/signup/migrations/${name}.sql`)),
  );
  const ddl = migrations.flatMap((text) =>
    text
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
  const [rows] = await db.query("SELECT seq FROM egghead_LegacyIdentityIndexRun");
  runSeq = runs.parse(rows)[0]?.seq ?? 0;
});

// --- Fake Stripe -----------------------------------------------------------

type FakeCustomer = {
  id: string;
  email: string | null;
  metadata: Record<string, string>;
  livemode: boolean;
  deleted?: true;
};
type FakeSubscription = { id: string; customer: string; status: string; ended_at: number | null };
/** `before`: nothing is written. `lost`: written, but the reply never comes.
 * `ignored`: Stripe says yes and keeps the old address. */
type Failure = "before" | "lost" | "after" | "ignored" | null;

const PRO_ITEMS = {
  has_more: false,
  data: [{ price: { id: "price_x", product: EGGHEAD_STRIPE_CATALOGUE.products[0] } }],
};
const outage = () => new Error("synthetic Stripe outage quoting member@example.invalid");
const page = <T>(data: T[]) => ({ data: data.slice(0, 25), has_more: data.length > 25 });

function fakeStripe() {
  const customers = new Map<string, FakeCustomer>();
  const subscriptions: FakeSubscription[] = [];
  const state: { failure: Failure; updates: string[] } = { failure: null, updates: [] };
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  let failAfter = false;
  Object.assign(stripe.customers, {
    retrieve: async (id: string) => {
      if (failAfter) {
        failAfter = false;
        throw outage();
      }
      const found = customers.get(id);
      return found ? structuredClone(found) : { id, deleted: true };
    },
    list: async ({ email }: { email: string }) =>
      page([...customers.values()].filter((row) => !row.deleted && row.email === email)),
    search: async ({ query }: { query: string }) => {
      const named = /^metadata\["userId"\]:(".*")$/.exec(query)?.[1];
      const email = /^email:(".*")$/.exec(query)?.[1];
      return page(
        [...customers.values()].filter((row) =>
          named
            ? row.metadata["userId"] === JSON.parse(named)
            : email !== undefined && row.email?.toLowerCase() === JSON.parse(email),
        ),
      );
    },
    update: async (id: string, input: { email: string }) => {
      if (state.failure === "before") throw outage();
      const found = customers.get(id);
      assert.ok(found);
      assert.deepEqual(Object.keys(input), ["email"]);
      if (state.failure === "ignored") return structuredClone(found);
      found.email = input.email;
      state.updates.push(id);
      if (state.failure === "lost") throw outage();
      if (state.failure === "after") failAfter = true;
      return structuredClone(found);
    },
  });
  Object.assign(stripe.subscriptions, {
    list: async ({ customer }: { customer: string }) =>
      page(
        subscriptions
          .filter((row) => row.customer === customer)
          .map((row) => Object.assign(structuredClone(row), { metadata: {}, items: PRO_ITEMS })),
      ),
  });
  return { stripe, customers, subscriptions, state };
}
type Fake = ReturnType<typeof fakeStripe>;

// --- Members ---------------------------------------------------------------

let sequence = 0;
const hash = (email: string) => suppressionHmac(email, KEY);
const readRows = async (sql: string, values: unknown[] = []) =>
  z.array(z.record(z.string(), z.unknown())).parse((await db.query(sql, values))[0]);
const recorded = z.enum(["stripe_pending", "done", "undo_pending", "undone"]);

async function member(options: { railsUserId?: string; role?: string; fields?: object } = {}) {
  const n = ++sequence;
  const userId = `member-${n}`;
  const oldEmail = `old-${n}@example.invalid`;
  const newEmail = `new-${n}@example.invalid`;
  await db.query(
    "INSERT INTO egghead_User (id, email, name, role, fields, emailVerified) VALUES (?, ?, 'Synthetic', ?, ?, UTC_TIMESTAMP(3))",
    [
      userId,
      oldEmail,
      options.role ?? "user",
      JSON.stringify({
        ...options.fields,
        ...(options.railsUserId ? { legacyRailsUserId: options.railsUserId } : {}),
      }),
    ],
  );
  await signIn(userId);
  return { userId, oldEmail, newEmail, session: `session-${userId}-1` };
}
type Member = Awaited<ReturnType<typeof member>>;

const signIn = (userId: string, n = 1) =>
  db.query(
    "INSERT INTO egghead_Session (sessionToken, userId, expires) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL 30 DAY)",
    [`session-${userId}-${n}`, userId],
  );
const token = (identifier: string, value: string) =>
  db.query(
    "INSERT INTO egghead_VerificationToken (identifier, token, expires) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL 1 DAY)",
    [identifier, value],
  );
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
const clearIndex = () => db.query("DELETE FROM egghead_LegacyIdentityIndex");

/** A paying CourseBuilder customer, mapped to the member. */
async function pays(
  fake: Fake,
  who: Member,
  metadata: Record<string, string> = membershipCustomerMetadata(who.userId),
) {
  const id = `cus_${who.userId.replace("-", "")}${fake.customers.size}`;
  fake.customers.set(id, { id, email: who.oldEmail, metadata: { ...metadata }, livemode: false });
  await db.query(
    "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'account', ?, 1)",
    [`row-${id}`, who.userId, id],
  );
  return id;
}
/** A subscription Rails still bills, imported for this member. */
async function railsBilling(fake: Fake, who: Member, sourceId: string, email: string) {
  const id = `cus_rails${sourceId}`;
  fake.customers.set(id, { id, email, metadata: {}, livemode: false });
  fake.subscriptions.push({
    id: `sub_rails${sourceId}`,
    customer: id,
    status: "active",
    ended_at: null,
  });
  await db.query(
    "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
    [`sub_rails${sourceId}`, sourceId],
  );
  await db.query(
    "INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId) VALUES (?, 'egghead_all_access_subscription', ?, 'rails_account_subscription', ?)",
    [`grant-${sourceId}`, who.userId, sourceId],
  );
  return id;
}

// --- Running the script ----------------------------------------------------

type Hook = { db: Connection };
function script(fake: Fake, hook: (deps: Hook) => void = () => undefined, target = "f".repeat(64)) {
  return async (): Promise<ChangeDeps> => {
    const connection = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
    hook({ db: connection });
    return { db: connection, stripe: fake.stripe, target, live: false, hash };
  };
}
const outcome = z.looseObject({
  mode: z.string(),
  refusals: z.array(z.string()).optional(),
  planSha256: z.string().nullish(),
  state: z.string().optional(),
  linkedAccounts: z.array(z.unknown()).optional(),
});
const dir = async () => mkdtemp(join(root, "run-"));

async function requestFile(who: Member, overrides: object = {}) {
  const path = join(await dir(), "request.json");
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      userId: who.userId,
      oldEmail: who.oldEmail,
      newEmail: who.newEmail,
      supportReference: "case-1",
      reviewer: "Synthetic Reviewer",
      ...overrides,
    }),
    { mode: 0o600 },
  );
  return path;
}

/** The same files through every step, as an operator would. */
async function change(fake: Fake, who: Member, source?: { undo: string } | { request: string }) {
  const input = source ?? { request: await requestFile(who) };
  const folder = await dir();
  const plan = join(folder, "plan.json");
  const receipt = join(folder, "receipt.json");
  const undo = "undo" in input;
  const base = [
    ...("undo" in input ? ["--undo", input.undo] : ["--request", input.request]),
    "--plan",
    plan,
    "--database",
    schema,
    "--branch",
    "local",
  ];
  const output: string[] = [];
  const run = async (argv: string[], connect = script(fake)) => {
    const result = outcome.parse(await runMemberEmailChange(argv, connect));
    output.push(JSON.stringify(result));
    // Whatever it prints, it never names anyone.
    for (const secret of [who.oldEmail, who.newEmail, "@", "Synthetic", "cus_", who.userId])
      assert.equal(output.at(-1)?.includes(secret), false, secret);
    return result;
  };
  const dry = await run(base);
  const apply = (links = 0, connect = script(fake)) =>
    run(
      [
        ...base,
        "--apply",
        "--expect-plan",
        dry.planSha256 ?? "0".repeat(64),
        "--confirm-linked-accounts",
        String(links),
        ...(undo ? [] : ["--receipt", receipt]),
      ],
      connect,
    );
  return { dry, apply, receipt, plan };
}
const refuses = (work: Promise<unknown>, ...codes: RefusalCode[]) =>
  assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof EmailChangeRefused, String(error));
    assert.deepEqual(error.codes, codes);
    return true;
  });

async function account(who: Member) {
  const [user] = await readRows("SELECT email, emailVerified FROM egghead_User WHERE id = ?", [
    who.userId,
  ]);
  const [record] = await readRows(
    "SELECT state FROM egghead_MemberEmailChange WHERE userId = ? AND state <> 'moved_back' ORDER BY createdAt DESC LIMIT 1",
    [who.userId],
  );
  return {
    email: user?.["email"],
    verified: user?.["emailVerified"] !== null,
    state: record ? recorded.parse(record["state"]) : null,
    sessions: (await readRows("SELECT 1 FROM egghead_Session WHERE userId = ?", [who.userId]))
      .length,
  };
}
const route = (emailNormalized: string) =>
  resolvePaidSignupRoute({ emailNormalized, now: Date.now() }, mysqlSignupRouteReaders(db));
const moved = (who: Member) => ({
  email: who.newEmail,
  verified: false,
  state: "done",
  sessions: 0,
});
const untouched = (who: Member) => ({
  email: who.oldEmail,
  verified: true,
  state: null,
  sessions: 1,
});

// --- The change ------------------------------------------------------------

void test("a member with no Stripe customer: the old address, its links and its session stop working", async () => {
  const fake = fakeStripe();
  const who = await member();
  const bystander = await member();
  const secret = createHash("sha256").update("link").digest("hex");
  await token(who.oldEmail, secret);
  await token("login-only-user:abc", who.userId);
  await token("signup-link:abc", who.userId);
  await token(`signup-checkout:${await hash(who.oldEmail)}`, "checkout");
  await token("signup-link:def", bystander.userId);
  assert.equal(await existingUserId(db, who.oldEmail), who.userId);
  const run = await change(fake, who);
  assert.deepEqual(run.dry.refusals, []);
  assert.equal(run.dry["sessions"], 1);
  assert.equal(run.dry["links"], 4);
  assert.deepEqual(await account(who), untouched(who), "a dry run writes nothing");

  const applied = await run.apply();
  assert.equal(applied.state, "done");
  assert.equal(applied["linksRemoved"], 4);
  assert.deepEqual(await account(who), moved(who));
  // No sign-in link: nobody is found, and sign-up won't start an account there.
  assert.equal(await existingUserId(db, who.oldEmail), null);
  assert.deepEqual(await route(who.oldEmail), { kind: "rails", reason: "former_address" });
  assert.equal(await existingUserId(db, who.newEmail), who.userId);
  // The old link and the open session, by the statements sign-in uses.
  const byPair = AUTH_QUERY_FINGERPRINTS.tokenByPair;
  assert.deepEqual((await db.execute(byPair, [who.oldEmail, secret]))[0], []);
  const session = AUTH_QUERY_FINGERPRINTS.sessionAndUser;
  assert.deepEqual((await db.execute(session, [who.session]))[0], []);
  // Nobody else's link or session went with them.
  assert.equal((await account(bystander)).sessions, 1);
  assert.equal(
    (await readRows("SELECT 1 FROM egghead_VerificationToken WHERE token = ?", [bystander.userId]))
      .length,
    1,
  );
  // Running it again changes nothing.
  await signIn(who.userId, 2);
  assert.equal((await run.apply())["alreadyDone"], true);
  assert.equal((await account(who)).sessions, 1);
});

void test("a paying member, and one who bought before signing in: their Stripe customer follows", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  assert.equal(run.dry["customersToChange"], 1);
  assert.equal((await run.apply())["customersChanged"], 1);
  assert.equal(fake.customers.get(id)?.email, who.newEmail);

  // A former guest's customer names the sign-up intent and no user.
  const guest = await member();
  const guestCustomer = await pays(fake, guest, signupGuestCustomerMetadata(randomUUID()));
  await (await change(fake, guest)).apply();
  assert.equal(fake.customers.get(guestCustomer)?.email, guest.newEmail);

  // Billing that moved here from Rails, on a customer CourseBuilder owns now.
  const adopted = await member();
  const adoptedCustomer = await pays(fake, adopted, {
    egghead_owner: "cb",
    egghead_owner_generation: "2",
    egghead_owner_timeline: "rails@0;cb@1700000000",
  });
  await (await change(fake, adopted)).apply();
  assert.equal(fake.customers.get(adoptedCustomer)?.email, adopted.newEmail);
  assert.deepEqual(fake.state.updates, [id, guestCustomer, adoptedCustomer]);
});

void test("a team owner's customer follows; a team member's change leaves the team's billing alone", async () => {
  const fake = fakeStripe();
  const owner = await member();
  const seat = await member();
  const id = await pays(fake, owner);
  // Someone's open checkout on the team isn't either member's own.
  await db.query(
    "INSERT INTO egghead_Organization (id, name, fields) VALUES ('team-1', 'Synthetic team', ?)",
    [
      JSON.stringify({
        stripeSubscriptionCheckout: {
          country: "US",
          pendingUntil: Math.floor(Date.now() / 1000) + 600,
          productId: "synthetic-product",
          token: "synthetic-attempt",
        },
      }),
    ],
  );
  await mapInOrder([owner, seat], (who) =>
    db.query(
      "INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId) VALUES (?, 'team-1', ?, ?)",
      [`seat-${who.userId}`, owner.userId, who.userId],
    ),
  );
  await (await change(fake, seat)).apply();
  assert.equal(fake.customers.get(id)?.email, owner.oldEmail);
  assert.deepEqual(await account(seat), moved(seat));
  await (await change(fake, owner)).apply();
  assert.equal(fake.customers.get(id)?.email, owner.newEmail);
  // Seats hang off the account id, so both keep theirs.
  assert.equal(
    (await readRows("SELECT 1 FROM egghead_OrganizationMembership WHERE organizationId = 'team-1'"))
      .length,
    2,
  );
});

void test("linked GitHub accounts are listed as hashes and must be counted to apply", async () => {
  const fake = fakeStripe();
  const who = await member();
  await db.query(
    "INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES (?, 'oauth', 'github', '424242')",
    [who.userId],
  );
  const run = await change(fake, who);
  assert.deepEqual(run.dry.linkedAccounts, [
    {
      provider: "github",
      // Keyed, so a short provider id can't be guessed back from it.
      ref: createHmac("sha256", await hash(who.oldEmail))
        .update("424242")
        .digest("hex")
        .slice(0, 12),
    },
  ]);
  await refuses(run.apply(), "LINKED_ACCOUNTS_UNCONFIRMED");
  assert.deepEqual(await account(who), untouched(who));
  assert.equal((await run.apply(1)).state, "done");
  // An undo sees the same account as the change did.
  const undo = await change(fake, who, { undo: run.receipt });
  assert.deepEqual(undo.dry.linkedAccounts, run.dry.linkedAccounts);
  assert.deepEqual(undo.dry.refusals, []);
  assert.equal(
    (await readRows("SELECT 1 FROM egghead_Account WHERE userId = ?", [who.userId])).length,
    1,
  );
});

// --- Rails still owns some members' email ----------------------------------

void test("a Rails member changes in Rails first; then this finishes the rest", async () => {
  const fake = fakeStripe();
  const who = await member({ railsUserId: "9001" });
  await inIndex(who.oldEmail, "9001");
  const customer = await railsBilling(fake, who, "7001", who.oldEmail);
  const request = await requestFile(who);
  assert.deepEqual((await change(fake, who, { request })).dry.refusals, [
    "CHANGE_RAILS_FIRST",
    "RAILS_BILLING_NOT_MOVED",
  ]);
  // Rails has the new address, but its Stripe worker hasn't run yet.
  await clearIndex();
  await inIndex(who.newEmail, "9001", 1);
  assert.deepEqual((await change(fake, who, { request })).dry.refusals, [
    "RAILS_BILLING_NOT_MOVED",
  ]);
  const billed = fake.customers.get(customer);
  assert.ok(billed);
  billed.email = who.newEmail;
  // The nightly import may move the account row before anyone runs this.
  const early = await change(fake, who, { request });
  assert.equal(early.dry["accountAlreadyMoved"], false);
  await db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [who.newEmail, who.userId]);
  await refuses(early.apply(), "PLAN_MISMATCH");
  // Someone took the old address in between: ending its access could hurt them.
  await db.query("INSERT INTO egghead_User (id, email) VALUES ('took-old-address', ?)", [
    who.oldEmail,
  ]);
  assert.deepEqual((await change(fake, who, { request })).dry.refusals, [
    "OLD_ADDRESS_HELD_BY_ANOTHER_ACCOUNT",
  ]);
  await db.query("DELETE FROM egghead_User WHERE id = 'took-old-address'");
  const run = await change(fake, who, { request });
  assert.equal(run.dry["accountAlreadyMoved"], true);
  assert.equal(run.dry["customersLeft"], 1);
  await run.apply();
  assert.deepEqual(await account(who), moved(who));
  // An undo also waits for Rails, then for its Stripe worker.
  const undo = { undo: run.receipt };
  assert.deepEqual((await change(fake, who, undo)).dry.refusals, [
    "CHANGE_RAILS_FIRST",
    "RAILS_BILLING_NOT_MOVED",
  ]);
  await clearIndex();
  await inIndex(who.oldEmail, "9001", 1);
  billed.email = who.oldEmail;
  assert.equal((await (await change(fake, who, undo)).apply()).state, "undone");
  assert.equal((await account(who)).email, who.oldEmail);
  assert.deepEqual(fake.state.updates, [], "Rails's customer is never written");
  await clearIndex();
});

void test("a mapped customer Rails still owns, with nothing left to bill, is left as it is", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who, {});
  const run = await change(fake, who);
  assert.equal(run.dry["customersToChange"], 0);
  assert.equal(run.dry["customersLeft"], 1);
  assert.equal((await run.apply()).state, "done");
  assert.equal(fake.customers.get(id)?.email, who.oldEmail);
  assert.deepEqual(fake.state.updates, []);
});

void test("Rails identity that isn't clearly this member's refuses", async () => {
  const fake = fakeStripe();
  const cases: [string, RefusalCode, (who: Member) => Promise<unknown>][] = [
    ["9101", "RAILS_IDENTITY_CONFLICT", (who) => inIndex(who.newEmail, "9999")],
    ["9102", "RAILS_IDENTITY_CONFLICT", async () => undefined],
    [
      "9103",
      "RAILS_IDENTITY_CONFLICT",
      async (who) => {
        await inIndex(who.newEmail, "9103");
        await inIndex(who.oldEmail, "9103");
      },
    ],
    // Not linked here, but Rails knows one of the addresses.
    ["", "RAILS_IDENTITY_CONFLICT", (who) => inIndex(who.oldEmail, "9104")],
    ["", "RAILS_IDENTITY_CONFLICT", (who) => inIndex(who.newEmail, "9105")],
  ];
  await mapInOrder(cases, async ([railsUserId, code, arrange]) => {
    const who = await member(railsUserId ? { railsUserId } : {});
    await arrange(who);
    assert.deepEqual((await change(fake, who)).dry.refusals, [code]);
    await clearIndex();
  });
  const who = await member();
  await db.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = 1");
  assert.deepEqual((await change(fake, who)).dry.refusals, ["RAILS_INDEX_UNAVAILABLE"]);
  await db.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = ?", [Date.now() - 500]);
});

// --- Refusals --------------------------------------------------------------

void test("every other refusal, each on its own, and nothing is written", async () => {
  const intent = (identity: string, state: string, userId: string | null, days = 1) =>
    db.query(
      "INSERT INTO egghead_NativeSignupIntent (identityHmac, intentId, state, userId, expiresAt) VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL ? DAY)",
      [identity, randomUUID(), state, userId, days],
    );
  const suppress = async (email: string) =>
    db.query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')", [
      await hash(email),
    ]);
  type Case = {
    code: RefusalCode;
    member?: Parameters<typeof member>[0];
    request?: (who: Member) => object;
    arrange?: (who: Member, fake: Fake) => Promise<unknown>;
  };
  const cases: Case[] = [
    { code: "ACCOUNT_BANNED", member: { role: "banned" } },
    { code: "ACCOUNT_BANNED", member: { fields: { isBanned: true } } },
    { code: "ACCOUNT_IS_STAFF", member: { role: "contributor" } },
    {
      code: "ACCOUNT_IS_STAFF",
      arrange: async (who) => {
        await db.query(
          "INSERT IGNORE INTO egghead_Role (id, name) VALUES ('instructor-role', 'instructor')",
        );
        await db.query(
          "INSERT INTO egghead_UserRole (userId, roleId) VALUES (?, 'instructor-role')",
          [who.userId],
        );
      },
    },
    {
      code: "ACCOUNT_ERASED",
      arrange: (who) =>
        db.query("UPDATE egghead_User SET id = 'erased' WHERE id = ?", [who.userId]),
      request: () => ({ userId: "erased" }),
    },
    { code: "ACCOUNT_NOT_FOUND", request: () => ({ userId: "nobody" }) },
    {
      code: "ACCOUNT_EMAIL_MISMATCH",
      request: () => ({ oldEmail: "someone.else@example.invalid" }),
    },
    {
      code: "NEW_ADDRESS_TAKEN",
      arrange: (who) =>
        db.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
          `taker-${who.userId}`,
          who.newEmail,
        ]),
    },
    // The column folds accents, so this account already blocks the address.
    {
      code: "NEW_ADDRESS_TAKEN",
      arrange: (who) =>
        db.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
          `folded-${who.userId}`,
          who.newEmail.replace("new", "néw"),
        ]),
    },
    {
      code: "NEW_ADDRESS_RESERVED",
      arrange: async (who) => intent(await hash(who.newEmail), "started", null),
    },
    {
      code: "NEW_ADDRESS_WAS_ANOTHER_MEMBERS",
      arrange: async (who) =>
        db.query(
          "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state) VALUES (?, 'another-member', ?, ?, 'done')",
          [randomUUID(), await hash(who.newEmail), "0".repeat(64)],
        ),
    },
    { code: "ADDRESS_SUPPRESSED", arrange: (who) => suppress(who.oldEmail) },
    { code: "ADDRESS_SUPPRESSED", arrange: (who) => suppress(who.newEmail) },
    {
      code: "CHECKOUT_IN_PROGRESS",
      arrange: async (who) => intent(await hash(who.oldEmail), "session_open", null, -1),
    },
    {
      code: "CHECKOUT_IN_PROGRESS",
      arrange: async (who) => intent(await hash(who.userId), "pay_open", who.userId),
    },
    {
      code: "CHECKOUT_IN_PROGRESS",
      arrange: async (who) => {
        await db.query("INSERT INTO egghead_Organization (id, name, fields) VALUES (?, ?, ?)", [
          `org-${who.userId}`,
          `egghead-personal:${who.userId}`,
          JSON.stringify({
            stripeSubscriptionCheckout: {
              country: "US",
              pendingUntil: Math.floor(Date.now() / 1000) + 60,
              productId: "egghead-pro",
              token: "t",
            },
          }),
        ]);
        await db.query(
          "INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId) VALUES (?, ?, ?, ?)",
          [`personal-${who.userId}`, `org-${who.userId}`, who.userId, who.userId],
        );
      },
    },
    {
      code: "ANOTHER_CHANGE_UNFINISHED",
      arrange: (who) =>
        db.query(
          "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state) VALUES (?, ?, ?, ?, 'stripe_pending')",
          [randomUUID(), who.userId, "1".repeat(64), "2".repeat(64)],
        ),
    },
    // The mapped customer: another account's, unmarked owner, moving owner, other address, live mode.
    ...(
      [
        ["STRIPE_CUSTOMER_UNCLEAR", { metadata: { userId: "someone-else" } }],
        ["STRIPE_CUSTOMER_UNCLEAR", { metadata: { egghead_owner: "cb" } }],
        [
          "STRIPE_CUSTOMER_UNCLEAR",
          {
            metadata: {
              egghead_owner: "cb",
              egghead_owner_generation: "2",
              egghead_owner_timeline: `rails@0;cb@${Math.floor(Date.now() / 1000) + 3600}`,
            },
          },
        ],
        ["STRIPE_CUSTOMER_UNCLEAR", { livemode: true }],
        ["STRIPE_EMAIL_UNEXPECTED", { email: "billing@example.invalid" }],
      ] satisfies [RefusalCode, Partial<FakeCustomer>][]
    ).map(
      ([code, fields]): Case => ({
        code,
        arrange: async (who, fake) => {
          const found = fake.customers.get(await pays(fake, who));
          assert.ok(found);
          Object.assign(found, fields);
        },
      }),
    ),
    {
      code: "STRIPE_READ_INCOMPLETE",
      arrange: async (who, fake) => {
        for (let n = 0; n < 26; n++)
          fake.customers.set(`cus_many${n}`, {
            id: `cus_many${n}`,
            email: who.oldEmail,
            metadata: {},
            livemode: false,
          });
      },
    },
    {
      code: "STRIPE_CUSTOMER_UNMAPPED",
      arrange: async (who, fake) =>
        fake.customers.set("cus_unmapped", {
          id: "cus_unmapped",
          email: "elsewhere@example.invalid",
          metadata: { userId: who.userId },
          livemode: false,
        }),
    },
    {
      code: "BILLING_NOT_THIS_MEMBERS",
      arrange: async (who, fake) => {
        fake.customers.set("cus_stranger", {
          id: "cus_stranger",
          email: who.newEmail,
          metadata: {},
          livemode: false,
        });
        fake.subscriptions.push({
          id: "sub_stranger",
          customer: "cus_stranger",
          status: "past_due",
          ended_at: null,
        });
      },
    },
  ];
  await mapInOrder([...cases.entries()], async ([n, entry]) => {
    const fake = fakeStripe();
    const who = await member(entry.member);
    await entry.arrange?.(who, fake);
    const before = await account(who);
    const run = await change(fake, who, {
      request: await requestFile(who, entry.request?.(who)),
    });
    assert.deepEqual(run.dry.refusals, [entry.code], `case ${n}`);
    assert.equal(run.dry.planSha256, null);
    await assert.rejects(readFile(run.plan), "a refused dry run saves no plan");
    assert.deepEqual(await account(who), before);
    assert.deepEqual(fake.state.updates, []);
  });
  const who = await member();
  await mapInOrder(
    [
      ["new-ñ@example.invalid", "NEW_ADDRESS_UNUSABLE"],
      ["new@xn--exmple-cua.invalid", "NEW_ADDRESS_UNUSABLE"],
      ["not-an-address", "NEW_ADDRESS_UNUSABLE"],
      [who.oldEmail.toUpperCase(), "SAME_ADDRESS"],
    ] satisfies [string, RefusalCode][],
    async ([newEmail, code]) =>
      refuses(change(fakeStripe(), who, { request: await requestFile(who, { newEmail }) }), code),
  );
});

void test("an old plan that ended, and billing for something else, don't stand in the way", async () => {
  const fake = fakeStripe();
  const who = await member();
  const plain = { email: who.oldEmail, metadata: {}, livemode: false };
  fake.customers.set("cus_ended", { id: "cus_ended", ...plain });
  fake.customers.set("cus_none", { id: "cus_none", ...plain });
  fake.subscriptions.push({
    id: "sub_ended",
    customer: "cus_ended",
    status: "canceled",
    ended_at: 1,
  });
  const run = await change(fake, who);
  assert.equal(run.dry["customersLeft"], 2);
  assert.equal((await run.apply()).state, "done");
  assert.deepEqual(fake.state.updates, []);
});

// --- Changes and stops between the steps -----------------------------------

void test("anything that changes between the dry run and the apply refuses, and nothing is written", async () => {
  const fake = fakeStripe();
  const taken = await member();
  const run = await change(fake, taken);
  await db.query("INSERT INTO egghead_User (id, email) VALUES ('late-taker', ?)", [taken.newEmail]);
  await refuses(run.apply(), "NEW_ADDRESS_TAKEN");
  assert.deepEqual(await account(taken), untouched(taken));

  const buyer = await member();
  const early = await change(fake, buyer);
  await pays(fake, buyer);
  await refuses(early.apply(), "PLAN_MISMATCH");
  assert.deepEqual(await account(buyer), untouched(buyer));
  assert.deepEqual(fake.state.updates, []);

  // An edited plan, or the wrong one, is never read.
  const edited = await change(fake, await member());
  await writeFile(edited.plan, (await readFile(edited.plan, "utf8")).replace("member-", "member_"));
  await refuses(edited.apply(), "PLAN_MISMATCH");
});

void test("a stopped change won't finish on another database, or once the account moved again", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  fake.state.failure = "before";
  // The recorded time is UTC, whatever the connection's own zone: the erasure
  // pass compares it with the time of a request.
  const pacific = script(fake, ({ db: connection }) => {
    void connection.query("SET time_zone = '-08:00'");
  });
  await refuses(run.apply(0, pacific), "STRIPE_FAILED");
  const [recordedAt] = await readRows(
    "SELECT ABS(TIMESTAMPDIFF(MINUTE, createdAt, UTC_TIMESTAMP(3))) AS minutes FROM egghead_MemberEmailChange WHERE userId = ?",
    [who.userId],
  );
  assert.equal(recordedAt?.["minutes"], 0);
  fake.state.failure = null;
  await refuses(run.apply(0, script(fake, undefined, "e".repeat(64))), "PLAN_MISMATCH");
  await db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [
    `elsewhere-${who.userId}@example.invalid`,
    who.userId,
  ]);
  await refuses(run.apply(), "CHANGED_SINCE");
  assert.equal(fake.customers.get(id)?.email, who.oldEmail);
  assert.equal((await account(who)).state, "stripe_pending");
});

void test("a stop before, during or after Stripe's write finishes on the next run", async () => {
  await mapInOrder(["before", "lost", "after", "ignored"] as const, async (failure) => {
    const unwritten = failure === "before" || failure === "ignored";
    const fake = fakeStripe();
    const who = await member();
    const id = await pays(fake, who);
    const run = await change(fake, who);
    fake.state.failure = failure;
    await refuses(run.apply(), "STRIPE_FAILED");
    // Ours is whole and says Stripe is outstanding; the old address is already out.
    assert.deepEqual(await account(who), { ...moved(who), state: "stripe_pending" }, failure);
    assert.deepEqual(await route(who.oldEmail), { kind: "rails", reason: "former_address" });
    assert.equal(fake.customers.get(id)?.email, unwritten ? who.oldEmail : who.newEmail);
    // No second change starts on top of it.
    const again = await change(fake, who, {
      request: await requestFile(who, {
        oldEmail: who.newEmail,
        newEmail: `third-${who.userId}@example.invalid`,
      }),
    });
    assert.ok(again.dry.refusals?.includes("ANOTHER_CHANGE_UNFINISHED"), failure);
    fake.state.failure = null;
    const finished = await run.apply();
    assert.equal(finished["resumed"], true);
    assert.equal(finished["customersChanged"], unwritten ? 1 : 0);
    assert.deepEqual(await account(who), moved(who), failure);
    assert.equal(fake.customers.get(id)?.email, who.newEmail);
  });
});

void test("a failure inside the database step leaves all of it as it was", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  // The last write of the transaction fails: the record can't be saved.
  const failing = script(fake, ({ db: connection }) => {
    const query = connection.query.bind(connection);
    Object.assign(connection, {
      query: async (sql: string, values?: unknown[]) => {
        if (sql.startsWith("INSERT INTO egghead_MemberEmailChange"))
          throw new Error("synthetic write failure");
        return query(sql, values);
      },
    });
  });
  await assert.rejects(run.apply(0, failing), /synthetic write failure/);
  assert.deepEqual(await account(who), untouched(who));
  assert.equal(fake.customers.get(id)?.email, who.oldEmail);
  // The receipt was already saved, and the same command goes on from there.
  assert.equal((await run.apply()).state, "done");
});

void test("a row someone else holds locked: try again, and nothing is written", async () => {
  const fake = fakeStripe();
  const who = await member();
  const run = await change(fake, who);
  const holder = await mysql.createConnection({ uri: schemaUrl.href });
  try {
    await holder.beginTransaction();
    await holder.query("SELECT id FROM egghead_User WHERE id = ? FOR UPDATE", [who.userId]);
    const impatient = script(fake, ({ db: connection }) => {
      void connection.query("SET innodb_lock_wait_timeout = 1");
    });
    await refuses(run.apply(0, impatient), "TRY_AGAIN");
  } finally {
    await holder.end();
  }
  assert.deepEqual(await account(who), untouched(who));
  assert.equal((await run.apply()).state, "done");
});

void test("two runs of one plan at once: one change, one record", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  const results = await Promise.allSettled([run.apply(), run.apply()]);
  assert.ok(results.some((result) => result.status === "fulfilled"));
  for (const result of results)
    if (result.status === "rejected") assert.ok(result.reason instanceof EmailChangeRefused);
  assert.equal((await run.apply()).state, "done");
  assert.deepEqual(await account(who), moved(who));
  assert.equal(fake.customers.get(id)?.email, who.newEmail);
  assert.equal(
    (await readRows("SELECT 1 FROM egghead_MemberEmailChange WHERE userId = ?", [who.userId]))
      .length,
    1,
  );
});

void test("a session opened while Stripe was being changed is ended too", async () => {
  const fake = fakeStripe();
  const who = await member();
  await pays(fake, who);
  const run = await change(fake, who);
  const update = fake.stripe.customers.update.bind(fake.stripe.customers);
  Object.assign(fake.stripe.customers, {
    update: async (id: string, input: { email: string }) => {
      await signIn(who.userId, 9);
      return update(id, input);
    },
  });
  assert.equal((await run.apply())["sessionsEnded"], 2);
  assert.equal((await account(who)).sessions, 0);
});

// --- Undo ------------------------------------------------------------------

void test("undo puts back the address and Stripe, and the old address works again", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  await run.apply();
  await signIn(who.userId, 2);
  const undo = await change(fake, who, { undo: run.receipt });
  assert.deepEqual(undo.dry.refusals, []);
  assert.equal((await undo.apply()).state, "undone");
  assert.deepEqual(await account(who), {
    email: who.oldEmail,
    verified: false,
    state: "undone",
    sessions: 0,
  });
  assert.equal(fake.customers.get(id)?.email, who.oldEmail);
  assert.equal(await existingUserId(db, who.oldEmail), who.userId);
  // The move back is on record with its own time, once, for the erasure pass.
  const movesBack = () =>
    readRows(
      "SELECT oldHmac, newHmac, ABS(TIMESTAMPDIFF(MINUTE, createdAt, UTC_TIMESTAMP(3))) AS minutes FROM egghead_MemberEmailChange WHERE userId = ? AND state = 'moved_back'",
      [who.userId],
    );
  const movedBack = [
    { oldHmac: await hash(who.newEmail), newHmac: await hash(who.oldEmail), minutes: 0 },
  ];
  assert.deepEqual(await movesBack(), movedBack);
  // The mistaken address was never theirs, so it stays open to its owner.
  assert.deepEqual(await route(who.newEmail), { kind: "cb_new" });
  assert.equal((await undo.apply())["alreadyDone"], true);
  assert.deepEqual(await movesBack(), movedBack);
  assert.deepEqual((await change(fake, who, { undo: run.receipt })).dry.refusals, [
    "ACCOUNT_EMAIL_MISMATCH",
    "CHANGE_ALREADY_UNDONE",
  ]);
  await refuses(run.apply(), "CHANGE_ALREADY_UNDONE");
  // The change can be made again from the same request.
  assert.equal((await (await change(fake, who)).apply()).state, "done");
});

void test("undo of a change Stripe never took, and an undo that stops at Stripe itself", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  fake.state.failure = "before";
  await refuses(run.apply(), "STRIPE_FAILED");
  fake.state.failure = null;
  const undo = await change(fake, who, { undo: run.receipt });
  await undo.apply();
  assert.equal((await account(who)).email, who.oldEmail);
  assert.deepEqual(fake.state.updates, []);

  const next = await change(fake, who);
  await next.apply();
  // Another change's receipt can't undo this one.
  const never = await change(fake, who, { undo: run.receipt });
  assert.deepEqual(never.dry.refusals, ["CHANGE_ALREADY_UNDONE"]);
  const stopped = await change(fake, who, { undo: next.receipt });
  fake.state.failure = "before";
  await refuses(stopped.apply(), "STRIPE_FAILED");
  assert.equal(fake.customers.get(id)?.email, who.newEmail);
  fake.state.failure = null;
  assert.equal((await stopped.apply())["resumed"], true);
  assert.equal(fake.customers.get(id)?.email, who.oldEmail);
  // Two undos, one of them finished on a second run: two moves back.
  const back = "SELECT 1 FROM egghead_MemberEmailChange WHERE userId = ? AND state = 'moved_back'";
  assert.equal((await readRows(back, [who.userId])).length, 2);
});

void test("undo refuses once something else changed", async () => {
  const cases: [RefusalCode, (who: Member, fake: Fake) => Promise<unknown>][] = [
    // Someone else has the old address now.
    [
      "NEW_ADDRESS_TAKEN",
      (who) =>
        db.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
          `reassigned-${who.userId}`,
          who.oldEmail,
        ]),
    ],
    [
      "CHANGED_SINCE",
      (who) =>
        db.query(
          "INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES (?, 'oauth', 'github', ?)",
          [who.userId, `later-${who.userId}`],
        ),
    ],
    ["CHANGED_SINCE", (who, fake) => pays(fake, { ...who, oldEmail: who.newEmail })],
    [
      "CHANGE_NOT_RECORDED",
      (who) => db.query("DELETE FROM egghead_MemberEmailChange WHERE userId = ?", [who.userId]),
    ],
    [
      "ACCOUNT_EMAIL_MISMATCH",
      (who) =>
        db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [
          `third-${who.userId}@example.invalid`,
          who.userId,
        ]),
    ],
  ];
  await mapInOrder(cases, async ([code, arrange]) => {
    const fake = fakeStripe();
    const who = await member();
    const run = await change(fake, who);
    await run.apply();
    await arrange(who, fake);
    const before = await account(who);
    assert.deepEqual((await change(fake, who, { undo: run.receipt })).dry.refusals, [code]);
    assert.deepEqual(await account(who), before);
  });
});

// --- Input and connection --------------------------------------------------

const connect = (database: string, apply = false) =>
  connectFromEnvironment({ database, branch: "local", apply });

void test("the script hashes an address as sign-up and the Rails import do", async () => {
  const mixed = "  Mixed.Case@Example.INVALID ";
  const { newEmail } = requestedAddresses({
    version: 1,
    userId: "synthetic",
    oldEmail: "old@example.invalid",
    newEmail: mixed,
    supportReference: "case-1",
    reviewer: "Synthetic",
  });
  const signup = await suppressionHmac(normalizeLegacyIdentityEmail(mixed), KEY);
  assert.equal(await hash(newEmail), signup);
  assert.equal(await suppressionHmac(normalizeEmail(mixed), KEY), signup);
});

void test("the command line refuses loose files, the wrong database and the wrong key", async () => {
  const fake = fakeStripe();
  const who = await member();
  const request = await requestFile(who);
  const run = (...argv: string[]) => runMemberEmailChange(argv, script(fake));
  const base = ["--plan", join(await dir(), "plan.json"), "--database", schema];
  await refuses(run(...base, "--branch", "local"), "INPUT_INVALID");
  await refuses(run("--request", request, ...base), "INPUT_INVALID");
  const open = join(await dir(), "open.json");
  await writeFile(open, await readFile(request, "utf8"), { mode: 0o644 });
  await refuses(run("--request", open, ...base, "--branch", "local"), "INPUT_INVALID");

  const env = { ...process.env };
  try {
    process.env["STRIPE_SECRET_TOKEN"] = "sk_test_synthetic";
    const deps = await connect(schema);
    assert.equal(deps.live, false);
    await deps.db.end();
    await refuses(connect("another_test"), "WRONG_DATABASE");
    await refuses(connect(schema, true), "APPROVAL_REQUIRED");
    process.env["STRIPE_SECRET_TOKEN"] = "sk_live_synthetic";
    await refuses(connect(schema), "WRONG_DATABASE");
    process.env["STRIPE_SECRET_TOKEN"] = "sk_test_synthetic";
    process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = "another-key";
    await refuses(connect(schema), "KEY_MISMATCH");
  } finally {
    process.env = env;
  }
});
