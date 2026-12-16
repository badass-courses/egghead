// CourseBuilder-native erasure and the reviewed Subscription.fields scrub
// (Piston, 3n4r7w65kru5s and 3n4r7yccaduor). Native MySQL 8 fixture only;
// never consumes a DATABASE_URL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import mysql from "mysql2/promise";
import { ERASURE_SENTINEL_USER_ID } from "@egghead/core/erasure-sentinel";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
} from "../apps/web/src/signup/legacy-identity-hmac";
import { sequence } from "./erasure-cb-sequence";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import {
  buildPlan,
  resolveHolds,
  type Candidate,
  type Column,
  type RailsFacts,
  type Snapshot,
  type StripeEvidence,
} from "./erasure-cb-model";
import {
  NATIVE_REQUEST_INELIGIBLE,
  NATIVE_REQUEST_SOURCE,
  appendNativeSuppressions,
  applyNativeRequests,
  canonicalNativeRequests,
  nativeRequestSha,
  parseNativeRequests,
  type NativeRequest,
} from "./erasure-cb-native-request";
import { assertNativeSignupErased } from "./erasure-cb-native-signup";
import {
  identifier,
  inventory,
  mutate,
  queryRows,
  verifyChange,
  type Db,
} from "./erasure-cb-store";
import type { LegacyIndexAccess } from "./erasure-cb-legacy-index";

const key = "synthetic-native-fixture-key-not-a-credential";
const asOf = Date.parse("2026-12-02T12:00:00Z");
const requestedAt = "2026-12-01T09:00:00.000Z";
const beforeRequest = "2026-11-01 00:00:00";
const socketPath = process.env["ERASURE_MYSQL_FIXTURE_SOCKET"];
const fixtureUrl = new URL(process.env["ERASURE_MYSQL_FIXTURE_URL"] ?? "mysql://root@localhost/");
if (
  (!socketPath && !process.env["ERASURE_MYSQL_FIXTURE_URL"]) ||
  (socketPath && (!socketPath.startsWith("/") || socketPath.includes(":"))) ||
  !["localhost", "127.0.0.1"].includes(fixtureUrl.hostname)
)
  throw new Error("explicit local fixture required");

let db: Db;
let columns: Column[];
let legacyIndex: LegacyIndexAccess;
const database = `erasure_native_${randomUUID().replaceAll("-", "")}`;
const stripe: StripeEvidence = new Map();
const rails = new Map<string, RailsFacts>();
const hmacs = new Map<string, string>();
const requests: NativeRequest[] = [];

/** Rails evidence for an address Rails never knew. */
const unknownToRails = (): RailsFacts => ({
  erasureAt: null,
  userCreatedAt: null,
  lastSignInAt: null,
  importedAt: null,
  customerIds: [],
  subscriptionIds: [],
  subscriptions: [],
  purchases: [],
  coverage: "complete",
});

const insert = (table: string, values: Record<string, string | null>) =>
  db.execute(
    `INSERT INTO ${identifier(`egghead_${table}`)} (${Object.keys(values).map(identifier).join(",")}) VALUES (${Object.keys(
      values,
    )
      .map(() => "?")
      .join(",")})`,
    Object.values(values),
  );

async function snapshot(): Promise<Snapshot> {
  const rows: Snapshot = {};
  await Promise.all(
    [...new Set(columns.map((column) => column.table))].map(async (table) => {
      rows[table] = await queryRows(db, `SELECT * FROM ${identifier(table)}`);
    }),
  );
  return rows;
}

async function capture(input: { requests?: readonly NativeRequest[] } = {}) {
  const native = applyNativeRequests({
    requests: input.requests ?? requests,
    rails,
    candidates: new Set(hmacs.values()),
    asOf,
  });
  return buildPlan({
    snapshot: await snapshot(),
    columns,
    key,
    asOf,
    stripe,
    rails: native.rails,
    findings: native.findings,
    legacyIndex,
  });
}

const find = (plan: { candidates: Candidate[] }, id: string) => {
  const candidate = plan.candidates.find((entry) => entry.id === id);
  assert.ok(candidate, `candidate ${id}`);
  return candidate;
};

