// Opt-in physical MySQL 8 proof for the native signup intent store (CB signup
// slice 2). Creates and drops its own loopback *_test schema from the reviewed
// DDL (the live-schema fixture plus migration 0002), then writes only through
// the membership writer, so every statement is checked against its allowlist.
// SIGNUP_MYSQL_TEST_URL=mysql://root@127.0.0.1:3306/ pnpm signup:mysql-test
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { quoteTeam } from "@egghead/core/team-offer";
import type { SignupStartPlan } from "../apps/web/src/signup/native-signup-start";
import type {
  PaymentOrder,
  PaymentAttempt,
  PaymentObservation,
} from "../apps/web/src/subscriptions/team-attempt";
import { readFile } from "node:fs/promises";
import { after, test } from "node:test";
import mysql from "mysql2/promise";
import { z } from "zod";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";

const raw = process.env["SIGNUP_MYSQL_TEST_URL"];
if (!raw) throw new Error("SIGNUP_MYSQL_TEST_URL must name a disposable loopback MySQL server");
const server = new URL(raw);
if (server.protocol !== "mysql:" || !["127.0.0.1", "localhost"].includes(server.hostname))
  throw new Error("Physical sign-up suite refuses nonlocal MySQL");
const schema = `native_signup_${process.pid}_${Date.now()}_test`;
const schemaUrl = new URL(server.href);
schemaUrl.pathname = `/${schema}`;

const admin = await mysql.createConnection({ uri: server.href, timezone: "Z" });
await admin.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
const db = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
await db.query("SET time_zone = '+00:00'");
await mapInOrder(
  fixtureStatements(
    await readFile(
      new URL("../apps/builder-egghead/test/fixtures/live-schema.sql", import.meta.url),
      "utf8",
    ),
  ),
  (statement) => db.query(statement),
);
/** A reviewed migration file, comments stripped, one statement at a time. */
async function migration(name: string) {
  return (
    await readFile(new URL(`../apps/web/src/signup/migrations/${name}`, import.meta.url), "utf8")
  )
    .replace(/^--.*$/gm, "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
}
await mapInOrder(
  [
    ...(await migration("0001-legacy-identity-index.sql")),
    ...(await migration("0002-native-signup-intent.sql")),
    ...(await migration("0003-payment-resolution.sql")),
  ],
  (statement) => db.query(statement),
);
// The live-schema fixture is older than these columns.
await mapInOrder(
  fixtureStatements(
    (await readFile(new URL("./sql/returned-payer-lift.sql", import.meta.url), "utf8")).replace(
      /^--.*$/gm,
      "",
    ),
  ),
  (statement) => db.query(statement),
);

process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = schemaUrl.href;
process.env["STRIPE_SECRET_TOKEN"] = "sk_test_synthetic";
const { getMembershipDatabase } = await import("../apps/web/src/subscriptions/database");
const { getEggheadMysqlPool } = await import("../apps/web/src/db/local-docker");
// One teardown, in dependency order: pools, then the disposable schema.
after(async () => {
  await getEggheadMysqlPool().end();
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
  await admin.end();
});
const store = await import("../apps/web/src/signup/native-signup-intent-store");
const { getMembershipSqlClient } = await import("../apps/web/src/subscriptions/database");
const { hasHeldPayment, intentStoreReady, runtimeSignupStartDeps, signupIdentityHmac } =
  await import("../apps/web/src/signup/native-signup-runtime");
const { mysqlSignupRouteReaders, resolvePaidSignupRoute, resolveSignupRoute } =
  await import("../apps/web/src/signup/signup-route");
const { sweepSendMarkers } = await import("../apps/web/src/signup/send-marker-sweep");
const {
  sendWindowIdentifier,
  SEND_WINDOW_PURPOSES,
  signupCheckoutIdentifier,
  NATIVE_SIGNUP_RETENTION_GRACE_MS,
  NATIVE_SIGNUP_PARKED_RETENTION_MS,
} = await import("../apps/web/src/signup/native-signup-identifiers");

const writer = getMembershipDatabase();
const NOW = new Date("2026-12-15T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const hmac = (n: number) => n.toString(16).padStart(64, "0");

const intentRow = z.object({
  identityHmac: z.string(),
  intentId: z.string(),
  email: z.string().nullable(),
  state: z.string(),
  expiresAt: z.string(),
});
async function intent(identityHmac: string) {
  const [rows] = await db.query(
    "SELECT identityHmac, intentId, email, state, CAST(expiresAt AS CHAR) AS expiresAt FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
    [identityHmac],
  );
  return z.array(intentRow).parse(rows)[0] ?? null;
}
async function tokens(identityHmac: string) {
  const [rows] = await db.query(
    "SELECT token FROM egghead_VerificationToken WHERE identifier = ? ORDER BY token",
    [signupCheckoutIdentifier(identityHmac)],
  );
  return z
    .array(z.object({ token: z.string() }))
    .parse(rows)
    .map((row) => row.token);
}
const issue = (
  identityHmac: string,
  at = NOW,
  email = `buyer-${identityHmac.slice(-4)}@example.invalid`,
) => store.issueSignupCheckoutLink(writer, { identityHmac, emailNormalized: email, now: at });
const issued = (result: Awaited<ReturnType<typeof issue>>) => {
  assert.equal(result.kind, "issued");
  return result.kind === "issued" ? result.linkToken : "";
};

void test("issue: one intent and one hashed checkout token; the link holds neither email nor HMAC", async () => {
  const id = hmac(1);
  const link = issued(await issue(id));
  const row = await intent(id);
  assert.equal(row?.state, "started");
  assert.equal(row?.email, "buyer-0001@example.invalid");
  assert.equal(row?.expiresAt, "2026-12-16 12:00:00.000");
  assert.ok(link.startsWith(`${row?.intentId}.`));
  for (const secret of [id, "buyer-0001", "example.invalid"])
    assert.equal(link.includes(secret), false);
  const parsed = store.parseSignupLinkToken(link);
  assert.deepEqual(await tokens(id), [parsed?.secretHash]);
  assert.notEqual(parsed?.secretHash, link.split(".")[1]);
});

/** Postmark holds nobody here. */
const unasked = async () => assert.fail("No hold to lift");

void test("reissue: same intent id, the earlier link's token is replaced, the expiry moves", async () => {
  const id = hmac(2);
  const first = issued(await issue(id));
  const later = new Date(NOW.getTime() + 60_000);
  const second = issued(await issue(id, later));
  assert.equal(first.split(".")[0], second.split(".")[0]);
  assert.deepEqual(await tokens(id), [store.parseSignupLinkToken(second)?.secretHash]);
  assert.equal((await intent(id))?.expiresAt, "2026-12-16 12:01:00.000");
});

void test("a parked intent issues nothing and keeps its row", async () => {
  const id = hmac(3);
  issued(await issue(id));
  await db.query("UPDATE egghead_NativeSignupIntent SET state = 'parked' WHERE identityHmac = ?", [
    id,
  ]);
  assert.deepEqual(await issue(id), { kind: "parked" });
  assert.equal((await intent(id))?.state, "parked");
});

void test("the marker sweep deletes only email-limit markers that expired a day ago, however many there are", async (t) => {
  const past = new Date(NOW.getTime() - DAY - 60_000);
  const later = new Date(NOW.getTime() + 60_000);
  const insert = (rows: readonly (readonly [string, string, Date])[]) =>
    db.query("INSERT INTO egghead_VerificationToken (identifier, token, expires) VALUES ?", [rows]);
  const all = async () => {
    const [rows] = await db.query(
      "SELECT CONCAT(identifier, ' ', token) AS mark FROM egghead_VerificationToken WHERE identifier NOT LIKE 'signup-checkout:%'",
    );
    return z
      .array(z.object({ mark: z.string() }))
      .parse(rows)
      .map((row) => row.mark)
      .toSorted((a, b) => (a < b ? -1 : 1));
  };
  const before = await all();
  const kept: [string, string, Date][] = [
    ...SEND_WINDOW_PURPOSES.map((purpose): [string, string, Date] => [
      sendWindowIdentifier(purpose, hmac(901)),
      "sent-1",
      later,
    ]),
    // One address with an expired marker and a live one keeps the live one.
    [sendWindowIdentifier("signin-link-send", hmac(902)), "sent-2", later],
    // Expired for less than a day: another clock may still call it live.
    [
      sendWindowIdentifier("payment-note-send", hmac(907)),
      "sent-1",
      new Date(NOW.getTime() - DAY + 60_000),
    ],
    // Only looks like a marker. The writer wouldn't delete it.
    ["signin-link-send:odd", "sent-1", past],
    [sendWindowIdentifier("signin-link-send", hmac(908)).toUpperCase(), "sent-1", past],
    // Nothing that isn't an email limit, expired or not.
    [`signup-link:${hmac(903)}`, "user-1", past],
    ["someone@example.invalid", "hashed", past],
    [`login-only-user:${hmac(904)}`, "user-1", past],
  ];
  await insert([
    ...kept,
    ...SEND_WINDOW_PURPOSES.map(
      (purpose) => [sendWindowIdentifier(purpose, hmac(905)), "sent-1", past] as const,
    ),
    [sendWindowIdentifier("signin-link-send", hmac(902)), "sent-1", past],
    // More than two batches of one kind.
    ...Array.from(
      { length: 250 },
      (_, index) =>
        [sendWindowIdentifier("checkout-link-send", hmac(1000 + index)), "sent-1", past] as const,
    ),
  ]);
  const checkout = hmac(906);
  const odd = Array.from({ length: 100 }, (_, index) => `team-invite-send:odd-${index}`);
  t.after(async () => {
    await db.query("DELETE FROM egghead_VerificationToken WHERE identifier IN (?)", [
      [...kept.map(([identifier]) => identifier), ...odd, signupCheckoutIdentifier(checkout)],
    ]);
    await db.query("DELETE FROM egghead_NativeSignupIntent WHERE identityHmac = ?", [checkout]);
  });
  issued(await issue(checkout, new Date(NOW.getTime() - 3 * DAY)));
  // A capped run says so, and the next one takes the rest.
  const batches = SEND_WINDOW_PURPOSES.length;
  assert.deepEqual(await sweepSendMarkers(writer, NOW, 1), { batches, complete: false });
  const result = await sweepSendMarkers(writer, NOW);
  assert.equal(result.complete, true);
  const marks = kept.map(([identifier, token]) => `${identifier} ${token}`);
  assert.deepEqual(
    await all(),
    [...before, ...marks].toSorted((a, b) => (a < b ? -1 : 1)),
  );
  // An expired checkout link is the retention's, with its intent.
  assert.equal((await tokens(checkout)).length, 1);
  // Nothing left: one look at each kind.
  assert.deepEqual(await sweepSendMarkers(writer, NOW), { batches, complete: true });
  // A whole batch of rows it can't delete ends that kind, says so, and the others go on.
  await insert([
    ...odd.map((identifier) => [identifier, "sent", past] as const),
    [sendWindowIdentifier("signup-form-send", hmac(905)), "sent-1", past],
  ]);
  assert.deepEqual(await sweepSendMarkers(writer, NOW), { batches, complete: false });
  assert.deepEqual(
    (await all()).filter((mark) => !mark.startsWith("team-invite-send:odd-")),
    [...before, ...marks].toSorted((a, b) => (a < b ? -1 : 1)),
  );
});

const sweep = (at: Date, afterCandidates?: () => Promise<void>) =>
  store.sweepNativeSignupIntents(writer, at, afterCandidates);

void test("retention: the email goes at expiry; the row and its token go after the 7-day grace", async () => {
  const id = hmac(4);
  issued(await issue(id));
  // A start never sweeps (Sol r1 data-1): retention runs on its own schedule.
  await issue(hmac(5), new Date(NOW.getTime() + DAY + NATIVE_SIGNUP_RETENTION_GRACE_MS + 1));
  assert.notEqual((await intent(id))?.email, null);
  // Expired, but inside the grace: the email is nulled, the row and token stay.
  await sweep(new Date(NOW.getTime() + DAY + 1));
  assert.equal((await intent(id))?.email, null);
  assert.equal((await tokens(id)).length, 1);
  // Past expiry plus the grace: the row and its token are deleted.
  await sweep(new Date(NOW.getTime() + DAY + NATIVE_SIGNUP_RETENTION_GRACE_MS + 1));
  assert.equal(await intent(id), null);
  assert.deepEqual(await tokens(id), []);
  // Sol r3 data d1: a fulfilled intent (email already null) stays through
  // Stripe's redelivery window and goes at expiry plus the grace, with its token.
  const kept = hmac(6);
  issued(await issue(kept));
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET state = 'fulfilled', email = NULL, userId = 'u-kept' WHERE identityHmac = ?",
    [kept],
  );
  await sweep(new Date(NOW.getTime() + DAY + NATIVE_SIGNUP_RETENTION_GRACE_MS - 1000));
  assert.equal((await intent(kept))?.state, "fulfilled");
  assert.equal((await tokens(kept)).length, 1);
  await sweep(new Date(NOW.getTime() + DAY + NATIVE_SIGNUP_RETENTION_GRACE_MS + 1000));
  assert.equal(await intent(kept), null);
  assert.deepEqual(await tokens(kept), []);
});

void test("r3 d2: restarting a fulfilled intent is a new intent: no old account, attempt, order or session", async () => {
  const id = hmac(118);
  const read = async (sql: string) =>
    z.array(z.record(z.string(), z.unknown())).parse((await db.query(sql, [id]))[0])[0];
  issued(await issue(id));
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET state = 'fulfilled', email = NULL, userId = 'former-account', attempt = 3, attemptStartedAt = ?, attemptOrder = ?, sessionId = 'cs_test_paid', sessionExpiresAt = ? WHERE identityHmac = ?",
    [
      NOW,
      JSON.stringify({
        priceId: "egghead-pro-monthly",
        stripePriceId: "price_monthly",
        country: "US",
      }),
      NOW,
      id,
    ],
  );
  const before = await read(
    "SELECT intentId FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
  );
  // The former account changed its email; a new guest starts at the old address.
  const later = new Date(NOW.getTime() + 2 * DAY);
  issued(await issue(id, later));
  const restarted = await read(
    "SELECT intentId, state, userId, attempt, attemptStartedAt, attemptOrder, sessionId, sessionExpiresAt, email FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
  );
  assert.notEqual(restarted?.["intentId"], before?.["intentId"]);
  assert.deepEqual(
    { ...restarted, intentId: "new" },
    {
      intentId: "new",
      state: "started",
      userId: null,
      attempt: 0,
      attemptStartedAt: null,
      attemptOrder: null,
      sessionId: null,
      sessionExpiresAt: null,
      email: `buyer-${id.slice(-4)}@example.invalid`,
    },
  );
  assert.equal((await tokens(id)).length, 1);
});

void test("retention (Sol r1 data-2): a parked intent keeps its email 30 days from parking, then goes", async () => {
  const id = hmac(7);
  issued(await issue(id));
  // What recordPark writes: parked, expiring 30 days after the park.
  const parkedAt = new Date(NOW.getTime() + 2 * DAY);
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET state = 'parked', expiresAt = ? WHERE identityHmac = ?",
    [new Date(parkedAt.getTime() + NATIVE_SIGNUP_PARKED_RETENTION_MS), id],
  );
  await sweep(new Date(parkedAt.getTime() + NATIVE_SIGNUP_PARKED_RETENTION_MS - 1000));
  assert.notEqual((await intent(id))?.email, null);
  await sweep(new Date(parkedAt.getTime() + NATIVE_SIGNUP_PARKED_RETENTION_MS + 1000));
  assert.equal((await intent(id))?.state, "parked");
  assert.equal((await intent(id))?.email, null);
  await sweep(
    new Date(
      parkedAt.getTime() +
        NATIVE_SIGNUP_PARKED_RETENTION_MS +
        NATIVE_SIGNUP_RETENTION_GRACE_MS +
        1000,
    ),
  );
  assert.equal(await intent(id), null);
  assert.deepEqual(await tokens(id), []);
});

void test("retention (Sol r1 data-1): one run clears a backlog larger than a batch", async () => {
  const base = 5000;
  const ids = Array.from({ length: 250 }, (_, i) => hmac(base + i));
  await mapInOrder(ids, async (id) => issued(await issue(id)));
  const result = await sweep(new Date(NOW.getTime() + DAY + NATIVE_SIGNUP_RETENTION_GRACE_MS + 1));
  assert.equal(result.complete, true);
  assert.ok(result.batches >= 3);
  const [rows] = await db.query(
    "SELECT COUNT(*) AS n FROM egghead_NativeSignupIntent WHERE identityHmac IN (?)",
    [ids],
  );
  assert.equal(z.array(z.object({ n: z.number() })).parse(rows)[0]?.n, 0);
});

void test("retention (Sol r2 d1): a start that refreshes an intent while the sweep runs keeps it and its fresh token", async () => {
  const id = hmac(5300);
  const unmailed = hmac(5301);
  issued(await issue(id));
  issued(await issue(unmailed));
  const late = new Date(NOW.getTime() + DAY + NATIVE_SIGNUP_RETENTION_GRACE_MS + 1);
  let fresh = "";
  // Both are candidates (expired past the grace, or expired with an email)
  // when the sweep reads; then a start refreshes them before the lock.
  await sweep(late, async () => {
    fresh = issued(await issue(id, late));
    issued(await issue(unmailed, late));
  });
  const kept = await intent(id);
  assert.notEqual(kept, null);
  assert.equal(kept?.email, "buyer-14b4@example.invalid");
  assert.equal(kept?.expiresAt, "2026-12-24 12:00:00.001");
  assert.equal((await tokens(id)).length, 1);
  assert.notEqual((await intent(unmailed))?.email, null);
  assert.notEqual(fresh, "");
});

void test("suppression: an open intent and its token go at the next retention run, whatever the expiry", async () => {
  const erased = hmac(8);
  issued(await issue(erased));
  const lifted = hmac(9);
  issued(await issue(lifted));
  await db.query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, createdAt) VALUES (?, 'fixture', '2026-12-15 12:00:00'), (?, 'fixture', '2026-12-15 12:00:00')",
    [erased, lifted],
  );
  await db.query(
    "UPDATE egghead_ErasureSuppression SET liftedAt = '2026-12-15 12:00:01' WHERE hmac = ?",
    [lifted],
  );
  // Not yet: nothing has run retention since the suppression row landed.
  assert.notEqual(await intent(erased), null);
  await sweep(new Date(NOW.getTime() + 1000));
  assert.equal(await intent(erased), null);
  assert.deepEqual(await tokens(erased), []);
  // A lifted suppression row is not an erasure.
  assert.notEqual(await intent(lifted), null);
  assert.equal((await tokens(lifted)).length, 1);
});

void test("concurrent starts for one identity serialise on the intent row: one intent, one token", async () => {
  const id = hmac(11);
  const links = await Promise.all(Array.from({ length: 6 }, () => issue(id)));
  const values = links.map(issued);
  assert.equal(new Set(values.map((value) => value.split(".")[0])).size, 1);
  const live = await tokens(id);
  assert.equal(live.length, 1);
  assert.equal(
    values.filter((value) => store.parseSignupLinkToken(value)?.secretHash === live[0]).length,
    1,
  );
});

// PR 180 CI: 3 immediate attempts let 6 contenders fail (store_failed) on a slow
// runner when a restarted loser deadlocked again. Retries now back off with
// jitter; 20 contenders show the headroom the 6 above rely on.
void test("twenty concurrent starts for one identity still give one intent and one token", async () => {
  const id = hmac(7001);
  const links = await Promise.all(Array.from({ length: 20 }, () => issue(id)));
  const values = links.map(issued);
  assert.equal(new Set(values.map((value) => value.split(".")[0])).size, 1);
  const live = await tokens(id);
  assert.equal(live.length, 1);
});

// A writer whose first `failures` transactions throw a driver-shaped error, then
// behave. Same type as the writer, so the store sees the real database after.
function flakyWriter(failures: number, error: () => unknown) {
  let left = failures;
  return new Proxy(writer, {
    get(target, property, receiver) {
      if (property !== "transaction") return Reflect.get(target, property, receiver);
      return (...args: Parameters<typeof target.transaction>) => {
        if (left > 0) {
          left -= 1;
          return Promise.reject(error());
        }
        return target.transaction(...args);
      };
    },
  });
}
const driverError = (errno: number) => Object.assign(new Error("driver"), { errno });
const retryInput = (id: string) => ({
  identityHmac: id,
  emailNormalized: `buyer-${id.slice(-4)}@example.invalid`,
  now: NOW,
});
function recordingSleep() {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
}

void test("retry: deadlock and duplicate key retry with backoff, then issue", async () => {
  await mapInOrder(
    [
      { errno: 1213, id: hmac(7010) },
      { errno: 1062, id: hmac(7011) },
    ],
    async ({ errno, id }) => {
      const { waits, sleep } = recordingSleep();
      const result = await store.issueSignupCheckoutLink(
        flakyWriter(store.ISSUE_ATTEMPTS - 1, () => driverError(errno)),
        retryInput(id),
        { sleep, random: () => 0.999 },
      );
      assert.equal(result.kind, "issued");
      assert.equal(waits.length, store.ISSUE_ATTEMPTS - 1);
      assert.deepEqual(
        waits,
        waits.map((_, i) => store.issueRetryDelayMs(i + 1, () => 0.999)),
      );
      assert.equal((await tokens(id)).length, 1);
    },
  );
});

void test("retry: exhausting every attempt fails value-free with the errno, after the last wait", async () => {
  const id = hmac(7020);
  const { waits, sleep } = recordingSleep();
  await assert.rejects(
    store.issueSignupCheckoutLink(
      flakyWriter(store.ISSUE_ATTEMPTS, () => driverError(1213)),
      retryInput(id),
      { sleep },
    ),
    (error: unknown) =>
      error instanceof store.NativeSignupStoreError &&
      error.code === "store_failed" &&
      error.errno === 1213 &&
      error.message === "Native signup store: store_failed",
  );
  assert.equal(waits.length, store.ISSUE_ATTEMPTS - 1);
  assert.equal(await intent(id), null);
});

