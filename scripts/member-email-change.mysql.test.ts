// Operator email changes on real MySQL 8, with a fake Stripe that can fail
// before, during and after its write. Creates and drops its own loopback
// *_test schema from the live-schema fixture and the reviewed sign-up DDL.
// MEMBER_EMAIL_CHANGE_MYSQL_URL=mysql://root@127.0.0.1:3306/ pnpm member:email-change:mysql-test
import { markerRow } from "../apps/web/src/marketing/marker";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before as beforeAll, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import { drizzle } from "drizzle-orm/mysql2";
import { saveMarketingOptOut, eventDigest } from "../apps/web/src/marketing/opt-out";
import { copyAddressRefusals } from "../apps/web/src/marketing/copy";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  hostedSignupCheckout,
  membershipCustomerMetadata,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import mysql, { type Connection } from "mysql2/promise";
import { z } from "zod";
import { bridgeHash } from "../apps/web/src/access/access-bridge-model";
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
import {
  fulfillNativeSignupCheckout,
  runtimeNativeFulfillmentDeps,
} from "../apps/web/src/signup/native-signup-fulfillment";
import {
  claimSignupCheckoutLink,
  issueSignupCheckoutLink,
  recordSignupCheckoutSession,
} from "../apps/web/src/signup/native-signup-intent-store";
import { existingUserId } from "../apps/web/src/signup/signin-link";
import {
  LEGACY_INDEX_SEAL_ENV,
  mysqlSignupRouteReaders,
  resolvePaidSignupRoute,
} from "../apps/web/src/signup/signup-route";
import { closeEggheadMysqlPool, getEggheadMysqlPool } from "../apps/web/src/db/local-docker";
import { getMembershipDatabase } from "../apps/web/src/subscriptions/database";
import { PRO_PRODUCT, proSeatCents } from "../apps/web/src/subscriptions/public-offer";
import { allowedMembershipStatement } from "../apps/web/src/subscriptions/writer-statements";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import {
  connectFromEnvironment,
  printMemberEmailChange,
  runMemberEmailChange,
  type ChangeDeps,
} from "./member-email-change";
import {
  EmailChangeRefused,
  planText,
  receiptSchema,
  requestedAddresses,
  type RefusalCode,
} from "./member-email-change-model";
import { privateScratchRoot } from "./private-scratch";
import { installProFixture, proFixturePrice } from "./subscription-pro-fixture";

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
  await closeEggheadMysqlPool();
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
  await admin.end();
  await rm(root, { recursive: true });
});

/** Everything the script prints, and every refusal it throws, is checked. */
const PERSONAL = /@|Synthetic|cus_|member-\d|424242/;
const printed: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug"] as const)
  console[method] = (...values: unknown[]) => {
    printed.push(values.map(String).join(" "));
  };
const namesNobody = (text: string) => assert.doesNotMatch(text, PERSONAL);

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
type FakeSubscription = {
  id: string;
  customer: string;
  status: string;
  ended_at: number | null;
  /** Pro unless it says otherwise. */
  product?: string;
};
/** `before`: nothing is written. `lost`: written, but the reply never comes.
 * `ignored`: Stripe says yes and keeps the old address. */
type Failure = "before" | "lost" | "after" | "ignored" | null;

const items = (product = EGGHEAD_STRIPE_CATALOGUE.products[0]) => ({
  has_more: false,
  data: [{ price: { id: "price_x", product } }],
});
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
      // Stripe keeps nothing else about a deleted customer.
      return found && !found.deleted ? structuredClone(found) : { id, deleted: true };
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
    list: async ({ customer, status }: { customer: string; status: string }) => {
      // Anything narrower would hide a paused or past-due plan.
      assert.equal(status, "all");
      return page(
        subscriptions
          .filter((row) => row.customer === customer)
          .map((row) =>
            Object.assign(structuredClone(row), { metadata: {}, items: items(row.product) }),
          ),
      );
    },
  });
  return { stripe, customers, subscriptions, state };
}
type Fake = ReturnType<typeof fakeStripe>;

// --- Members ---------------------------------------------------------------

let sequence = 0;
const hash = (email: string) => suppressionHmac(email, KEY);
const readRows = async (sql: string, values: unknown[] = []) =>
  z.array(z.record(z.string(), z.unknown())).parse((await db.query(sql, values))[0]);
const recorded = z.enum(["stripe_pending", "done", "undo_pending", "undone", "released"]);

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
const suppress = async (email: string, by: Pick<Connection, "query"> = db) =>
  by.query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')", [
    await hash(email),
  ]);
const intent = (
  identity: string,
  state: string,
  userId: string | null,
  days = 1,
  by: Pick<Connection, "query"> = db,
) =>
  by.query(
    "INSERT INTO egghead_NativeSignupIntent (identityHmac, intentId, state, userId, expiresAt) VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL ? DAY)",
    [identity, randomUUID(), state, userId, days],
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

type Hook = (connection: Connection) => Promise<unknown> | void;
function script(fake: Fake, hook: Hook = () => undefined, target = "f".repeat(64), live = false) {
  return async (): Promise<ChangeDeps> => {
    const connection = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
    await hook(connection);
    return { db: connection, stripe: fake.stripe, target, live, hash };
  };
}
/** Runs `act` before each statement that starts this way. It can wait or throw. */
const beforeEach =
  (start: string, act: (nth: number) => Promise<unknown>): Hook =>
  (connection) => {
    const query = connection.query.bind(connection);
    let nth = 0;
    Object.assign(connection, {
      query: async (sql: string, values?: unknown[]) => {
        if (typeof sql === "string" && sql.startsWith(start)) await act(++nth);
        return query(sql, values);
      },
    });
  };
const MOVE_ACCOUNT = "UPDATE egghead_User SET email";
const RECORD = "INSERT INTO egghead_MemberEmailChange";
const fails = (start: string, error: Error) => beforeEach(start, () => Promise.reject(error));
async function tooLong(): Promise<never> {
  await delay(10_000, undefined, { ref: false });
  throw new Error("The other run never got there");
}
/** Something another run settles. A wait fails if it never does, so a broken
 * safeguard fails its test and doesn't hang the suite. */
function gate<T>() {
  const settled = new EventEmitter();
  const promise = new Promise<T>((resolve) => settled.once("settled", resolve));
  return {
    wait: () => Promise.race([promise, tooLong()]),
    resolve: (value: T) => void settled.emit("settled", value),
  };
}
/** Until this connection waits for a row lock. MySQL refreshes this table only
 * when nobody has read it for 100 ms. */
async function untilBlocked(id: number, deadline = Date.now() + 10_000): Promise<void> {
  const waiting = await readRows(
    "SELECT 1 FROM information_schema.innodb_trx WHERE trx_state = 'LOCK WAIT' AND trx_mysql_thread_id = ?",
    [id],
  );
  if (waiting.length) return;
  if (Date.now() > deadline) throw new Error("The second run never waited for the first");
  await new Promise((resolve) => setTimeout(resolve, 200));
  return untilBlocked(id, deadline);
}
async function connectionId(connection: Connection) {
  const [rows] = await connection.query("SELECT CONNECTION_ID() AS id");
  return z.tuple([z.object({ id: z.number() })]).parse(rows)[0].id;
}
const without = (argv: string[], flag: string) =>
  argv.filter((value, n) => value !== flag && argv[n - 1] !== flag);
const swapped = (argv: string[], flag: string, value: string) =>
  argv.map((entry, n) => (argv[n - 1] === flag ? value : entry));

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
  const run = async (argv: string[], connect = script(fake)) => {
    try {
      const result = outcome.parse(await runMemberEmailChange(argv, connect));
      namesNobody(JSON.stringify(result));
      return result;
    } finally {
      printed.forEach(namesNobody);
    }
  };
  const dry = await run(base);
  const argv = (links = 0) => [
    ...base,
    "--apply",
    "--expect-plan",
    dry.planSha256 ?? "0".repeat(64),
    "--confirm-linked-accounts",
    String(links),
    ...(undo ? [] : ["--receipt", receipt]),
  ];
  const apply = (links = 0, connect = script(fake)) => run(argv(links), connect);
  return { dry, apply, argv, run, receipt, plan };
}
const refuses = (work: Promise<unknown>, ...codes: RefusalCode[]) =>
  assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof EmailChangeRefused, String(error));
    assert.deepEqual(error.codes, codes);
    // A refusal carries nothing but its codes: no cause, no quoted error.
    namesNobody(`${error.message} ${JSON.stringify(error)}`);
    assert.equal(error.cause, undefined);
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
      // Keyed by something stored nowhere, so a short provider id can't be
      // guessed back from it. The addresses' own hashes are in our table.
      ref: createHmac("sha256", await hash("linked-account-ref"))
        .update("424242")
        .digest("hex")
        .slice(0, 12),
    },
  ]);
  await refuses(run.apply(), "LINKED_ACCOUNTS_UNCONFIRMED");
  await refuses(run.apply(2), "LINKED_ACCOUNTS_UNCONFIRMED");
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
  try {
    assert.deepEqual((await change(fake, who)).dry.refusals, ["RAILS_INDEX_UNAVAILABLE"]);
  } finally {
    await db.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = ?", [Date.now() - 500]);
  }
});

// --- Refusals --------------------------------------------------------------

void test("every other refusal, each on its own, and nothing is written", async () => {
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
    // A refused dry run saves no plan.
    await assert.rejects(readFile(run.plan), { code: "ENOENT" });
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
  fake.customers.set("cus_other", { id: "cus_other", ...plain });
  fake.subscriptions.push(
    { id: "sub_ended", customer: "cus_ended", status: "canceled", ended_at: 1 },
    // Live, but not an egghead membership.
    {
      id: "sub_other",
      customer: "cus_other",
      status: "active",
      ended_at: null,
      product: "prod_something_else",
    },
  );
  const run = await change(fake, who);
  assert.deepEqual(run.dry.refusals, []);
  assert.equal(run.dry["customersLeft"], 3);
  assert.equal((await run.apply()).state, "done");
  assert.deepEqual(fake.state.updates, []);
});

// --- Changes and stops between the steps -----------------------------------

const intentFor = async (_who: Member, email: string, state: string) =>
  intent(await hash(email), state, null);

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

  // Every guard is judged again by the apply, not only by the dry run.
  const late: [RefusalCode, (who: Member) => Promise<unknown>][] = [
    ["CHECKOUT_IN_PROGRESS", (who) => intentFor(who, who.oldEmail, "session_open")],
    ["NEW_ADDRESS_RESERVED", (who) => intentFor(who, who.newEmail, "started")],
    ["ADDRESS_SUPPRESSED", (who) => suppress(who.newEmail)],
    [
      "ACCOUNT_BANNED",
      (who) => db.query("UPDATE egghead_User SET role = 'banned' WHERE id = ?", [who.userId]),
    ],
    [
      "ACCOUNT_IS_STAFF",
      (who) => db.query("UPDATE egghead_User SET role = 'contributor' WHERE id = ?", [who.userId]),
    ],
  ];
  await mapInOrder(late, async ([code, arrange]) => {
    const who = await member();
    await pays(fake, who);
    const planned = await change(fake, who);
    assert.deepEqual(planned.dry.refusals, [], code);
    await arrange(who);
    await refuses(planned.apply(), code);
    assert.deepEqual(await account(who), untouched(who), code);
    assert.deepEqual(fake.state.updates, [], code);
  });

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
  const pacific = script(fake, (connection) => connection.query("SET time_zone = '-08:00'"));
  await refuses(run.apply(0, pacific), "STRIPE_FAILED", "CHANGE_PENDING");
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
    await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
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