type MembershipState = {
  ownerId: string;
  kind: "individual" | "team";
  seats: number;
  status: string;
  currentPeriodEnd: number | null;
  assignments: { userId: string; assignedAt: number }[];
  revision: { id: string; createdAt: number; observedAt: number; kind: string } | null;
  reduction: null | {
    seats: number;
    retainedUserIds: string[];
    savedAt: number;
    periodEnd: number | null;
  };
};
/** The fields CourseBuilder's checkout writes (checkout-row.ts), for `ownerId` alone. */
type SubscriptionFields = {
  ownerId: string;
  seats: number;
  membershipKind: MembershipState["kind"];
  membershipState: MembershipState;
};
function fields(ownerId: string, members: readonly string[] = []): SubscriptionFields {
  const state: MembershipState = {
    ownerId,
    kind: members.length ? "team" : "individual",
    seats: 1 + members.length,
    status: "canceled",
    currentPeriodEnd: 1767225600,
    assignments: [ownerId, ...members].map((userId) => ({ userId, assignedAt: 1764547200000 })),
    revision: {
      id: "evt_fixture",
      createdAt: 1764547200,
      observedAt: 1764547200000,
      kind: "checkout",
    },
    reduction: null,
  };
  return {
    ownerId,
    seats: state.seats,
    membershipKind: state.kind,
    membershipState: state,
  };
}

/**
 * A buyer with everything paid fulfilment leaves: personal organization and
 * membership, customer, subscription, charge, session, a fulfilled intent and
 * a sign-in link. All of it predates the request.
 */
async function seedBuyer(input: {
  id: string;
  source?: string;
  status?: string;
  subscriptionFields?: SubscriptionFields | (SubscriptionFields & { coupon: string });
  legacyRailsUserId?: string;
  facts?: RailsFacts;
  request?: boolean;
}) {
  const { id } = input;
  const email = `${id}@example.invalid`;
  const hmac = await suppressionHmac(email, key);
  hmacs.set(id, hmac);
  await insert("User", {
    id,
    email,
    name: "Synthetic fixture",
    createdAt: beforeRequest,
    ...(input.legacyRailsUserId
      ? // legacyRailsUserId is generated from fields.
        { fields: JSON.stringify({ legacyRailsUserId: input.legacyRailsUserId }) }
      : {}),
  });
  await insert("ErasureSuppression", {
    hmac,
    source: input.source ?? NATIVE_REQUEST_SOURCE,
    createdAt: "2026-12-01 10:00:00",
  });
  const org = `org-${hmac.slice(0, 12)}`;
  const customer = `mc-${hmac.slice(0, 12)}`;
  const merchantSubscription = `ms-${hmac.slice(0, 12)}`;
  await insert("Organization", {
    id: org,
    name: "Personal",
    personalOrganizationUserId: id,
    createdAt: beforeRequest,
  });
  await insert("OrganizationMembership", {
    id: `om-${hmac.slice(0, 12)}`,
    organizationId: org,
    userId: id,
    invitedById: id,
    role: "owner",
    createdAt: beforeRequest,
  });
  await insert("MerchantCustomer", {
    id: customer,
    userId: id,
    merchantAccountId: "acct-fixture",
    identifier: `cus_${hmac.slice(0, 12)}`,
    createdAt: beforeRequest,
  });
  await insert("MerchantSubscription", {
    id: merchantSubscription,
    organizationId: org,
    merchantAccountId: "acct-fixture",
    identifier: `sub_${hmac.slice(0, 12)}`,
    merchantCustomerId: customer,
    merchantProductId: "mp-fixture",
    createdAt: beforeRequest,
  });
  await insert("Subscription", {
    id: `cb_sub_${hmac.slice(0, 12)}`,
    organizationId: org,
    productId: "product-fixture",
    merchantSubscriptionId: merchantSubscription,
    status: input.status ?? "canceled",
    fields: JSON.stringify(input.subscriptionFields ?? fields(id)),
    createdAt: beforeRequest,
  });
  await insert("MerchantCharge", {
    id: `ch-row-${hmac.slice(0, 12)}`,
    userId: id,
    identifier: `ch_${hmac.slice(0, 12)}`,
    merchantAccountId: "acct-fixture",
    merchantProductId: "mp-fixture",
    merchantSubscriptionId: merchantSubscription,
    merchantCustomerId: customer,
    createdAt: beforeRequest,
  });
  stripe.set(id, { live: 0, latest: Date.parse("2026-11-01T00:00:00Z"), complete: true });
  rails.set(hmac, input.facts ?? unknownToRails());
  if (input.request ?? true)
    requests.push({ hmac, requestedAt, reviewer: "desk-fixture", supportReference: `case-${id}` });
  return hmac;
}