void test("retry: a lock wait timeout, another driver error or an errno-less error fails at once, no wait", async () => {
  await mapInOrder(
    [
      { error: () => driverError(1146), errno: 1146, id: hmac(7030) },
      // Sol B1: a lock wait timeout already waited innodb_lock_wait_timeout; never again.
      { error: () => driverError(1205), errno: 1205, id: hmac(7032) },
      { error: () => new Error("no errno"), errno: undefined, id: hmac(7031) },
    ],
    async (row) => {
      const id = row.id;
      const { waits, sleep } = recordingSleep();
      await assert.rejects(
        store.issueSignupCheckoutLink(flakyWriter(1, row.error), retryInput(id), { sleep }),
        (error: unknown) =>
          error instanceof store.NativeSignupStoreError &&
          error.code === "store_failed" &&
          error.errno === row.errno,
      );
      assert.deepEqual(waits, []);
    },
  );
});

void test("retry: backoff is full jitter on 5 ms doubling, capped at 100 ms, at most 348 ms in all", () => {
  assert.deepEqual(
    Array.from({ length: store.ISSUE_ATTEMPTS - 1 }, (_, i) =>
      store.issueRetryDelayMs(i + 1, () => 0),
    ),
    Array.from({ length: store.ISSUE_ATTEMPTS - 1 }, () => 0),
  );
  const top = Array.from({ length: store.ISSUE_ATTEMPTS - 1 }, (_, i) =>
    store.issueRetryDelayMs(i + 1, () => 0.999999),
  );
  assert.deepEqual(top, [4, 9, 19, 39, 79, 99, 99]);
  assert.equal(
    top.reduce((sum, ms) => sum + ms, 0),
    348,
  );
  assert.deepEqual(
    [...store.RETRYABLE_ERRNOS].toSorted((a, b) => a - b),
    [1062, 1213],
  );
});

void test("refusals are value-free and write nothing", async () => {
  await assert.rejects(
    store.issueSignupCheckoutLink(writer, {
      identityHmac: "not-an-hmac",
      emailNormalized: "x@example.invalid",
      now: NOW,
    }),
    (error: unknown) =>
      error instanceof store.NativeSignupStoreError &&
      error.message === "Native signup store: invalid_input",
  );
  for (const value of ["", "x.y", `${"0".repeat(36)}.${"a".repeat(43)}`, 7, null])
    assert.equal(store.parseSignupLinkToken(value), null);
});

void test("readiness: the reviewed probe says ready once 0002 is applied, and not ready without it", async () => {
  assert.equal(await intentStoreReady(getMembershipSqlClient()), true);
  const bare = `${schema}_bare`;
  await admin.query(`CREATE DATABASE \`${bare}\``);
  const bareUrl = new URL(server.href);
  bareUrl.pathname = `/${bare}`;
  const plain = await mysql.createConnection({ uri: bareUrl.href });
  try {
    // Same statement, on a schema without the table: not ready, never an error.
    assert.equal(await intentStoreReady(plain), false);
    // Nobody has paid here yet, so a start still gets its Rails link.
    assert.equal(await hasHeldPayment(plain, hmac(1)), false);
    // Sol r2 (data, unverified): MySQL 1146 through the retention path. The
    // runner skips and never sweeps; with its own defaults it sweeps the writer.
    const { runNativeSignupRetention } =
      await import("../apps/web/src/inngest/native-signup-retention");
    let swept = 0;
    assert.deepEqual(
      await runNativeSignupRetention({
        writesAllowed: () => true,
        ready: () => intentStoreReady(plain),
        sweep: async () => {
          swept += 1;
          return { batches: 0, complete: true };
        },
        now: () => NOW,
      }),
      { kind: "skipped", reason: "no-intent-table" },
    );
    assert.equal(swept, 0);
    const configured = await runNativeSignupRetention();
    assert.equal(configured.kind, "swept");
  } finally {
    await plain.end();
    await admin.query(`DROP DATABASE \`${bare}\``);
  }
});

const minutesBefore = (now: number, minutes?: number) =>
  minutes === undefined ? null : new Date(now - minutes * 60_000);

void test("who the pricing page's form and an invitation's button may email when an address was suppressed", async () => {
  const previous = { ...process.env };
  const realFetch = globalThis.fetch;
  const sent: { to: string; subject: string }[] = [];
  globalThis.fetch = async (input, init) => {
    assert.equal(input, "https://api.postmarkapp.com/email");
    const mail = z
      .object({ To: z.string(), Subject: z.string() })
      .parse(JSON.parse(z.string().parse(init?.body)));
    sent.push({ to: mail.To, subject: mail.Subject });
    return Response.json({ MessageID: "synthetic" });
  };
  Object.assign(process.env, {
    EGGHEAD_NATIVE_SIGNUP_ENABLED: "1",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-suppression-key-not-a-real-secret",
    EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "a1".repeat(32),
    SEND_EMAILS: "true",
    POSTMARK_API_KEY: "synthetic",
  });
  try {
    const { legacyIdentityKey, legacyIdentityKeyFingerprint } =
      await import("../apps/web/src/signup/legacy-identity-hmac");
    const { planSignupStartEmail } = await import("../apps/web/src/signup/native-signup-start");
    const { deliverSignupStartEmail } = await import("../apps/web/src/signup/native-signup-defer");
    const { sendEmail, sendAccountEmail } =
      await import("../apps/web/src/coursebuilder/email-delivery");
    const { existingUserId, issueSignInLink } = await import("../apps/web/src/signup/signin-link");
    const { planTeamInviteSignIn, sendTeamInviteSignInEmail } =
      await import("../apps/web/src/subscriptions/team-invite-signin");
    const readers = mysqlSignupRouteReaders(getMembershipSqlClient());
    await db.query(
      "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, completedAt, keyFingerprint) VALUES ('lii-20261215T110000Z-00000000', ?, 1, ?, UTC_TIMESTAMP(3), ?, ?)",
      [
        "0".repeat(64),
        Date.now() - 1000,
        Date.now() - 500,
        await legacyIdentityKeyFingerprint(await legacyIdentityKey(process.env)),
      ],
    );
    /** One start, as the form's deferred work does it: the plan, then its delivery. With
     * `paid`, there is a payment from this address that Support still has to finish. */
    const start = async (email: string, paid = false) => {
      const identityHmac = await signupIdentityHmac(email);
      if (paid) {
        await issue(identityHmac, new Date(), email);
        await db.query(
          "UPDATE egghead_NativeSignupIntent SET state = 'parked' WHERE identityHmac = ?",
          [identityHmac],
        );
      }
      const made: string[] = [];
      sent.length = 0;
      const live = runtimeSignupStartDeps();
      const plan = await planSignupStartEmail(
        { emailNormalized: email, plan: "monthly", origin: "https://egghead.example" },
        {
          ...live,
          // As on egghead.io itself.
          classicSells: () => false,
          // The limits have their own suite.
          reserveSend: async () => true,
          allowEmail: async () => true,
          firstRequest: async () => true,
          emailSent: async () => {},
          giveBackEmail: async () => {},
          issueCheckoutLink: (input) => {
            made.push("checkout");
            return live.issueCheckoutLink(input);
          },
          // Sign-in's own connection opens only behind its login. This one stands in for it.
          existingUserId: (emailNormalized) => existingUserId(db, emailNormalized),
          issueSignInLink: (input) => {
            made.push("sign-in");
            return issueSignInLink(db, input);
          },
          signInOrigin: async () => "https://egghead.example",
        },
      );
      const delivery = plan ? (await deliverSignupStartEmail(plan, email, unasked)).status : null;
      if (paid)
        await db.query("DELETE FROM egghead_NativeSignupIntent WHERE identityHmac = ?", [
          identityHmac,
        ]);
      return { made, delivery, subjects: sent.map((mail) => mail.subject) };
    };
    /** "Email me a link" on a team invitation to this address: what goes out. */
    const invited = async (email: string, reason?: "index_unavailable" | "former_address") => {
      sent.length = 0;
      const plan = await planTeamInviteSignIn(
        {
          inviteToken: "synthetic-invite",
          invite: { subscriptionId: "synthetic-team", email, key: null },
          origin: "https://egghead.example",
        },
        {
          team: async () => ({ inviteState: "open", inviteKey: null }),
          // A later answer of the route, once the block list has let the address through.
          route: async (emailNormalized) => {
            const route = await resolvePaidSignupRoute(
              { emailNormalized, now: Date.now() },
              readers,
            );
            const open = route.kind !== "rails" || route.reason !== "suppressed";
            return open && reason ? { kind: "rails", reason } : route;
          },
          existingUserId: (emailNormalized) => existingUserId(db, emailNormalized),
          holdsSeat: async () => false,
          issueSignInLink: (input) => issueSignInLink(db, input),
          issueInviteLink: async () => "synthetic-secret",
          reserveSend: async () => true,
          liftHold: unasked,
          now: () => new Date(),
        },
      );
      if (plan) await sendTeamInviteSignInEmail(plan, email, unasked);
      return [plan?.kind ?? null, sent.length];
    };
    const account = (id: string, email: string) =>
      db.query("INSERT INTO egghead_User (id, email, name) VALUES (?, ?, 'Synthetic')", [
        id,
        email,
      ]);
    /** A block list row. The times are minutes ago. */
    const listed = async (
      email: string,
      row: { source?: string; lifted?: number; erasedAgain?: number } = {},
    ) => {
      // One clock for both, so the same minutes are the same moment.
      const now = Date.now();
      await db.query(
        "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt, reErasedAt) VALUES (?, ?, ?, ?)",
        [
          await signupIdentityHmac(email),
          row.source ?? "fixture",
          minutesBefore(now, row.lifted),
          minutesBefore(now, row.erasedAgain),
        ],
      );
    };
    const nothing = { made: [], delivery: null, subjects: [] };
    const signIn = { made: ["sign-in"], delivery: "sent", subjects: ["Sign in to egghead"] };

    assert.deepEqual(await start("nobody@example.invalid"), {
      made: ["checkout"],
      delivery: "sent",
      subjects: ["Continue to your egghead membership"],
    });
    assert.deepEqual(await invited("nobody@example.invalid"), ["team_invite_join", 1]);
    const open = "lifted-member@example.invalid";
    await account("lifted-member", open);
    await listed(open, { lifted: 5 });
    assert.deepEqual(await start(open), signIn);
    assert.deepEqual(await invited(open), ["team_invite_sign_in", 1]);
    // They can't be seated: they hear of it.
    assert.deepEqual(await invited(open, "former_address"), ["team_invite_help", 1]);
    assert.deepEqual(await invited(open, "index_unavailable"), ["team_invite_unavailable", 1]);
    // We have a payment of theirs: they hear of it, and get no link.
    assert.deepEqual(await start(open, true), {
      made: [],
      delivery: "sent",
      subjects: ["We received your egghead payment"],
    });
    const before = "lifted-before@example.invalid";
    await account("lifted-before", before);
    await listed(before, { lifted: 5, erasedAgain: 9 });
    assert.deepEqual(await start(before), signIn);

    const closed: readonly {
      why: string;
      member: boolean;
      row: Parameters<typeof listed>[1];
    }[] = [
      { why: "blocked-member", member: true, row: {} },
      { why: "blocked", member: false, row: {} },
      { why: "lifted-without-account", member: false, row: { lifted: 5 } },
      { why: "erased-after-lift", member: true, row: { lifted: 5, erasedAgain: 1 } },
      { why: "erased-with-lift", member: true, row: { lifted: 5, erasedAgain: 5 } },
      // What a new erasure leaves: it ends the lift.
      { why: "erased-again-lift-ended", member: true, row: { erasedAgain: 1 } },
      {
        why: "never-contact",
        member: true,
        row: { source: "support_do_not_contact", lifted: 5 },
      },
    ];
    await mapInOrder(closed, async ({ why, member, row }) => {
      const email = `${why}@example.invalid`;
      if (member) await account(why, email);
      await listed(email, row);
      assert.deepEqual(await start(email), nothing, why);
      assert.deepEqual(await start(email, true), nothing, why);
      assert.deepEqual(await invited(email), [null, 0], why);
      assert.deepEqual(await invited(email, "former_address"), [null, 0], why);
      // The sender asks for itself, whatever was planned. Only the plan knows of accounts.
      const mail = { from: "f@example.invalid", to: email, subject: "s", text: "t", html: "h" };
      const { status } = await sendAccountEmail(mail, { apiKey: "synthetic", log: () => {} });
      assert.equal(status, why === "lifted-without-account" ? "sent" : "erased", why);
    });

    // Their account was deleted since, with the block or without it.
    await db.query("DELETE FROM egghead_User WHERE id = 'lifted-before'");
    assert.deepEqual(await start(before), nothing);
    assert.deepEqual(await invited(before), [null, 0]);

    // A lift opens those emails and no other, not even another one of the form's, or the
    // button's link for somebody new.
    sent.length = 0;
    const mail = { from: "f@example.invalid", to: open, subject: "s", text: "t", html: "h" };
    const options = { apiKey: "synthetic", log: () => {} };
    assert.deepEqual(await sendEmail(mail, options), { status: "erased" });
    const url = "https://egghead.example/";
    // Every other kind there is: a new one has to be added here before this compiles.
    const others: {
      [Kind in Exclude<SignupStartPlan["kind"], "sign_in" | "payment_received">]: Extract<
        SignupStartPlan,
        { url: string }
      >;
    } = {
      continue_checkout: { kind: "continue_checkout", url },
      rails_checkout: { kind: "rails_checkout", url },
      team_support: { kind: "team_support", url },
      checkout_help: { kind: "checkout_help", url },
      checkout_unavailable: { kind: "checkout_unavailable", url },
    };
    await mapInOrder(Object.values(others), async (plan) =>
      assert.deepEqual(
        await deliverSignupStartEmail(plan, open, unasked),
        { status: "erased" },
        plan.kind,
      ),
    );
    await sendTeamInviteSignInEmail({ kind: "team_invite_join", url }, open, unasked);
    assert.deepEqual(sent, []);
    // A block that lands after the plan was made still stops it.
    await db.query("UPDATE egghead_ErasureSuppression SET liftedAt = NULL WHERE hmac = ?", [
      await signupIdentityHmac(open),
    ]);
    await mapInOrder(
      [{ kind: "sign_in", url }, { kind: "payment_received" }] as const,
      async (plan) =>
        assert.deepEqual(
          await deliverSignupStartEmail(plan, open, unasked),
          { status: "erased" },
          plan.kind,
        ),
    );
    await sendTeamInviteSignInEmail({ kind: "team_invite_sign_in", url }, open, unasked);
    await sendTeamInviteSignInEmail({ kind: "team_invite_help" }, open, unasked);
    assert.deepEqual(sent, []);
    // Without the key nobody can be looked up, so nothing goes.
    Reflect.deleteProperty(process.env, "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY");
    const refused = await deliverSignupStartEmail(
      { kind: "sign_in", url },
      "nobody@example.invalid",
      unasked,
    ).then(
      ({ status }) => status,
      () => "threw",
    );
    assert.ok(["erased", "threw"].includes(refused), refused);
    assert.deepEqual(sent, []);
  } finally {
    process.env = previous;
    globalThis.fetch = realFetch;
    await db.query("DELETE FROM egghead_ErasureSuppression");
    await db.query("DELETE FROM egghead_LegacyIdentityIndexRun");
    await db.query("DELETE FROM egghead_User");
  }
});

void test("a click on a discounted link that lost its offer counts and emails a new one, in the sign-in mode egghead.io runs", async (t) => {
  const previous = { ...process.env };
  const realFetch = globalThis.fetch;
  const sent: { to: string; subject: string; text: string }[] = [];
  let answer = 200;
  let held = false;
  /** Postmark refuses this many more after a lift. */
  let late = 0;
  globalThis.fetch = async (input, init) => {
    if (
      held &&
      input === "https://api.postmarkapp.com/message-streams/outbound/suppressions/delete"
    ) {
      held = false;
      late = 1;
      return Response.json({ Suppressions: [{ Status: "Deleted" }] });
    }
    assert.equal(input, "https://api.postmarkapp.com/email");
    if (held || late-- > 0) return Response.json({ ErrorCode: 406 }, { status: 422 });
    const mail = z
      .object({ To: z.string(), Subject: z.string(), TextBody: z.string() })
      .parse(JSON.parse(z.string().parse(init?.body)));
    if (answer !== 200) return Response.json({ ErrorCode: 1 }, { status: answer });
    sent.push({ to: mail.To, subject: mail.Subject, text: mail.TextBody });
    return Response.json({ MessageID: "synthetic" });
  };
  const errors = t.mock.method(console, "error", () => {});
  // Sign-in has a database login of its own, with these rights and no others.
  const login = `signin_${process.pid}`;
  await admin.query(`CREATE USER '${login}'@'%' IDENTIFIED BY ''`);
  await mapInOrder(
    [
      "SELECT ON `egghead_User`",
      "SELECT ON `egghead_ErasureSuppression`",
      "SELECT, INSERT, DELETE ON `egghead_VerificationToken`",
    ].map((right) => right.replace("ON ", `ON \`${schema}\`.`)),
    (right) => admin.query(`GRANT ${right} TO '${login}'@'%'`),
  );
  const signIn = new URL(schemaUrl);
  signIn.username = login;
  signIn.password = "";
  Object.assign(process.env, {
    EGGHEAD_LOGIN_ONLY_CANARY: "1",
    AUTH_DATABASE_URL: signIn.href,
    AUTH_SECRET: "synthetic",
    EGGHEAD_NATIVE_SIGNUP_ENABLED: "1",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-suppression-key-not-a-real-secret",
    EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "a1".repeat(32),
    SEND_EMAILS: "true",
    POSTMARK_API_KEY: "synthetic",
    POSTMARK_FROM_EMAIL: "f@example.invalid",
  });
  const { getAuthMysqlPool } = await import("../apps/web/src/db/auth-database");
  const { withLoginOnlyRequestPhase } =
    await import("../apps/web/src/coursebuilder/login-only-deferred-work");
  const { isLoginOnlyCanary } = await import("../apps/web/src/coursebuilder/login-only-canary");
  try {
    assert.equal(isLoginOnlyCanary(), true);
    const { legacyIdentityKey, legacyIdentityKeyFingerprint } =
      await import("../apps/web/src/signup/legacy-identity-hmac");
    const { continueSignupCheckout } =
      await import("../apps/web/src/signup/native-signup-checkout");
    const { runtimeSignupCheckoutDeps } =
      await import("../apps/web/src/signup/native-signup-checkout-runtime");
    await db.query(
      "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, completedAt, keyFingerprint) VALUES ('lii-20261215T113000Z-00000000', ?, 1, ?, UTC_TIMESTAMP(3), ?, ?)",
      [
        "0".repeat(64),
        Date.now() - 1000,
        Date.now() - 500,
        await legacyIdentityKeyFingerprint(await legacyIdentityKey(process.env)),
      ],
    );
    /** A link sent while the buyer's team checkout was open, clicked once that has closed.
     * Every part of the click is the site's own, and only the mail service isn't there. But
     * the team checkout is closed here before the click, so the click doesn't close it. */
    const clickLost = async (email: string) => {
      sent.length = 0;
      errors.mock.resetCalls();
      const identityHmac = await signupIdentityHmac(email);
      issued(await issue(identityHmac, new Date(), email));
      await asTeam(identityHmac, "pay_open");
      const link = issued(
        await store.issueSignupCheckoutLink(writer, {
          identityHmac,
          emailNormalized: email,
          now: new Date(),
          quote: SIGNUP_QUOTE,
        }),
      );
      await asTeam(identityHmac, "pay_expired");
      const live = runtimeSignupCheckoutDeps("https://egghead.example");
      let failure: unknown;
      const outcome = await continueSignupCheckout(
        {
          linkToken: link,
          offer: async () => SIGNUP_QUOTE,
          selection: {
            priceId: "egghead-pro-monthly",
            quotedCents: "2000",
            plan: "monthly",
            origin: "https://egghead.example",
            country: "US",
          },
        },
        {
          ...live,
          reissue: (input) =>
            live.reissue(input).catch((error: unknown) => {
              failure = error;
              throw error;
            }),
        },
      );
      const [counted] = await db.query<mysql.RowDataPacket[]>(
        "SELECT token FROM egghead_VerificationToken WHERE identifier = ?",
        [sendWindowIdentifier("checkout-link-send", identityHmac)],
      );
      return {
        outcome,
        failure,
        counted: counted.length,
        alarms: errors.mock.calls.map((call) => call.arguments),
      };
    };
    // Outside its phase it fails like any other failure: the caller waits for a promise.
    const finished = await withLoginOnlyRequestPhase(async () => AsyncLocalStorage.snapshot());
    await assert.rejects(
      finished(() =>
        runtimeSignupCheckoutDeps("https://egghead.example").reissue({
          emailNormalized: "nobody@example.invalid",
          plan: "monthly",
          quote: SIGNUP_QUOTE,
        }),
      ),
    );
    assert.equal(sent.length, 0);

    const buyer = "lost-offer@example.invalid";
    const first = await clickLost(buyer);
    assert.ifError(first.failure);
    assert.deepEqual(first, {
      outcome: { kind: "check_email" },
      failure: undefined,
      counted: 1,
      alarms: [],
    });
    assert.deepEqual(
      sent.map(({ to, subject }) => [to, subject]),
      [[buyer, "Continue to your egghead membership"]],
    );
    // The link in that email works, and has the offer.
    const token = /#t=([^&\s]+)/.exec(sent[0]?.text ?? "")?.[1] ?? "";
    assert.deepEqual(
      await store.reviewSignupQuote(writer, decodeURIComponent(token), new Date()),
      SIGNUP_QUOTE,
    );

    const retry = { kind: "refused", reason: "checkout-retry" };
    const alarm = [["[signup] Native signup new link failed alert=signup-new-link-failed"]];
    // The mail service says no: it isn't counted, and we hear of it.
    answer = 422;
    const refused = await clickLost("lost-refused@example.invalid");
    assert.ok(refused.failure);
    assert.deepEqual([refused.outcome, refused.counted, refused.alarms], [retry, 0, alarm]);
    // No clear answer: it may have gone, so it counts.
    answer = 500;
    const unclear = await clickLost("lost-unclear@example.invalid");
    assert.deepEqual([unclear.outcome, unclear.counted, unclear.alarms], [retry, 1, alarm]);

    // Postmark holds the address back: the hold is lifted once, and the email goes at the
    // second try. The page waits a second for it.
    answer = 200;
    held = true;
    const lifted = await clickLost("lost-held@example.invalid");
    assert.ifError(lifted.failure);
    assert.deepEqual([lifted.outcome, lifted.counted], [{ kind: "check_email" }, 1]);
    assert.deepEqual([held, sent.length], [false, 1]);
    held = true;
    // Right after that lift, so this one waits too, and gives up after a few seconds.
    const again = await clickLost("lost-held@example.invalid");
    assert.deepEqual([again.outcome, again.counted, again.alarms], [retry, 1, alarm]);
    held = false;

    // The third is the last in this quarter of an hour. That is no failure.
    assert.deepEqual((await clickLost(buyer)).outcome, { kind: "check_email" });
    assert.deepEqual((await clickLost(buyer)).outcome, { kind: "check_email" });
    const warnings = t.mock.method(console, "warn", () => {});
    const fourth = await clickLost(buyer);
    warnings.mock.restore();
    assert.deepEqual(fourth, { outcome: retry, failure: undefined, counted: 3, alarms: [] });
    assert.deepEqual(sent, []);
  } finally {
    await withLoginOnlyRequestPhase(() => getAuthMysqlPool("request").end());
    process.env = previous;
    globalThis.fetch = realFetch;
    await admin.query(`DROP USER '${login}'@'%'`);
    await db.query("DELETE FROM egghead_LegacyIdentityIndexRun");
    await db.query("DELETE FROM egghead_NativeSignupIntent");
    await db.query("DELETE FROM egghead_VerificationToken");
  }
});