/** Everything is written, and then the commit fails. */
const uncommitted: Hook = (connection) => {
  Object.assign(connection, {
    commit: () => Promise.reject(new Error("synthetic commit failure")),
  });
};
void test("a failure inside the database step leaves all of it as it was", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  // The last write of the transaction fails: the record can't be saved.
  const failing = script(fake, fails(RECORD, new Error("synthetic write failure")));
  await assert.rejects(run.apply(0, failing), /synthetic write failure/);
  assert.deepEqual(await account(who), untouched(who));
  assert.equal(fake.customers.get(id)?.email, who.oldEmail);
  // A record that exists already is another run of this plan: go on from it. An
  // email that exists already isn't, and needs a new look.
  const duplicate = Object.assign(new Error("Duplicate entry"), { errno: 1062 });
  await refuses(run.apply(0, script(fake, fails(RECORD, duplicate))), "TRY_AGAIN");
  await refuses(run.apply(0, script(fake, fails(MOVE_ACCOUNT, duplicate))), "PLAN_MISMATCH");
  assert.deepEqual(await account(who), untouched(who));
  // The receipt was already saved, and the same command goes on from there.
  assert.equal((await run.apply()).state, "done");

  // An undo is whole too: its two records and the account go together, even
  // when every one of them was written and only the last step fails.
  await signIn(who.userId, 2);
  const undo = await change(fake, who, { undo: run.receipt });
  await assert.rejects(undo.apply(0, failing), /synthetic write failure/);
  assert.deepEqual(await account(who), { ...moved(who), sessions: 1 });
  await assert.rejects(undo.apply(0, script(fake, uncommitted)), /synthetic commit failure/);
  assert.deepEqual(await account(who), { ...moved(who), sessions: 1 });
  const back = "SELECT 1 FROM egghead_MemberEmailChange WHERE userId = ? AND state = 'moved_back'";
  assert.deepEqual(await readRows(back, [who.userId]), []);
  assert.equal(fake.customers.get(id)?.email, who.newEmail);
  assert.equal((await undo.apply()).state, "undone");
  assert.equal((await readRows(back, [who.userId])).length, 1);
});

// Low rows, so a rival's own fall outside the gaps a run locks anyway.
const lowId = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const recordedChange = (
  id: string,
  userId: string,
  oldHmac: string,
  state: string,
): [string, string[]] => [
  "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state) VALUES (?, ?, ?, ?, ?)",
  [id, userId, oldHmac, "2".repeat(64), state],
];
const blocked = (work: Promise<unknown>) => assert.rejects(work, { errno: 1205 });

void test("an erasure or another member's change can't slip in while the account moves", async () => {
  const fake = fakeStripe();
  const who = await member();
  const run = await change(fake, who);
  await db.query(...recordedChange(lowId(9), "b-planted", "1".repeat(64), "undone"));
  const rival = await mysql.createConnection({ uri: schemaUrl.href });
  await rival.query("SET innodb_lock_wait_timeout = 1");
  let checked = false;
  const during = beforeEach(MOVE_ACCOUNT, async () => {
    await blocked(suppress(who.oldEmail, rival));
    await blocked(suppress(who.newEmail, rival));
    const taken = recordedChange(lowId(1), "a-rival", await hash(who.newEmail), "done");
    await blocked(rival.query(...taken));
    const second = recordedChange(lowId(2), who.userId, "1".repeat(64), "stripe_pending");
    await blocked(rival.query(...second));
    checked = true;
  });
  try {
    assert.equal((await run.apply(0, script(fake, during))).state, "done");
    assert.ok(checked);
    // One that lands just before the check, after the transaction began, is seen.
    const next = await member();
    const planned = await change(fake, next);
    const first = beforeEach("SELECT 1 AS present FROM egghead_ErasureSuppression", async (nth) =>
      nth === 2 ? suppress(next.oldEmail, rival) : undefined,
    );
    await refuses(planned.apply(0, script(fake, first)), "ADDRESS_SUPPRESSED");
    assert.deepEqual(await account(next), untouched(next));
  } finally {
    await rival.end();
  }
});

void test("a row someone else holds locked: try again, and nothing is written", async () => {
  const fake = fakeStripe();
  const who = await member();
  const run = await change(fake, who);
  const holder = await mysql.createConnection({ uri: schemaUrl.href });
  try {
    await holder.beginTransaction();
    await holder.query("SELECT id FROM egghead_User WHERE id = ? FOR UPDATE", [who.userId]);
    const impatient = script(fake, (connection) =>
      connection.query("SET innodb_lock_wait_timeout = 1"),
    );
    await refuses(run.apply(0, impatient), "TRY_AGAIN");
  } finally {
    await holder.end();
  }
  assert.deepEqual(await account(who), untouched(who));
  assert.equal((await run.apply()).state, "done");
});

void test("two runs of one plan at once: one change, one record, one write to Stripe", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  const holding = gate<void>();
  const second = gate<number>();
  // The first has every lock and stops before its first write, until the second
  // is waiting for them.
  const first = run.apply(
    0,
    script(
      fake,
      beforeEach(MOVE_ACCOUNT, async () => {
        holding.resolve();
        await untilBlocked(await second.wait());
      }),
    ),
  );
  await holding.wait();
  await refuses(
    run.apply(
      0,
      script(fake, async (connection) => second.resolve(await connectionId(connection))),
    ),
    "TRY_AGAIN",
  );
  assert.equal((await first).state, "done");
  assert.equal((await run.apply())["alreadyDone"], true);
  assert.deepEqual(await account(who), moved(who));
  assert.equal(fake.customers.get(id)?.email, who.newEmail);
  assert.deepEqual(fake.state.updates, [id]);
  assert.equal(
    (await readRows("SELECT 1 FROM egghead_MemberEmailChange WHERE userId = ?", [who.userId]))
      .length,
    1,
  );
});

void test("two members going for one address at once: one gets it, the other is untouched", async () => {
  const fake = fakeStripe();
  const members = [await member(), await member()] as const;
  const wanted = members[0].newEmail;
  const rivals = await mapInOrder(members, async (who) => {
    const id = await pays(fake, who);
    const request = await requestFile(who, { newEmail: wanted });
    return { who, id, run: await change(fake, who, { request }) };
  });
  // Both have judged the address free before either writes.
  const both = gate<void>();
  let ready = 0;
  const together = beforeEach(MOVE_ACCOUNT, async () => {
    if (++ready === 2) both.resolve();
    await both.wait();
  });
  const results = await Promise.allSettled(
    rivals.map(({ run }) => run.apply(0, script(fake, together))),
  );
  const winner = results.findIndex((result) => result.status === "fulfilled");
  const [won, lost] = [rivals[winner], rivals[1 - winner]];
  const refusal = results[1 - winner];
  assert.ok(won && lost && refusal?.status === "rejected");
  await refuses(Promise.reject(refusal.reason), "TRY_AGAIN");
  assert.equal((await account(won.who)).email, wanted);
  assert.deepEqual(await account(lost.who), untouched(lost.who));
  assert.deepEqual(fake.state.updates, [won.id]);
  await refuses(lost.run.apply(), "NEW_ADDRESS_TAKEN");
});

void test("a resume writes only to a customer that is still this member's", async () => {
  const fake = fakeStripe();
  const who = await member();
  // Nothing on the customer itself says whose it is.
  const id = await pays(fake, who, {
    egghead_owner: "cb",
    egghead_owner_generation: "2",
    egghead_owner_timeline: "rails@0;cb@1700000000",
  });
  const run = await change(fake, who);
  fake.state.failure = "before";
  await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.failure = null;
  const mapping = (userId: string) =>
    db.query("UPDATE egghead_MerchantCustomer SET userId = ? WHERE identifier = ?", [userId, id]);
  await mapping("someone-else");
  await refuses(run.apply(), "STRIPE_CUSTOMER_UNCLEAR", "CHANGE_PENDING");
  await mapping(who.userId);
  await db.query("UPDATE egghead_MerchantCustomer SET identifier = 'gone' WHERE identifier = ?", [
    id,
  ]);
  await refuses(run.apply(), "STRIPE_CUSTOMER_UNCLEAR", "CHANGE_PENDING");
  await db.query("UPDATE egghead_MerchantCustomer SET identifier = ? WHERE identifier = 'gone'", [
    id,
  ]);
  // Somebody gave the customer a third address in Stripe.
  Object.assign(fake.customers.get(id) ?? {}, { email: "third@example.invalid" });
  await refuses(run.apply(), "STRIPE_EMAIL_UNEXPECTED", "CHANGE_PENDING");
  Object.assign(fake.customers.get(id) ?? {}, { email: who.oldEmail });
  assert.deepEqual(fake.state.updates, []);
  assert.equal((await account(who)).state, "stripe_pending");
  // Opened through the new address in the meantime. A resume ends it too.
  await signIn(who.userId, 2);
  assert.equal((await run.apply())["customersChanged"], 1);
  assert.deepEqual(await account(who), moved(who));

  // Deleted in Stripe while the change was stopped: nothing left to change.
  const gone = await member();
  const deleted = await pays(fake, gone);
  const stopped = await change(fake, gone);
  fake.state.failure = "before";
  await refuses(stopped.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.failure = null;
  Object.assign(fake.customers.get(deleted) ?? {}, { deleted: true });
  assert.equal((await stopped.apply())["customersChanged"], 0);
  // Only the first member's customer was ever written.
  assert.deepEqual(fake.state.updates, [id]);
  assert.deepEqual(await account(gone), moved(gone));
});

void test("a stopped change never goes on for someone erased since", async () => {
  const fake = fakeStripe();
  const stopped = async () => {
    const who = await member();
    await pays(fake, who);
    const run = await change(fake, who);
    fake.state.failure = "before";
    await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
    fake.state.failure = null;
    return { who, run };
  };
  // An erasure can name either address.
  await mapInOrder(["newEmail", "oldEmail"] as const, async (address) => {
    const { who, run } = await stopped();
    await suppress(who[address]);
    await refuses(run.apply(), "ADDRESS_SUPPRESSED", "CHANGE_PENDING");
    assert.equal((await account(who)).state, "stripe_pending", address);
  });
  const { who, run } = await stopped();
  await db.query("UPDATE egghead_User SET id = 'erased-member' WHERE id = ?", [who.userId]);
  await refuses(run.apply(), "CHANGED_SINCE");
  assert.deepEqual(fake.state.updates, []);

  // Stripe already has the new address, so nothing is left to write. It still
  // never says the change is done.
  const written = await member();
  await pays(fake, written);
  const lost = await change(fake, written);
  fake.state.failure = "lost";
  await refuses(lost.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.failure = null;
  await suppress(written.newEmail);
  await refuses(lost.apply(), "ADDRESS_SUPPRESSED", "CHANGE_PENDING");
  assert.equal((await account(written)).state, "stripe_pending");

  // An undo that stopped partway.
  const back = await member();
  const id = await pays(fake, back);
  const first = await change(fake, back);
  await first.apply();
  const undo = await change(fake, back, { undo: first.receipt });
  fake.state.failure = "before";
  await refuses(undo.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.failure = null;
  await suppress(back.oldEmail);
  await refuses(undo.apply(), "ADDRESS_SUPPRESSED", "CHANGE_PENDING");
  assert.equal(fake.customers.get(id)?.email, back.newEmail);
  assert.equal((await account(back)).state, "undo_pending");
});

void test("an erasure that begins between two Stripe writes stops the second", async () => {
  const fake = fakeStripe();
  const who = await member();
  const ids = [await pays(fake, who), await pays(fake, who)].toSorted();
  const run = await change(fake, who);
  const update = fake.stripe.customers.update.bind(fake.stripe.customers);
  Object.assign(fake.stripe.customers, {
    update: async (customer: string, input: { email: string }) => {
      const written = await update(customer, input);
      await suppress(who.oldEmail);
      return written;
    },
  });
  await refuses(run.apply(), "ADDRESS_SUPPRESSED", "CHANGE_PENDING");
  assert.deepEqual(fake.state.updates, ids.slice(0, 1));
  assert.equal((await account(who)).state, "stripe_pending");
});

void test("an erasure that begins during the last Stripe write is never called done", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  const update = fake.stripe.customers.update.bind(fake.stripe.customers);
  Object.assign(fake.stripe.customers, {
    update: async (customer: string, input: { email: string }) => {
      await suppress(who.newEmail);
      return update(customer, input);
    },
  });
  await refuses(run.apply(), "ADDRESS_SUPPRESSED", "CHANGE_PENDING");
  assert.deepEqual(fake.state.updates, [id]);
  assert.equal((await account(who)).state, "stripe_pending");
});

void test("a finished change isn't called done once a later one moved the member on", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const first = await change(fake, who);
  await first.apply();
  assert.equal((await first.apply())["alreadyDone"], true);
  const third = `third-${who.userId}@example.invalid`;
  const onward = await change(fake, who, {
    request: await requestFile(who, { oldEmail: who.newEmail, newEmail: third }),
  });
  await onward.apply();
  // A slow write from the first change lands last.
  const customer = fake.customers.get(id);
  assert.ok(customer);
  customer.email = who.newEmail;
  await refuses(first.apply(), "CHANGED_SINCE");
  assert.equal((await onward.apply())["alreadyDone"], true);
  // The same for a finished undo, once the change is made again.
  customer.email = third;
  const undo = await change(fake, who, { undo: onward.receipt });
  await undo.apply();
  assert.equal((await undo.apply())["alreadyDone"], true);
  assert.equal((await first.apply())["alreadyDone"], true);
  await (
    await change(fake, who, {
      request: await requestFile(who, { oldEmail: who.newEmail, newEmail: third }),
    })
  ).apply();
  await refuses(undo.apply(), "CHANGED_SINCE");
});

void test("a dry run lets go of the database before it asks Stripe anything", async () => {
  const fake = fakeStripe();
  const who = await member();
  await pays(fake, who);
  const path = await requestFile(who);
  const order: string[] = [];
  for (const name of ["retrieve", "list", "search"] as const) {
    const call = Reflect.get(fake.stripe.customers, name);
    Object.assign(fake.stripe.customers, {
      [name]: (...input: unknown[]) => {
        order.push("Stripe");
        return Reflect.apply(call, fake.stripe.customers, input);
      },
    });
  }
  const watched = script(fake, (connection) => {
    const rollback = connection.rollback.bind(connection);
    Object.assign(connection, {
      rollback: async () => {
        await rollback();
        order.push("rollback");
      },
    });
  });
  const argv = ["--request", path, "--plan", join(await dir(), "plan.json")];
  await runMemberEmailChange([...argv, "--database", schema, "--branch", "local"], watched);
  assert.deepEqual(order.slice(0, 2), ["rollback", "Stripe"]);
  assert.equal(order.filter((step) => step === "rollback").length, 1);
});

void test("a write that lands after an undo is reported, never taken for done", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  fake.state.failure = "before";
  await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.failure = null;
  const paused = gate<void>();
  const resume = gate<void>();
  const update = fake.stripe.customers.update.bind(fake.stripe.customers);
  let first = true;
  Object.assign(fake.stripe.customers, {
    update: async (customer: string, input: { email: string }) => {
      if (first) {
        first = false;
        paused.resolve();
        await resume.wait();
      }
      return update(customer, input);
    },
  });
  // Every check has passed and its write is on the way.
  const slow = run.apply();
  await paused.wait();
  assert.equal((await run.apply()).state, "done");
  assert.equal((await (await change(fake, who, { undo: run.receipt })).apply()).state, "undone");
  // The member signs in again with their first address.
  await db.query(
    "INSERT INTO egghead_Session (sessionToken, userId, expires) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL 1 DAY)",
    [`after-undo-${who.userId}`, who.userId],
  );
  resume.resolve();
  await refuses(slow, "CHANGED_SINCE");
  // It stopped there: they are still signed in.
  assert.equal((await account(who)).sessions, 1);
  // Nothing can take that write back, so the runbook allows one run at a time.
  assert.equal(fake.customers.get(id)?.email, who.newEmail);
  assert.equal((await account(who)).state, "undone");
});