/** What a native buyer adds beyond billing: a session, a fulfilled intent and a sign-in link. */
async function seedNativeLife(id: string, hmac: string) {
  await insert("Session", {
    sessionToken: `s-${hmac.slice(0, 12)}`,
    userId: id,
    expires: "2027-01-01 00:00:00",
  });
  await insert("NativeSignupIntent", {
    identityHmac: hmac,
    intentId: randomUUID(),
    email: null,
    state: "fulfilled",
    sessionId: `cs_test_${hmac.slice(0, 12)}`,
    userId: id,
    expiresAt: "2026-11-02 00:00:00.000",
    createdAt: "2026-11-01 00:00:00.000",
    updatedAt: "2026-11-01 00:00:00.000",
  });
  await insert("VerificationToken", {
    identifier: `signup-link:${hmac.slice(0, 16)}`,
    token: id,
    createdAt: beforeRequest,
    expires: "2027-01-01 00:00:00",
  });
}

async function migration(name: string) {
  const sql = await readFile(
    new URL(`../apps/web/src/signup/migrations/${name}`, import.meta.url),
    "utf8",
  );
  return sql
    .replace(/^--.*$/gm, "")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

before(async () => {
  db = await mysql.createConnection({
    ...(socketPath
      ? { socketPath }
      : { host: fixtureUrl.hostname, port: Number(fixtureUrl.port || 3306) }),
    user: decodeURIComponent(fixtureUrl.username),
    password: decodeURIComponent(fixtureUrl.password),
    dateStrings: true,
    jsonStrings: true,
    timezone: "Z",
  });
  await db.query(
    `CREATE DATABASE ${identifier(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`,
  );
  await db.query(`USE ${identifier(database)}`);
  const ddl = await readFile(
    new URL("../apps/builder-egghead/test/fixtures/live-schema.sql", import.meta.url),
    "utf8",
  );
  await sequence(
    [
      ...fixtureStatements(ddl),
      ...(await migration("0001-legacy-identity-index.sql")),
      ...(await migration("0002-native-signup-intent.sql")),
    ],
    async (sql) => {
      await db.query(sql);
    },
  );
  const indexKey = await legacyIdentityKey({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "a1".repeat(32) });
  legacyIndex = {
    kind: "keyed",
    key: indexKey,
    fingerprint: await legacyIdentityKeyFingerprint(indexKey),
    suppressionFingerprint: "0".repeat(64),
  };

  // Eligible native buyers.
  await seedNativeLife("solo", await seedBuyer({ id: "solo" }));
  await seedBuyer({ id: "team", subscriptionFields: fields("team", ["member"]) });
  await seedBuyer({
    id: "oddkey",
    subscriptionFields: { ...fields("oddkey"), coupon: "FIXTURE" },
  });
  await seedBuyer({ id: "live", status: "active" });
  const back = await seedBuyer({ id: "back" });
  await insert("LessonProgress", {
    id: `lp-${back.slice(0, 12)}`,
    userId: "back",
    lessonId: "fixture-lesson",
    createdAt: "2026-12-02 08:00:00",
    updatedAt: "2026-12-02 08:00:00",
  });
  // Native requests that must not qualify.
  await seedBuyer({ id: "linked", legacyRailsUserId: "42" });
  await seedBuyer({ id: "railsrow", source: "rails_mailkick" });
  await seedBuyer({ id: "railsknown", facts: { ...unknownToRails(), resolvedRailsUserId: "77" } });
  // The legacy identity index knows the address, though Rails evidence is silent.
  await seedBuyer({ id: "indexed" });
  await db.execute(
    "INSERT INTO egghead_LegacyIdentityIndex (emailHmac, railsUserId, hasLiveRailsSubscription, refreshedAt, sourceRunId, sourceRunSeq) VALUES (?, 555, 0, 1, 'run-fixture', 1)",
    [await legacyIdentityHmac("indexed@example.invalid", indexKey)],
  );
  // A native-sourced row with no reviewed request: never deleted.
  await seedBuyer({ id: "norequest", request: false });
  // A signed-in pilot buyer on the Rails path: Rails erased them after a CB purchase.
  await seedBuyer({
    id: "pilot",
    source: "rails_mailkick",
    legacyRailsUserId: "1001",
    request: false,
    facts: {
      ...unknownToRails(),
      erasureAt: "2026-12-01T00:00:00.000Z",
      resolvedRailsUserId: "1001",
      userCreatedAt: "2020-01-01T00:00:00.000Z",
    },
  });
  columns = await inventory(db);
});

after(async () => {
  await db.query(`DROP DATABASE IF EXISTS ${identifier(database)}`);
  await db.end();
});

const subscriptionChange = (candidate: Candidate) =>
  candidate.changes.find((change) => change.table === "egghead_Subscription");

void test("the request file is canonical, pinned by its bytes, and unique per subject", async () => {
  const file = {
    version: 1 as const,
    approval: "desk-review-fixture",
    requests: [
      { hmac: "b".repeat(64), requestedAt, reviewer: "desk", supportReference: "case-2" },
      {
        hmac: "a".repeat(64),
        requestedAt: "2026-12-01",
        reviewer: "desk",
        supportReference: "case-1",
      },
    ],
  };
  const bytes = canonicalNativeRequests(file);
  assert.deepEqual(
    parseNativeRequests(bytes).requests.map((request) => request.hmac),
    ["a".repeat(64), "b".repeat(64)],
  );
  assert.match(nativeRequestSha(bytes), /^[a-f0-9]{64}$/);
  assert.throws(() => parseNativeRequests(JSON.stringify(file, null, 2)), /NONCANONICAL/);
  const duplicate = `${JSON.stringify({ ...file, requests: [file.requests[1], file.requests[1]] })}\n`;
  assert.throws(() => parseNativeRequests(duplicate), /NATIVE_REQUEST_FILE_INVALID/);
  assert.throws(
    () =>
      parseNativeRequests(
        `${JSON.stringify({ ...file, requests: [{ ...file.requests[1], email: "x@example.invalid" }] })}\n`,
      ),
    /NATIVE_REQUEST_FILE_INVALID/,
  );
});

void test("a request naming no selected subject, or dated after the run, refuses the run", () => {
  const request = { hmac: "c".repeat(64), requestedAt, reviewer: "desk", supportReference: "case" };
  assert.throws(
    () => applyNativeRequests({ requests: [request], rails, candidates: new Set(), asOf }),
    /NATIVE_REQUEST_SUBJECT_NOT_DISCOVERED/,
  );
  assert.throws(
    () =>
      applyNativeRequests({
        requests: [{ ...request, requestedAt: "2026-12-03T00:00:00.000Z" }],
        rails: new Map([[request.hmac, unknownToRails()]]),
        candidates: new Set([request.hmac]),
        asOf,
      }),
    /NATIVE_REQUEST_DATE_INVALID/,
  );
});

void test("a solo native buyer is erased, its money kept de-linked, and readback is clean", async () => {
  const plan = await capture();
  const solo = find(plan, "solo");
  assert.equal(solo.group, "delete");
  assert.deepEqual(solo.blockers, []);
  assert.equal(solo.authoritySource, "cb-native-request");
  const tables = new Set(solo.changes.map((change) => change.table));
  for (const table of [
    "egghead_User",
    "egghead_Session",
    "egghead_NativeSignupIntent",
    "egghead_VerificationToken",
    "egghead_Subscription",
    "egghead_MerchantCustomer",
    "egghead_MerchantCharge",
  ])
    assert.ok(tables.has(table), table);
  await db.beginTransaction();
  try {
    await sequence(solo.changes, (change) => mutate(db, change));
    await sequence(solo.changes, (change) => verifyChange(db, change));
    await assertNativeSignupErased(
      db,
      columns,
      { id: "solo", hmac: solo.hmac, changes: solo.changes },
      Number.POSITIVE_INFINITY,
    );
    await db.commit();
  } catch (error) {
    await db.rollback();
    throw error;
  }
  // Nothing in any table names the subject any more; the suppression row stays.
  const remaining = await snapshot();
  const text = JSON.stringify(remaining);
  assert.equal(text.includes('"solo"'), false);
  assert.equal(text.includes("solo@example.invalid"), false);
  assert.ok(remaining["egghead_ErasureSuppression"]?.some((row) => row["hmac"] === solo.hmac));
  const subscription = remaining["egghead_Subscription"]?.find(
    (row) => row["id"] === `cb_sub_${solo.hmac.slice(0, 12)}`,
  );
  assert.ok(subscription && typeof subscription["fields"] === "string");
  const scrubbed: unknown = JSON.parse(subscription["fields"]);
  assert.deepEqual(scrubbed, {
    ...fields(ERASURE_SENTINEL_USER_ID),
    membershipState: {
      ...fields(ERASURE_SENTINEL_USER_ID).membershipState,
      assignments: [],
    },
  });
  // Accounting rows stay with their provider ids, de-linked.
  const charge = remaining["egghead_MerchantCharge"]?.find(
    (row) => row["identifier"] === `ch_${solo.hmac.slice(0, 12)}`,
  );
  assert.equal(charge?.["userId"], ERASURE_SENTINEL_USER_ID);
  const customer = remaining["egghead_MerchantCustomer"]?.find(
    (row) => row["identifier"] === `cus_${solo.hmac.slice(0, 12)}`,
  );
  assert.equal(customer?.["userId"], ERASURE_SENTINEL_USER_ID);
  // A second run finds nothing left to do for this subject.
  assert.equal(
    (await capture()).candidates.some((entry) => entry.id === "solo"),
    false,
  );
});

void test("a team owner holds rather than scrubbing a member's seat", async () => {
  const team = find(await capture(), "team");
  assert.ok(team.blockers.includes("shared money ownership: egghead_Subscription"));
  const held = resolveHolds({ candidates: [team], blockers: [] });
  assert.equal(
    held.candidates.some((entry) => entry.group === "delete"),
    false,
  );
});

void test("a subscription key outside the reviewed schema holds", async () => {
  const oddkey = find(await capture(), "oddkey");
  assert.ok(oddkey.blockers.includes("unreviewed financial metadata: egghead_Subscription"));
});

void test("a signed-in pilot buyer on the Rails path is scrubbed the same way", async () => {
  const pilot = find(await capture(), "pilot");
  assert.equal(pilot.group, "delete");
  assert.deepEqual(pilot.blockers, []);
  assert.equal(pilot.authoritySource, "axiom-completed-deletion-start");
  const change = subscriptionChange(pilot);
  assert.ok(change?.set && typeof change.set["fields"] === "string");
  assert.deepEqual(JSON.parse(change.set["fields"]), {
    ...fields(ERASURE_SENTINEL_USER_ID),
    membershipState: {
      ...fields(ERASURE_SENTINEL_USER_ID).membershipState,
      assignments: [],
    },
  });
});

void test("a native buyer with a live subscription holds as paid; activity after the request holds as returned", async () => {
  const plan = await capture();
  assert.equal(find(plan, "live").group, "paid");
  assert.equal(find(plan, "back").group, "returned");
});

void test("a request for anyone Rails knew holds, and a native row without a request is never deleted", async () => {
  const plan = await capture();
  for (const id of ["linked", "railsrow", "railsknown", "indexed"]) {
    const candidate = find(plan, id);
    assert.ok(candidate.blockers.includes(NATIVE_REQUEST_INELIGIBLE), id);
  }
  // Rails knew it: the request never supplies an erasure time.
  assert.equal(find(plan, "railsknown").group, "erasure-time-unknown");
  const norequest = find(plan, "norequest");
  assert.equal(norequest.group, "erasure-time-unknown");
  assert.equal(norequest.authoritySource, undefined);
  // Without the file, every native subject waits.
  const unfiled = await capture({ requests: [] });
  assert.equal(find(unfiled, "team").group, "erasure-time-unknown");
});

void test("the suppression writer adds only new rows and refuses any existing one, lifted or not", async () => {
  const fresh = await suppressionHmac("fresh-native@example.invalid", key);
  const lifted = await suppressionHmac("lifted@example.invalid", key);
  await insert("ErasureSuppression", {
    hmac: lifted,
    source: "rails_mailkick",
    liftedAt: "2026-11-01 00:00:00",
  });
  await db.beginTransaction();
  try {
    assert.deepEqual(await appendNativeSuppressions(db, [fresh]), { written: 1 });
    await db.commit();
  } catch (error) {
    await db.rollback();
    throw error;
  }
  const [row] = await queryRows(
    db,
    "SELECT source, liftedAt FROM egghead_ErasureSuppression WHERE hmac = ?",
    [fresh],
  );
  assert.deepEqual(row, { source: NATIVE_REQUEST_SOURCE, liftedAt: null });
  await db.beginTransaction();
  try {
    await assert.rejects(
      appendNativeSuppressions(db, [lifted]),
      /NATIVE_REQUEST_ALREADY_SUPPRESSED/,
    );
    await assert.rejects(
      appendNativeSuppressions(db, [fresh]),
      /NATIVE_REQUEST_ALREADY_SUPPRESSED/,
    );
  } finally {
    await db.rollback();
  }
  const [still] = await queryRows(
    db,
    "SELECT source, liftedAt FROM egghead_ErasureSuppression WHERE hmac = ?",
    [lifted],
  );
  assert.equal(still?.["source"], "rails_mailkick");
  assert.notEqual(still?.["liftedAt"], null);
});