void test("routing reads run on the writer's guarded pool: every slice 1 statement is reviewed, and Rails is never called", async () => {
  const previous = { ...process.env };
  // Sol r2 (pay, unverified): Rails unreachable. Any network call fails the
  // read loudly and is counted; the start and paid routes must make none.
  const realFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("Rails is unreachable in this test");
  };
  process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"] = "1";
  process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] =
    "synthetic-suppression-key-not-a-real-secret";
  process.env["EGGHEAD_LEGACY_IDENTITY_HMAC_KEY"] = "a1".repeat(32);
  try {
    const readers = mysqlSignupRouteReaders(getMembershipSqlClient());
    // Fulfilment's paid route (ungated) must agree with the start's route.
    const route = async (email: string) => {
      const start = await resolveSignupRoute({ emailNormalized: email, now: Date.now() }, readers);
      const paid = await resolvePaidSignupRoute(
        { emailNormalized: email, now: Date.now() },
        readers,
      );
      assert.deepEqual(paid, start);
      return start;
    };
    // No completed index load: the index is unavailable, so Rails.
    assert.deepEqual(await route("fresh@example.invalid"), {
      kind: "rails",
      reason: "index_unavailable",
    });
    // A fresh completed load: the index lookup and both CB user reads run too.
    const { legacyIdentityKey, legacyIdentityKeyFingerprint, legacyIdentityHmac } =
      await import("../apps/web/src/signup/legacy-identity-hmac");
    const key = await legacyIdentityKey(process.env);
    await db.query(
      "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, completedAt, keyFingerprint) VALUES ('lii-20261215T120000Z-00000000', ?, 1, ?, UTC_TIMESTAMP(3), ?, ?)",
      [
        "0".repeat(64),
        Date.now() - 1000,
        Date.now() - 500,
        await legacyIdentityKeyFingerprint(key),
      ],
    );
    assert.deepEqual(await route("fresh@example.invalid"), { kind: "cb_new" });
    const linked = "linked@example.invalid";
    await db.query(
      "INSERT INTO egghead_LegacyIdentityIndex (emailHmac, railsUserId, hasLiveRailsSubscription, refreshedAt, sourceRunId, sourceRunSeq) SELECT ?, 4242, 0, 1, runId, seq FROM egghead_LegacyIdentityIndexRun",
      [await legacyIdentityHmac(linked, key)],
    );
    assert.deepEqual(await route(linked), { kind: "cb_link", railsUserId: "4242" });
    await db.query(
      "INSERT INTO egghead_User (id, email, name) VALUES ('cb-user-1', ?, 'Synthetic')",
      ["member@example.invalid"],
    );
    assert.deepEqual(await route("member@example.invalid"), { kind: "existing_cb_account" });
    const erased = "erased@example.invalid";
    await db.query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')", [
      await signupIdentityHmac(erased),
    ]);
    assert.deepEqual(await route(erased), { kind: "rails", reason: "suppressed" });
    // An operator moved a member off this address. Every route above ran before
    // the reviewed DDL, so a missing table recorded no changes.
    await mapInOrder(await migration("0004-member-email-change.sql"), (statement) =>
      db.query(statement),
    );
    const former = "former@example.invalid";
    const formerHmac = await signupIdentityHmac(former);
    // An unfinished sign-up left its intent. Retention deletes that row, and
    // the recorded change still refuses the address.
    issued(await issue(formerHmac, NOW, former));
    assert.deepEqual(await route(former), { kind: "cb_new" });
    await db.query(
      "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state) VALUES (?, 'cb-user-1', ?, ?, 'stripe_pending')",
      [randomUUID(), formerHmac, await signupIdentityHmac("member@example.invalid")],
    );
    assert.deepEqual(await route(former), { kind: "rails", reason: "former_address" });
    await store.sweepNativeSignupIntents(
      writer,
      new Date(NOW.getTime() + DAY + NATIVE_SIGNUP_RETENTION_GRACE_MS + 1),
    );
    assert.equal(await intent(formerHmac), null);
    assert.deepEqual(await route(former), { kind: "rails", reason: "former_address" });
    // The member's own address, and a later account on the old one, are accounts.
    assert.deepEqual(await route("member@example.invalid"), { kind: "existing_cb_account" });
    const stated = (state: string) =>
      db.query("UPDATE egghead_MemberEmailChange SET state = ?", [state]);
    await stated("done");
    assert.deepEqual(await route(former), { kind: "rails", reason: "former_address" });
    // An undo gives the address back, so the row no longer says it is former.
    await mapInOrder(["undo_pending", "undone"], async (state) => {
      await stated(state);
      assert.deepEqual(await route(former), { kind: "cb_new" }, state);
    });
    // So does Support, once it has confirmed who has the address now.
    await stated("released");
    assert.deepEqual(await route(former), { kind: "cb_new" });
    await stated("done");
    await db.query(
      "INSERT INTO egghead_User (id, email, name) VALUES ('cb-user-2', ?, 'Synthetic')",
      [former],
    );
    assert.deepEqual(await route(former), { kind: "existing_cb_account" });
    // With the flag off the paid route still reads fresh: a paid session finishes.
    Reflect.deleteProperty(process.env, "EGGHEAD_NATIVE_SIGNUP_ENABLED");
    assert.deepEqual(
      await resolvePaidSignupRoute({ emailNormalized: erased, now: Date.now() }, readers),
      { kind: "rails", reason: "suppressed" },
    );
    assert.deepEqual(
      await resolvePaidSignupRoute({ emailNormalized: linked, now: Date.now() }, readers),
      { kind: "cb_link", railsUserId: "4242" },
    );
    assert.equal(networkCalls, 0);
  } finally {
    globalThis.fetch = realFetch;
    for (const name of [
      "EGGHEAD_NATIVE_SIGNUP_ENABLED",
      "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY",
      "EGGHEAD_LEGACY_IDENTITY_HMAC_KEY",
    ])
      if (previous[name] === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = previous[name];
  }
});

const attemptRow = z.object({
  state: z.string(),
  attempt: z.number(),
  sessionId: z.string().nullable(),
  expiresAt: z.string(),
});
async function attemptOf(identityHmac: string) {
  const [rows] = await db.query(
    "SELECT state, attempt, sessionId, CAST(expiresAt AS CHAR) AS expiresAt FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
    [identityHmac],
  );
  return z.array(attemptRow).parse(rows)[0] ?? null;
}
const claim = (linkToken: unknown, at = NOW) =>
  store.claimSignupCheckoutLink(writer, { linkToken, now: at });

/** What a click leaves in the link's place. */
const spentMark = (link: string) => `used:${store.parseSignupLinkToken(link)?.secretHash}`;

void test("claim: burns the link once, opens attempt 1 and returns the email only server-side", async () => {
  const id = hmac(101);
  const link = issued(await issue(id));
  const first = await claim(link);
  assert.equal(first?.identityHmac, id);
  assert.equal(first?.emailNormalized, "buyer-0065@example.invalid");
  assert.equal(first?.attempt, 1);
  assert.deepEqual(first?.step, { kind: "open" });
  assert.deepEqual(await tokens(id), [spentMark(link)]);
  assert.equal((await attemptOf(id))?.state, "opening");
  assert.equal(await claim(link), null);
  assert.equal((await attemptOf(id))?.attempt, 1);
});

void test("claim: a forged secret, a malformed token or an expired link burns nothing", async () => {
  const id = hmac(102);
  const link = issued(await issue(id));
  const [intentId] = link.split(".");
  assert.equal(await claim(`${intentId}.${"A".repeat(43)}`), null);
  assert.equal(await claim("not-a-link"), null);
  assert.equal(await claim(42), null);
  assert.equal((await tokens(id)).length, 1);
  assert.equal(await claim(link, new Date(NOW.getTime() + 2 * DAY)), null);
  assert.equal((await tokens(id)).length, 1);
  assert.equal((await attemptOf(id))?.state, "started");
});

void test("claim: a parked or fulfilled intent never opens a session", async () => {
  const parked = hmac(103);
  const fulfilled = hmac(104);
  const parkedLink = issued(await issue(parked));
  const fulfilledLink = issued(await issue(fulfilled));
  await db.query("UPDATE egghead_NativeSignupIntent SET state = 'parked' WHERE identityHmac = ?", [
    parked,
  ]);
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET state = 'fulfilled' WHERE identityHmac = ?",
    [fulfilled],
  );
  assert.equal(await claim(parkedLink), null);
  assert.equal(await claim(fulfilledLink), null);
  assert.equal((await tokens(parked)).length, 1);
});

// A team attempt on the same identity row, as the team store leaves it: its
// own attempt number, session and pin. The pin is not an individual order.
const TEAM_PIN = JSON.stringify({ paymentVersion: 1, id: "team-pin", order: { kind: "team" } });
async function asTeam(identityHmac: string, state: string, userId: string | null = null) {
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET state = ?, attempt = 3, attemptOrder = ?, sessionId = 'cs_live_team', sessionExpiresAt = ?, userId = ? WHERE identityHmac = ?",
    [state, TEAM_PIN, new Date(NOW.getTime() + 3600_000), userId, identityHmac],
  );
}
const SIGNUP_QUOTE = {
  selection: "coupon:NEW",
  key: "c".repeat(64),
  interval: "monthly",
  total: 2000,
} as const;

void test("claim: a guest's closed team attempt starts a fresh individual attempt, even from an older link", async () => {
  const id = hmac(7101);
  // Sent before the team attempt closed: the row still holds the team pin.
  const link = issued(await issue(id));
  await asTeam(id, "pay_expired");
  const claimed = await claim(link);
  assert.equal(claimed?.attempt, 4);
  assert.deepEqual(claimed?.step, { kind: "open" });
  assert.deepEqual(await tokens(id), [spentMark(link)]);
  assert.deepEqual(await attemptOf(id), {
    ...(await attemptOf(id)),
    state: "opening",
    attempt: 4,
    sessionId: null,
  });
  assert.equal(await orderOf(id), null);
  assert.equal(await claim(link), null);
});

void test("issue: a guest's closed team attempt takes a discounted offer, and the claim keeps it", async () => {
  const id = hmac(7102);
  issued(await issue(id));
  await asTeam(id, "pay_expired");
  const link = issued(
    await store.issueSignupCheckoutLink(writer, {
      identityHmac: id,
      emailNormalized: `buyer-${id.slice(-4)}@example.invalid`,
      now: NOW,
      quote: SIGNUP_QUOTE,
    }),
  );
  assert.equal((await attemptOf(id))?.state, "pay_expired");
  assert.deepEqual(await store.reviewSignupQuote(writer, link, NOW), SIGNUP_QUOTE);
  const claimed = await claim(link);
  assert.deepEqual(claimed?.quote, SIGNUP_QUOTE);
  assert.equal(claimed?.attempt, 4);
});

void test("claim: open, opening, held or signed-in team attempts never open an individual checkout", async () => {
  const cases: Array<[number, string, string | null]> = [
    [7103, "pay_open", null],
    [7104, "pay_opening", null],
    [7105, "paid_pending", null],
    [7106, "pay_parked", null],
    [7107, "pay_expired", "signed-in-owner"],
  ];
  await mapInOrder(cases, async ([n, state, userId]) => {
    const id = hmac(n);
    const link = issued(await issue(id));
    await asTeam(id, state, userId);
    assert.equal(await claim(link), null, state);
    assert.equal((await tokens(id)).length, 1, state);
    assert.equal((await attemptOf(id))?.state, state);
  });
  // The team pin of a signed-in buyer's row is never replaced by a guest offer.
  const signed = hmac(7107);
  issued(await issue(signed));
  assert.equal(await orderOf(signed), TEAM_PIN);
});

void test("guest team attempt for a link: only a valid, unused link finds it, and nothing is spent", async () => {
  const find = (linkToken: unknown, at = NOW) =>
    store.guestTeamAttemptForLink(writer, { linkToken, now: at });
  const cases: Array<[number, string, string]> = [
    [7111, "pay_open", "open"],
    [7112, "pay_opening", "opening"],
    [7113, "paid_pending", "held"],
    [7114, "pay_parked", "held"],
    [7115, "pay_expired", "expired"],
    [7116, "started", "none"],
  ];
  await mapInOrder(cases, async ([n, state, kind]) => {
    const id = hmac(n);
    const link = issued(await issue(id));
    if (state !== "started") await asTeam(id, state);
    const found = await find(link);
    assert.equal(found.kind, kind, state);
    if (found.kind === "open" || found.kind === "expired") {
      assert.deepEqual(found, {
        kind,
        identityHmac: id,
        intentId: link.split(".")[0],
        attempt: 3,
        sessionId: "cs_live_team",
        email: `buyer-${id.slice(-4)}@example.invalid`,
      });
    }
    assert.equal((await tokens(id)).length, 1, state);
  });
  const id = hmac(7117);
  const link = issued(await issue(id));
  await asTeam(id, "pay_open");
  const [intentId] = link.split(".");
  // Typing the address proves nothing: a forged, expired or spent link finds nothing.
  assert.equal((await find(`${intentId}.${"A".repeat(43)}`)).kind, "none");
  assert.equal((await find("not-a-link")).kind, "none");
  assert.equal((await find(link, new Date(NOW.getTime() + 2 * DAY))).kind, "none");
  await db.query("DELETE FROM egghead_VerificationToken WHERE identifier = ?", [
    signupCheckoutIdentifier(id),
  ]);
  assert.equal((await find(link)).kind, "none");
  // A signed-in buyer's team attempt is settled by the signed-in flow, never here.
  const signed = hmac(7118);
  const signedLink = issued(await issue(signed));
  await asTeam(signed, "pay_open", "signed-in-owner");
  assert.equal((await find(signedLink)).kind, "none");
});

/** How recording a team expiry leaves a guest row: no email, ended now, the
 * session kept. */
async function asRecordedExpiry(identityHmac: string) {
  await asTeam(identityHmac, "pay_expired");
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET email = NULL, expiresAt = ? WHERE identityHmac = ?",
    [NOW, identityHmac],
  );
}
async function rowOf(identityHmac: string) {
  const [rows] = await db.query(
    "SELECT email, expiresAt FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
    [identityHmac],
  );
  return z.array(z.object({ email: z.string().nullable(), expiresAt: z.date() })).parse(rows)[0];
}
const reopen = (identityHmac: string, linkToken: string, attempt = 3) =>
  store.reopenGuestOffer(writer, {
    linkToken,
    identityHmac,
    intentId: linkToken.split(".")[0] ?? "",
    attempt,
    email: `buyer-${identityHmac.slice(-4)}@example.invalid`,
    now: NOW,
  });

void test("guest team attempt for a link: a recorded expiry still finds its closed session, for the link alone", async () => {
  const id = hmac(7121);
  const link = issued(await issue(id));
  await asRecordedExpiry(id);
  const found = await store.guestTeamAttemptForLink(writer, { linkToken: link, now: NOW });
  assert.equal(found.kind, "expired");
  assert.equal(found.kind === "expired" ? found.email : "missing", null);
  // Not the row's state alone: the link must still be unspent.
  const [intentId] = link.split(".");
  const forged = `${intentId}.${"A".repeat(43)}`;
  assert.equal(
    (await store.guestTeamAttemptForLink(writer, { linkToken: forged, now: NOW })).kind,
    "none",
  );
  assert.equal((await tokens(id)).length, 1);
});

void test("reopen: the link holder's offer comes back for as long as the link lives, and the claim then opens attempt 4", async () => {
  const id = hmac(7122);
  const link = issued(await issue(id));
  await asRecordedExpiry(id);
  assert.equal(await reopen(id, link), true);
  const row = await rowOf(id);
  assert.equal(row?.email, `buyer-${id.slice(-4)}@example.invalid`);
  assert.equal(row?.expiresAt.getTime(), NOW.getTime() + store.SIGNUP_CHECKOUT_TOKEN_TTL_MS);
  assert.equal((await claim(link))?.attempt, 4);
});

void test("reopen: never for a newer, spent or other attempt's link, a signed-in row, or an address erased meanwhile", async () => {
  // A newer link replaced this one.
  const replaced = hmac(7123);
  const old = issued(await issue(replaced));
  await asRecordedExpiry(replaced);
  issued(await issue(replaced, new Date(NOW.getTime() + 60_000)));
  await db.query("UPDATE egghead_NativeSignupIntent SET email = NULL WHERE identityHmac = ?", [
    replaced,
  ]);
  assert.equal(await reopen(replaced, old), false);
  assert.equal((await rowOf(replaced))?.email, null);
  // Spent, or another attempt's.
  const spent = hmac(7124);
  const spentLink = issued(await issue(spent));
  await asRecordedExpiry(spent);
  assert.equal(await reopen(spent, spentLink, 2), false);
  await db.query("DELETE FROM egghead_VerificationToken WHERE identifier = ?", [
    signupCheckoutIdentifier(spent),
  ]);
  assert.equal(await reopen(spent, spentLink), false);
  // A signed-in buyer's row.
  const signed = hmac(7125);
  const signedLink = issued(await issue(signed));
  await asRecordedExpiry(signed);
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET userId = 'signed-in-owner' WHERE identityHmac = ?",
    [signed],
  );
  assert.equal(await reopen(signed, signedLink), false);
  // Erased during the close: the address never comes back. A lifted
  // suppression doesn't stop it.
  const erased = hmac(7126);
  const erasedLink = issued(await issue(erased));
  await asRecordedExpiry(erased);
  await db.query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, createdAt) VALUES (?, 'test', ?)",
    [erased, NOW],
  );
  assert.equal(await reopen(erased, erasedLink), false);
  assert.equal((await rowOf(erased))?.email, null);
  assert.equal(await claim(erasedLink), null);
  await db.query("UPDATE egghead_ErasureSuppression SET liftedAt = ? WHERE hmac = ?", [
    NOW,
    erased,
  ]);
  assert.equal(await reopen(erased, erasedLink), true);
});

void test("reopen: keeps the row's own address and never shortens its life", async () => {
  const id = hmac(7127);
  const link = issued(await issue(id));
  await asTeam(id, "pay_expired");
  const later = new Date(NOW.getTime() + 3 * DAY);
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET email = 'current@example.invalid', expiresAt = ? WHERE identityHmac = ?",
    [later, id],
  );
  assert.equal(await reopen(id, link), true);
  assert.deepEqual(await rowOf(id), { email: "current@example.invalid", expiresAt: later });
});

void test("review: a quote on a signed-in buyer's open individual row still shows; only a closed team row needs a guest", async () => {
  const id = hmac(7128);
  const link = issued(
    await store.issueSignupCheckoutLink(writer, {
      identityHmac: id,
      emailNormalized: `buyer-${id.slice(-4)}@example.invalid`,
      now: NOW,
      quote: SIGNUP_QUOTE,
    }),
  );
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET userId = 'someone' WHERE identityHmac = ?",
    [id],
  );
  assert.deepEqual(await store.reviewSignupQuote(writer, link, NOW), SIGNUP_QUOTE);
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET state = 'pay_expired' WHERE identityHmac = ?",
    [id],
  );
  assert.equal(await store.reviewSignupQuote(writer, link, NOW), null);
});

const MONTHLY = { priceId: "egghead-pro-monthly", stripePriceId: "price_monthly", country: "US" };
async function orderOf(identityHmac: string) {
  const [rows] = await db.query(
    "SELECT attemptOrder FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
    [identityHmac],
  );
  return z.array(z.object({ attemptOrder: z.string().nullable() })).parse(rows)[0]?.attemptOrder;
}
const pin = (claimed: Claimed, at = NOW) =>
  store.pinSignupCheckoutOrder(writer, { claimed, order: MONTHLY, now: at });
const record = (claimed: Claimed, sessionId: string, at = NOW) =>
  store.recordSignupCheckoutSession(writer, {
    claimed,
    sessionId,
    sessionExpiresAt: new Date(at.getTime() + 2 * DAY),
    now: at,
  });