void test("two runs at once can stop one of them with nothing wrong: running it again says so", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  const update = fake.stripe.customers.update.bind(fake.stripe.customers);
  let first = true;
  Object.assign(fake.stripe.customers, {
    update: async (customer: string, input: { email: string }) => {
      if (first) {
        first = false;
        assert.equal((await run.apply()).state, "done");
      }
      return update(customer, input);
    },
  });
  await refuses(run.apply(), "CHANGED_SINCE");
  assert.equal((await run.apply())["alreadyDone"], true);
  assert.equal(fake.customers.get(id)?.email, who.newEmail);
  assert.deepEqual(await account(who), moved(who));
});

void test("a slow run can't put the new address back after an undo", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  fake.state.failure = "before";
  await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.failure = null;
  const paused = gate<void>();
  const resume = gate<void>();
  // It has read Stripe, and is about to write.
  const slow = run.apply(
    0,
    script(
      fake,
      beforeEach("SELECT userId FROM egghead_MerchantCustomer", async () => {
        paused.resolve();
        await resume.wait();
      }),
    ),
  );
  await paused.wait();
  assert.equal((await run.apply()).state, "done");
  assert.equal((await (await change(fake, who, { undo: run.receipt })).apply()).state, "undone");
  resume.resolve();
  await refuses(slow, "CHANGED_SINCE");
  assert.equal(fake.customers.get(id)?.email, who.oldEmail);
  assert.deepEqual(fake.state.updates, [id, id]);
  assert.equal((await account(who)).state, "undone");
});