void test("pin (Sol r2 pay p2): once per attempt, only while opening, and the next claim recovers with it", async () => {
  const id = hmac(110);
  const first = await claim(issued(await issue(id)));
  assert.ok(first);
  if (!first) return;
  assert.equal(await orderOf(id), null);
  assert.equal(await pin({ ...first, attempt: 0 }), false);
  assert.equal(await pin(first), true);
  assert.equal(await pin(first), false);
  assert.deepEqual(JSON.parse((await orderOf(id)) ?? "null"), MONTHLY);
  const later = new Date(NOW.getTime() + 60_000);
  const second = await claim(issued(await issue(id, later)), later);
  assert.equal(second?.attempt, 1);
  assert.deepEqual(second?.step, { kind: "recover", order: MONTHLY });
  // A new attempt clears the pin; the old attempt can no longer pin.
  if (!second) return;
  const next = await store.beginSignupCheckoutAttempt(writer, { claimed: second, now: later });
  assert.equal(next?.attempt, 2);
  assert.equal(await orderOf(id), null);
  assert.equal(await pin(first), false);
  // A corrupt pin fails the claim closed, never reads as "nothing pinned".
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET attemptOrder = '{\"x\":1}' WHERE identityHmac = ?",
    [id],
  );
  await assert.rejects(claim(issued(await issue(id, later)), later), /store_failed/);
});

void test("record (Sol r2 pay p1): compare-and-set on the attempt while opening; the next claim reuses it", async () => {
  const id = hmac(105);
  const first = await claim(issued(await issue(id)));
  assert.ok(first);
  if (!first) return;
  assert.equal(await record(first, "cs_test_first"), true);
  assert.deepEqual(await attemptOf(id), {
    state: "session_open",
    attempt: 1,
    sessionId: "cs_test_first",
    expiresAt: "2026-12-17 12:00:00.000",
  });
  assert.deepEqual(await store.currentSignupCheckout(writer, first), {
    attempt: 1,
    sessionId: "cs_test_first",
  });
  // Recorded once: a second record on the same attempt, or a stale one, misses.
  const later = new Date(NOW.getTime() + 60_000);
  assert.equal(await record(first, "cs_test_second", later), false);
  assert.equal(await record({ ...first, attempt: 0 }, "cs_test_stale", later), false);
  assert.equal((await attemptOf(id))?.sessionId, "cs_test_first");
  const second = await claim(issued(await issue(id, later)), later);
  // Reuse: no new attempt, so no new Stripe idempotency keys.
  assert.equal(second?.attempt, 1);
  assert.equal(second?.intentId, first.intentId);
  assert.deepEqual(second?.step, { kind: "reuse", sessionId: "cs_test_first" });
  // Sol r4 pay p3: past the recorded expiry the claim still reuses, so the
  // click asks Stripe; the local timestamp alone never opens an attempt.
  const past = new Date(NOW.getTime() + 3 * DAY);
  const third = await claim(issued(await issue(id, past)), past);
  assert.equal(third?.attempt, 1);
  assert.deepEqual(third?.step, { kind: "reuse", sessionId: "cs_test_first" });
  assert.equal((await attemptOf(id))?.state, "session_open");
});

void test("two fresh links while the first click is opening: the second recovers, never opens", async () => {
  const id = hmac(106);
  const first = await claim(issued(await issue(id)));
  assert.deepEqual(first?.step, { kind: "open" });
  const later = new Date(NOW.getTime() + 60_000);
  const second = await claim(issued(await issue(id, later)), later);
  assert.equal(second?.attempt, 1);
  assert.deepEqual(second?.step, { kind: "recover", order: null });
  assert.deepEqual(await attemptOf(id), {
    state: "opening",
    attempt: 1,
    sessionId: null,
    expiresAt: "2026-12-16 12:01:00.000",
  });
  if (!first || !second) return;
  // Replacing an attempt is conditional: only one click wins it.
  const takeover = await store.beginSignupCheckoutAttempt(writer, { claimed: second, now: later });
  assert.equal(takeover?.attempt, 2);
  assert.deepEqual(takeover?.step, { kind: "open" });
  assert.equal(
    await store.beginSignupCheckoutAttempt(writer, { claimed: second, now: later }),
    null,
  );
  assert.equal(
    await store.beginSignupCheckoutAttempt(writer, { claimed: first, now: later }),
    null,
  );
  // The superseded first attempt can no longer pin or record.
  assert.equal(await pin(first, later), false);
  assert.equal(await record(first, "cs_test_late", later), false);
  assert.equal((await attemptOf(id))?.sessionId, null);
});

void test("r3 p1: a recovery's unpinned begin loses to a claimant that pinned and recorded after its claim", async () => {
  const id = hmac(116);
  const first = await claim(issued(await issue(id)));
  const later = new Date(NOW.getTime() + 60_000);
  const second = await claim(issued(await issue(id, later)), later);
  assert.deepEqual(second?.step, { kind: "recover", order: null });
  if (!first || !second) return;
  // Between the recovery's claim and its begin, the claimant pins and records.
  assert.equal(await pin(first, later), true);
  assert.equal(
    await store.beginSignupCheckoutAttempt(writer, {
      claimed: second,
      now: later,
      condition: "unpinned",
    }),
    null,
  );
  assert.equal(await record(first, "cs_test_claimant", later), true);
  assert.equal(
    await store.beginSignupCheckoutAttempt(writer, {
      claimed: second,
      now: later,
      condition: "unpinned",
    }),
    null,
  );
  const kept = await attemptOf(id);
  assert.deepEqual(
    { state: kept?.state, attempt: kept?.attempt, sessionId: kept?.sessionId },
    { state: "session_open", attempt: 1, sessionId: "cs_test_claimant" },
  );
  // With nothing pinned, the same unpinned begin takes the attempt over.
  const other = hmac(117);
  const stalled = await claim(issued(await issue(other)));
  const recovering = await claim(issued(await issue(other, later)), later);
  if (!stalled || !recovering) return;
  const takeover = await store.beginSignupCheckoutAttempt(writer, {
    claimed: recovering,
    now: later,
    condition: "unpinned",
  });
  assert.equal(takeover?.attempt, 2);
  assert.equal(await pin(stalled, later), false);
});

const { continueSignupCheckout, openSignupSession, repeatedSignupCheckout } =
  await import("../apps/web/src/signup/native-signup-checkout");
const { FixedMessageError } = await import("../apps/web/src/subscriptions/alerts");
type Claimed = import("../apps/web/src/signup/native-signup-intent-store").ClaimedSignupCheckout;
type Order = import("../apps/web/src/signup/native-signup-intent-store").SignupCheckoutOrder;
type StripeSession = import("../apps/web/src/signup/native-signup-checkout").SignupStripeSession;
type Refused = import("../apps/web/src/signup/native-signup-checkout").SignupRefused;

/** In-memory Stripe: one session per (intent, attempt) idempotency key, and a
 * replay must carry the same order.
 */
function fakeStripe(
  hooks: {
    beforeCreate?: () => Promise<void>;
    beforeRetrieve?: () => Promise<void>;
    afterCreate?: () => void;
    /** A builder that drops the expiry: Stripe then applies its own 24 hours. */
    dropsExpiry?: boolean;
    /** What a close finds. Without it, nothing should be closed. */
    closes?: "expired" | "complete";
  } = {},
) {
  const sessions: StripeSession[] = [];
  const alerts: string[] = [];
  const expire = async (id: string) => {
    const { closes } = hooks;
    const at = sessions.findIndex((session) => session.id === id);
    const session = sessions[at];
    if (!closes || !session) throw new Error("nothing here should be closed");
    sessions[at] = { ...session, status: closes };
    return closes;
  };
  const sent = new Map<string, { order: Order; expiresAt: number | undefined }>();
  const create = async (claimed: Claimed, order: Order, expiresAt: number | undefined) => {
    await hooks.beforeCreate?.();
    const id = `cs_test_${claimed.intentId.slice(0, 8)}_${claimed.attempt}`;
    const prior = sent.get(id);
    if (prior) assert.deepEqual(prior, { order, expiresAt });
    else {
      // Stripe refuses a new session that would close within 30 minutes.
      if (expiresAt !== undefined && expiresAt < Date.now() / 1000 + 30 * 60)
        throw new Error("expires_at is under 30 minutes away");
      sent.set(id, { order, expiresAt });
      sessions.push({
        id,
        url: `https://checkout.stripe.com/c/pay/${id}`,
        status: "open",
        clientReferenceId: claimed.intentId,
        metadataIntentId: claimed.intentId,
        metadataPriceId: order.priceId,
        metadataStripePriceId: order.stripePriceId,
        totalCents: order.discountKey ? 2000 : 2500,
        ...(order.discountKey
          ? { discountKey: order.discountKey, quote: { ...SIGNUP_QUOTE, key: order.discountKey } }
          : {}),
        // Stripe's own default is 24 hours.
        expiresAt:
          expiresAt && !hooks.dropsExpiry ? expiresAt : Math.floor(Date.now() / 1000) + 86_400,
        paymentStarted: false,
        livemode: false,
      });
    }
    hooks.afterCreate?.();
    return id;
  };
  const retrieve = async (id: string) => {
    await hooks.beforeRetrieve?.();
    const found = sessions.find((session) => session.id === id);
    if (!found) throw new Error("No such session");
    return found;
  };
  return { sessions, create, expire, retrieve, alerts };
}

// The floor and every reserved expiry read the same clock, Date.now():
// `openSignupSession` reserves from it, not from the click's own `now`.
void test("the fake refuses a new create under 30 minutes from its expiry, but replays an old one", async (t) => {
  const { create } = fakeStripe();
  const first = await claim(issued(await issue(hmac(195))));
  assert.ok(first);
  const start = Date.now();
  const clock = t.mock.method(Date, "now", () => start);
  const deadline = Math.floor(start / 1000) + 35 * 60;
  const id = await create(first, MONTHLY, deadline);
  clock.mock.mockImplementation(() => start + 6 * 60_000);
  assert.equal(await create(first, MONTHLY, deadline), id);
  await assert.rejects(create({ ...first, attempt: 2 }, MONTHLY, deadline), /under 30 minutes/);
});

/** Waits for something another click does. The limit only keeps a broken test from hanging. */
async function until(
  done: () => boolean | Promise<boolean>,
  otherwise: string,
  end = performance.now() + 30_000,
): Promise<void> {
  if (await done()) return;
  if (performance.now() > end) throw new Error(otherwise);
  await new Promise((resolve) => setTimeout(resolve, 5));
  return until(done, otherwise, end);
}

function click(
  stripe: ReturnType<typeof fakeStripe>,
  at: Date,
  shown: {
    readonly priceId?: string;
    readonly quotedCents?: string;
    readonly route?: "existing_cb_account";
    /** Each look a repeat takes: the state, and the session on record. */
    readonly seen?: string[];
    /** A repeat's own Stripe reads, when they differ from the first click's. */
    readonly reread?: (id: string) => Promise<StripeSession>;
    /** What the checks of the order say, for the first click and its repeats alike. */
    readonly checks?: (quote?: { readonly key: string }) => Promise<Order | Refused>;
    /** The errors of repeats that ended without an answer. */
    readonly unread?: unknown[];
    /** Another click is changing the row: a repeat's pause lasts until the row is no
     * longer what its last look found, however slow the machine is. */
    readonly rowMoves?: true;
  } = {},
) {
  const { retrieve } = stripe;
  const orderOfClick = async (quote?: { readonly key: string }) =>
    shown.checks ? shown.checks(quote) : quote ? { ...MONTHLY, discountKey: quote.key } : MONTHLY;
  return (linkToken: string) =>
    continueSignupCheckout(
      {
        linkToken,
        selection: {
          priceId: shown.priceId ?? "egghead-pro-monthly",
          quotedCents: shown.quotedCents ?? "2500",
          plan: "monthly",
          origin: "https://egghead.example",
          country: "US",
        },
      },
      {
        settleTeam: async () => "proceed",
        claim: (token, now) => store.claimSignupCheckoutLink(writer, { linkToken: token, now }),
        repeat: (token, selection, now, route) => {
          let waited = 0;
          let last = "";
          const look = async () => {
            const found = await store.repeatedSignupClick(writer, { linkToken: token, now });
            return { found, saw: found?.state === "open" ? found.sessionId : (found?.state ?? "") };
          };
          return repeatedSignupCheckout(selection, {
            live: false,
            click: async () => {
              const { found, saw } = await look();
              last = saw;
              if (found) shown.seen?.push(saw);
              return found;
            },
            retrieve: shown.reread ?? retrieve,
            route,
            order: (session) => orderOfClick(session.quote),
            unread: (error) => shown.unread?.push(error),
            pause: async (ms) => {
              waited += ms;
              if (shown.rowMoves)
                await until(async () => (await look()).saw !== last, `the row stayed at ${last}`);
            },
            clock: () => waited,
          });
        },
        lostOffer: async (token, now) =>
          typeof token === "string" && store.quotedLinkLostOffer(writer, token, now),
        takeForReissue: (token, now) => store.takeLinkForReissue(writer, { linkToken: token, now }),
        reissue: async () => "refused",
        route: async () => ({ kind: shown.route ?? "cb_new" }),
        restart: async () => undefined,
        open: async (claimed) => {
          const now = await orderOfClick(claimed.quote);
          if ("kind" in now) return now;
          return openSignupSession(claimed, now, {
            live: false,
            retrieve,
            create: stripe.create,
            recoverSession: async (owner) => {
              const id = `cs_test_${owner.intentId.slice(0, 8)}_${owner.attempt}`;
              const session = stripe.sessions.find((each) => each.id === id);
              return session ? { id, paid: session.status === "complete" } : null;
            },
            expire: stripe.expire,
            billingElsewhere: async () => false,
            begin: (owner, condition) =>
              store.beginSignupCheckoutAttempt(writer, { claimed: owner, now: at, condition }),
            reserveExpiry: (owner, deadline) =>
              store.reserveSignupSessionExpiry(writer, owner, deadline),
            pin: (owner, order) =>
              store.pinSignupCheckoutOrder(writer, { claimed: owner, order, now: at }),
            record: (owner, session) =>
              store.recordSignupCheckoutSession(writer, {
                claimed: owner,
                sessionId: session.id,
                sessionExpiresAt: session.expiresAt,
                now: at,
              }),
            current: (owner) => store.currentSignupCheckout(writer, owner),
            alert: (code) => stripe.alerts.push(code),
          });
        },
        now: () => at,
      },
    );
}

const minutes = (count: number) => new Date(NOW.getTime() + count * 60_000);
/** The whole row and every token under the identity, to prove a repeat changes nothing. */
async function everything(identityHmac: string) {
  const [rows] = await db.query("SELECT * FROM egghead_NativeSignupIntent WHERE identityHmac = ?", [
    identityHmac,
  ]);
  return JSON.stringify([rows, await tokens(identityHmac)]);
}
const EXPIRED_LINK = { kind: "link_invalid" };
const ALREADY_PAID = { kind: "refused", reason: "already-paid" };
const PENDING = { kind: "refused", reason: "checkout-pending" };
const OFFER_ENDED = { kind: "refused", reason: "offer-changed" } as const;
/** One sale before it was extended and after: another key at the same price. */
const OLD_SALE = { ...SIGNUP_QUOTE, key: "e".repeat(64) };
const EXTENDED_SALE = { ...SIGNUP_QUOTE, key: "f".repeat(64) };

void test("the same click sent again: the same payment page for two minutes, and nothing changes", async () => {
  const id = hmac(7201);
  const stripe = fakeStripe();
  const link = issued(await issue(id));
  const first = await click(stripe, NOW)(link);
  assert.deepEqual(first, { kind: "redirect", url: stripe.sessions[0]?.url });
  const before = await everything(id);
  // The browser resends it up to twice.
  assert.deepEqual(await click(stripe, new Date(NOW.getTime() + 10_000))(link), first);
  assert.deepEqual(await click(stripe, new Date(NOW.getTime() + 118_000))(link), first);
  assert.deepEqual(await click(stripe, minutes(3))(link), EXPIRED_LINK);
  assert.equal(await everything(id), before);
  assert.equal(stripe.sessions.length, 1);
  assert.deepEqual(stripe.alerts, []);
});

void test("what a click leaves behind is no link: it can't be claimed, reviewed, settled or sent again", async () => {
  const id = hmac(7210);
  const { discounted, spent } = await spendDiscounted(id);
  const mark = spentMark(spent);
  assert.deepEqual(await tokens(id), [mark]);
  const intentId = spent.split(".")[0];
  const secretHash = mark.slice("used:".length);
  const secrets = [mark, secretHash];
  const guesses = [spent, ...secrets, ...secrets.map((secret) => `${intentId}.${secret}`)];
  const put = (state: string, order: string | null) =>
    db.query(
      "UPDATE egghead_NativeSignupIntent SET state = ?, attemptOrder = ? WHERE identityHmac = ?",
      [state, order, id],
    );
  const review = (link: string) => store.reviewSignupQuote(writer, link, NOW);
  const lost = (link: string) => store.quotedLinkLostOffer(writer, link, NOW);
  const settle = async (link: string) =>
    (await store.guestTeamAttemptForLink(writer, { linkToken: link, now: NOW })).kind;
  const take = (link: string) => store.takeLinkForReissue(writer, { linkToken: link, now: NOW });
  // The review reads only the offer on the row, and the click took it off.
  assert.equal(await review(spent), null);
  // In each state where a link could still do something, with its offer and without.
  const offer = JSON.stringify({ quote: SIGNUP_QUOTE, linkHash: secretHash, order: null });
  await mapInOrder(
    ["started", "opening", "session_open", "pay_open", "pay_expired"].flatMap((state) =>
      [null, offer].map((order) => ({ state, order })),
    ),
    async ({ state, order }) => {
      await put(state, order);
      const before = await everything(id);
      await mapInOrder(guesses, async (guess) => {
        const name = `${state} ${order ? "offer" : "none"} ${guess}`;
        assert.equal(await claim(guess), null, name);
        if (guess !== spent) assert.equal(await review(guess), null, name);
        assert.equal(await lost(guess), false, name);
        assert.equal(await settle(guess), "none", name);
        assert.equal(await take(guess), null, name);
      });
      assert.equal(await everything(id), before, state);
    },
  );
  // The same link and the same row, but unspent: every one of them works.
  const unspend = async () => {
    await db.query("DELETE FROM egghead_VerificationToken WHERE identifier = ?", [
      signupCheckoutIdentifier(id),
    ]);
    await db.query(
      "INSERT INTO egghead_VerificationToken (identifier, token, expires, createdAt) VALUES (?, ?, ?, ?)",
      [signupCheckoutIdentifier(id), secretHash, minutes(60), NOW],
    );
  };
  await unspend();
  await put("pay_open", null);
  assert.equal(await settle(spent), "open");
  assert.equal(await lost(spent), true);
  await put("pay_expired", null);
  assert.equal(await settle(spent), "expired");
  assert.equal(await take(spent), `buyer-${id.slice(-4)}@example.invalid`);
  await unspend();
  await put("started", offer);
  assert.deepEqual(await review(spent), SIGNUP_QUOTE);
  assert.deepEqual((await claim(spent))?.quote, SIGNUP_QUOTE);
  assert.equal(discounted.sessions.length, 1);
});

/** One spent discounted link: the only kind that can be reviewed or sent again. */
async function spendDiscounted(id: string) {
  const discounted = fakeStripe();
  const spent = issued(
    await store.issueSignupCheckoutLink(writer, {
      identityHmac: id,
      emailNormalized: `buyer-${id.slice(-4)}@example.invalid`,
      now: NOW,
      quote: SIGNUP_QUOTE,
    }),
  );
  const page = await click(discounted, NOW, { quotedCents: "2000" })(spent);
  assert.equal(page.kind, "redirect");
  return { discounted, spent };
}

void test("the same click after the buyer got another way in: an email, never the payment page", async () => {
  const id = hmac(7211);
  const stripe = fakeStripe();
  await click(stripe, NOW)(issued(await issue(id)));
  // The page from the first link is still open when they ask for another.
  const link = issued(await issue(id, minutes(1)));
  const send = click(stripe, minutes(1), { route: "existing_cb_account" });
  assert.deepEqual(await send(link), { kind: "check_email" });
  assert.equal((await attemptOf(id))?.state, "session_open");
  assert.deepEqual(await send(link), { kind: "check_email" });
  // Paid is paid, whatever the route.
  const [open] = stripe.sessions;
  assert.ok(open);
  stripe.sessions[0] = { ...open, status: "complete" };
  assert.deepEqual(await send(link), ALREADY_PAID);
  stripe.sessions[0] = open;
  // An address already cleared from the row can't be routed.
  await db.query("UPDATE egghead_NativeSignupIntent SET email = NULL WHERE identityHmac = ?", [id]);
  assert.deepEqual(await click(stripe, minutes(1))(link), EXPIRED_LINK);
  assert.equal(stripe.sessions.length, 1);
});

void test("the same click while Stripe doesn't answer: look again, then wait, never an error", async () => {
  const id = hmac(7212);
  const stripe = fakeStripe();
  const link = issued(await issue(id));
  const page = await click(stripe, NOW)(link);
  const failing = (times: number) => {
    let left = times;
    return async (found: string) => {
      if (left-- > 0) throw new Error("Stripe is busy");
      return stripe.retrieve(found);
    };
  };
  const seen: string[] = [];
  const unread: unknown[] = [];
  assert.deepEqual(await click(stripe, NOW, { reread: failing(2), seen, unread })(link), page);
  assert.equal(seen.length, 3);
  // It got its answer, so there is nothing to report.
  assert.deepEqual(unread, []);
  assert.deepEqual(await click(stripe, NOW, { reread: failing(99), unread })(link), PENDING);
  // Once for the whole repeat, not once for each look.
  assert.deepEqual(unread, [new Error("Stripe is busy")]);
  // The same for the reads behind the order.
  const order = (times: number) => {
    const read = failing(times);
    return async () => {
      await read(stripe.sessions[0]?.id ?? "");
      return MONTHLY;
    };
  };
  assert.deepEqual(await click(stripe, NOW, { checks: order(2), unread })(link), page);
  assert.equal(unread.length, 1);
  assert.deepEqual(await click(stripe, NOW, { checks: order(99), unread })(link), PENDING);
  assert.equal(unread.length, 2);
  // If they have an account by now, the page stays closed to this link.
  const known = { reread: failing(99), route: "existing_cb_account", unread } as const;
  assert.deepEqual(await click(stripe, NOW, known)(link), { kind: "check_email" });
  assert.equal(unread.length, 2);
  assert.equal(stripe.sessions.length, 1);
});

void test("the same click after its offer or price stopped holding: refused twice, never the old page", async () => {
  const id = hmac(7214);
  const stripe = fakeStripe();
  const page = await click(stripe, NOW)(issued(await issue(id)));
  assert.equal(page.kind, "redirect");
  // The page of the first link is still open at the old price when they click the second.
  const link = issued(await issue(id, minutes(1)));
  const ended = { checks: async () => OFFER_ENDED };
  assert.deepEqual(await click(stripe, minutes(1), ended)(link), OFFER_ENDED);
  assert.equal((await attemptOf(id))?.state, "session_open");
  assert.equal(stripe.sessions[0]?.status, "open");
  const before = await everything(id);
  // It says so only when its time is up: the first click may be opening another page.
  const looks: string[] = [];
  const again = click(stripe, minutes(1), { ...ended, seen: looks });
  assert.deepEqual(await again(link), OFFER_ENDED);
  assert.equal(looks.length, 16);
  // Sales are closed: nothing will open, so there is nothing to wait for.
  const closed = { kind: "refused", reason: "checkout-closed" } as const;
  looks.length = 0;
  const shut = click(stripe, minutes(1), { checks: async () => closed, seen: looks });
  assert.deepEqual(await shut(link), closed);
  assert.equal(looks.length, 1);
  // A price that no longer matches is an error on the first click, and on this one.
  const unread: unknown[] = [];
  const mismatch = new FixedMessageError("Subscription offer does not match current Pro pricing");
  const changed = async () => {
    throw mismatch;
  };
  await assert.rejects(
    click(stripe, minutes(1), { checks: changed, unread })(link),
    /does not match current Pro pricing/,
  );
  assert.deepEqual(unread, []);
  // An address that leads elsewhere by now comes first, as it does on the first click.
  const moved = click(stripe, minutes(1), { checks: changed, route: "existing_cb_account" });
  assert.deepEqual(await moved(link), { kind: "check_email" });
  // That error isn't for a session with an offer it doesn't charge: nothing to check there.
  const [open] = stripe.sessions;
  assert.ok(open);
  stripe.sessions[0] = { ...open, discountKey: null };
  assert.deepEqual(await click(stripe, minutes(1), { checks: changed })(link), EXPIRED_LINK);
  stripe.sessions[0] = open;
  // The offer had ended at the first look. Since then the first click is opening a page.
  looks.length = 0;
  const opening = async () => {
    await db.query(
      "UPDATE egghead_NativeSignupIntent SET state = 'opening', sessionId = NULL WHERE identityHmac = ?",
      [id],
    );
    return OFFER_ENDED;
  };
  const late = click(stripe, minutes(1), { checks: opening, seen: looks });
  assert.deepEqual(await late(link), PENDING);
  assert.deepEqual(looks, [open.id, ...Array.from({ length: 15 }, () => "opening")]);
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET state = 'session_open', sessionId = ? WHERE identityHmac = ?",
    [open.id, id],
  );
  // Another Stripe Price behind the same total: the first click would replace that page.
  const repriced = async () => ({ ...MONTHLY, stripePriceId: "price_monthly_2" });
  assert.deepEqual(await click(stripe, minutes(1), { checks: repriced })(link), EXPIRED_LINK);
  // While the order holds, the same repeat does lead there.
  assert.deepEqual(await click(stripe, minutes(1))(link), page);
  assert.equal(await everything(id), before);
  assert.equal(stripe.sessions.length, 1);
});

void test("the same click on a discounted link: the discounted page, not one at full price", async () => {
  const id = hmac(7209);
  const stripe = fakeStripe();
  const send = click(stripe, NOW, { quotedCents: "2000" });
  const link = issued(
    await store.issueSignupCheckoutLink(writer, {
      identityHmac: id,
      emailNormalized: `buyer-${id.slice(-4)}@example.invalid`,
      now: NOW,
      quote: SIGNUP_QUOTE,
    }),
  );
  const page = await send(link);
  assert.deepEqual(page, { kind: "redirect", url: stripe.sessions[0]?.url });
  assert.deepEqual(await send(link), page);
  assert.deepEqual(await click(stripe, NOW)(link), EXPIRED_LINK);
  assert.equal(stripe.sessions.length, 1);
});

void test("three of the same click at once: one session, and all three get it", async () => {
  const id = hmac(7202);
  const seen: string[] = [];
  // The session is made only once both repeats have looked and found none.
  const stripe = fakeStripe({
    beforeCreate: () => until(() => seen.length >= 2, "the repeats never looked"),
  });
  const link = issued(await issue(id));
  const send = click(stripe, NOW, { seen, rowMoves: true });
  const answers = await Promise.all([send(link), send(link), send(link)]);
  const page = { kind: "redirect", url: stripe.sessions[0]?.url };
  assert.deepEqual(answers, [page, page, page]);
  assert.equal(stripe.sessions.length, 1);
  assert.deepEqual(seen, ["opening", "opening", stripe.sessions[0]?.id, stripe.sessions[0]?.id]);
  assert.equal((await attemptOf(id))?.attempt, 1);
});

for (const [name, n, patch, quote] of [
  ["that expired", 7203, { status: "expired" }],
  ["for another plan", 7213, { metadataPriceId: "egghead-pro-annual", totalCents: 25000 }],
  [
    "under a sale extended since",
    7215,
    { discountKey: OLD_SALE.key, quote: OLD_SALE, totalCents: 2000 },
    EXTENDED_SALE,
  ],
] as [string, number, Partial<StripeSession>, typeof SIGNUP_QUOTE?][])
  void test(`the same click while the first one replaces a session ${name}: both get the new one`, async () => {
    const id = hmac(n);
    const seen: string[] = [];
    // The first click goes on only once the repeat has seen the old session, and
    // makes the new one only once the repeat has seen none.
    const hold = { until: "" };
    const seenBy = (what: string) =>
      until(() => !hold.until || seen.includes(what), `the repeat never saw ${what}`);
    const stripe = fakeStripe({
      beforeRetrieve: () => seenBy(hold.until),
      beforeCreate: () => seenBy("opening"),
      closes: "expired",
    });
    await click(stripe, NOW)(issued(await issue(id)));
    const [first] = stripe.sessions;
    assert.ok(first);
    const old = { ...first, ...patch };
    stripe.sessions[0] = old;
    hold.until = old.id;
    const link = issued(
      await store.issueSignupCheckoutLink(writer, {
        identityHmac: id,
        emailNormalized: `buyer-${id.slice(-4)}@example.invalid`,
        now: minutes(1),
        ...(quote ? { quote } : {}),
      }),
    );
    const reread = async (found: string) => {
      const session = stripe.sessions.find((one) => one.id === found);
      assert.ok(session);
      return session;
    };
    const checks = async (offer?: { readonly key: string }) =>
      offer?.key === OLD_SALE.key
        ? OFFER_ENDED
        : { ...MONTHLY, ...(offer ? { discountKey: offer.key } : {}) };
    const quotedCents = quote ? "2000" : "2500";
    const send = click(stripe, minutes(1), { seen, reread, checks, quotedCents, rowMoves: true });
    const answers = await Promise.all([send(link), send(link)]);
    assert.equal(stripe.sessions.length, 2);
    const page = { kind: "redirect", url: stripe.sessions[1]?.url };
    assert.deepEqual(answers, [page, page]);
    assert.equal(stripe.sessions[0]?.status, "expired");
    assert.equal(stripe.sessions[1]?.discountKey, quote?.key);
    // The repeat saw the old session on record, then none, then the new one.
    assert.deepEqual([...new Set(seen)], [old.id, "opening", stripe.sessions[1]?.id]);
  });

void test("the same click after payment: already paid, before and after delivery", async () => {
  const id = hmac(7204);
  const stripe = fakeStripe();
  const link = issued(await issue(id));
  await click(stripe, NOW)(link);
  const [open] = stripe.sessions;
  assert.ok(open);
  stripe.sessions[0] = { ...open, status: "complete" };
  assert.deepEqual(await click(stripe, NOW)(link), ALREADY_PAID);
  await mapInOrder(["fulfilled", "parked", "paid_pending"], async (state) => {
    await db.query("UPDATE egghead_NativeSignupIntent SET state = ? WHERE identityHmac = ?", [
      state,
      id,
    ]);
    assert.deepEqual(await click(stripe, NOW)(link), ALREADY_PAID, state);
  });
  // Another kind of checkout owns the row now: nothing here to lead to.
  await mapInOrder(["started", "pay_opening", "pay_open", "pay_expired"], async (state) => {
    await db.query("UPDATE egghead_NativeSignupIntent SET state = ? WHERE identityHmac = ?", [
      state,
      id,
    ]);
    assert.deepEqual(await click(stripe, NOW)(link), EXPIRED_LINK, state);
  });
  assert.equal(stripe.sessions.length, 1);
});

void test("the same click on a session it can't use opens, closes and replaces nothing", async () => {
  const id = hmac(7205);
  const stripe = fakeStripe();
  const link = issued(await issue(id));
  const page = await click(stripe, NOW)(link);
  const before = await everything(id);
  const [open] = stripe.sessions;
  assert.ok(open);
  const other = "00000000-0000-4000-8000-000000000000";
  // The first click takes one with ten minutes left, and its repeats count from then.
  const closing = NOW.getTime() / 1000 + 10 * 60;
  const unusable: [string, Partial<StripeSession>][] = [
    ["expired", { status: "expired" }],
    ["no page", { url: null }],
    ["another intent's", { metadataIntentId: other }],
    ["another intent's reference", { clientReferenceId: other }],
    ["another intent's, paid", { metadataIntentId: other, status: "complete" }],
    ["another plan", { metadataPriceId: "egghead-pro-annual" }],
    ["another Stripe Price", { metadataStripePriceId: "price_monthly_old" }],
    ["another offer than it says", { discountKey: null }],
    ["another price", { totalCents: 2000 }],
    ["about to close", { expiresAt: closing - 1 }],
  ];
  await mapInOrder(unusable, async ([name, patch]) => {
    stripe.sessions[0] = { ...open, ...patch };
    assert.deepEqual(await click(stripe, NOW)(link), EXPIRED_LINK, name);
    // If the first click sent an email instead, this isn't an expired link.
    const known = click(stripe, NOW, { route: "existing_cb_account" });
    assert.deepEqual(await known(link), { kind: "check_email" }, name);
  });
  stripe.sessions[0] = { ...open, expiresAt: closing };
  assert.deepEqual(await click(stripe, NOW)(link), page);
  assert.deepEqual(await click(stripe, new Date(NOW.getTime() + 118_000))(link), page);
  // A card was tried there, so even one about to close is this buyer's.
  stripe.sessions[0] = { ...open, expiresAt: 0, paymentStarted: true };
  assert.deepEqual(await click(stripe, NOW)(link), page);
  // From test mode on a live site, or the other way round: an error, never a page.
  stripe.sessions[0] = { ...open, livemode: true };
  await assert.rejects(click(stripe, NOW)(link), /Invalid Stripe checkout session/);
  stripe.sessions[0] = open;
  // The same if Stripe answers with a session nobody asked for.
  const swapped = async () => ({ ...open, id: "cs_test_other" });
  await assert.rejects(
    click(stripe, NOW, { reread: swapped })(link),
    /Invalid Stripe checkout session/,
  );
  const annual = { priceId: "egghead-pro-annual", quotedCents: "25000" };
  assert.deepEqual(await click(stripe, NOW, annual)(link), EXPIRED_LINK);
  assert.equal(await everything(id), before);
  assert.equal(stripe.sessions.length, 1);
  assert.deepEqual(stripe.alerts, []);
});

void test("only the link that was spent leads back: not a replaced, older, forged or erased one", async () => {
  const id = hmac(7206);
  const stripe = fakeStripe();
  const older = issued(await issue(id));
  const spent = issued(await issue(id));
  const page = await click(stripe, NOW)(spent);
  assert.equal(page.kind, "redirect");
  // Same intent id, other secret.
  const forged = `${spent.split(".")[0]}.${"A".repeat(43)}`;
  await mapInOrder([older, forged, "not-a-link"], async (link) => {
    assert.deepEqual(await click(stripe, NOW)(link), EXPIRED_LINK);
  });
  // A newer link sent meanwhile replaces it, and leads to the same session itself.
  const newer = issued(await issue(id, minutes(1)));
  assert.deepEqual(await click(stripe, minutes(1))(spent), EXPIRED_LINK);
  assert.deepEqual(await click(stripe, minutes(1))(newer), page);
  assert.deepEqual(await click(stripe, minutes(1))(newer), page);
  assert.deepEqual(await click(stripe, minutes(1))(spent), EXPIRED_LINK);
  assert.equal(stripe.sessions.length, 1);
  // Erasing the address takes the mark with the row.
  await db.query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'click-repeat-test')",
    [id],
  );
  await sweep(NOW);
  assert.deepEqual(await tokens(id), []);
  assert.deepEqual(await click(stripe, minutes(1))(newer), EXPIRED_LINK);
});

void test("the same click when the first never recorded a session: wait, or check your email", async () => {
  const id = hmac(7207);
  const stripe = fakeStripe({
    afterCreate: () => {
      throw new Error("connection reset after Stripe replied");
    },
  });
  const link = issued(await issue(id));
  await assert.rejects(click(stripe, NOW)(link));
  const before = await everything(id);
  assert.deepEqual(await click(stripe, NOW)(link), PENDING);
  assert.equal(await everything(id), before);
  assert.equal(stripe.sessions.length, 1);
  // The first click found an account and emailed that person instead.
  const known = hmac(7208);
  const knownLink = issued(await issue(known));
  const send = click(stripe, NOW, { route: "existing_cb_account" });
  assert.deepEqual(await send(knownLink), { kind: "check_email" });
  assert.deepEqual(await send(knownLink), { kind: "check_email" });
  // An address already cleared from the row can't be routed.
  await db.query("UPDATE egghead_NativeSignupIntent SET email = NULL WHERE identityHmac = ?", [
    known,
  ]);
  assert.deepEqual(await send(knownLink), PENDING);
  assert.equal(stripe.sessions.length, 1);
});

for (const timing of ["before pin", "during pin", "session_open"] as const) {
  void test(`a discounted reissue ${timing} preserves the original order and the new link`, async () => {
    const identityHmac = hmac(timing === "before pin" ? 143 : timing === "during pin" ? 144 : 145);
    const first = await claim(issued(await issue(identityHmac)));
    assert.ok(first);
    const quote = {
      selection: "coupon:NEW",
      key: "b".repeat(64),
      interval: "monthly",
      total: 2000,
    } as const;
    const reissue = () =>
      store.issueSignupCheckoutLink(writer, {
        identityHmac,
        emailNormalized: first.emailNormalized,
        now: NOW,
        quote,
      });
    const sessionId = "cs_test_original";
    const issueAndPin = async () => {
      if (timing === "during pin") {
        const [link, pinned] = await Promise.all([reissue(), pin(first)]);
        assert.equal(pinned, true);
        return issued(link);
      }
      if (timing === "session_open") {
        assert.equal(await pin(first), true);
        assert.equal(await record(first, sessionId), true);
        return issued(await reissue());
      }
      const link = issued(await reissue());
      assert.equal(await pin(first), true);
      return link;
    };
    const link = await issueAndPin();
    assert.equal(await pin(first), false);
    assert.deepEqual(store.readSignupOrder((await orderOf(identityHmac)) ?? null), {
      quote,
      linkHash: store.parseSignupLinkToken(link)?.secretHash,
      order: MONTHLY,
    });
    if (timing !== "session_open") assert.equal(await record(first, sessionId), true);
    assert.deepEqual(await store.reviewSignupQuote(writer, link, NOW), quote);
    const next = await claim(link);
    assert.deepEqual(next?.step, { kind: "reuse", sessionId });
    assert.deepEqual(next?.quote, quote);
    assert.deepEqual(store.readSignupOrder((await orderOf(identityHmac)) ?? null).order, MONTHLY);
    assert.equal(await claim(link), null);
  });
}

void test("replacing an attempt preserves a newer unclicked discount link through checkout", async () => {
  const identityHmac = hmac(142);
  const first = await claim(issued(await issue(identityHmac)));
  assert.ok(first);
  assert.equal(await pin(first), true);
  const quote = {
    selection: "coupon:NEW",
    key: "b".repeat(64),
    interval: "monthly",
    total: 2000,
  } as const;
  const link = issued(
    await store.issueSignupCheckoutLink(writer, {
      identityHmac,
      emailNormalized: first.emailNormalized,
      now: NOW,
      quote,
    }),
  );
  const replacement = await store.beginSignupCheckoutAttempt(writer, { claimed: first, now: NOW });
  assert.ok(replacement);
  const pending = { quote, linkHash: store.parseSignupLinkToken(link)?.secretHash };
  assert.deepEqual(store.readSignupOrder((await orderOf(identityHmac)) ?? null), {
    ...pending,
    order: null,
  });
  const order = { ...MONTHLY, discountKey: quote.key };
  const pinReplacement = () =>
    store.pinSignupCheckoutOrder(writer, { claimed: replacement, order, now: NOW });
  assert.equal(await pinReplacement(), true);
  assert.equal(await pinReplacement(), false);
  assert.deepEqual(store.readSignupOrder((await orderOf(identityHmac)) ?? null), {
    ...pending,
    order,
  });
  assert.deepEqual(await store.reviewSignupQuote(writer, link, NOW), quote);
  const stripe = fakeStripe();
  const sessionId = await stripe.create(replacement, order, undefined);
  assert.ok(sessionId);
  assert.equal(await record(replacement, sessionId), true);
  assert.deepEqual(await click(stripe, NOW)(link), {
    kind: "redirect",
    url: stripe.sessions[0]?.url,
  });
  assert.equal(stripe.sessions.length, 1);
  assert.equal(await claim(link), null);
  assert.equal(await store.reviewSignupQuote(writer, link, NOW), null);
});

for (const inFlight of [true, false]) {
  void test(`an invisible discounted create ${inFlight ? "blocks a new coupon before" : "allows a new coupon after"} Stripe expiry`, async () => {
    const identityHmac = hmac(inFlight ? 140 : 141);
    const first = await claim(issued(await issue(identityHmac)));
    assert.ok(first);
    const order = { ...MONTHLY, discountKey: "a".repeat(64) };
    assert.equal(
      await store.pinSignupCheckoutOrder(writer, { claimed: first, order, now: NOW }),
      true,
    );
    const deadline = Math.floor(Date.now() / 1000) + (inFlight ? 3600 : -1);
    assert.equal(await store.reserveSignupSessionExpiry(writer, first, deadline), true);
    assert.equal(
      await store.beginSignupCheckoutAttempt(writer, {
        claimed: first,
        now: NOW,
        condition: "unsent",
      }),
      null,
    );
    const quote = {
      selection: "coupon:NEW",
      key: "b".repeat(64),
      interval: "monthly",
      total: 2000,
    } as const;
    const next = await store.issueSignupCheckoutLink(writer, {
      identityHmac,
      emailNormalized: first.emailNormalized,
      now: NOW,
      quote,
    });
    const stripe = fakeStripe();
    const result = await click(stripe, NOW)(issued(next));
    if (inFlight) {
      assert.deepEqual(result, { kind: "refused", reason: "checkout-pending" });
      assert.equal(stripe.sessions.length, 0);
      assert.deepEqual(store.readSignupOrder((await orderOf(identityHmac)) ?? null).order, order);
    } else {
      assert.equal(result.kind, "redirect");
      assert.equal(stripe.sessions.length, 1);
      assert.equal(stripe.sessions[0]?.discountKey, quote.key);
      assert.equal((await attemptOf(identityHmac))?.attempt, 2);
    }
  });
}

void test("a create interrupted after Stripe accepted it is replayed by the next click: one session", async () => {
  const id = hmac(107);
  let interrupt = true;
  const stripe = fakeStripe({
    afterCreate: () => {
      if (interrupt) throw new Error("connection reset after Stripe replied");
    },
  });
  await assert.rejects(click(stripe, NOW)(issued(await issue(id))));
  assert.equal((await attemptOf(id))?.state, "opening");
  interrupt = false;
  const later = new Date(NOW.getTime() + 60_000);
  const next = await click(stripe, later)(issued(await issue(id, later)));
  assert.equal(stripe.sessions.length, 1);
  assert.deepEqual(next, { kind: "redirect", url: stripe.sessions[0]?.url });
  assert.equal((await attemptOf(id))?.state, "session_open");
  assert.equal((await attemptOf(id))?.sessionId, stripe.sessions[0]?.id);
});

void test("two fresh links, the first create still in flight: both clicks land on the one session", async () => {
  const id = hmac(108);
  let resolveGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
  const release = () => resolveGate?.();
  // Only the first create waits, so the second click's replay runs first.
  let creates = 0;
  const stripe = fakeStripe({ beforeCreate: async () => (creates++ === 0 ? gate : undefined) });
  const firstClick = click(stripe, NOW)(issued(await issue(id)));
  // Let the first click claim, pin and reach Stripe before the second start.
  await until(() => creates > 0, "the first click never reached Stripe");
  const later = new Date(NOW.getTime() + 60_000);
  const second = await click(stripe, later)(issued(await issue(id, later))).finally(release);
  const first = await firstClick;
  assert.equal(second.kind, "redirect");
  assert.deepEqual(first, second);
  assert.equal(stripe.sessions.length, 1);
  assert.equal((await attemptOf(id))?.sessionId, stripe.sessions[0]?.id);
  // Afterwards a new link reuses the one session.
  const third = await click(stripe, later)(issued(await issue(id, later)));
  assert.deepEqual(third, first);
  assert.equal(stripe.sessions.length, 1);
});