void test("a plan is good for a day, but a change it started can always finish", async (t) => {
  const fake = fakeStripe();
  const real = Date.now.bind(Date);
  const later = (ms: number) => t.mock.method(Date, "now", () => real() + ms).mock;
  const DAY = 24 * 60 * 60 * 1000;
  const who = await member();
  await pays(fake, who);
  const run = await change(fake, who);
  let clock = later(DAY + 1000);
  await refuses(run.apply(), "PLAN_EXPIRED");
  assert.deepEqual(await account(who), untouched(who));
  // Nothing started, so there is no receipt.
  await assert.rejects(readFile(run.receipt), { code: "ENOENT" });
  clock.restore();
  clock = later(DAY - 60_000);
  fake.state.failure = "before";
  await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.failure = null;
  clock.restore();
  clock = later(2 * DAY);
  assert.equal((await run.apply())["resumed"], true);
  clock.restore();
  assert.deepEqual(await account(who), moved(who));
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
  const bystander = await member();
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
  assert.deepEqual(await account(bystander), untouched(bystander));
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

void test("an undo waits for its change to finish, and can stop at Stripe itself", async () => {
  const fake = fakeStripe();
  const who = await member();
  const id = await pays(fake, who);
  const run = await change(fake, who);
  fake.state.failure = "before";
  await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.failure = null;
  // Stripe is outstanding, and a run of the change may still be writing there.
  const early = await change(fake, who, { undo: run.receipt });
  assert.deepEqual(early.dry.refusals, ["ANOTHER_CHANGE_UNFINISHED"]);
  assert.equal((await run.apply())["resumed"], true);
  await (await change(fake, who, { undo: run.receipt })).apply();
  assert.equal((await account(who)).email, who.oldEmail);

  const next = await change(fake, who);
  await next.apply();
  // The first change's receipt can't undo the second.
  const never = await change(fake, who, { undo: run.receipt });
  assert.deepEqual(never.dry.refusals, ["CHANGE_ALREADY_UNDONE"]);
  // Nor can it once both stand: the member has moved on from its address.
  const third = `third-${who.userId}@example.invalid`;
  const onward = await change(fake, who, {
    request: await requestFile(who, { oldEmail: who.newEmail, newEmail: third }),
  });
  await onward.apply();
  const passed = await change(fake, who, { undo: next.receipt });
  assert.ok(passed.dry.refusals?.includes("ACCOUNT_EMAIL_MISMATCH"));
  assert.equal(passed.dry.planSha256, null);
  // Newest first: then the one before it can be undone too.
  await (await change(fake, who, { undo: onward.receipt })).apply();
  const stopped = await change(fake, who, { undo: next.receipt });
  fake.state.failure = "before";
  await refuses(stopped.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  assert.equal(fake.customers.get(id)?.email, who.newEmail);
  fake.state.failure = null;
  assert.equal((await stopped.apply())["resumed"], true);
  assert.equal(fake.customers.get(id)?.email, who.oldEmail);
  // Three undos, one of them finished on a second run: three moves back.
  const back = "SELECT 1 FROM egghead_MemberEmailChange WHERE userId = ? AND state = 'moved_back'";
  assert.equal((await readRows(back, [who.userId])).length, 3);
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

// --- What is kept and printed ----------------------------------------------

// --- Opening a former address again ----------------------------------------

async function releaseFile(releaseEmail: string, overrides: object = {}) {
  const path = join(await dir(), "release.json");
  const request = {
    version: 1,
    releaseEmail,
    supportReference: "case-2",
    reviewer: "Synthetic Reviewer",
    ...overrides,
  };
  await writeFile(path, JSON.stringify(request), { mode: 0o600 });
  return path;
}

/** The same files through both steps, as an operator would. */
async function releasing(fake: Fake, address: string, request?: string) {
  const plan = join(await dir(), "plan.json");
  const source = request ?? (await releaseFile(address));
  const base = ["--release", source, "--plan", plan, "--database", schema, "--branch", "local"];
  const run = async (argv: string[], connect = script(fake)) => {
    try {
      const result = outcome.parse(await runMemberEmailChange(argv, connect));
      namesNobody(JSON.stringify(result));
      return result;
    } catch (error) {
      // What a failed run says reaches the terminal too.
      namesNobody(String(error));
      throw error;
    } finally {
      printed.forEach(namesNobody);
    }
  };
  const dry = await run(base);
  const argv = [...base, "--apply", "--expect-plan", dry.planSha256 ?? "0".repeat(64)];
  return { dry, plan, argv, run, apply: (connect = script(fake)) => run(argv, connect) };
}
/** A member who was moved off their old address. */
async function left(fake: Fake, options: Parameters<typeof member>[0] = {}) {
  const who = await member(options);
  const run = await change(fake, who);
  assert.equal((await run.apply()).state, "done");
  return { who, run };
}
const statesAt = async (address: string) =>
  (
    await readRows("SELECT state FROM egghead_MemberEmailChange WHERE oldHmac = ? ORDER BY state", [
      await hash(address),
    ])
  ).map((row) => row["state"]);
const FORMER_ROUTE = { kind: "rails", reason: "former_address" };

void test("a released address takes a new sign-up, and the member who left it keeps everything", async () => {
  assert.deepEqual(await readRows("SHOW TABLES LIKE 'egghead_MarketingOptOut'"), []);
  const fake = fakeStripe();
  const who = await member();
  const customer = await pays(fake, who);
  const bystander = (await left(fake)).who;
  const run = await change(fake, who);
  await run.apply();
  await signIn(who.userId, 2);
  const before = await account(who);
  const release = await releasing(fake, who.oldEmail);
  assert.deepEqual(release.dry, {
    mode: "dry-run",
    release: true,
    sealed: false,
    refusals: [],
    planSha256: bridgeHash(await readFile(release.plan, "utf8")),
    changes: 1,
    customersAtAddress: 0,
  });
  assert.equal((await stat(release.plan)).mode & 0o777, 0o600);
  assert.deepEqual(await route(who.oldEmail), FORMER_ROUTE, "a dry run opens nothing");

  assert.deepEqual(await release.apply(), {
    mode: "apply",
    release: true,
    state: "released",
    changes: 1,
  });
  assert.deepEqual(await route(who.oldEmail), { kind: "cb_new" });
  assert.deepEqual(await account(who), { ...before, state: "released" });
  assert.equal(fake.customers.get(customer)?.email, who.newEmail);
  assert.equal(await existingUserId(db, who.oldEmail), null);
  // Only this address opened.
  assert.deepEqual(await route(bystander.oldEmail), FORMER_ROUTE);

  // Again: nothing to do, for the release and for the change before it.
  assert.equal((await release.apply())["alreadyDone"], true);
  const repeated = await run.apply();
  assert.deepEqual([repeated.state, repeated["alreadyDone"]], ["released", true]);
  assert.deepEqual((await releasing(fake, who.oldEmail)).dry.refusals, ["CHANGE_RELEASED"]);
  assert.deepEqual(await account(who), { ...before, state: "released" });
});

void test("a release has no undo, before or after somebody signs up with the address", async () => {
  const fake = fakeStripe();
  const { who, run } = await left(fake);
  const planned = await change(fake, who, { undo: run.receipt });
  assert.deepEqual(planned.dry.refusals, []);
  await (await releasing(fake, who.oldEmail)).apply();
  const before = await account(who);
  await refuses(planned.apply(), "CHANGE_RELEASED");
  assert.deepEqual((await change(fake, who, { undo: run.receipt })).dry.refusals, [
    "CHANGE_RELEASED",
  ]);
  await db.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
    `next-${who.userId}`,
    who.oldEmail,
  ]);
  assert.deepEqual(await route(who.oldEmail), { kind: "existing_cb_account" });
  await refuses(planned.apply(), "NEW_ADDRESS_TAKEN", "CHANGE_RELEASED");
  assert.deepEqual(await account(who), before);
  assert.deepEqual(await statesAt(who.oldEmail), ["released"]);
});

void test("an undo whose record isn't the one it read moves nobody back", async () => {
  const fake = fakeStripe();
  const { who, run } = await left(fake);
  const undo = await change(fake, who, { undo: run.receipt });
  // The run's row lock rules this out today. So the run itself does it, after it looked.
  const releasedMeanwhile: Hook = (connection) => {
    const query = connection.query.bind(connection);
    Object.assign(connection, {
      query: async (sql: string, values?: unknown[]) => {
        if (sql.startsWith("UPDATE egghead_MemberEmailChange SET state = 'undo_pending'"))
          await query("UPDATE egghead_MemberEmailChange SET state = 'released' WHERE userId = ?", [
            who.userId,
          ]);
        return query(sql, values);
      },
    });
  };
  await refuses(undo.apply(0, script(fake, releasedMeanwhile)), "CHANGED_SINCE");
  assert.deepEqual(await statesAt(who.oldEmail), ["done"]);
  assert.deepEqual(await statesAt(who.newEmail), []);
  assert.equal((await account(who)).email, who.newEmail);
  assert.equal((await undo.apply()).state, "undone");
});

void test("a repeated release doesn't call an address open that another change has closed again", async () => {
  const fake = fakeStripe();
  const { who } = await left(fake);
  const release = await releasing(fake, who.oldEmail);
  await release.apply();
  const stopped = randomUUID();
  const at = await hash(who.oldEmail);
  await db.query(...recordedChange(stopped, "second-leaver", at, "stripe_pending"));
  assert.deepEqual(await route(who.oldEmail), FORMER_ROUTE);
  await refuses(release.apply(), "ANOTHER_CHANGE_UNFINISHED");
  await db.query("DELETE FROM egghead_MemberEmailChange WHERE id = ?", [stopped]);
  assert.equal((await release.apply())["alreadyDone"], true);
});

void test("another member can be moved onto a released address, and off it again", async () => {
  const fake = fakeStripe();
  const { who } = await left(fake);
  const next = await member();
  const onto = { request: await requestFile(next, { newEmail: who.oldEmail }) };
  assert.deepEqual((await change(fake, next, onto)).dry.refusals, [
    "NEW_ADDRESS_WAS_ANOTHER_MEMBERS",
  ]);
  const unused = await releasing(fake, who.oldEmail);
  await (await releasing(fake, who.oldEmail)).apply();
  assert.equal((await (await change(fake, next, onto)).apply()).state, "done");
  assert.deepEqual((await releasing(fake, who.oldEmail)).dry.refusals, [
    "CHANGE_RELEASED",
    "NEW_ADDRESS_TAKEN",
  ]);
  // The second to leave it closes it again, until it is released once more.
  const offAgain = { oldEmail: who.oldEmail, newEmail: next.newEmail };
  await (await change(fake, next, { request: await requestFile(next, offAgain) })).apply();
  assert.deepEqual(await route(who.oldEmail), FORMER_ROUTE);
  // A plan for the first to leave says nothing about the second.
  await refuses(unused.apply(), "PLAN_MISMATCH");
  assert.deepEqual(await statesAt(who.oldEmail), ["done", "released"]);
  const second = await releasing(fake, who.oldEmail);
  assert.equal(second.dry["changes"], 1);
  assert.equal((await second.apply()).state, "released");
  assert.deepEqual(await statesAt(who.oldEmail), ["released", "released"]);
  assert.deepEqual(await route(who.oldEmail), { kind: "cb_new" });
});

const customerAtOld = (who: Member, metadata: Record<string, string> = {}) => ({
  id: `cus_left${who.userId.replace("-", "")}`,
  email: who.oldEmail,
  metadata,
  livemode: false,
});

void test("every reason not to release, each on its own, and nothing is written", async () => {
  type Case = [RefusalCode, (who: Member, fake: Fake) => Promise<unknown> | void];
  const cases: Case[] = [
    [
      "ANOTHER_CHANGE_UNFINISHED",
      async (who) =>
        db.query(
          "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state) VALUES (?, 'another-leaver', ?, ?, 'stripe_pending')",
          [randomUUID(), await hash(who.oldEmail), "0".repeat(64)],
        ),
    ],
    ["ADDRESS_SUPPRESSED", (who) => suppress(who.oldEmail)],
    // Lifted or not: the erasure pass still has a say in the address.
    [
      "ADDRESS_SUPPRESSED",
      async (who) => {
        await suppress(who.oldEmail);
        await db.query(
          "UPDATE egghead_ErasureSuppression SET liftedAt = UTC_TIMESTAMP(3) WHERE hmac = ?",
          [await hash(who.oldEmail)],
        );
      },
    ],
    [
      "NEW_ADDRESS_TAKEN",
      (who) =>
        db.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
          `folded-${who.userId}`,
          who.oldEmail.replace("old", "öld"),
        ]),
    ],
    [
      "CHECKOUT_IN_PROGRESS",
      async (who) => intent(await hash(who.oldEmail), "session_open", null, -1),
    ],
    ["CHECKOUT_IN_PROGRESS", async (who) => intent(await hash(who.oldEmail), "started", null)],
    ["CHECKOUT_IN_PROGRESS", async (who) => intent(await hash(who.oldEmail), "parked", null)],
    // Until retention deletes it, sign-up would name the account that left.
    [
      "CHECKOUT_IN_PROGRESS",
      async (who) => intent(await hash(who.oldEmail), "fulfilled", who.userId, -1),
    ],
    [
      "CHANGE_RAILS_FIRST",
      async (who) => {
        await db.query(
          "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyRailsUserId', '88001') WHERE id = ?",
          [who.userId],
        );
        await inIndex(who.oldEmail, "88001");
      },
    ],
    // Rails has it on someone no account here is linked to.
    ["CHANGE_RAILS_FIRST", (who) => inIndex(who.oldEmail, "88002")],
    [
      "RAILS_INDEX_UNAVAILABLE",
      () => db.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = completedAt - 1e9"),
    ],
    [
      "STRIPE_CUSTOMER_UNCLEAR",
      (who, fake) => {
        const found = customerAtOld(who, { userId: "someone" });
        fake.customers.set(found.id, found);
      },
    ],
    [
      "STRIPE_CUSTOMER_UNCLEAR",
      async (who, fake) => {
        const found = customerAtOld(who);
        fake.customers.set(found.id, found);
        await db.query(
          "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'account', ?, 1)",
          [`row-${found.id}`, who.userId, found.id],
        );
      },
    ],
    [
      "STRIPE_CUSTOMER_UNCLEAR",
      (who, fake) => {
        const found = customerAtOld(who);
        fake.customers.set(found.id, found);
        fake.subscriptions.push({
          id: "sub_left",
          customer: found.id,
          status: "past_due",
          ended_at: null,
        });
      },
    ],
    // More plans than one read shows: nobody can say that they are all over.
    [
      "STRIPE_CUSTOMER_UNCLEAR",
      (who, fake) => {
        const found = customerAtOld(who);
        fake.customers.set(found.id, found);
        for (let n = 0; n < 26; n++)
          fake.subscriptions.push({
            id: `sub_over${n}`,
            customer: found.id,
            status: "canceled",
            ended_at: 1,
          });
      },
    ],
    [
      "STRIPE_READ_INCOMPLETE",
      (who, fake) => {
        for (let n = 0; n < 26; n++)
          fake.customers.set(`cus_many${n}`, { ...customerAtOld(who), id: `cus_many${n}` });
      },
    ],
  ];
  await mapInOrder([...cases.entries()], async ([n, [code, arrange]]) => {
    const fake = fakeStripe();
    const { who } = await left(fake);
    const planned = await releasing(fake, who.oldEmail);
    assert.deepEqual(planned.dry.refusals, [], `case ${n}`);
    await arrange(who, fake);
    try {
      const states = await statesAt(who.oldEmail);
      const run = await releasing(fake, who.oldEmail);
      assert.deepEqual(run.dry.refusals, [code], `case ${n}`);
      assert.equal(run.dry.planSha256, null);
      await assert.rejects(readFile(run.plan), { code: "ENOENT" });
      // An apply approved before it refuses for the same reason.
      await refuses(planned.apply(), code);
      assert.deepEqual(await statesAt(who.oldEmail), states, `case ${n}`);
    } finally {
      if (code === "RAILS_INDEX_UNAVAILABLE")
        await db.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = completedAt + 1e9");
      if (code === "CHANGE_RAILS_FIRST") await clearIndex();
    }
  });

  // Nobody was moved off these, or was moved back.
  const fake = fakeStripe();
  const who = await member();
  assert.deepEqual((await releasing(fake, "stranger@example.invalid")).dry.refusals, [
    "CHANGE_NOT_RECORDED",
  ]);
  const run = await change(fake, who);
  await run.apply();
  // The address they have now isn't one they left.
  assert.deepEqual((await releasing(fake, who.newEmail)).dry.refusals, [
    "CHANGE_NOT_RECORDED",
    "NEW_ADDRESS_TAKEN",
  ]);
  await (await change(fake, who, { undo: run.receipt })).apply();
  assert.deepEqual((await releasing(fake, who.newEmail)).dry.refusals, ["CHANGE_NOT_RECORDED"]);
  assert.deepEqual((await releasing(fake, who.oldEmail)).dry.refusals, [
    "CHANGE_NOT_RECORDED",
    "NEW_ADDRESS_TAKEN",
  ]);
  await refuses(releasing(fake, "not-an-address"), "NEW_ADDRESS_UNUSABLE");
  await refuses(releasing(fake, "öld-1@example.invalid"), "NEW_ADDRESS_UNUSABLE");
});

void test("what doesn't stand in a release's way is counted, or left alone", async () => {
  const fake = fakeStripe();
  const { who } = await left(fake);
  // A sign-up nobody finished, and a customer of nobody's.
  await intent(await hash(who.oldEmail), "started", null, -1);
  fake.customers.set("cus_nobodys", {
    id: "cus_nobodys",
    email: who.oldEmail,
    metadata: {},
    livemode: false,
  });
  fake.subscriptions.push({
    id: "sub_over",
    customer: "cus_nobodys",
    status: "canceled",
    ended_at: 1,
  });
  const release = await releasing(fake, who.oldEmail);
  assert.deepEqual(release.dry.refusals, []);
  assert.equal(release.dry["customersAtAddress"], 1);
  // Somebody looked at one customer. A second needs a look of its own.
  const another = { ...customerAtOld(who), id: "cus_nobodys2" };
  fake.customers.set(another.id, another);
  await refuses(release.apply(), "PLAN_MISMATCH");
  fake.customers.delete(another.id);
  assert.deepEqual(await statesAt(who.oldEmail), ["done"]);
  assert.equal((await release.apply()).state, "released");
  assert.deepEqual(await route(who.oldEmail), { kind: "cb_new" });
  // One that comes later changes nothing about a release that is done.
  fake.customers.set(another.id, another);
  assert.equal((await release.apply())["alreadyDone"], true);
  assert.deepEqual(fake.state.updates, []);
});

void test("two members who left one address are both released, or neither", async () => {
  const fake = fakeStripe();
  const { who } = await left(fake);
  const earlier = randomUUID();
  await db.query(...recordedChange(earlier, "earlier-leaver", await hash(who.oldEmail), "done"));
  const release = await releasing(fake, who.oldEmail);
  assert.equal(release.dry["changes"], 2);
  // One of them came back since: that isn't what was approved.
  const set = "UPDATE egghead_MemberEmailChange SET state = ? WHERE id = ?";
  await db.query(set, ["undone", earlier]);
  await refuses(release.apply(), "PLAN_MISMATCH");
  assert.deepEqual(await statesAt(who.oldEmail), ["done", "undone"]);
  await db.query(set, ["done", earlier]);
  assert.deepEqual(await release.apply(), {
    mode: "apply",
    release: true,
    state: "released",
    changes: 2,
  });
  assert.deepEqual(await statesAt(who.oldEmail), ["released", "released"]);
});

void test("an undo that stopped at Stripe keeps its address closed to a release", async () => {
  const fake = fakeStripe();
  const who = await member();
  await pays(fake, who);
  const run = await change(fake, who);
  await run.apply();
  const planned = await releasing(fake, who.oldEmail);
  const undo = await change(fake, who, { undo: run.receipt });
  fake.state.failure = "before";
  await refuses(undo.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.failure = null;
  // Nobody is away from it any more: the member has it back.
  const codes: RefusalCode[] = ["CHANGE_NOT_RECORDED", "NEW_ADDRESS_TAKEN"];
  assert.deepEqual((await releasing(fake, who.oldEmail)).dry.refusals, codes);
  await refuses(planned.apply(), ...codes);
  assert.deepEqual(await statesAt(who.oldEmail), ["undo_pending"]);
  assert.equal((await undo.apply())["resumed"], true);
  assert.equal((await account(who)).email, who.oldEmail);
});

void test("somebody signs up and pays at a released address: an account and a customer of their own", async () => {
  const fake = fakeStripe();
  const who = await member();
  const leavers = await pays(fake, who);
  await (await change(fake, who)).apply();
  // Nobody's customer from long ago still has the address.
  const nobodys = customerAtOld(who);
  fake.customers.set(nobodys.id, nobodys);
  await (await releasing(fake, who.oldEmail)).apply();
  await signIn(who.userId, 2);
  const before = await account(who);
  assert.deepEqual(await route(who.oldEmail), { kind: "cb_new" });

  process.env["SUBSCRIPTION_MYSQL_URL"] = schemaUrl.href;
  process.env["STRIPE_SECRET_TOKEN"] = "sk_test_synthetic";
  await db.query(
    "INSERT INTO egghead_MerchantAccount (id, label, identifier, status) VALUES ('it-preview', 'stripe', 'it-preview-stripe', 1)",
  );
  await installProFixture(getEggheadMysqlPool());
  const writer = getMembershipDatabase();
  const now = new Date();
  // Their own confirmed address, as the click in the mail leaves it.
  const link = await issueSignupCheckoutLink(writer, {
    identityHmac: await hash(who.oldEmail),
    emailNormalized: who.oldEmail,
    now,
  });
  assert.equal(link.kind, "issued");
  const claimed = await claimSignupCheckoutLink(writer, { linkToken: link.linkToken, now });
  assert.ok(claimed);
  const ids = { id: "cs_test_next", customer: "cus_next", subscription: "sub_next" };
  await recordSignupCheckoutSession(writer, {
    claimed,
    sessionId: ids.id,
    sessionExpiresAt: new Date(now.getTime() + 3_600_000),
    now,
  });
  const price = proFixturePrice("monthly");
  const { metadata } = hostedSignupCheckout({
    signupIntentId: claimed.intentId,
    productId: PRO_PRODUCT,
    priceId: `${PRO_PRODUCT}-monthly`,
    country: "US",
    stripePriceId: price.id,
    customerId: ids.customer,
    origin: "https://egghead.example",
  });
  const cents = proSeatCents("monthly", 1);
  // Routing, the account and its rows are real: no reader is replaced.
  await fulfillNativeSignupCheckout(
    { ...ids, livemode: false },
    {
      stripeSubscriptionId: ids.subscription,
      stripeCustomerId: ids.customer,
      status: "active",
      seats: 1,
      currentPeriodEnd: Math.floor(now.getTime() / 1000) + 30 * 86_400,
      event: { id: "evt_next", createdAt: 1, observedAt: 1, kind: "checkout" },
    },
    {
      id: ids.id,
      status: "complete",
      mode: "subscription",
      payment_status: "paid",
      livemode: false,
      currency: "usd",
      amount_subtotal: cents,
      amount_total: cents,
      payment_method_types: ["card"],
      client_reference_id: claimed.intentId,
      customer: {
        id: ids.customer,
        livemode: false,
        email: who.oldEmail,
        metadata: signupGuestCustomerMetadata(claimed.intentId),
      },
      metadata,
      subscription: {
        id: ids.subscription,
        livemode: false,
        customer: ids.customer,
        metadata,
        items: {
          has_more: false,
          data: [
            {
              quantity: 1,
              price: {
                id: price.id,
                product: price.product,
                currency: "usd",
                livemode: false,
                recurring: price.recurring,
              },
            },
          ],
        },
      },
    },
    runtimeNativeFulfillmentDeps(),
  );

  const next = await existingUserId(db, who.oldEmail);
  assert.ok(next && next !== who.userId);
  const owned = "SELECT identifier FROM egghead_MerchantCustomer WHERE userId = ?";
  assert.deepEqual(await readRows(owned, [next]), [{ identifier: ids.customer }]);
  assert.deepEqual(await readRows(owned, [who.userId]), [{ identifier: leavers }]);
  // The member who left keeps their account, address, session and seat as they were.
  assert.deepEqual(await account(who), before);
  assert.equal(fake.customers.get(leavers)?.email, who.newEmail);
  assert.deepEqual(
    await readRows(
      "SELECT DISTINCT userId FROM egghead_OrganizationMembership WHERE userId IN (?, ?)",
      [next, who.userId],
    ),
    [{ userId: next }],
  );
  assert.deepEqual(await route(who.oldEmail), { kind: "existing_cb_account" });
  // An undo of the move still can't take the address back.
  assert.deepEqual(await statesAt(who.oldEmail), ["released"]);
});

void test("a release leaves the record of an undone change as it is", async () => {
  const fake = fakeStripe();
  const { who, run } = await left(fake);
  await (await change(fake, who, { undo: run.receipt })).apply();
  await (await change(fake, who)).apply();
  assert.deepEqual(await statesAt(who.oldEmail), ["done", "undone"]);
  const release = await releasing(fake, who.oldEmail);
  assert.equal(release.dry["changes"], 1);
  assert.equal((await release.apply()).state, "released");
  assert.deepEqual(await statesAt(who.oldEmail), ["released", "undone"]);
  // The erasure pass counts moves back against undone changes.
  assert.deepEqual(await statesAt(who.newEmail), ["moved_back"]);
});

void test("a release applies exactly what was approved, for a day", async (t) => {
  const fake = fakeStripe();
  const { who } = await left(fake);
  const other = await left(fake);
  const release = await releasing(fake, who.oldEmail);
  const theirs = await releasing(fake, other.who.oldEmail);
  await refuses(release.run(without(release.argv, "--expect-plan")), "PLAN_MISMATCH");
  await refuses(
    release.run(swapped(release.argv, "--expect-plan", "0".repeat(64))),
    "PLAN_MISMATCH",
  );
  // Another request, another reviewer, another database: not what was approved.
  await mapInOrder(
    [
      await releaseFile(other.who.oldEmail),
      await releaseFile(who.oldEmail, { reviewer: "Synthetic Other" }),
      await releaseFile(who.oldEmail, { supportReference: "case-3" }),
    ],
    (request) => refuses(release.run(swapped(release.argv, "--release", request)), "PLAN_MISMATCH"),
  );
  await refuses(release.apply(script(fake, undefined, "e".repeat(64))), "PLAN_MISMATCH");
  // Nor is one approved from Stripe's other mode.
  await refuses(release.apply(script(fake, undefined, undefined, true)), "PLAN_MISMATCH");
  // A release never takes a change's plan.
  const next = await change(fake, await member());
  const changePlan = await readFile(next.plan, "utf8");
  await refuses(
    release.run(
      swapped(swapped(release.argv, "--plan", next.plan), "--expect-plan", bridgeHash(changePlan)),
    ),
    "PLAN_MISMATCH",
  );
  // Another member left the address since the dry run, so more would open.
  const added = randomUUID();
  await db.query(
    "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state) VALUES (?, 'second-leaver', ?, ?, 'done')",
    [added, await hash(who.oldEmail), "0".repeat(64)],
  );
  await refuses(release.apply(), "PLAN_MISMATCH");
  await db.query("DELETE FROM egghead_MemberEmailChange WHERE id = ?", [added]);

  const real = Date.now.bind(Date);
  const clock = t.mock.method(Date, "now", () => real() + 24 * 60 * 60 * 1000 + 1000).mock;
  await refuses(release.apply(), "PLAN_EXPIRED");
  clock.restore();
  assert.deepEqual(await statesAt(who.oldEmail), ["done"]);
  assert.equal((await release.apply()).state, "released");
  assert.deepEqual(await statesAt(other.who.oldEmail), ["done"]);
  assert.equal((await theirs.apply()).state, "released");
});

const RELEASE = "UPDATE egghead_MemberEmailChange SET state = 'released'";

void test("nothing slips in while an address is being released", async () => {
  const fake = fakeStripe();
  const { who } = await left(fake);
  const release = await releasing(fake, who.oldEmail);
  const rival = await mysql.createConnection({ uri: schemaUrl.href });
  await rival.query("SET innodb_lock_wait_timeout = 1");
  let checked = false;
  const during = beforeEach(RELEASE, async () => {
    await blocked(suppress(who.oldEmail, rival));
    await blocked(intent(await hash(who.oldEmail), "started", null, 1, rival));
    await blocked(
      rival.query("INSERT INTO egghead_User (id, email) VALUES ('quick', ?)", [who.oldEmail]),
    );
    await blocked(
      rival.query("UPDATE egghead_MemberEmailChange SET state = 'undo_pending' WHERE userId = ?", [
        who.userId,
      ]),
    );
    checked = true;
  });
  try {
    assert.equal((await release.apply(script(fake, during))).state, "released");
    assert.ok(checked);
    // One that lands first, once the release has begun, is seen.
    const second = (await left(fake)).who;
    const planned = await releasing(fake, second.oldEmail);
    const first = beforeEach("SELECT hmac FROM egghead_ErasureSuppression", () =>
      suppress(second.oldEmail, rival),
    );
    await refuses(planned.apply(script(fake, first)), "ADDRESS_SUPPRESSED");
    assert.deepEqual(await statesAt(second.oldEmail), ["done"]);
  } finally {
    await rival.end();
  }
});

void test("a release that can't get its locks, or fails, writes nothing and can run again", async () => {
  const fake = fakeStripe();
  const { who } = await left(fake);
  const release = await releasing(fake, who.oldEmail);
  const holder = await mysql.createConnection({ uri: schemaUrl.href });
  try {
    await holder.beginTransaction();
    await holder.query("SELECT id FROM egghead_MemberEmailChange WHERE userId = ? FOR UPDATE", [
      who.userId,
    ]);
    const impatient = script(fake, (connection) =>
      connection.query("SET innodb_lock_wait_timeout = 1"),
    );
    await refuses(release.apply(impatient), "TRY_AGAIN");
  } finally {
    await holder.end();
  }
  const failing = script(fake, fails(RELEASE, new Error("synthetic write failure")));
  await assert.rejects(release.apply(failing), /synthetic write failure/);
  assert.deepEqual(await statesAt(who.oldEmail), ["done"]);
  // Written, and then the commit fails.
  await assert.rejects(release.apply(script(fake, uncommitted)), /synthetic commit failure/);
  assert.deepEqual(await statesAt(who.oldEmail), ["done"]);
  assert.deepEqual(await route(who.oldEmail), FORMER_ROUTE);
  assert.equal((await release.apply()).state, "released");
});

void test("the table holds hashes only, and the files are private", async () => {
  const fake = fakeStripe();
  const who = await member();
  await pays(fake, who);
  await db.query(
    "INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES (?, 'oauth', 'github', '424242-b')",
    [who.userId],
  );
  const run = await change(fake, who);
  await run.apply(1);
  await (await change(fake, who, { undo: run.receipt })).apply(1);
  const kept = await readRows("SELECT * FROM egghead_MemberEmailChange WHERE userId = ?", [
    who.userId,
  ]);
  assert.equal(kept.length, 2);
  for (const { userId, ...row } of kept) {
    assert.equal(userId, who.userId);
    assert.deepEqual(Object.keys(row).toSorted(), [
      "createdAt",
      "id",
      "newHmac",
      "oldHmac",
      "state",
    ]);
    namesNobody(JSON.stringify(row));
  }
  await mapInOrder([run.plan, run.receipt], async (path) =>
    assert.equal((await stat(path)).mode & 0o777, 0o600),
  );
  // A receipt already there is another change's, so it is never written over.
  const next = await change(fake, who);
  await writeFile(next.receipt, "{}\n", { mode: 0o600 });
  await refuses(next.apply(1), "INPUT_INVALID");
  assert.equal(await readFile(next.receipt, "utf8"), "{}\n");
  // Nor is a sound one, from a change that still stands.
  const other = await member();
  const standing = await change(fake, other);
  await standing.apply();
  const sound = await readFile(standing.receipt, "utf8");
  await refuses(
    runMemberEmailChange(swapped(next.argv(1), "--receipt", standing.receipt), script(fake)),
    "INPUT_INVALID",
  );
  assert.equal(await readFile(standing.receipt, "utf8"), sound);
  assert.equal((await account(who)).email, who.oldEmail);
});

void test("the case and the reviewer are part of what was approved", async () => {
  const fake = fakeStripe();
  const who = await member();
  const run = await change(fake, who);
  await mapInOrder(
    [{ supportReference: "case-2" }, { reviewer: "Someone Else" }],
    async (overrides) =>
      refuses(
        runMemberEmailChange(
          swapped(run.argv(), "--request", await requestFile(who, overrides)),
          script(fake),
        ),
        "PLAN_MISMATCH",
      ),
  );
  assert.deepEqual(await account(who), untouched(who));
  // Written another way, the same request is the same approval.
  const spaced = join(await dir(), "request.json");
  const request = JSON.parse(await readFile(run.argv()[1] ?? "", "utf8"));
  await writeFile(spaced, JSON.stringify(request, null, 2), { mode: 0o600 });
  const same = await runMemberEmailChange(swapped(run.argv(), "--request", spaced), script(fake));
  assert.equal("state" in same && same.state, "done");
});

void test("an edited receipt can't undo anything", async () => {
  const fake = fakeStripe();
  const who = await member();
  const run = await change(fake, who);
  await run.apply();
  const text = await readFile(run.receipt, "utf8");
  const copy = async (receipt: string) => {
    const path = join(await dir(), "receipt.json");
    await writeFile(path, receipt, { mode: 0o600 });
    return path;
  };
  await mapInOrder(
    [
      ['"accounts":[]', `"accounts":[{"provider":"github","ref":"${"a".repeat(64)}"}]`],
      ['"mappedCustomers":[]', '"mappedCustomers":["cus_x"]'],
      ['"supportReference":"case-1"', '"supportReference":"case-2"'],
    ] as const,
    async ([from, to]) => {
      assert.ok(text.includes(from));
      await refuses(
        change(fake, who, { undo: await copy(text.replace(from, to)) }),
        "INPUT_INVALID",
      );
    },
  );
  assert.deepEqual(await account(who), moved(who));
  // Those values are well formed: with the hash redone, the file reads. What the
  // receipt says the member had is then no longer what they have.
  const parsed = receiptSchema.parse(JSON.parse(text));
  const plan = { ...parsed.plan, mappedCustomers: ["cus_x"] };
  const redone = { ...parsed, plan, planSha256: bridgeHash(planText(plan)) };
  const forged = await change(fake, who, { undo: await copy(JSON.stringify(redone)) });
  assert.deepEqual(forged.dry.refusals, ["CHANGED_SINCE"]);
  // An unedited copy works.
  assert.deepEqual((await change(fake, who, { undo: await copy(text) })).dry.refusals, []);
});

const refused = (...codes: string[]) =>
  JSON.stringify({ event: "member_email_change_refused", codes });

void test("what the command prints: counts and codes, even when an error quotes someone", async () => {
  const fake = fakeStripe();
  const who = await member();
  const run = await change(fake, who);
  const print = async (argv: string[], hook?: Hook) => {
    const from = printed.length;
    const code = await printMemberEmailChange(argv, script(fake, hook));
    const lines = printed.slice(from);
    lines.forEach(namesNobody);
    return { code, lines };
  };
  const quoting = new Error(`Duplicate entry '${who.oldEmail}' for ${who.userId}`);
  assert.deepEqual(await print(run.argv(), fails("SELECT", quoting)), {
    code: 1,
    lines: [refused("UNEXPECTED_FAILURE")],
  });
  const dropped = Object.assign(new Error("Connection lost"), { errno: 2013 });
  const metadata = "SELECT 1 AS present FROM information_schema.tables";
  await assert.rejects(
    run.apply(0, script(fake, fails(metadata, dropped))),
    (error) => error === dropped,
  );
  assert.deepEqual(await print(run.argv(), fails(metadata, dropped)), {
    code: 1,
    lines: [refused("UNEXPECTED_FAILURE")],
  });
  assert.deepEqual(await print(run.argv(3)), {
    code: 1,
    lines: [refused("LINKED_ACCOUNTS_UNCONFIRMED")],
  });
  const unusable = await print(without(run.argv(), "--receipt"));
  assert.equal(unusable.code, 1);
  assert.equal(unusable.lines[0], refused("INPUT_INVALID"));
  assert.match(unusable.lines[1] ?? "", /^usage: member:email-change /);
  assert.deepEqual(await account(who), untouched(who));
  const done = await print(run.argv());
  assert.equal(done.code, 0);
  assert.equal(done.lines.length, 1);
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
  const release = await releaseFile(who.oldEmail);
  const both = ["--request", request, "--release", release, ...base, "--branch", "local"];
  await refuses(run(...both), "INPUT_INVALID");
  await refuses(run("--release", request, ...base, "--branch", "local"), "INPUT_INVALID");
  await refuses(run("--request", release, ...base, "--branch", "local"), "INPUT_INVALID");
  const open = join(await dir(), "open.json");
  await writeFile(open, await readFile(request, "utf8"), { mode: 0o644 });
  await refuses(run("--request", open, ...base, "--branch", "local"), "INPUT_INVALID");
  // An apply needs the approved hash, and the plan has to be this member's.
  const mine = await change(fake, who);
  const theirs = await change(fake, await member());
  await refuses(run(...without(mine.argv(), "--expect-plan")), "PLAN_MISMATCH");
  await refuses(run(...swapped(theirs.argv(), "--request", request)), "PLAN_MISMATCH");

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

void test("an installed list needs the switch for a new move or release but not a Stripe resume", async () => {
  const fake = fakeStripe();
  const who = await member();
  const move = await change(fake, who);
  const old = (await left(fake)).who;
  const release = await releasing(fake, old.oldEmail);
  const stopped = await member();
  await pays(fake, stopped);
  const pending = await change(fake, stopped);
  fake.state.failure = "before";
  await refuses(pending.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.failure = null;
  await db.query(await file("../apps/web/src/marketing/migrations/0001-marketing-opt-out.sql"));
  try {
    await db.query("INSERT INTO egghead_MarketingOptOut SET ?", [markerRow("synthetic-marketing")]);
    assert.equal((await pending.apply())["resumed"], true);
    await refuses(change(fake, who), "MARKETING_LIST_UNAVAILABLE");
    await refuses(move.apply(), "MARKETING_LIST_UNAVAILABLE");
    await refuses(releasing(fake, old.oldEmail), "MARKETING_LIST_UNAVAILABLE");
    await refuses(release.apply(), "MARKETING_LIST_UNAVAILABLE");
    assert.deepEqual(await account(who), untouched(who));
    assert.deepEqual(await statesAt(old.oldEmail), ["done"]);
  } finally {
    await db.query("RENAME TABLE egghead_MarketingOptOut TO completed_switch_test");
  }
});

for (const undo of [false, true]) {
  void test(`a pending ${undo ? "undo" : "change"} finishes at Stripe without the marketing marker`, async () => {
    const fake = fakeStripe();
    const who = await member();
    const customer = await pays(fake, who);
    const key = "synthetic-marketing";
    await db.query(await file("../apps/web/src/marketing/migrations/0001-marketing-opt-out.sql"));
    process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
    process.env["EGGHEAD_MARKETING_HMAC_KEY"] = key;
    try {
      await db.query("INSERT INTO egghead_MarketingOptOut SET ?", [markerRow(key)]);
      let run = await change(fake, who);
      if (undo) {
        await run.apply();
        run = await change(fake, who, { undo: run.receipt });
      }
      fake.state.failure = "before";
      await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
      assert.equal((await account(who)).state, undo ? "undo_pending" : "stripe_pending");
      assert.equal(fake.customers.get(customer)?.email, undo ? who.newEmail : who.oldEmail);
      await db.execute("UPDATE egghead_MarketingOptOut SET identifier=? WHERE kind='key'", [
        markerRow("different").identifier,
      ]);
      fake.state.failure = null;
      assert.equal((await run.apply())["resumed"], true);
      assert.equal((await account(who)).state, undo ? "undone" : "done");
      assert.equal(fake.customers.get(customer)?.email, undo ? who.oldEmail : who.newEmail);
      delete process.env["EGGHEAD_MARKETING_HMAC_KEY"];
      assert.equal((await run.apply())["alreadyDone"], true);
    } finally {
      delete process.env["EGGHEAD_MARKETING_OPT_OUT"];
      delete process.env["EGGHEAD_MARKETING_HMAC_KEY"];
      await db.query("DROP TABLE egghead_MarketingOptOut");
    }
  });
}

void test("a locked refusal during the address copy asks the operator to try again", async () => {
  const fake = fakeStripe();
  const who = await member();
  const key = "synthetic-marketing";
  await db.query(await file("../apps/web/src/marketing/migrations/0001-marketing-opt-out.sql"));
  process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
  process.env["EGGHEAD_MARKETING_HMAC_KEY"] = key;
  try {
    await db.query("INSERT INTO egghead_MarketingOptOut SET ?", [markerRow(key)]);
    await db.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('locked','event','address',?,'test','2020-01-01')",
      [await suppressionHmac(who.oldEmail, key)],
    );
    const run = await change(fake, who);
    const impatient = script(fake, (connection) =>
      connection.query("SET innodb_lock_wait_timeout = 1"),
    );
    await db.beginTransaction();
    try {
      await db.query("SELECT id FROM egghead_MarketingOptOut WHERE id='locked' FOR UPDATE");
      await refuses(run.apply(0, impatient), "TRY_AGAIN");
    } finally {
      await db.rollback();
    }
    assert.deepEqual(await account(who), untouched(who));
    assert.equal((await run.apply()).state, "done");
    assert.deepEqual(
      await readRows("SELECT originalId FROM egghead_MarketingOptOut WHERE kind='user'"),
      [{ originalId: "locked" }],
    );
  } finally {
    delete process.env["EGGHEAD_MARKETING_OPT_OUT"];
    delete process.env["EGGHEAD_MARKETING_HMAC_KEY"];
    await db.query("RENAME TABLE egghead_MarketingOptOut TO completed_lock_test");
  }
});

void test("release moves earlier refusals with the member and keeps later ones on the mailbox", async () => {
  const fake = fakeStripe();
  const who = await member();
  const key = "synthetic-marketing";
  process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
  process.env["EGGHEAD_MARKETING_HMAC_KEY"] = key;
  const address = await suppressionHmac(who.oldEmail, key);
  const current = await suppressionHmac(who.newEmail, key);
  await db.query(await file("../apps/web/src/marketing/migrations/0001-marketing-opt-out.sql"));
  try {
    await db.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('original',?,'address',?,'test','2020-01-01')",
      [eventDigest("test", "early"), address],
    );
    await refuses(change(fake, who), "MARKETING_LIST_UNAVAILABLE");
    await db.query("INSERT INTO egghead_MarketingOptOut SET ?", [markerRow(key)]);
    const approved = await change(fake, who);
    await db.query("UPDATE egghead_MarketingOptOut SET identifier='?' WHERE kind='key'");
    await refuses(change(fake, who), "MARKETING_LIST_UNAVAILABLE");
    await db.execute("UPDATE egghead_MarketingOptOut SET identifier=? WHERE kind='key'", [
      markerRow("different").identifier,
    ]);
    await refuses(change(fake, who), "MARKETING_LIST_UNAVAILABLE");
    await refuses(approved.apply(), "MARKETING_LIST_UNAVAILABLE");
    assert.deepEqual(await account(who), untouched(who));
    assert.deepEqual(await statesAt(who.oldEmail), []);
    await assert.rejects(readFile(approved.receipt), { code: "ENOENT" });
    await db.execute("UPDATE egghead_MarketingOptOut SET identifier=? WHERE kind='key'", [
      markerRow(key).identifier,
    ]);
    await (await change(fake, who)).apply();
    const copies = () =>
      readRows(
        "SELECT originalId FROM egghead_MarketingOptOut WHERE kind='user' AND identifier=? AND endedAt IS NULL",
        [who.userId],
      );
    assert.deepEqual(await copies(), [{ originalId: "original" }]);
    await db.execute(
      "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),?,?,?,'done','2019-01-01')",
      [who.userId, await hash(who.oldEmail), await hash(who.newEmail)],
    );
    const stale = await releasing(fake, who.oldEmail);
    await db.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('later','late','address',?,'test',UTC_TIMESTAMP(3))",
      [address],
    );
    await db.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('named','late','user',?,'test',UTC_TIMESTAMP(3))",
      [who.userId],
    );
    await refuses(stale.apply(), "PLAN_MISMATCH");
    assert.deepEqual(await statesAt(who.oldEmail), ["done", "done"]);
    const release = await releasing(fake, who.oldEmail);
    assert.equal(release.dry["marketingKept"], 1);
    await db.query("RENAME TABLE egghead_MarketingOptOut TO offline");
    await refuses(release.apply(), "MARKETING_LIST_UNAVAILABLE");
    assert.deepEqual(await statesAt(who.oldEmail), ["done", "done"]);
    await db.query("RENAME TABLE offline TO egghead_MarketingOptOut");
    await mapInOrder(
      [
        "SELECT a.id, a.eventKey",
        "INSERT INTO egghead_MarketingOptOut",
        "UPDATE egghead_MarketingOptOut",
      ],
      async (statement) => {
        const denied = Object.assign(new Error("Column permission required"), { errno: 1143 });
        await refuses(
          release.apply(script(fake, fails(statement, denied))),
          "MARKETING_LIST_UNAVAILABLE",
        );
        assert.deepEqual(await statesAt(who.oldEmail), ["done", "done"]);
      },
    );
    await release.apply();
    await saveMarketingOptOut(drizzle(db), {
      source: "test",
      eventId: "early",
      email: who.oldEmail,
      refusedAt: new Date("2020-01-01"),
    });
    assert.equal((await copies()).length, 2);
    assert.deepEqual(
      await readRows(
        "SELECT endReason FROM egghead_MarketingOptOut WHERE identifier=? ORDER BY eventKey",
        [address],
      ),
      [{ endReason: "release" }, { endReason: null }],
    );
    assert.deepEqual(
      await readRows(
        "SELECT source FROM egghead_MarketingOptOut WHERE identifier=? AND endedAt IS NULL",
        [current],
      ),
      [{ source: "test" }],
    );
    const next = await member();
    await db.execute("UPDATE egghead_User SET email=? WHERE id=?", [who.oldEmail, next.userId]);
    await drizzle(db).transaction((tx) => copyAddressRefusals(tx, next.userId, who.oldEmail));
    assert.deepEqual(
      await readRows(
        "SELECT originalId FROM egghead_MarketingOptOut WHERE kind='user' AND identifier=?",
        [next.userId],
      ),
      [{ originalId: "later" }],
    );
    await (await change(fake, { ...next, oldEmail: who.oldEmail })).apply();
    assert.deepEqual(
      await readRows(
        "SELECT originalId FROM egghead_MarketingOptOut WHERE kind='user' AND identifier=?",
        [next.userId],
      ),
      [{ originalId: "later" }],
    );
    // The same mailbox refusal has two account rows. Count the mailbox once.
    assert.equal((await releasing(fake, who.oldEmail)).dry["marketingKept"], 1);
  } finally {
    delete process.env["EGGHEAD_MARKETING_OPT_OUT"];
    delete process.env["EGGHEAD_MARKETING_HMAC_KEY"];
    await db.query("RENAME TABLE egghead_MarketingOptOut TO completed_release_test");
  }
});

// --- The identity index sealed ---------------------------------------------

/** As once Rails is off: the last load is old, the setting names it, and no other comes. */
async function sealed(work: () => Promise<void>, runId = RUN_ID) {
  const loaded = "UPDATE egghead_LegacyIdentityIndexRun SET completedAt = ?";
  process.env[LEGACY_INDEX_SEAL_ENV] = runId;
  await db.query(loaded, [1]);
  try {
    await work();
  } finally {
    Reflect.deleteProperty(process.env, LEGACY_INDEX_SEAL_ENV);
    await db.query(loaded, [Date.now() - 500]);
    await clearIndex();
  }
}
/** `oldPlan` is what Stripe and the import would say about somebody the index marks. */
function routeSealed(emailNormalized: string, oldPlan = false) {
  // On web these reads go through the membership writer, which has a list.
  const readers = mysqlSignupRouteReaders({
    query: async (sql: string, values?: unknown[]) => {
      assert.ok(allowedMembershipStatement(sql), sql);
      return db.query(sql, values);
    },
  });
  assert.ok(readers.seal);
  return resolvePaidSignupRoute(
    { emailNormalized, now: Date.now() },
    { ...readers, seal: { ...readers.seal, hasRunningOldPlan: async () => oldPlan } },
  );
}
const from = (oldEmail: string, newEmail: string) => ({ oldEmail, newEmail });
/** A change between any two addresses, planned and applied. */
async function moves(fake: Fake, who: Member, addresses: { oldEmail: string; newEmail: string }) {
  const run = await change(fake, who, { request: await requestFile(who, addresses) });
  assert.deepEqual(run.dry.refusals, []);
  assert.equal(run.dry["sealed"], true);
  assert.equal((await run.apply()).state, "done");
  assert.equal((await account(who)).email, addresses.newEmail);
  return run;
}
const EXISTING_ROUTE = { kind: "existing_cb_account" };
const LIVE_ROUTE = { kind: "rails", reason: "live_rails_subscription" };
const planOf = async (path: string) =>
  z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(path, "utf8")));