void test(
  "two clicks on a session about to close: one replacement is recorded, and the slower click opens nothing",
  { timeout: 30_000 },
  async (t) => {
    const id = hmac(197);
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start);
    let resolveGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    let reachedClose: (() => void) | undefined;
    const closing = new Promise<void>((resolve) => {
      reachedClose = resolve;
    });
    const stripe = fakeStripe({ closes: "expired" });
    // Only the slow click's close waits, so the quick one replaces the session first.
    const held = {
      ...stripe,
      expire: async (sessionId: string) => {
        reachedClose?.();
        await gate;
        return stripe.expire(sessionId);
      },
    };
    const opened = await click(stripe, NOW)(issued(await issue(id)));
    assert.equal(opened.kind, "redirect");
    // 33 of its 35 minutes gone.
    clock.mock.mockImplementation(() => start + 33 * 60_000);
    const later = new Date(NOW.getTime() + 33 * 60_000);
    const slow = click(held, later)(issued(await issue(id, later)));
    // If it never closes the session, go on and fail below instead of hanging.
    await Promise.race([closing, slow]);
    clock.mock.mockImplementation(() => start + 34 * 60_000);
    const soon = new Date(NOW.getTime() + 34 * 60_000);
    const quick = await click(
      stripe,
      soon,
    )(issued(await issue(id, soon))).finally(() => resolveGate?.());
    assert.deepEqual(await slow, { kind: "refused", reason: "checkout-pending" });
    assert.deepEqual(quick, { kind: "redirect", url: stripe.sessions[1]?.url });
    assert.deepEqual(
      stripe.sessions.map((session) => session.status),
      ["expired", "open"],
    );
    assert.deepEqual(await sessionOf(id), {
      state: "session_open",
      attempt: 2,
      sessionId: stripe.sessions[1]?.id,
      sessionExpiresAt: new Date((Math.floor(start / 1000) + (34 + 35) * 60) * 1000),
    });
  },
);

void test("a pinned create that never reached Stripe is replayed at once under the same attempt", async () => {
  const id = hmac(109);
  let fail = true;
  const stripe = fakeStripe({
    beforeCreate: async () => {
      if (fail) throw new Error("request never sent");
    },
  });
  await assert.rejects(click(stripe, NOW)(issued(await issue(id))));
  fail = false;
  const soon = new Date(NOW.getTime() + 60_000);
  const replayed = await click(stripe, soon)(issued(await issue(id, soon)));
  assert.equal(replayed.kind, "redirect");
  assert.equal(stripe.sessions.length, 1);
  assert.equal((await attemptOf(id))?.attempt, 1);
});

void test("a click that died before pinning is replaced at once: no grace window, one session", async () => {
  const id = hmac(111);
  // A claim that opened attempt 1 and stopped before its pin.
  assert.deepEqual((await claim(issued(await issue(id))))?.step, { kind: "open" });
  const stripe = fakeStripe();
  const soon = new Date(NOW.getTime() + 1000);
  const replaced = await click(stripe, soon)(issued(await issue(id, soon)));
  assert.equal(replaced.kind, "redirect");
  assert.equal(stripe.sessions.length, 1);
  assert.equal((await attemptOf(id))?.attempt, 2);
});

void test("r4 p3: past the recorded expiry, Stripe decides: a paid session is already paid, an expired one opens a new attempt", async () => {
  const paidId = hmac(119);
  const stripe = fakeStripe();
  const first = await click(stripe, NOW)(issued(await issue(paidId)));
  assert.equal(first.kind, "redirect");
  // Paid just before it expired; the webhook is late. Locally, it has expired.
  const past = new Date(NOW.getTime() + 3 * DAY);
  const paidSession = stripe.sessions[0];
  assert.ok(paidSession);
  stripe.sessions[0] = { ...paidSession, status: "complete" };
  assert.deepEqual(await click(stripe, past)(issued(await issue(paidId, past))), {
    kind: "refused",
    reason: "already-paid",
  });
  assert.equal(stripe.sessions.length, 1);
  assert.equal((await attemptOf(paidId))?.attempt, 1);
  // Really expired at Stripe: one new attempt and one new payable session.
  const expiredId = hmac(120);
  const other = fakeStripe();
  await click(other, NOW)(issued(await issue(expiredId)));
  const expiredSession = other.sessions[0];
  assert.ok(expiredSession);
  other.sessions[0] = { ...expiredSession, status: "expired" };
  const reopened = await click(other, past)(issued(await issue(expiredId, past)));
  assert.equal(reopened.kind, "redirect");
  assert.equal(other.sessions.length, 2);
  assert.equal((await attemptOf(expiredId))?.attempt, 2);
  assert.equal(other.sessions.filter((session) => session.status === "open").length, 1);
});

/** An intent whose click left a recorded session, two days from its expiry. */
async function abandoned(n: number, sessionId: string) {
  const id = hmac(n);
  const first = await claim(issued(await issue(id)));
  assert.ok(first);
  assert.equal(await pin(first), true);
  assert.equal(await record(first, sessionId), true);
  assert.deepEqual((await sessionOf(id))?.["sessionExpiresAt"], sessionEnd);
  return { id, first };
}
const sessionEnd = new Date(NOW.getTime() + 2 * DAY);
const releaseAt = new Date(sessionEnd.getTime() + store.RELEASE_SETTLE_MS + 1);
type Status = import("../apps/web/src/signup/native-signup-intent-store").RecordedSessionStatus;
type Reader = import("../apps/web/src/signup/native-signup-intent-store").SignupSessionReader;
/** Earlier tests leave their own lapsed attempts behind. Those find a session
 * that reads null, so they only ever count as mismatched.
 */
const readerOf = (status: Reader["status"], find?: Reader["find"]): Reader => ({
  status,
  find: find ?? (async () => ({ id: "cs_test_other", paid: false })),
});
const releaseWith = (statuses: Record<string, Status>, at = releaseAt) =>
  store.releaseExpiredSignupSessions(
    writer,
    at,
    readerOf(async (sessionId) => statuses[sessionId] ?? null),
  );
/** The database's own view, past every parser. */
async function sessionOf(identityHmac: string) {
  const [rows] = await db.query(
    "SELECT state, attempt, sessionId, sessionExpiresAt FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
    [identityHmac],
  );
  return z.array(z.record(z.string(), z.unknown())).parse(rows)[0];
}

void test("a new attempt clears the expiry the last one reserved, so its own can be reserved", async () => {
  const { id, first } = await abandoned(149, "cs_test_last");
  assert.notEqual((await sessionOf(id))?.["sessionExpiresAt"], null);
  const next = await store.beginSignupCheckoutAttempt(writer, { claimed: first, now: NOW });
  assert.ok(next);
  assert.deepEqual(await sessionOf(id), {
    state: "opening",
    attempt: 2,
    sessionId: null,
    sessionExpiresAt: null,
  });
  const deadline = Math.floor(NOW.getTime() / 1000) + 1860;
  assert.equal(await store.reserveSignupSessionExpiry(writer, next, deadline), true);
  // Reserved once: a later expiry is refused and the first one stays.
  assert.equal(await store.reserveSignupSessionExpiry(writer, next, deadline + 60), false);
  assert.deepEqual((await sessionOf(id))?.["sessionExpiresAt"], new Date(deadline * 1000));
  // Reserved, then pinned: the next click can replay exactly this request.
  assert.equal(await pin(next), true);
  assert.deepEqual((await claim(issued(await issue(id))))?.step, {
    kind: "recover",
    order: MONTHLY,
    deadline,
  });
});

// Every checkout reserves before it pins. If one of these statements needed the
// other's column, every buyer would be told their checkout is pending.
for (const [n, condition] of [
  [190, undefined],
  [191, "unpinned"],
  [192, "unsent"],
] as const)
  void test(`reserve needs no pin, pin allows a reserved expiry, and a new attempt (${condition ?? "any"}) clears it`, async () => {
    const id = hmac(n);
    const first = await claim(issued(await issue(id)));
    assert.ok(first);
    assert.equal(await orderOf(id), null);
    const deadline = Math.floor(Date.now() / 1000) + 1860;
    // An attempt can be taken unsent only before it reserves.
    if (condition !== "unsent")
      assert.equal(await store.reserveSignupSessionExpiry(writer, first, deadline), true);
    if (condition !== "unpinned") assert.equal(await pin(first), true);
    const next = await store.beginSignupCheckoutAttempt(writer, {
      claimed: first,
      now: NOW,
      condition,
    });
    assert.ok(next);
    assert.deepEqual(await sessionOf(id), {
      state: "opening",
      attempt: 2,
      sessionId: null,
      sessionExpiresAt: null,
    });
    assert.equal(await orderOf(id), null);
    assert.equal(await store.reserveSignupSessionExpiry(writer, next, deadline), true);
    assert.equal(await pin(next), true);
  });

void test("once reserved and pinned, no click can take the attempt as unsent or unpinned", async () => {
  const id = hmac(196);
  const first = await claim(issued(await issue(id)));
  assert.ok(first);
  const deadline = Math.floor(NOW.getTime() / 1000) + 35 * 60;
  assert.equal(await store.reserveSignupSessionExpiry(writer, first, deadline), true);
  const begin = (condition: "unsent" | "unpinned") =>
    store.beginSignupCheckoutAttempt(writer, { claimed: first, now: NOW, condition });
  // Its create may be on the way from the moment it reserves.
  assert.equal(await begin("unsent"), null);
  assert.equal(await pin(first), true);
  const order = await orderOf(id);
  assert.equal(await begin("unsent"), null);
  assert.equal(await begin("unpinned"), null);
  assert.deepEqual(await sessionOf(id), {
    state: "opening",
    attempt: 1,
    sessionId: null,
    sessionExpiresAt: new Date(deadline * 1000),
  });
  assert.notEqual(order, null);
  assert.equal(await orderOf(id), order);
});

for (const [n, closes, reason] of [
  [193, "expired", "checkout-closed"],
  [194, "complete", "already-paid"],
] as const)
  void test(`a session without the reserved expiry is refused and never recorded, even when its close finds it ${closes}`, async () => {
    const id = hmac(n);
    const builder = { dropsExpiry: true, closes };
    const stripe = fakeStripe(builder);
    const refused = { kind: "refused", reason };
    assert.deepEqual(await click(stripe, NOW)(issued(await issue(id))), refused);
    assert.deepEqual(stripe.alerts, ["signup-session-expiry-mismatch"]);
    assert.equal(stripe.sessions[0]?.status, closes);
    const row = await sessionOf(id);
    assert.deepEqual([row?.["state"], row?.["attempt"], row?.["sessionId"]], ["opening", 1, null]);
    // The next click: still paid, or a new attempt once the builder is right.
    const later = new Date(NOW.getTime() + 60_000);
    const link = issued(await issue(id, later));
    if (closes === "complete") {
      assert.deepEqual(await click(stripe, later)(link), refused);
      assert.equal(stripe.sessions.length, 1);
      return;
    }
    builder.dropsExpiry = false;
    assert.equal((await click(stripe, later)(link)).kind, "redirect");
    assert.equal((await attemptOf(id))?.attempt, 2);
    assert.deepEqual(
      stripe.sessions.map((session) => session.status),
      ["expired", "open"],
    );
    // The new one took its own reserved expiry: no second alert.
    assert.equal(stripe.alerts.length, 1);
    assert.deepEqual(
      (await sessionOf(id))?.["sessionExpiresAt"],
      new Date((stripe.sessions[1]?.expiresAt ?? 0) * 1000),
    );
  });

void test("release: a session Stripe expired leaves session_open for started, and the next click opens a new attempt", async () => {
  const { id, first } = await abandoned(150, "cs_test_expired");
  // Until five minutes past the recorded expiry it is not even read.
  const early = new Date(sessionEnd.getTime() + store.RELEASE_SETTLE_MS);
  assert.equal((await releaseWith({ cs_test_expired: "expired" }, early)).released, 0);
  assert.equal((await attemptOf(id))?.state, "session_open");
  // A new link, unclicked, survives the release with its quote.
  const quote = {
    selection: "coupon:NEW",
    key: "b".repeat(64),
    interval: "monthly",
    total: 2000,
  } as const;
  const link = issued(
    await store.issueSignupCheckoutLink(writer, {
      identityHmac: id,
      emailNormalized: first.emailNormalized,
      now: releaseAt,
      quote,
    }),
  );
  assert.equal((await releaseWith({ cs_test_expired: "expired" })).released, 1);
  assert.deepEqual(await sessionOf(id), {
    state: "started",
    attempt: 1,
    sessionId: null,
    sessionExpiresAt: null,
  });
  assert.deepEqual(await store.reviewSignupQuote(writer, link, releaseAt), quote);
  // Released once: the second run finds nothing.
  assert.equal((await releaseWith({ cs_test_expired: "expired" })).released, 0);
  // The returning buyer gets a fresh session under fresh idempotency keys.
  const stripe = fakeStripe();
  assert.equal((await click(stripe, releaseAt)(link)).kind, "redirect");
  assert.equal(stripe.sessions.length, 1);
  const reopened = await attemptOf(id);
  assert.equal(reopened?.state, "session_open");
  assert.equal(reopened?.attempt, 2);
});

void test("release: every session Stripe does not call expired keeps its intent, counted by why, and none stops the rest", async () => {
  const kept = {
    cs_test_release_paid: await abandoned(151, "cs_test_release_paid"),
    cs_test_release_open: await abandoned(152, "cs_test_release_open"),
    cs_test_release_down: await abandoned(153, "cs_test_release_down"),
    cs_test_release_gone: await abandoned(155, "cs_test_release_gone"),
    cs_test_release_other: await abandoned(156, "cs_test_release_other"),
  };
  // More than a page, all after the failure in key order: `hmac` pads a number.
  const expired = await mapInOrder(
    Array.from({ length: store.RELEASE_PAGE + 2 }, (_, index) => index),
    (index) => abandoned(160 + index, `cs_test_release_expired_${index}`),
  );
  const statuses: Record<string, Status> = {
    cs_test_release_paid: "complete",
    cs_test_release_open: "open",
    cs_test_release_gone: "missing",
  };
  let others = 0;
  const reader = readerOf(async (sessionId) => {
    if (sessionId === "cs_test_release_down") throw new Error("Stripe is unavailable");
    if (sessionId.startsWith("cs_test_release_expired_")) return "expired";
    const status = statuses[sessionId] ?? null;
    if (status === null) others += 1;
    return status;
  });
  const result = await store.releaseExpiredSignupSessions(writer, releaseAt, reader);
  assert.ok(others > 0);
  assert.deepEqual(result, {
    released: store.RELEASE_PAGE + 2,
    moved: 0,
    paid: 1,
    open: 1,
    mismatched: others,
    missing: 1,
    unread: 1,
    unchecked: 0,
    failed: 0,
    capped: false,
  });
  await mapInOrder(Object.entries(kept), async ([sessionId, { id }]) => {
    const row = await attemptOf(id);
    assert.deepEqual([row?.state, row?.sessionId], ["session_open", sessionId]);
  });
  await mapInOrder(expired, async ({ id }) =>
    assert.equal((await attemptOf(id))?.state, "started"),
  );
});

void test("release: a click that replaced the expired session during the Stripe read keeps its new one", async () => {
  const { id, first } = await abandoned(154, "cs_test_replaced");
  const reader = readerOf(async (sessionId) => {
    if (sessionId !== "cs_test_replaced") return null;
    const next = await store.beginSignupCheckoutAttempt(writer, { claimed: first, now: releaseAt });
    assert.ok(next);
    assert.equal(await pin(next, releaseAt), true);
    assert.equal(await record(next, "cs_test_replacement", releaseAt), true);
    return "expired";
  });
  const result = await store.releaseExpiredSignupSessions(writer, releaseAt, reader);
  assert.deepEqual([result.released, result.moved], [0, 1]);
  const row = await attemptOf(id);
  assert.deepEqual(
    [row?.state, row?.attempt, row?.sessionId],
    ["session_open", 2, "cs_test_replacement"],
  );
});

void test("release: a failed write is counted, the rest are still released, and the next run retries it", async () => {
  const rows = await mapInOrder([181, 182, 183], (n) => abandoned(n, `cs_test_write_${n}`));
  const run = (database: typeof writer) =>
    store.releaseExpiredSignupSessions(
      database,
      releaseAt,
      readerOf(async (sessionId) => (sessionId.startsWith("cs_test_write_") ? "expired" : null)),
    );
  const first = await run(flakyWriter(1, () => driverError(1213)));
  assert.deepEqual([first.released, first.failed], [2, 1]);
  const second = await run(writer);
  assert.deepEqual([second.released, second.failed], [1, 0]);
  await mapInOrder(rows, async ({ id }) => assert.equal((await attemptOf(id))?.state, "started"));
});

void test("release: its exact lock and update pass the real writer allowlist, which refuses any other", async () => {
  const { id } = await abandoned(184, "cs_test_allowlist");
  // `writer` sends every statement through this same guarded pool.
  assert.equal((await releaseWith({ cs_test_allowlist: "expired" })).released, 1);
  assert.equal((await attemptOf(id))?.state, "started");
  await assert.rejects(
    getMembershipSqlClient().query(
      "update `egghead_NativeSignupIntent` set `state` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
      ["started", id],
    ),
    /Statement outside the membership writer/,
  );
});

/** An attempt that reserved its expiry and sent its create, but never recorded a session. */
async function unrecorded(n: number, pinned = true) {
  const id = hmac(n);
  const first = await claim(issued(await issue(id)));
  assert.ok(first);
  const deadline = sessionEnd.getTime() / 1000;
  assert.equal(await store.reserveSignupSessionExpiry(writer, first, deadline), true);
  if (pinned) assert.equal(await pin(first), true);
  return { id, first };
}

void test("release: an attempt that never recorded its session is looked up, and one paid at Stripe is counted", async (t) => {
  const rows = {
    paid: await unrecorded(200),
    open: await unrecorded(201),
    down: await unrecorded(202),
    none: await unrecorded(203),
    expired: await unrecorded(204),
    unpinned: await unrecorded(205, false),
    unmailed: await unrecorded(206),
    raced: await unrecorded(207),
    garbled: await unrecorded(208),
    unknown: await unrecorded(209),
  };
  // An order from another release: sent, perhaps paid, and unreadable here.
  await mapInOrder(
    [
      [rows.garbled.id, "not json"],
      [rows.unknown.id, JSON.stringify({ ...MONTHLY, seats: 1 })],
    ],
    (values) =>
      db.query("UPDATE egghead_NativeSignupIntent SET attemptOrder = ? WHERE identityHmac = ?", [
        values[1],
        values[0],
      ]),
  );
  t.after(() =>
    db.query("DELETE FROM egghead_NativeSignupIntent WHERE identityHmac IN (?)", [
      Object.values(rows).map(({ id }) => id),
    ]),
  );
  await db.query("UPDATE egghead_NativeSignupIntent SET email = NULL WHERE identityHmac = ?", [
    rows.unmailed.id,
  ]);
  const names = new Map(Object.entries(rows).map(([name, row]) => [row.first.intentId, name]));
  const asked: string[] = [];
  // Other tests' lapsed rows, each settled as mismatched and left alone.
  const strangers: string[] = [];
  const reader = readerOf(
    async (sessionId) => {
      // A paid one is settled by the lookup, whoever's attempt it was.
      assert.notEqual(sessionId, "cs_test_paid");
      if (sessionId === "cs_test_open") return "open";
      if (sessionId === "cs_test_expired") return "expired";
      strangers.push(sessionId);
      return null;
    },
    async (attempt, order) => {
      const name = names.get(attempt.intentId);
      if (!name) return { id: "cs_test_other", paid: false };
      asked.push(name);
      assert.equal(attempt.attempt, 1);
      assert.deepEqual(order, MONTHLY);
      assert.ok(attempt.emailNormalized.endsWith("@example.invalid"));
      if (name === "down") throw new Error("Stripe is unavailable");
      if (name === "raced")
        assert.ok(
          await store.beginSignupCheckoutAttempt(writer, {
            claimed: rows.raced.first,
            now: releaseAt,
          }),
        );
      if (name === "none" || name === "raced") return null;
      return { id: `cs_test_${name}`, paid: name === "paid" };
    },
  );
  const early = await store.releaseExpiredSignupSessions(
    writer,
    new Date(sessionEnd.getTime() + store.RELEASE_SETTLE_MS),
    reader,
  );
  assert.equal(early.released, 0);
  assert.deepEqual(asked, []);
  strangers.length = 0;
  const result = await store.releaseExpiredSignupSessions(writer, releaseAt, reader);
  assert.deepEqual(result, {
    // None of these rows.
    mismatched: strangers.length,
    released: 3,
    moved: 1,
    paid: 1,
    open: 1,
    missing: 0,
    unread: 3,
    unchecked: 1,
    failed: 0,
    capped: false,
  });
  // No order means nothing was sent, and no address means nothing to ask with.
  assert.deepEqual(asked, ["paid", "open", "down", "none", "expired", "raced"]);
  const states = await mapInOrder(Object.values(rows), async ({ id }) => {
    const row = await attemptOf(id);
    return `${row?.state} ${row?.attempt}`;
  });
  assert.deepEqual(states, [
    "opening 1",
    "opening 1",
    "opening 1",
    "started 1",
    "started 1",
    "started 1",
    "opening 1",
    "opening 2",
    "opening 1",
    "opening 1",
  ]);
});

void test("release: a paid intent outlives retention for 30 days so its delivery can be resent; a missing one goes in a week", async () => {
  const recorded = await abandoned(210, "cs_test_held");
  const opening = await unrecorded(211);
  const missing = await abandoned(212, "cs_test_vanished");
  const run = (at: Date) =>
    store.releaseExpiredSignupSessions(
      writer,
      at,
      readerOf(
        async (sessionId) => {
          if (sessionId === "cs_test_held") return "complete";
          return sessionId === "cs_test_vanished" ? "missing" : null;
        },
        async ({ intentId }) =>
          intentId === opening.first.intentId
            ? { id: "cs_test_unrecorded", paid: true }
            : { id: "cs_test_other", paid: false },
      ),
    );
  const first = await run(releaseAt);
  assert.deepEqual([first.paid, first.missing, first.failed], [2, 1, 0]);
  const held = new Date(sessionEnd.getTime() + NATIVE_SIGNUP_PARKED_RETENTION_MS);
  const expiry = async (id: string) => (await intent(id))?.expiresAt;
  const heldText = held.toISOString().replace("T", " ").replace("Z", "");
  assert.equal(await expiry(recorded.id), heldText);
  assert.equal(await expiry(opening.id), heldText);
  // The hold is set once, from the session's own expiry: a run a week later
  // holds both again and moves neither.
  const week = new Date(sessionEnd.getTime() + NATIVE_SIGNUP_RETENTION_GRACE_MS + 1000);
  assert.equal((await run(week)).paid, 2);
  assert.equal(await expiry(recorded.id), heldText);
  assert.equal(await expiry(opening.id), heldText);
  await sweep(week);
  assert.equal((await attemptOf(recorded.id))?.state, "session_open");
  assert.equal((await attemptOf(opening.id))?.state, "opening");
  assert.equal(await attemptOf(missing.id), null);
  await sweep(new Date(held.getTime() + NATIVE_SIGNUP_RETENTION_GRACE_MS + 1000));
  assert.equal(await attemptOf(recorded.id), null);
  assert.equal(await attemptOf(opening.id), null);
});

void test("release: 500 held rows never hide a newer paid one, and a row held mid-run counts once", async (t) => {
  const clean = () => db.query("DELETE FROM egghead_NativeSignupIntent WHERE email LIKE 'crowd-%'");
  t.after(clean);
  const crowd = (count: number, label: "a" | "b", ends: Date, expires: Date) =>
    db.query(
      `INSERT INTO egghead_NativeSignupIntent
         (identityHmac, intentId, email, state, attempt, sessionId, sessionExpiresAt, expiresAt)
       VALUES ?`,
      [
        Array.from({ length: count }, (_, n) => [
          `f${label}${String(n).padStart(62, "0")}`,
          randomUUID(),
          `crowd-${label}-${n}@example.invalid`,
          "session_open",
          1,
          `cs_test_crowd_${label}_${n}`,
          ends,
          expires,
        ]),
      ],
    );
  const heldUntil = (ends: Date) => new Date(ends.getTime() + NATIVE_SIGNUP_PARKED_RETENTION_MS);
  const run = async () => {
    const reads: string[] = [];
    const reader = readerOf(async (sessionId) => {
      if (!sessionId.startsWith("cs_test_crowd_")) return null;
      reads.push(sessionId);
      return "complete";
    });
    const result = await store.releaseExpiredSignupSessions(writer, releaseAt, reader);
    assert.equal(new Set(reads).size, reads.length);
    assert.equal(result.paid, reads.length);
    return { result, newer: reads.filter((id) => id.startsWith("cs_test_crowd_b_")).length };
  };
  /** Rows still open and held until exactly their session's own deadline. */
  const held = async (label: "a" | "b", ends: Date) => {
    const [found] = await db.query(
      "SELECT COUNT(*) AS n FROM egghead_NativeSignupIntent WHERE email LIKE ? AND state = 'session_open' AND expiresAt = ?",
      [`crowd-${label}-%`, heldUntil(ends)],
    );
    return z.array(z.object({ n: z.coerce.number() })).parse(found)[0]?.n;
  };
  // An outage two days ago left 500 paid rows, each held. Twelve more are paid
  // since. Their sessions expired later and their keys sort last.
  const outage = new Date(sessionEnd.getTime() - 2 * DAY);
  await crowd(500, "a", outage, heldUntil(outage));
  await crowd(12, "b", sessionEnd, new Date(releaseAt.getTime() + DAY));
  const crowded = await run();
  assert.equal(crowded.result.capped, true);
  assert.equal(crowded.newer, 12);
  assert.equal(await held("b", sessionEnd), 12);
  // The run held most of the old ones again. All 500 are as they were.
  assert.ok(crowded.result.paid > 400);
  assert.equal(await held("a", outage), 500);
  // Alone, the same twelve take two pages. The first ten move back as they are
  // held, so the run meets them again and must not count them twice.
  await clean();
  await crowd(12, "b", sessionEnd, new Date(releaseAt.getTime() + DAY));
  const alone = await run();
  assert.deepEqual([alone.result.capped, alone.result.paid, alone.newer], [false, 12, 12]);
  assert.equal(await held("b", sessionEnd), 12);
});

void test("release: one run stops at 500 rows and says so, since rows it cannot settle hide the rest", async (t) => {
  t.after(() => db.query("DELETE FROM egghead_NativeSignupIntent WHERE email LIKE 'bulk-%'"));
  // After every other row in this suite: `hmac` pads small numbers with zeros.
  await db.query(
    `INSERT INTO egghead_NativeSignupIntent
       (identityHmac, intentId, email, state, attempt, sessionId, sessionExpiresAt, expiresAt)
     SELECT CONCAT('f', LPAD(n, 63, '0')), UUID(), CONCAT('bulk-', n, '@example.invalid'),
            'session_open', 1, CONCAT('cs_test_bulk_', n), ?, ?
     FROM (SELECT a.d * 100 + b.d * 10 + c.d AS n FROM
       (SELECT 0 AS d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5) a,
       (SELECT 0 AS d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) b,
       (SELECT 0 AS d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) c) numbers`,
    [sessionEnd, new Date(releaseAt.getTime() + DAY)],
  );
  // Last of all by key, but it is paid and would be deleted first.
  const paidId = "f".repeat(64);
  const paidEnd = new Date(sessionEnd.getTime() - 60 * 60 * 1000);
  await db.query(
    `INSERT INTO egghead_NativeSignupIntent
       (identityHmac, intentId, email, state, attempt, sessionId, sessionExpiresAt, expiresAt)
     VALUES (?, UUID(), 'bulk-paid@example.invalid', 'session_open', 1, 'cs_test_paid_first', ?, ?)`,
    [paidId, paidEnd, new Date(releaseAt.getTime() + DAY - 60 * 60 * 1000)],
  );
  const reads: string[] = [];
  const run = (kept: Status) => {
    reads.length = 0;
    const reader = readerOf(async (sessionId) => {
      reads.push(sessionId);
      if (sessionId === "cs_test_paid_first") return "complete";
      if (sessionId === "cs_test_bulk_599") return "expired";
      return sessionId.startsWith("cs_test_bulk_") ? kept : null;
    });
    return store.releaseExpiredSignupSessions(writer, releaseAt, reader);
  };
  // 599 rows stay open ahead of the one expired row. It is never reached, so
  // the run must report the cap: the job alerts on it.
  const stuck = await run("open");
  assert.deepEqual([stuck.released, stuck.capped], [0, true]);
  // The paid one is read before them all, and held.
  assert.equal(stuck.paid, 1);
  assert.equal(
    (await intent(paidId))?.expiresAt,
    new Date(paidEnd.getTime() + NATIVE_SIGNUP_PARKED_RETENTION_MS)
      .toISOString()
      .replace("T", " ")
      .replace("Z", ""),
  );
  assert.equal(reads.length, store.RELEASE_MAX_ROWS);
  const bulk = reads.filter((id) => id.startsWith("cs_test_bulk_"));
  assert.deepEqual(
    bulk,
    bulk.map((_, index) => `cs_test_bulk_${index}`),
  );
  // Once those settle, one run and the next finish the backlog.
  const first = await run("expired");
  assert.equal(reads.length, store.RELEASE_MAX_ROWS);
  assert.equal(first.capped, true);
  const second = await run("expired");
  assert.equal(second.capped, false);
  assert.equal(first.released + second.released, 600);
});

void test("PR 172 H6: recording a session never shortens an expiry a start refreshed since the claim", async () => {
  const id = hmac(6001);
  const claimed = await claim(issued(await issue(id)));
  assert.ok(claimed);
  if (!claimed) return;
  // A start refreshed the intent after this click claimed it.
  await db.query("UPDATE egghead_NativeSignupIntent SET expiresAt = ? WHERE identityHmac = ?", [
    "2026-12-20 12:00:00.000",
    id,
  ]);
  // The session lasts two days: shorter than the refreshed expiry.
  assert.equal(await record(claimed, "cs_test_h6"), true);
  assert.deepEqual(await attemptOf(id), {
    state: "session_open",
    attempt: 1,
    sessionId: "cs_test_h6",
    expiresAt: "2026-12-20 12:00:00.000",
  });
  // A session that outlasts the row still extends it.
  const other = hmac(6002);
  const second = await claim(issued(await issue(other)));
  assert.ok(second);
  if (!second) return;
  assert.equal(await record(second, "cs_test_h6b"), true);
  assert.equal((await attemptOf(other))?.expiresAt, "2026-12-17 12:00:00.000");
});

// The new payment writer shares the existing physical signup schema and pool.
const { reservePaymentAttempt, advancePaymentAttempt, pinTeamExpiry } =
  await import("../apps/web/src/subscriptions/team-attempt-store");
const { paymentKeys } = await import("../apps/web/src/subscriptions/team-attempt");
const { runNativeSignupRetention } =
  await import("../apps/web/src/inngest/native-signup-retention");
const single = {
  kind: "individual",
  mode: "test",
  interval: "monthly",
  country: "US",
  pinnedPrice: "price_monthly",
  totalCents: 2500,
  discountKey: null,
} as const;
function team(quantity = 5, interval = "annual"): PaymentOrder {
  const quote = quoteTeam(
    { interval, quantity },
    { mode: "test", country: "US", pinnedPrice: "price_" + interval },
  );
  assert.ok(quote);
  return { kind: "team", quote };
}
async function paymentBuyer(label: string) {
  process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = "synthetic-payment-fixture-key";
  const email = `payment-${label}@example.invalid`;
  const id = await signupIdentityHmac(email);
  const userId = "buyer-" + label;
  const organizationId =
    "egghead-personal-org:" + createHash("sha256").update(userId).digest("hex");
  const register = async () => {
    await db.query("INSERT INTO egghead_User (id,email) VALUES (?,?)", [userId, email]);
    await db.query(
      "INSERT INTO egghead_Organization (id,name,personalOrganizationUserId) VALUES (?,?,?)",
      [organizationId, "egghead-personal:" + userId, userId],
    );
    await db.query(
      "INSERT INTO egghead_OrganizationMembership (id,organizationId,userId,invitedById) VALUES (?,?,?,?)",
      ["om-" + userId, organizationId, userId, userId],
    );
  };
  const signed = (order: PaymentOrder, now = NOW) =>
    reservePaymentAttempt(writer, {
      buyer: { kind: "signed", userId, organizationId },
      email: " " + email.toUpperCase() + " ",
      order,
      now,
    });
  const link = async (now = NOW) => issued(await issue(id, now, email));
  const guest = (order: PaymentOrder, linkToken: string, now = NOW) =>
    reservePaymentAttempt(writer, {
      buyer: { kind: "guest", linkToken },
      email,
      order,
      now,
    });
  return { id, email, register, organizationId, signed, guest, link };
}
function observation(
  attempt: PaymentAttempt,
  status: PaymentObservation["status"] = "open",
): PaymentObservation {
  const { order, id, orderKey } = attempt.pin;
  return {
    attemptId: id,
    orderKey,
    sessionId: "cs_test_" + id,
    status,
    paymentStatus: status === "complete" ? "paid" : "unpaid",
    quantity: order.quantity,
    totalCents: order.totalCents,
    pinnedPrice: order.pinnedPrice,
    mode: order.mode,
    currency: "usd",
  };
}
const observe = (attempt: PaymentAttempt, session: PaymentObservation) =>
  advancePaymentAttempt(writer, attempt, { kind: "readback", session }, NOW);
const late = new Date(NOW.getTime() + 50 * DAY);
const sweepPayments = () =>
  runNativeSignupRetention({
    writesAllowed: () => true,
    ready: async () => true,
    sweep: store.sweepNativeSignupIntents,
    now: () => late,
  });

void test("one normalized buyer, four competing checkout paths and a stale guest link", async () => {
  const b = await paymentBuyer("race");
  const link = await b.link();
  await b.register();
  const results = await Promise.all([
    b.guest(team(), link),
    b.signed(team()),
    b.guest(single, link),
    b.signed(single),
  ]);
  const starts = results.filter((result) => result.kind === "create");
  assert.equal(starts.length, 1);
  const winner = starts[0];
  assert.ok(winner && winner.kind === "create");
  assert.equal(winner.attempt.identityHmac, b.id);
  assert.equal((await attemptOf(b.id))?.attempt, 1);
  assert.equal(await claim(link), null);
  assert.equal((await issue(b.id, NOW, b.email)).kind, "fulfilled");
  assert.equal((await intent(b.id))?.email, null);
  assert.equal(await observe(winner.attempt, observation(winner.attempt)), "pay_open");
});

void test("guarded team readback commits the session, open state and provider expiry together", async () => {
  const buyer = await paymentBuyer("provider-expiry");
  await buyer.register();
  const start = await buyer.signed(team());
  assert.equal(start.kind, "create");
  const expiresAt = Math.floor(NOW.getTime() / 1000) + 1800;
  const session = { ...observation(start.attempt), expiresAt };
  assert.equal(await observe(start.attempt, session), "pay_open");
  const [stored] = await db.query(
    "SELECT state, sessionId, sessionExpiresAt FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
    [buyer.id],
  );
  assert.deepEqual(stored, [
    {
      state: "pay_open",
      sessionId: session.sessionId,
      sessionExpiresAt: new Date(expiresAt * 1000),
    },
  ]);
});

void test("signed-in starts need no tokens, survive lost replies and cannot reuse a timed-out legacy reservation", async () => {
  const b = await paymentBuyer("signed");
  await b.register();
  const starts = await Promise.all(Array.from({ length: 6 }, () => b.signed(team())));
  const first = starts.find((result) => result.kind === "create");
  assert.ok(first && first.kind === "create");
  const { attempt } = first;
  assert.deepEqual(await tokens(b.id), []);
  assert.deepEqual(paymentKeys(attempt), {
    checkout: "egghead-subscription-checkout:" + attempt.pin.id,
  });
  assert.equal(starts.filter((result) => result.kind === "create").length, 1);
  for (const result of starts) {
    assert.ok(result.kind === "create" || result.kind === "recover");
    assert.deepEqual(result.attempt, attempt);
  }
  assert.equal((await b.signed(single)).kind, "blocked");
  assert.equal((await b.signed(team(), late)).kind, "blocked");
  await sweepPayments();
  assert.equal((await attemptOf(b.id))?.state, "pay_opening");
  const session = observation(attempt);
  assert.equal(await observe(attempt, session), "pay_open");
  assert.equal(await observe(attempt, { ...session, sessionId: "cs_test_loser" }), null);
  assert.equal((await b.signed(team(), late)).kind, "inspect");
  assert.equal((await b.signed(team(6))).kind, "expire");
  assert.equal((await b.signed(team(5, "monthly"))).kind, "expire");
  assert.equal(
    await observe(attempt, { ...session, status: "expired", paymentStatus: "paid" }),
    null,
  );
  assert.equal(await observe(attempt, observation(attempt, "expired")), "pay_expired");
  const changed = await b.signed(single);
  assert.ok(changed.kind === "create");
  assert.notEqual(changed.attempt.pin.id, attempt.pin.id);
  assert.equal(await observe(attempt, session), null);
  assert.equal(await observe(changed.attempt, observation(changed.attempt)), "pay_open");
  assert.equal(
    (await b.signed({ ...single, discountKey: "a".repeat(64), totalCents: 1500 })).kind,
    "expire",
  );
  assert.equal((await b.signed({ ...single, country: "CA" })).kind, "expire");
  const legacy = await paymentBuyer("legacy-org");
  await legacy.register();
  await db.query("UPDATE egghead_Organization SET fields = ? WHERE id = ?", [
    JSON.stringify({ stripeSubscriptionCheckout: { version: 2, pendingUntil: 1, token: "test" } }),
    legacy.organizationId,
  ]);
  assert.equal((await legacy.signed(team())).kind, "blocked");
  assert.equal(await intent(legacy.id), null);
});

void test("guest lost create, account race, refresh and daily retention preserve one attempt through review", async () => {
  const b = await paymentBuyer("guest");
  const link = await b.link();
  const first = await b.guest(team(), link);
  assert.ok(first.kind === "create");
  const { attempt } = first;
  assert.equal((await b.guest(team(), link)).kind, "link-unusable");
  const retry = await b.guest(team(), await b.link());
  assert.ok(retry.kind === "recover");
  assert.deepEqual(retry.attempt, attempt);
  assert.deepEqual(paymentKeys(retry.attempt), {
    checkout: `egghead-signup-checkout:${attempt.intentId}:1`,
    customer: `egghead-signup-customer:${attempt.intentId}:1`,
  });
  assert.equal((await b.guest(single, await b.link())).kind, "blocked");
  const stale = await b.link();
  assert.equal(await claim(stale), null);
  await sweepPayments();
  assert.equal((await intent(b.id))?.email, null);
  assert.equal(await orderOf(b.id), attempt.pin.raw);
  assert.equal((await b.guest(team(), await b.link(late), late)).kind, "blocked");
  await b.register();
  assert.equal((await b.signed(team())).kind, "blocked");
  assert.equal(await observe(attempt, observation(attempt)), "pay_open");
  await sweepPayments();
  assert.equal((await attemptOf(b.id))?.state, "pay_open");
  const paid = observation(attempt, "complete");
  assert.equal(await observe(attempt, paid), "paid_pending");
  assert.equal(await observe(attempt, observation(attempt, "expired")), null);
  await sweepPayments();
  assert.equal((await b.signed(single, late)).kind, "blocked");
  assert.equal((await issue(b.id, late, b.email)).kind, "parked");
  const hold = { kind: "parked", sessionId: paid.sessionId } as const;
  assert.equal(await advancePaymentAttempt(writer, attempt, hold, NOW), "pay_parked");
  await sweepPayments();
  assert.equal((await attemptOf(b.id))?.state, "pay_parked");
  assert.equal((await b.signed(team(), late)).kind, "blocked");
  await db.query("INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?, 'fixture')", [
    b.id,
  ]);
  await sweepPayments();
  assert.equal(await intent(b.id), null);
  assert.deepEqual(await tokens(b.id), []);
  assert.equal((await b.signed(team(), late)).kind, "blocked");
});

void test("lost record reply and early paid delivery can only settle the bound attempt once", async () => {
  const b = await paymentBuyer("delivery");
  await b.register();
  const first = await b.signed(single);
  assert.ok(first.kind === "create");
  const { attempt } = first;
  const paid = observation(attempt, "complete");
  const finish = { kind: "fulfilled", sessionId: paid.sessionId } as const;
  assert.equal(await advancePaymentAttempt(writer, attempt, finish, NOW), null);
  assert.deepEqual(await Promise.all([observe(attempt, paid), observe(attempt, paid)]), [
    "paid_pending",
    "paid_pending",
  ]);
  assert.equal(await observe(attempt, observation(attempt)), null);
  assert.equal(
    await advancePaymentAttempt(writer, attempt, { ...finish, sessionId: "wrong" }, NOW),
    null,
  );
  assert.equal(await advancePaymentAttempt(writer, attempt, finish, NOW), "pay_fulfilled");
  assert.equal(await advancePaymentAttempt(writer, attempt, finish, NOW), "pay_fulfilled");
  assert.equal((await b.signed(team())).kind, "blocked");
  await sweepPayments();
  assert.equal(await intent(b.id), null);
});

void test("an unversioned pinned guest order stays individual-only and blocks the new writer", async () => {
  const b = await paymentBuyer("legacy");
  const legacy = await claim(await b.link());
  assert.ok(legacy);
  assert.equal(await pin(legacy), true);
  assert.equal((await b.guest(team(), await b.link())).kind, "blocked");
  assert.deepEqual((await claim(await b.link()))?.step, { kind: "recover", order: MONTHLY });
  assert.equal(await record(legacy, "cs_test_old"), true);
  await b.register();
  assert.equal((await b.signed(team(), late)).kind, "blocked");
});

void test("a link refreshed during provider I/O re-reads the same session, and competing replies cannot replace it", async () => {
  const b = await paymentBuyer("refresh");
  const first = await b.guest(single, await b.link());
  assert.ok(first.kind === "create");
  const refreshed = await b.link();
  const session = observation(first.attempt);
  const results = await Promise.all([
    observe(first.attempt, session),
    observe(first.attempt, { ...session, sessionId: "cs_test_other" }),
  ]);
  assert.equal(results.filter((result) => result === "pay_open").length, 1);
  const inspect = await b.guest(single, refreshed);
  assert.ok(inspect.kind === "inspect");
  assert.equal(inspect.sessionId, (await attemptOf(b.id))?.sessionId);
  assert.deepEqual(inspect.attempt, first.attempt);
  const loser = results[0] === null ? session.sessionId : "cs_test_other";
  assert.equal(
    await observe(first.attempt, { ...session, sessionId: loser, status: "expired" }),
    null,
  );
  assert.equal((await attemptOf(b.id))?.state, "pay_open");
});

void test("a lost commit acknowledgement recovers the committed session and a failed mirror write rolls back both locks", async () => {
  const b = await paymentBuyer("commit");
  await b.register();
  await db.query(
    "CREATE TRIGGER reject_mirror BEFORE UPDATE ON egghead_Organization FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture'",
  );
  try {
    await assert.rejects(b.signed(team()), store.NativeSignupStoreError);
    assert.equal(await intent(b.id), null);
  } finally {
    await db.query("DROP TRIGGER reject_mirror");
  }
  const first = await b.signed(team());
  assert.ok(first.kind === "create");
  const lostReply = new Proxy(writer, {
    get(target, property, receiver) {
      if (property !== "transaction") return Reflect.get(target, property, receiver);
      return async (...args: Parameters<typeof target.transaction>) => {
        await target.transaction(...args);
        throw new Error("fixture lost commit acknowledgement");
      };
    },
  });
  const session = observation(first.attempt);
  await assert.rejects(
    advancePaymentAttempt(lostReply, first.attempt, { kind: "readback", session }, NOW),
    store.NativeSignupStoreError,
  );
  const next = await b.signed(team(), late);
  assert.ok(next.kind === "inspect");
  assert.equal(next.sessionId, session.sessionId);
  assert.deepEqual(next.attempt, first.attempt);
});