void test("sealed: an old member changes twice, undoes it, and goes back to the first address", async () => {
  const fake = fakeStripe();
  const who = await member({ railsUserId: "9201" });
  const third = `third-${who.userId}@example.invalid`;
  await sealed(async () => {
    await inIndex(who.oldEmail, "9201", 1);
    const first = await moves(fake, who, from(who.oldEmail, who.newEmail));
    assert.deepEqual((await planOf(first.plan))["sealed"], true);
    assert.deepEqual(await routeSealed(who.oldEmail), FORMER_ROUTE);
    assert.deepEqual(await routeSealed(who.newEmail), EXISTING_ROUTE);
    // The index has neither of the next two addresses.
    const second = await moves(fake, who, from(who.newEmail, third));
    assert.deepEqual(await routeSealed(who.newEmail), FORMER_ROUTE);
    assert.deepEqual(await routeSealed(third), EXISTING_ROUTE);
    const undo = await change(fake, who, { undo: second.receipt });
    assert.deepEqual(undo.dry.refusals, []);
    assert.equal((await undo.apply()).state, "undone");
    // Back at the first address, the index speaks for them again, its mark too.
    await moves(fake, who, from(who.newEmail, who.oldEmail));
    assert.deepEqual(await routeSealed(who.oldEmail), EXISTING_ROUTE);
    assert.deepEqual(await routeSealed(who.oldEmail, true), LIVE_ROUTE);
    // Nothing here touches the index.
    assert.equal((await readRows("SELECT 1 FROM egghead_LegacyIdentityIndex")).length, 1);
  });
  assert.deepEqual(fake.state.updates, []);
});