const reviewCodes = { reviewer: "support_17", reason: "case_42" };
void test("only verified absence after replay can retire a crashed attempt and its mirror", async () => {
  const b = await paymentBuyer("crash");
  await b.register();
  const start = await b.signed(team());
  assert.ok(start.kind === "create");
  const { attempt } = start;
  const proof = {
    ...reviewCodes,
    outcome: "no_session_created",
    checkoutKey: paymentKeys(attempt).checkout,
    verifiedAt: late,
  } as const;
  const release = () => advancePaymentAttempt(writer, attempt, { kind: "review", proof }, late);
  assert.equal(
    await advancePaymentAttempt(
      writer,
      attempt,
      { kind: "review", proof: { ...proof, verifiedAt: NOW } },
      late,
    ),
    null,
  );
  assert.equal((await b.signed(team(), late)).kind, "blocked");
  assert.equal(await release(), "pay_expired");
  const fresh = await b.signed(team(), late);
  assert.ok(fresh.kind === "create");
  assert.notEqual(paymentKeys(fresh.attempt).checkout, proof.checkoutKey);
  assert.equal(await release(), null);
  assert.equal(await observe(fresh.attempt, observation(fresh.attempt)), "pay_open");
  const later = new Date(late.getTime() + DAY);
  assert.equal(
    await advancePaymentAttempt(
      writer,
      fresh.attempt,
      {
        kind: "review",
        proof: { ...proof, verifiedAt: later, checkoutKey: paymentKeys(fresh.attempt).checkout },
      },
      later,
    ),
    null,
  );
});

void test("a parked payment needs a session-bound audited decision, even after retention", async () => {
  const b = await paymentBuyer("review");
  await b.register();
  const start = await b.signed(team());
  assert.ok(start.kind === "create");
  const { attempt } = start;
  const paid = observation(attempt, "complete");
  assert.equal(await observe(attempt, paid), "paid_pending");
  const park = { kind: "parked", sessionId: paid.sessionId } as const;
  assert.equal(await advancePaymentAttempt(writer, attempt, park, NOW), "pay_parked");
  assert.equal((await b.signed(team(), late)).kind, "blocked");
  const proof = {
    ...reviewCodes,
    outcome: "resume_fulfillment",
    sessionId: paid.sessionId,
  } as const;
  assert.equal(
    await advancePaymentAttempt(
      writer,
      attempt,
      { kind: "review", proof: { ...proof, sessionId: "wrong" } },
      late,
    ),
    null,
  );
  assert.equal(
    await advancePaymentAttempt(writer, attempt, { kind: "review", proof }, late),
    "paid_pending",
  );
  assert.equal((await b.signed(team(), late)).kind, "blocked");
  assert.equal(await advancePaymentAttempt(writer, attempt, park, late), "pay_parked");
  assert.equal(
    await advancePaymentAttempt(
      writer,
      attempt,
      { kind: "review", proof: { ...proof, outcome: "refunded_and_cancelled" } },
      late,
    ),
    "pay_expired",
  );
  assert.equal((await b.signed(team(), late)).kind, "create");
  const [rows] = await db.query(
    "SELECT reviewer,reason,outcome,resolvedAt FROM egghead_PaymentResolution WHERE attemptId=? ORDER BY outcome",
    [attempt.pin.id],
  );
  assert.deepEqual(
    z
      .array(
        z.object({
          reviewer: z.string(),
          reason: z.string(),
          outcome: z.string(),
          resolvedAt: z.date(),
        }),
      )
      .parse(rows),
    ["refunded_and_cancelled", "resume_fulfillment"].map((outcome) => ({
      reviewer: reviewCodes.reviewer,
      reason: reviewCodes.reason,
      outcome,
      resolvedAt: late,
    })),
  );
});

void test("slow preflight cannot consume Stripe's minimum lifetime and retries keep the winner", async () => {
  const b = await paymentBuyer("slow-preflight");
  await b.register();
  const start = await b.signed(team());
  assert.ok(start.kind === "create");
  const afterPreflight = new Date(NOW.getTime() + 120000);
  const first = await pinTeamExpiry(writer, start.attempt, undefined, () => afterPreflight);
  assert.equal(first, afterPreflight.getTime() / 1000 + 35 * 60);
  const retry = await b.signed(team(), afterPreflight);
  assert.ok(retry.kind === "recover");
  assert.equal(
    await pinTeamExpiry(
      writer,
      retry.attempt,
      undefined,
      () => new Date(afterPreflight.getTime() + 25000),
    ),
    first,
  );
  assert.deepEqual(paymentKeys(retry.attempt), paymentKeys(start.attempt));
  assert.equal(await pinTeamExpiry(writer, start.attempt, undefined, () => late), null);
});

void test("a new team attempt after a pinned one holds no expiry, so it is neither stuck nor resolvable early", async () => {
  const MINUTE = 60 * 1000;
  const b = await paymentBuyer("repin");
  await b.register();
  const start = await b.signed(team());
  assert.ok(start.kind === "create");
  const pinned = await pinTeamExpiry(writer, start.attempt, undefined, () => NOW);
  assert.equal(pinned, NOW.getTime() / 1000 + 35 * 60);
  // The pinned create is lost 5 minutes after its expiry.
  const lostAt = new Date(NOW.getTime() + 40 * MINUTE);
  const proof = (attempt: typeof start.attempt, verifiedAt: Date) =>
    ({
      ...reviewCodes,
      outcome: "no_session_created",
      checkoutKey: paymentKeys(attempt).checkout,
      verifiedAt,
    }) as const;
  assert.equal(
    await advancePaymentAttempt(
      writer,
      start.attempt,
      { kind: "review", proof: proof(start.attempt, lostAt) },
      lostAt,
    ),
    "pay_expired",
  );
  const fresh = await b.signed(team(), lostAt);
  assert.ok(fresh.kind === "create");
  assert.ok(fresh.attempt.attempt > start.attempt.attempt);
  const [rows] = await db.query(
    "SELECT state, attemptStartedAt, sessionId, sessionExpiresAt FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
    [fresh.attempt.identityHmac],
  );
  assert.deepEqual(
    z
      .array(
        z.object({
          state: z.string(),
          attemptStartedAt: z.date(),
          sessionId: z.string().nullable(),
          sessionExpiresAt: z.date().nullable(),
        }),
      )
      .parse(rows),
    [{ state: "pay_opening", attemptStartedAt: lostAt, sessionId: null, sessionExpiresAt: null }],
  );
  // Well past the old pin, but only 40 minutes into the new attempt: the old
  // expiry is gone, so the fresh create is neither counted nor resolvable.
  const check = new Date(lostAt.getTime() + 40 * MINUTE);
  const before = await store.countStuckTeamCreates(writer, check);
  assert.equal(
    await advancePaymentAttempt(
      writer,
      fresh.attempt,
      { kind: "review", proof: proof(fresh.attempt, check) },
      check,
    ),
    null,
  );
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET state = 'pay_expired' WHERE identityHmac = ?",
    [fresh.attempt.identityHmac],
  );
  try {
    // With the fresh row out of pay_opening, the count is unchanged: it was never counted.
    assert.deepEqual(await store.countStuckTeamCreates(writer, check), before);
  } finally {
    await db.query(
      "UPDATE egghead_NativeSignupIntent SET state = 'pay_opening' WHERE identityHmac = ?",
      [fresh.attempt.identityHmac],
    );
  }
});

// PR 230 r2 (Astra B4, Opus B3): the real guest port. signupSessionPorts'
// billingElsewhere runs the real checkoutBilling, on real routing
// readers over this schema, with only Stripe stubbed. A lapsed Rails payer's
// ended-only history opens a session only when routing clears the address.
// Every refusal creates neither a guest customer nor a session.
const { signupSessionPorts, runtimeSignupAttemptStore } =
  await import("../apps/web/src/signup/native-signup-checkout-runtime");
const { getMembershipServices } = await import("../apps/web/src/subscriptions/catalog");
const { EGGHEAD_STRIPE_CATALOGUE } = await import("../packages/core/src/egghead-catalogue");
const { signupGuestCustomerMetadata } = await import("../packages/core/src/membership-offer");

void test("guest port: a lapsed Rails payer's ended history opens a session only when routing clears it", async (t) => {
  const env = {
    EGGHEAD_LOCAL_MEMBERSHIP: "true",
    EGGHEAD_SUBSCRIPTION_PRODUCT_ID: "egghead-pro",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-suppression-key-not-a-real-secret",
    EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "a1".repeat(32),
  };
  const previous = new Map(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  try {
    const { legacyIdentityKey, legacyIdentityKeyFingerprint, legacyIdentityHmac } =
      await import("../apps/web/src/signup/legacy-identity-hmac");
    const key = await legacyIdentityKey(process.env);
    await db.query(
      "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, completedAt, keyFingerprint) VALUES ('lii-20261221T120000Z-returner', ?, 4, ?, UTC_TIMESTAMP(3), ?, ?)",
      [
        "0".repeat(64),
        Date.now() - 1000,
        Date.now() - 500,
        await legacyIdentityKeyFingerprint(key),
      ],
    );
    const indexed = async (email: string, live: boolean) =>
      db.query(
        "INSERT INTO egghead_LegacyIdentityIndex (emailHmac, railsUserId, hasLiveRailsSubscription, refreshedAt, sourceRunId, sourceRunSeq) SELECT ?, ?, ?, 1, runId, seq FROM egghead_LegacyIdentityIndexRun WHERE runId = 'lii-20261221T120000Z-returner'",
        [await legacyIdentityHmac(email, key), 5000 + email.length, live ? 1 : 0],
      );
    const suppressed = async (email: string, lifted: boolean) =>
      db.query(
        "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'fixture', ?)",
        [await signupIdentityHmac(email), lifted ? new Date() : null],
      );
    const services = getMembershipServices();
    assert.ok(services && !services.configuration.live);
    const stripe = services.payments.stripe;
    const railsCustomer = "cus_rails_returner";
    const endedPlan = {
      id: "sub_rails_ended",
      customer: railsCustomer,
      status: "canceled",
      ended_at: Math.floor(Date.now() / 1000) - 86_400,
      metadata: {},
      items: {
        data: [{ price: { product: EGGHEAD_STRIPE_CATALOGUE.products[0], id: "price_rails" } }],
        has_more: false,
      },
    };
    const calls = {
      guests: 0,
      sessions: 0,
      railsWrites: 0,
      intent: "",
      email: "",
      customer: "",
    };
    // PR 230 r3 (Astra B1): one address with this many old Rails customers.
    const crowd = (email: string) => {
      const size = /^returner-crowd-(\d+)@/.exec(email)?.[1];
      return size
        ? Array.from({ length: Number(size) }, (_, index) => ({ id: `${railsCustomer}_${index}` }))
        : [{ id: railsCustomer }];
    };
    const refuseWrite = async () => {
      calls.railsWrites += 1;
      throw new Error("no Stripe customer write expected");
    };
    Object.assign(stripe.customers, {
      list: async (query: { email: string }) => ({ data: crowd(query.email), has_more: false }),
      search: async () => ({ data: [], has_more: false }),
      create: async (body: { email: string; metadata: Record<string, string> }) => {
        calls.guests += 1;
        assert.deepEqual(body.metadata, signupGuestCustomerMetadata(calls.intent));
        return { id: "cus_guest_new", email: body.email, metadata: body.metadata };
      },
      retrieve: async (id: string) =>
        id.startsWith(railsCustomer)
          ? { id, balance: calls.email === "returner-owes@example.invalid" ? 500 : 0 }
          : {
              id,
              email: calls.email,
              balance: 0,
              livemode: false,
              metadata: signupGuestCustomerMetadata(calls.intent),
            },
      update: refuseWrite,
      del: refuseWrite,
    });
    Object.assign(stripe.subscriptions, {
      list: async (query: { customer: string; status: string }) => {
        assert.equal(query.status, "all");
        return {
          data: query.customer.startsWith(railsCustomer)
            ? [{ ...endedPlan, id: `sub_${query.customer}`, customer: query.customer }]
            : [],
          has_more: false,
        };
      },
    });
    Object.assign(stripe.invoices, { list: async () => ({ data: [], has_more: false }) });
    const created = new Map<string, object>();
    Object.assign(stripe.checkout.sessions, {
      create: async (body: { customer: string; expires_at: number }) => {
        calls.sessions += 1;
        calls.customer = body.customer;
        const session = {
          id: `cs_test_returner_${calls.sessions}`,
          url: "https://checkout.stripe.com/synthetic",
          status: "open",
          livemode: false,
          expires_at: body.expires_at,
          client_reference_id: calls.intent,
          metadata: {
            signup_intent_id: calls.intent,
            priceId: "egghead-pro-monthly",
            stripePriceId: "price_pro_monthly",
          },
        };
        created.set(session.id, session);
        return session;
      },
      retrieve: async (id: string) => {
        const session = created.get(id);
        if (!session) throw new Error("unknown synthetic session");
        return session;
      },
    });
    let n = 9000;
    const start = async (email: string) => {
      n += 1;
      const claimed = await store.claimSignupCheckoutLink(writer, {
        linkToken: issued(await issue(hmac(n), NOW, email)),
        now: NOW,
      });
      assert.ok(claimed);
      calls.intent = claimed.intentId;
      calls.email = email;
      const before = { ...calls };
      const result = await openSignupSession(
        claimed,
        { priceId: "egghead-pro-monthly", stripePriceId: "price_pro_monthly", country: "US" },
        signupSessionPorts(
          services,
          claimed.intentId,
          "http://localhost:3008",
          runtimeSignupAttemptStore(),
        ),
      );
      return {
        result,
        guests: calls.guests - before.guests,
        sessions: calls.sessions - before.sessions,
      };
    };

    // Cleared: an index row with no live Rails subscription, no account, no
    // suppression. A new guest customer, then a session.
    await indexed("returner-clear@example.invalid", false);
    const clear = await start("returner-clear@example.invalid");
    assert.equal(clear.result.kind, "opened");
    assert.deepEqual([clear.guests, clear.sessions], [1, 1]);
    // The session is on the new guest customer, never an old Rails one.
    assert.equal(calls.customer, "cus_guest_new");

    // The tenth old customer: the guest customer this start would create
    // needs the slot, so 9 opens and 10 refuses before any customer exists.
    await indexed("returner-crowd-9@example.invalid", false);
    const nine = await start("returner-crowd-9@example.invalid");
    assert.equal(nine.result.kind, "opened");
    assert.deepEqual([nine.guests, nine.sessions], [1, 1]);
    await indexed("returner-crowd-10@example.invalid", false);
    const ten = await start("returner-crowd-10@example.invalid");
    assert.deepEqual(ten.result, { kind: "refused", reason: "billing-elsewhere" });
    assert.deepEqual([ten.guests, ten.sessions], [0, 0]);

    const refusals: [string, () => Promise<unknown>, cause?: string][] = [
      [
        "returner-owes@example.invalid",
        () => indexed("returner-owes@example.invalid", false),
        "owes",
      ],
      ["returner-live@example.invalid", () => indexed("returner-live@example.invalid", true)],
      [
        "returner-suppressed@example.invalid",
        () => suppressed("returner-suppressed@example.invalid", false),
      ],
      // A lifted row still refuses: the real reader ignores liftedAt.
      [
        "returner-lifted@example.invalid",
        () => suppressed("returner-lifted@example.invalid", true),
      ],
      [
        "returner-member@example.invalid",
        () =>
          db.query(
            "INSERT INTO egghead_User (id, email, name) VALUES ('cb-returner-member', ?, 'Synthetic')",
            ["returner-member@example.invalid"],
          ),
      ],
    ];
    // In order: each start reads the shared call counts.
    const warn = t.mock.method(console, "warn", () => {});
    const refused = await mapInOrder(refusals, async ([email, arrange, cause]) => {
      await arrange();
      warn.mock.resetCalls();
      const started = await start(email);
      return { email, cause, ...started, logged: warn.mock.calls.map((call) => call.arguments) };
    });
    for (const { email, cause = "stripe-history", result, guests, sessions, logged } of refused) {
      assert.deepEqual(result, { kind: "refused", reason: "billing-elsewhere" }, email);
      // Which rule refused, and never the address.
      assert.deepEqual(
        logged,
        [
          [
            `[egghead-subscriptions] warning=checkout-refused {"reason":"billing-elsewhere","cause":"${cause}"}`,
          ],
        ],
        email,
      );
      assert.deepEqual([guests, sessions], [0, 0], email);
    }
    assert.equal(calls.railsWrites, 0);
  } finally {
    for (const [name, value] of previous)
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
  }
});

void test("stuck team creates: counts pay_opening rows past 23 hours or past their pinned expiry, guests and signed-in apart", async () => {
  const at = new Date("2027-03-01T12:00:00.000Z");
  const HOUR = 60 * 60 * 1000;
  const MINUTE = 60 * 1000;
  const recent = new Date(at.getTime() - HOUR);
  // Earlier tests leave their own rows, so compare against the count before.
  const before = await store.countStuckTeamCreates(writer, at);
  const rows: [number, string, Date | null, Date | null, string | null][] = [
    // Counted: 23 hours or more since the attempt began, 5 minutes or more
    // past a pinned expiry, or no start at all.
    [0xf0000001, "pay_opening", new Date(at.getTime() - 23 * HOUR), null, null],
    [0xf0000002, "pay_opening", new Date(at.getTime() - 40 * DAY), null, null],
    [0xf0000003, "pay_opening", null, null, null],
    [0xf0000004, "pay_opening", new Date(at.getTime() - 30 * HOUR), null, "cb-stuck-signed-in"],
    [0xf000000a, "pay_opening", recent, new Date(at.getTime() - 5 * MINUTE), null],
    [0xf000000b, "pay_opening", recent, new Date(at.getTime() - 20 * MINUTE), "cb-stuck-pinned"],
    // Not counted: still replayable, inside the margin, or in another state.
    [0xf0000005, "pay_opening", new Date(at.getTime() - 23 * HOUR + 1), null, null],
    [0xf0000006, "pay_opening", new Date(at.getTime() - 22 * HOUR), null, "cb-stuck-recent"],
    [0xf000000c, "pay_opening", recent, new Date(at.getTime() - 5 * MINUTE + 1), null],
    [0xf000000d, "pay_opening", recent, new Date(at.getTime() + 30 * MINUTE), "cb-stuck-open"],
    [0xf0000007, "pay_open", new Date(at.getTime() - 40 * DAY), recent, null],
    [0xf0000008, "pay_expired", new Date(at.getTime() - 40 * DAY), recent, "cb-stuck-expired"],
    [0xf0000009, "paid_pending", new Date(at.getTime() - 40 * DAY), recent, null],
  ];
  await mapInOrder(rows, ([n, state, started, pinned, userId]) =>
    db.query(
      "INSERT INTO egghead_NativeSignupIntent (identityHmac, intentId, state, attempt, attemptStartedAt, sessionExpiresAt, userId, expiresAt) VALUES (?, ?, ?, 1, ?, ?, ?, ?)",
      [hmac(n), randomUUID(), state, started, pinned, userId, new Date(at.getTime() + DAY)],
    ),
  );
  try {
    const counted = await store.countStuckTeamCreates(writer, at);
    assert.deepEqual(
      { guest: counted.guest - before.guest, signedIn: counted.signedIn - before.signedIn },
      { guest: 4, signedIn: 2 },
    );
  } finally {
    await db.query("DELETE FROM egghead_NativeSignupIntent WHERE identityHmac IN (?)", [
      rows.map(([n]) => hmac(n)),
    ]);
  }
});

void test("team sessions past expiry: pay_open with a session, settled, inside a week, newest first, capped", async () => {
  const MINUTE = 60 * 1000;
  const insert = (rows: [number, string, string | null, Date][]) =>
    mapInOrder(rows, ([n, state, sessionId, expiry]) =>
      db.query(
        "INSERT INTO egghead_NativeSignupIntent (identityHmac, intentId, state, attempt, attemptStartedAt, sessionId, sessionExpiresAt, expiresAt) VALUES (?, ?, ?, 1, ?, ?, ?, ?)",
        [hmac(n), randomUUID(), state, expiry, sessionId, expiry, new Date(expiry.getTime() + DAY)],
      ),
    );
  // Far past every other test's rows, so only these fall in the week.
  const at = new Date("2027-06-01T12:00:00.000Z");
  const ago = (ms: number) => new Date(at.getTime() - ms);
  const rows: [number, string, string | null, Date][] = [
    [0xf1000001, "pay_open", "cs_test_team_open_a", ago(5 * MINUTE)],
    [0xf1000002, "pay_open", "cs_test_team_open_b", ago(6 * DAY)],
    // Not read: still settling, a week old, no session, or another state.
    [0xf1000003, "pay_open", "cs_test_team_open_c", ago(5 * MINUTE - 1)],
    [0xf1000004, "pay_open", "cs_test_team_open_d", ago(7 * DAY)],
    [0xf1000005, "pay_open", null, ago(60 * MINUTE)],
    [0xf1000006, "pay_opening", "cs_test_team_open_f", ago(60 * MINUTE)],
    [0xf1000007, "pay_expired", "cs_test_team_open_g", ago(60 * MINUTE)],
    [0xf1000008, "paid_pending", "cs_test_team_open_h", ago(60 * MINUTE)],
  ];
  // A second week, later still, with one row more than a run reads.
  const later = new Date(at.getTime() + 30 * DAY);
  const many: [number, string, string | null, Date][] = Array.from(
    { length: store.TEAM_SESSION_CHECK_ROWS + 1 },
    (_, n) => [
      0xf2000000 + n,
      "pay_open",
      `cs_test_team_many_${n}`,
      new Date(later.getTime() - 10 * MINUTE - n * 1000),
    ],
  );
  await insert([...rows, ...many]);
  try {
    assert.deepEqual(await store.openTeamSessionsPastExpiry(writer, at), {
      sessionIds: ["cs_test_team_open_a", "cs_test_team_open_b"],
      capped: false,
    });
    const capped = await store.openTeamSessionsPastExpiry(writer, later);
    assert.equal(capped.capped, true);
    assert.equal(capped.sessionIds.length, store.TEAM_SESSION_CHECK_ROWS);
    assert.equal(capped.sessionIds[0], "cs_test_team_many_0");
    assert.ok(!capped.sessionIds.includes(`cs_test_team_many_${store.TEAM_SESSION_CHECK_ROWS}`));
  } finally {
    await db.query("DELETE FROM egghead_NativeSignupIntent WHERE identityHmac IN (?)", [
      [...rows, ...many].map(([n]) => hmac(n)),
    ]);
  }
});