void test("sealed: an undo of the first change, and a member the index has at both addresses", async () => {
  const fake = fakeStripe();
  const who = await member({ railsUserId: "9211" });
  const both = await member({ railsUserId: "9212" });
  await sealed(async () => {
    await inIndex(who.oldEmail, "9211");
    const run = await moves(fake, who, from(who.oldEmail, who.newEmail));
    const undo = await change(fake, who, { undo: run.receipt });
    assert.deepEqual(undo.dry.refusals, []);
    assert.equal((await undo.apply()).state, "undone");
    assert.equal((await account(who)).email, who.oldEmail);
    assert.deepEqual(await routeSealed(who.oldEmail), EXISTING_ROUTE);
    await inIndex(both.oldEmail, "9212");
    await inIndex(both.newEmail, "9212");
    await moves(fake, both, from(both.oldEmail, both.newEmail));
  });
});

void test("sealed: a released address is the new person's, whatever the member who left still pays for", async () => {
  const fake = fakeStripe();
  const who = await member({ railsUserId: "9221" });
  const stays = await member({ railsUserId: "9222" });
  await sealed(async () => {
    await inIndex(who.oldEmail, "9221", 1);
    await inIndex(stays.oldEmail, "9222", 1);
    await moves(fake, who, from(who.oldEmail, who.newEmail));
    await moves(fake, stays, from(stays.oldEmail, stays.newEmail));
    const before = await account(who);
    const release = await releasing(fake, who.oldEmail);
    assert.deepEqual(release.dry.refusals, []);
    assert.equal(release.dry["sealed"], true);
    assert.deepEqual((await planOf(release.plan))["sealed"], true);
    assert.deepEqual(await routeSealed(who.oldEmail), FORMER_ROUTE, "a dry run opens nothing");
    assert.equal((await release.apply()).state, "released");
    // No Rails account comes with the address, and no plan of theirs stands in the way.
    assert.deepEqual(await routeSealed(who.oldEmail, true), { kind: "cb_new" });
    assert.deepEqual(await account(who), { ...before, state: "released" });
    assert.deepEqual(await routeSealed(who.newEmail, true), EXISTING_ROUTE);
    // Only this address opened.
    assert.deepEqual(await routeSealed(stays.oldEmail), FORMER_ROUTE);
    assert.equal((await release.apply())["alreadyDone"], true);
    assert.deepEqual((await releasing(fake, who.oldEmail)).dry.refusals, ["CHANGE_RELEASED"]);
    // The new person's account is asked about as anybody's is.
    await db.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
      `next-${who.userId}`,
      who.oldEmail,
    ]);
    assert.deepEqual(await routeSealed(who.oldEmail, true), EXISTING_ROUTE);
  });
});

void test("sealed: a member who comes back to a released address, and leaves it again", async () => {
  const fake = fakeStripe();
  const who = await member({ railsUserId: "9231" });
  await sealed(async () => {
    await inIndex(who.oldEmail, "9231", 1);
    await moves(fake, who, from(who.oldEmail, who.newEmail));
    await (await releasing(fake, who.oldEmail)).apply();
    await moves(fake, who, from(who.newEmail, who.oldEmail));
    assert.deepEqual(await routeSealed(who.oldEmail, true), LIVE_ROUTE, "their row counts again");
    await moves(fake, who, from(who.oldEmail, `last-${who.userId}@example.invalid`));
    // The older release doesn't open it: this move closed it again.
    assert.deepEqual(await statesAt(who.oldEmail), ["done", "released"]);
    assert.deepEqual(await routeSealed(who.oldEmail), FORMER_ROUTE);
    assert.deepEqual(await routeSealed(who.oldEmail, true), FORMER_ROUTE);
    await (await releasing(fake, who.oldEmail)).apply();
    assert.deepEqual(await routeSealed(who.oldEmail, true), { kind: "cb_new" });
  });
});

void test("sealed: two members left a released address, and only the one who is back has a row there", async () => {
  const fake = fakeStripe();
  const back = await member({ railsUserId: "9281" });
  const away = await member({ railsUserId: "9282" });
  const never = await member();
  await sealed(async () => {
    await inIndex(back.oldEmail, "9281", 1);
    await inIndex(back.oldEmail, "9282", 1);
    const at = await hash(back.oldEmail);
    await mapInOrder([back, away, never], (who) =>
      db.query(...recordedChange(randomUUID(), who.userId, at, "released")),
    );
    const move = (email: string) =>
      db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [email, back.userId]);
    // All three are away. One never was on the old site, and stands in nobody's way.
    await move(back.newEmail);
    assert.deepEqual(await routeSealed(back.oldEmail, true), { kind: "cb_new" });
    // Back, however the account spells it: their row counts, the other one still doesn't.
    await mapInOrder([back.oldEmail, back.oldEmail.toUpperCase()], async (email) => {
      await move(email);
      const readers = mysqlSignupRouteReaders(db);
      assert.deepEqual(
        [...((await readers.seal?.releasedRailsIds(back.oldEmail)) ?? [])],
        ["9282"],
      );
      assert.deepEqual(await routeSealed(back.oldEmail, true), LIVE_ROUTE);
    });
  });
  assert.deepEqual(fake.state.updates, []);
});

void test("sealed: who left can't be read, or was deleted by hand: sign-up is held, never a new account", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const HELD = { kind: "rails", reason: "index_unavailable" };
  const who = await member({ railsUserId: "9285" });
  await sealed(async () => {
    await inIndex(who.oldEmail, "9285");
    const at = await hash(who.oldEmail);
    await db.query(...recordedChange(randomUUID(), who.userId, at, "released"));
    await db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [who.newEmail, who.userId]);
    assert.deepEqual(await routeSealed(who.oldEmail), { kind: "cb_new" });
    // The read of the releases fails, and only that one.
    let failed = 0;
    const readers = mysqlSignupRouteReaders({
      query: async (sql: string, values?: unknown[]) => {
        if (sql.includes("c.state = 'released'")) {
          failed++;
          throw new Error(`no answer about ${who.oldEmail}`);
        }
        return db.query(sql, values);
      },
    });
    assert.deepEqual(
      await resolvePaidSignupRoute({ emailNormalized: who.oldEmail, now: Date.now() }, readers),
      HELD,
    );
    assert.equal(failed, 1);
    // Their account is gone, and the record of the move and the row stayed.
    await db.query("DELETE FROM egghead_User WHERE id = ?", [who.userId]);
    assert.deepEqual(await routeSealed(who.oldEmail), HELD);
    assert.deepEqual(
      log.mock.calls.map((call) => call.arguments),
      Array.from({ length: 2 }, () => [
        '[egghead-subscriptions] alert=signup-index-unavailable {"cause":"lookup_failed"}',
      ]),
    );
  });
  await db.query("DELETE FROM egghead_MemberEmailChange WHERE userId = ?", [who.userId]);
});

void test("sealed: a release takes the rows of everyone it releases, and stops at anybody else's", async () => {
  const fake = fakeStripe();
  const who = await member({ railsUserId: "9241" });
  const earlier = await member({ railsUserId: "9242" });
  await sealed(async () => {
    await inIndex(who.oldEmail, "9241");
    await moves(fake, who, from(who.oldEmail, who.newEmail));
    await inIndex(who.oldEmail, "9242");
    // Only one of the two is recorded as gone from here. The other left another address.
    await moves(fake, earlier, from(earlier.oldEmail, earlier.newEmail));
    const conflict: RefusalCode[] = ["RAILS_IDENTITY_CONFLICT"];
    const early = await releasing(fake, who.oldEmail);
    assert.deepEqual(early.dry.refusals, conflict);
    assert.equal(early.dry.planSha256, null);
    const at = await hash(who.oldEmail);
    await db.query(...recordedChange(randomUUID(), earlier.userId, at, "done"));
    const release = await releasing(fake, who.oldEmail);
    assert.deepEqual([release.dry.refusals, release.dry["changes"]], [[], 2]);
    // A row for somebody with no account here turns up before the apply.
    await inIndex(who.oldEmail, "9243");
    await refuses(release.apply(), ...conflict);
    assert.deepEqual(await statesAt(who.oldEmail), ["done", "done"]);
    await db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 9243");
    assert.equal((await release.apply()).state, "released");
    assert.deepEqual(await routeSealed(who.oldEmail, true), { kind: "cb_new" });
    // One released member's row is left out, not every row at the address.
    await inIndex(who.oldEmail, "9244");
    assert.deepEqual(await routeSealed(who.oldEmail), { kind: "cb_link", railsUserId: "9244" });
  });
});

void test("sealed: a spare account is parked, its address released, and the member moves onto it", async () => {
  const fake = fakeStripe();
  const who = await member({ railsUserId: "9251" });
  const spare = await member({ railsUserId: "9252" });
  const ghost = await member({ railsUserId: "9253" });
  const taking = from(who.oldEmail, spare.oldEmail);
  await sealed(async () => {
    await inIndex(who.oldEmail, "9251");
    await inIndex(spare.oldEmail, "9252");
    const request = { request: await requestFile(who, taking) };
    const taken = (await change(fake, who, request)).dry;
    assert.deepEqual(taken.refusals, ["NEW_ADDRESS_TAKEN", "RAILS_IDENTITY_CONFLICT"]);
    assert.deepEqual([taken["otherRailsAccounts"], taken["otherRailsAccountsHere"]], [1, 1]);
    await moves(fake, spare, from(spare.oldEmail, "parked-9252@example.com"));
    await (await releasing(fake, spare.oldEmail)).apply();
    await moves(fake, who, taking);
    assert.deepEqual(await routeSealed(spare.oldEmail), EXISTING_ROUTE);
    // Without an account here there is nothing to park: a person has to look.
    await inIndex(ghost.newEmail, "9254");
    const { dry } = await change(fake, ghost);
    assert.deepEqual(dry.refusals, ["RAILS_IDENTITY_CONFLICT"]);
    assert.deepEqual([dry["otherRailsAccounts"], dry["otherRailsAccountsHere"]], [1, 0]);
    assert.deepEqual(await account(ghost), untouched(ghost));
  });
});

void test("sealed: whoever isn't clearly this member still refuses, and so does a mistyped old address", async () => {
  const fake = fakeStripe();
  type Case = [RefusalCode, string | null, (who: Member) => Promise<unknown>];
  const cases: Case[] = [
    ["RAILS_IDENTITY_CONFLICT", "9261", (who) => inIndex(who.oldEmail, "9291")],
    ["RAILS_IDENTITY_CONFLICT", "9262", (who) => inIndex(who.newEmail, "9292")],
    [
      "RAILS_IDENTITY_CONFLICT",
      "9263",
      async (who) => {
        await inIndex(who.oldEmail, "9263");
        await inIndex(who.oldEmail, "9293");
      },
    ],
    // No link here: the old account could be theirs or anybody's.
    ["RAILS_IDENTITY_CONFLICT", null, (who) => inIndex(who.oldEmail, "9294")],
    ["RAILS_IDENTITY_CONFLICT", null, (who) => inIndex(who.newEmail, "9295")],
  ];
  await sealed(async () => {
    await mapInOrder(cases, async ([code, railsUserId, arrange]) => {
      const who = await member(railsUserId ? { railsUserId } : {});
      await arrange(who);
      const run = await change(fake, who);
      assert.deepEqual(run.dry.refusals, [code]);
      assert.deepEqual(await account(who), untouched(who));
    });
    // A member who never had a Rails account isn't affected.
    const fresh = await member();
    await moves(fake, fresh, from(fresh.oldEmail, fresh.newEmail));
  });
  const who = await member({ railsUserId: "9264" });
  const typo = `mistyped-${who.userId}@example.invalid`;
  const request = { request: await requestFile(who, from(typo, who.oldEmail)) };
  // Unsealed, the import may have moved the account: the rest can still follow.
  await inIndex(who.oldEmail, "9264");
  const today = (await change(fake, who, request)).dry;
  assert.deepEqual([today.refusals, today["accountAlreadyMoved"]], [[], true]);
  await sealed(async () => {
    assert.deepEqual((await change(fake, who, request)).dry.refusals, ["ACCOUNT_EMAIL_MISMATCH"]);
  });
  assert.deepEqual(await statesAt(typo), []);
});

void test("a plan from before the seal starts nothing after it, and the other way round", async () => {
  const fake = fakeStripe();
  const who = await member();
  const gone = (await left(fake)).who;
  const before = await change(fake, who);
  const releaseBefore = await releasing(fake, gone.oldEmail);
  assert.equal("sealed" in (await planOf(before.plan)), false);
  assert.equal("sealed" in (await planOf(releaseBefore.plan)), false);
  await sealed(async () => {
    await refuses(before.apply(), "PLAN_MISMATCH");
    await refuses(releaseBefore.apply(), "PLAN_MISMATCH");
    const later = await change(fake, who);
    const releaseLater = await releasing(fake, gone.oldEmail);
    Reflect.deleteProperty(process.env, LEGACY_INDEX_SEAL_ENV);
    await db.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = ?", [Date.now() - 500]);
    await refuses(later.apply(), "PLAN_MISMATCH");
    await refuses(releaseLater.apply(), "PLAN_MISMATCH");
  });
  assert.deepEqual(await account(who), untouched(who));
  assert.deepEqual(await statesAt(gone.oldEmail), ["done"]);
  assert.equal((await before.apply()).state, "done");
  assert.equal((await releaseBefore.apply()).state, "released");
});

void test("a change or an undo that stopped at Stripe before the seal finishes after it", async () => {
  const fake = fakeStripe();
  const [who, back] = [await member(), await member()];
  const customers = [await pays(fake, who), await pays(fake, back)];
  const stopped = await change(fake, who);
  const finished = await change(fake, back);
  await finished.apply();
  const undo = await change(fake, back, { undo: finished.receipt });
  fake.state.failure = "before";
  await refuses(stopped.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  await refuses(undo.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.failure = null;
  await sealed(async () => {
    assert.equal((await stopped.apply())["resumed"], true);
    assert.equal((await undo.apply())["resumed"], true);
    assert.deepEqual(
      customers.map((id) => fake.customers.get(id)?.email),
      [who.newEmail, back.oldEmail],
    );
    // Asked again, both still say that they are done.
    assert.equal((await stopped.apply())["alreadyDone"], true);
    assert.equal((await undo.apply())["alreadyDone"], true);
    // A receipt from before the seal still undoes its change.
    const later = await change(fake, who, { undo: stopped.receipt });
    assert.deepEqual(later.dry.refusals, []);
    assert.equal((await later.apply()).state, "undone");
  });
  assert.deepEqual(await account(who), {
    ...untouched(who),
    verified: false,
    state: "undone",
    sessions: 0,
  });
});

void test("a setting that names no completed load gives nobody the sealed answers", async () => {
  const fake = fakeStripe();
  const who = await member({ railsUserId: "9271" });
  await sealed(async () => {
    await inIndex(who.oldEmail, "9271");
    const old = (await change(fake, who)).dry;
    assert.deepEqual([old.refusals, old["sealed"]], [["RAILS_INDEX_UNAVAILABLE"], false]);
    await db.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = ?", [Date.now() - 500]);
    const fresh = (await change(fake, who)).dry;
    assert.deepEqual([fresh.refusals, fresh["sealed"]], [["CHANGE_RAILS_FIRST"], false]);
  }, "lii-20261224T000000Z-ffffffff");
});
