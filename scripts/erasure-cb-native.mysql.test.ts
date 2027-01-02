// CourseBuilder-native erasure and the reviewed Subscription.fields scrub
// (Piston, 3n4r7w65kru5s and 3n4r7yccaduor). Native MySQL 8 fixture only;
// never consumes a DATABASE_URL.
import assert from "node:assert/strict";
import { paymentMirror, pinPaymentOrder } from "../apps/web/src/subscriptions/team-attempt";
import { quoteTeam } from "@egghead/core/team-offer";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import mysql from "mysql2/promise";
import { z } from "zod";
import { ERASURE_SENTINEL_USER_ID } from "@egghead/core/erasure-sentinel";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
} from "../apps/web/src/signup/legacy-identity-hmac";
import { sendWindowIdentifier } from "../apps/web/src/signup/native-signup-identifiers";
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
  checkNativePreflight,
  checkPreflightSource,
  nativeRequestSha,
  parseNativeRequests,
  railsNeverKnew,
  readNativeRequests,
  refuseWrongAccount,
  type NativeRequest,
} from "./erasure-cb-native-request";
import { sourceFingerprint } from "./erasure-cb-evidence";
import { assertNativeSignupErased } from "./erasure-cb-native-signup";
import { readSuppressed } from "./member-email-change-read";
import {
  identifier,
  inventory,
  mutate,
  queryRows,
  verifyChange,
  type Db,
} from "./erasure-cb-store";
import type { LegacyIndexAccess } from "./erasure-cb-legacy-index";
import { scrubSubscriptionFields } from "./erasure-cb-subscription-fields";
import { DELETED_CUSTOMER_MARKER_FIELD } from "../apps/web/src/subscriptions/deleted-customers";
import type { VerifiedTeam } from "../apps/web/src/subscriptions/team-fulfillment";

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

const connect = () =>
  mysql.createConnection({
    ...(socketPath
      ? { socketPath }
      : { host: fixtureUrl.hostname, port: Number(fixtureUrl.port || 3306) }),
    user: decodeURIComponent(fixtureUrl.username),
    password: decodeURIComponent(fixtureUrl.password),
    dateStrings: true,
    jsonStrings: true,
    timezone: "Z",
  });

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
  // Exactly what the real exporter emits for an address with no Rails user
  // (the CLI production-evidence tests run it).
  coverage: "partial",
  railsUserCount: 0,
  preAxiomReadComplete: true,
  preAxiomLiveSubscriptions: 0,
  preAxiomUnresolvedBindings: 0,
  preAxiomBindings: [],
  resolvedRailsUserId: null,
  authorityConflict: false,
  custodyUnresolvedUpperBound: false,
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
    addressesAt: () => [],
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
function fields(
  ownerId: string,
  members: readonly string[] = [],
  reduction: MembershipState["reduction"] = null,
): SubscriptionFields {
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
    reduction,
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
  subscriptionFields?: SubscriptionFields & Record<string, unknown>;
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
    requests.push({
      hmac,
      requestedAt,
      reviewer: "desk-fixture",
      supportReference: `case-${id}`,
      provenBy: "own-address" as const,
    });
  return hmac;
}

const attemptToken = randomUUID();
const inviteKey = "5d2b7c1e-0000-4000-8000-000000000001";
const customerMarker = {
  egghead_owner: "cb",
  egghead_owner_timeline: "rails@0;cb@1764547200",
  egghead_owner_generation: "2",
};
/** The receipt CourseBuilder's checkout keeps of a team purchase. */
function teamReceipt(): VerifiedTeam["receipt"] {
  const quote = quoteTeam(
    { interval: "annual", quantity: 5 },
    { mode: "test", pinnedPrice: "price_annual", country: "US" },
  );
  assert.ok(quote);
  return {
    version: 1,
    paidThrough: 1767225600,
    origin: "signed",
    attempt: "a".repeat(64),
    quote,
  };
}
/** A session, a versioned pending payment, its organization mirror and a sign-in link. */
async function seedNativeLife(id: string, hmac: string) {
  await insert("Session", {
    sessionToken: `s-${hmac.slice(0, 12)}`,
    userId: id,
    expires: "2027-01-01 00:00:00",
  });
  const quote = quoteTeam(
    { interval: "annual", quantity: 5 },
    { mode: "test", pinnedPrice: "price_annual", country: "US" },
  );
  assert.ok(quote);
  await db.execute(
    "UPDATE egghead_Organization SET fields = ? WHERE personalOrganizationUserId = ?",
    [JSON.stringify({ stripeSubscriptionCheckout: paymentMirror(attemptToken) }), id],
  );
  await insert("NativeSignupIntent", {
    identityHmac: hmac,
    intentId: randomUUID(),
    email: null,
    state: "paid_pending",
    attempt: "1",
    attemptOrder: pinPaymentOrder({ kind: "team", quote }, attemptToken).raw,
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
  // Someone typed their address after they asked to be erased. That isn't them
  // coming back, and every marker goes with them.
  const markers = [
    ["team-invite-send", "sent"],
    ["signup-held-send", "sent"],
    ["checkout-link-send", "sent-1"],
    ["signin-link-send", "sent-1"],
    ["signin-link-send", "sent-2"],
    ["payment-note-send", "sent-1"],
    ["signup-form-send", "b".repeat(64)],
    ["signup-form-send", "c".repeat(64)],
    ["hold-lift-send", "sent"],
    ["old-account-link", "d".repeat(64)],
    ["old-account-send", "sent-1"],
  ] as const;
  await sequence(markers, async ([purpose, token]) => {
    await insert("VerificationToken", {
      identifier: sendWindowIdentifier(purpose, hmac),
      token,
      createdAt: "2026-12-01 09:30:00",
      expires: "2026-12-01 09:35:00",
    });
  });
}

/** An operator-made email change for `userId`: hashes only. */
async function plantEmailChange(
  userId: string,
  from: string,
  to: string,
  state: string,
  createdAt = beforeRequest,
) {
  await insert("MemberEmailChange", {
    id: randomUUID(),
    userId,
    oldHmac: await suppressionHmac(from, key),
    newHmac: await suppressionHmac(to, key),
    state,
    createdAt,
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
  db = await connect();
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
      ...(await migration("0003-payment-resolution.sql")),
      ...(await migration("0004-member-email-change.sql")),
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
  await insert("PaymentResolution", {
    id: randomUUID(),
    attemptId: attemptToken,
    outcome: "resume_fulfillment",
    reviewer: "operator",
    reason: "payment_confirmed",
    resolvedAt: "2026-11-01 00:00:00.123",
  });
  await plantEmailChange("solo", "solo-before@example.invalid", "solo@example.invalid", "done");
  // Another member once had solo's address. Their record outlives solo.
  await plantEmailChange("teamlead", "solo@example.invalid", "teamlead@example.invalid", "done");
  await seedBuyer({ id: "teamlead", subscriptionFields: fields("teamlead", ["member"]) });
  await seedBuyer({
    id: "oddkey",
    subscriptionFields: { ...fields("oddkey"), coupon: "FIXTURE" },
  });
  // Somebody who ran a team, alone in it now, and whose invitations had a key.
  await seedBuyer({
    id: "teamkey",
    subscriptionFields: { ...fields("teamkey"), membershipKind: "team", teamInviteKey: inviteKey },
  });
  await seedBuyer({
    id: "teamkeyodd",
    subscriptionFields: {
      ...fields("teamkeyodd"),
      teamInviteKey: { for: "someone@example.invalid" },
    },
  });
  await seedBuyer({
    id: "teamkeyshared",
    subscriptionFields: { ...fields("teamkeyshared", ["member"]), teamInviteKey: inviteKey },
  });
  // Somebody who bought a team, and whose Stripe customer is deleted.
  await seedBuyer({
    id: "bought",
    subscriptionFields: {
      ...fields("bought"),
      teamCheckout: teamReceipt(),
      teamActivated: true,
      [DELETED_CUSTOMER_MARKER_FIELD]: customerMarker,
    },
  });
  // A team that moved here, and somebody who had a seat that day and left since.
  await seedBuyer({ id: "hadseat" });
  await seedBuyer({
    id: "handedover",
    subscriptionFields: {
      ...fields("handedover"),
      handover: {
        state: "adopted",
        source: "rails_account_subscription",
        sourceId: "1",
        organizationId: "org-fixture",
        adoptedAt: 1764547200000,
        releasedAt: null,
        closedGrants: [
          { id: "grant-org", userId: null },
          { id: "grant-seat", userId: "hadseat" },
        ],
        clearedMemberships: [],
      },
    },
  });
  await seedBuyer({ id: "live", status: "active" });
  // Paused is resumable (Macroscope M4).
  await seedBuyer({ id: "pausedsub", status: "paused" });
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
    id: "reducer",
    subscriptionFields: fields("reducer", [], {
      seats: 1,
      retainedUserIds: ["reducer", "someone-else"],
      savedAt: 1764547200000,
      periodEnd: 1767225600,
    }),
  });
  await seedBuyer({
    id: "pilot",
    source: "rails_mailkick",
    legacyRailsUserId: "1001",
    request: false,
    subscriptionFields: fields("pilot", [], pilotReduction("pilot")),
    facts: {
      ...unknownToRails(),
      erasureAt: "2026-12-01T00:00:00.000Z",
      activityAfterDeletion: 0,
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

/** A saved seat reduction that retains `ids`. */
function pilotReduction(...ids: string[]): NonNullable<MembershipState["reduction"]> {
  return { seats: 1, retainedUserIds: ids, savedAt: 1764547200000, periodEnd: 1767225600 };
}

const subscriptionChange = (candidate: Candidate) =>
  candidate.changes.find((change) => change.table === "egghead_Subscription");

void test("the request file is canonical, pinned by its bytes, and unique per subject", async () => {
  const file = {
    version: 2 as const,
    approval: "desk-review-fixture",
    requests: [
      {
        hmac: "b".repeat(64),
        requestedAt,
        reviewer: "desk",
        supportReference: "case-2",
        provenBy: "own-address" as const,
      },
      {
        hmac: "a".repeat(64),
        requestedAt: "2026-12-01",
        reviewer: "desk",
        supportReference: "case-1",
        provenBy: "own-address" as const,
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
  const request = {
    hmac: "c".repeat(64),
    requestedAt,
    reviewer: "desk",
    supportReference: "case",
    provenBy: "own-address" as const,
  };
  assert.throws(
    () =>
      applyNativeRequests({
        requests: [request],
        rails,
        candidates: new Set(),
        addressesAt: () => [],
        asOf,
      }),
    /NATIVE_REQUEST_SUBJECT_NOT_DISCOVERED/,
  );
  assert.throws(
    () =>
      applyNativeRequests({
        requests: [{ ...request, requestedAt: "2026-12-03T00:00:00.000Z" }],
        rails: new Map([[request.hmac, unknownToRails()]]),
        candidates: new Set([request.hmac]),
        addressesAt: () => [],
        asOf,
      }),
    /NATIVE_REQUEST_DATE_INVALID/,
  );
});

void test("a solo native buyer is erased, its money kept de-linked, and readback is clean", async () => {
  const audit = (await snapshot())["egghead_PaymentResolution"];
  assert.equal(audit?.length, 1);
  assert.equal(audit?.[0]?.["attemptId"], attemptToken);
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
    "egghead_MemberEmailChange",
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
  // The opaque decision survives. No remaining row can join it to a buyer.
  const { egghead_PaymentResolution: retained, ...otherTables } = remaining;
  assert.deepEqual(retained, audit);
  assert.equal(JSON.stringify(otherTables).includes(attemptToken), false);
  const text = JSON.stringify(remaining);
  assert.equal(text.includes("stripeSubscriptionCheckout"), false);
  assert.equal(text.includes('"solo"'), false);
  assert.equal(text.includes(await suppressionHmac("solo-before@example.invalid", key)), false);
  assert.equal(text.includes("solo@example.invalid"), false);
  assert.equal(
    remaining["egghead_VerificationToken"]?.some((row) => JSON.stringify(row).includes(solo.hmac)),
    false,
  );
  assert.deepEqual(
    remaining["egghead_MemberEmailChange"]?.map((row) => [row["userId"], row["oldHmac"]]),
    [["teamlead", solo.hmac]],
  );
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

const mail = (name: string) => `${name}@example.invalid`;
const october = (day: number) => `2026-10-0${day} 00:00:00.000`;
/** Runs the former-owner check for one request. `owner` has the address now. */
async function checkOwner(
  address: string,
  input: {
    at?: string;
    owner?: string | string[];
    userId?: string;
    /** The address first asked about, when a request names its account. */
    asked?: string;
    tables?: Column[];
    db?: Pick<Db, "execute">;
  } = {},
) {
  const hmac = await suppressionHmac(address, key);
  const askedHmac = input.asked ? await suppressionHmac(input.asked, key) : undefined;
  const at = input.at ?? requestedAt;
  await refuseWrongAccount(
    input.db ?? db,
    input.tables ?? columns,
    [
      {
        hmac,
        // The request file refuses a named account with no time of day.
        requestedAt: input.userId && !at.includes("T") ? `${at}T00:00:00.000Z` : at,
        userId: input.userId,
        askedHmac,
      },
    ],
    new Map([input.owner ?? []].flat().map((id) => [id, { hmac }])),
  );
}
const FORMER = { code: "NATIVE_REQUEST_FORMER_ADDRESS" };
const MISMATCH = { code: "NATIVE_REQUEST_ACCOUNT_MISMATCH" };
const UNPROVEN = { code: "NATIVE_REQUEST_ACCOUNT_UNPROVEN" };

void test("a request naming an address a member has left stops for review, whatever the change's progress", async () => {
  // a -> b -> c, both finished; d -> e waits on Stripe; two others are undone.
  await plantEmailChange("moved", "a@example.invalid", "b@example.invalid", "done");
  await plantEmailChange("moved", "b@example.invalid", "c@example.invalid", "done");
  await plantEmailChange("half", "d@example.invalid", "e@example.invalid", "stripe_pending");
  await plantEmailChange("undoing", "f@example.invalid", "g@example.invalid", "undo_pending");
  await plantEmailChange("undoing", "g@example.invalid", "f@example.invalid", "moved_back");
  await plantEmailChange("back", "h@example.invalid", "i@example.invalid", "undone");
  await plantEmailChange("back", "i@example.invalid", "h@example.invalid", "moved_back");
  await sequence(["a", "b", "d"], async (name) => {
    await assert.rejects(checkOwner(`${name}@example.invalid`), FORMER, name);
  });
  // Open to a new person, but the one who asks can still be the one who left.
  await plantEmailChange("opened", "o@example.invalid", "p@example.invalid", "released");
  await assert.rejects(checkOwner("o@example.invalid"), FORMER);
  // Nor does an account there settle it: the one who left can still ask from it.
  const o = { owner: "holder", asked: "o@example.invalid" };
  await assert.rejects(checkOwner("o@example.invalid", { owner: "holder" }), FORMER);
  // Once Support knows it is the new person, their request names their account.
  await checkOwner("o@example.invalid", { ...o, userId: "holder" });
  await assert.rejects(
    checkOwner("o@example.invalid", { ...o, userId: "holder", asked: "p@example.invalid" }),
    UNPROVEN,
  );
  await assert.rejects(checkOwner("o@example.invalid", { ...o, userId: "opened" }), MISMATCH);
  await checkOwner("p@example.invalid");
  // The address each undo gave up has no holder, so it may be the member asking.
  await sequence(["g", "i"], async (name) => {
    await assert.rejects(checkOwner(`${name}@example.invalid`), FORMER, name);
  });
  // Current, going back, already back, and never seen.
  await sequence(["c", "e", "f", "h", "stranger"], (name) => checkOwner(`${name}@example.invalid`));
  // Before the DDL is applied the table is absent, and nothing reads it. An
  // account can't be named then: nothing could prove it.
  const tables = columns.filter((column) => column.table !== "egghead_MemberEmailChange");
  await checkOwner("a@example.invalid", { tables });
  const c = "c@example.invalid";
  await assert.rejects(
    checkOwner(c, { tables, owner: "moved", userId: "moved", asked: "a@example.invalid" }),
    UNPROVEN,
  );
  await db.execute(
    "DELETE FROM egghead_MemberEmailChange WHERE userId IN ('moved', 'half', 'undoing', 'back', 'opened')",
  );
});

void test("a released address: the new owner's request passes with their account, the leaver's never does", async () => {
  const [o, p] = [mail("o"), mail("p")];
  await plantEmailChange("opened", o, p, "released", october(3));
  const named = (at: string) => checkOwner(o, { at, owner: "holder", userId: "holder", asked: o });
  await named("2026-10-04");
  // Asked while the member who left still had it.
  await assert.rejects(named("2026-10-02"), FORMER);
  await assert.rejects(named("2026-10-03"), FORMER);
  // The leaver's own request, from before the move: filed under their address now.
  const leaver = { owner: "opened", userId: "opened", asked: o };
  await checkOwner(p, { ...leaver, at: "2026-10-02" });
  await assert.rejects(checkOwner(p, { ...leaver, at: "2026-10-04" }), UNPROVEN);
  // An account moved onto it since then can't be the one that asked. The pass itself holds
  // one made since then: "an account made after the request is never erased for it".
  await plantEmailChange("holder", mail("q"), o, "done", october(5));
  await assert.rejects(named("2026-10-04"), UNPROVEN);
  await named("2026-10-06");
  // Somebody else moved off it, or onto it, after the request: it was theirs too. A second
  // release doesn't change that.
  const third = [
    [o, mail("r"), "done"],
    [o, mail("r"), "released"],
    [mail("r"), o, "done"],
  ] as const;
  await sequence(third, async ([from, to, state]) => {
    await plantEmailChange("third", from, to, state, october(7));
    await assert.rejects(named("2026-10-06"), FORMER, `${state} ${from}`);
    await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId = 'third'");
  });
  await named("2026-10-06");
  // Only a release opens it. A former address that is still closed proves nothing.
  await db.execute("UPDATE egghead_MemberEmailChange SET state = 'done' WHERE userId = 'opened'");
  await assert.rejects(named("2026-10-06"), UNPROVEN);
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId IN ('opened', 'holder')");
});

void test("a request made before its address changed hands never erases the new owner", async () => {
  const moved = "2026-11-10 12:00:00.500";
  await plantEmailChange("first", "passed@example.invalid", "f-1@example.invalid", "done", moved);
  const check = (at: string) => checkOwner("passed@example.invalid", { at, owner: "second" });
  // The first owner's requests, then the new owner's.
  await assert.rejects(check("2026-11-01"), FORMER);
  await assert.rejects(check("2026-11-10T12:00:00.499Z"), FORMER);
  // At the same moment, nothing says which came first.
  await assert.rejects(check("2026-11-10T12:00:00.500Z"), FORMER);
  await check("2026-11-10T12:00:00.501Z");
  await check("2026-11-20");
  // Naming the new owner on the first owner's request doesn't make it theirs.
  const named = { owner: "second", userId: "second" };
  await assert.rejects(
    checkOwner("passed@example.invalid", { ...named, at: "2026-11-01" }),
    FORMER,
  );
  // Their own request, made since, needs no name. With one, nothing proves it.
  await assert.rejects(
    checkOwner("passed@example.invalid", {
      ...named,
      at: "2026-11-20",
      asked: "passed@example.invalid",
    }),
    UNPROVEN,
  );
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId = 'first'");
});

void test("a request made before someone was moved onto its address never erases them", async () => {
  const x = "x@example.invalid";
  const found = (at: string, asked?: string) =>
    checkOwner(x, { at, owner: "late", ...(asked ? { userId: "late", asked } : {}) });
  // Nobody ever left x. `late` was moved onto it on the 5th.
  await plantEmailChange("late", "l@example.invalid", x, "stripe_pending", october(5));
  await assert.rejects(found("2026-10-03"), FORMER);
  await assert.rejects(found("2026-10-05T00:00:00.000Z"), FORMER);
  await found("2026-10-05T00:00:00.001Z");
  await found("2026-10-07");
  // The same when an earlier member had left it before the request.
  await plantEmailChange("early", x, "e@example.invalid", "done", october(1));
  await assert.rejects(found("2026-10-03"), FORMER);
  await found("2026-10-07");
  // `late` asked under l, before the move. Filed again under x, they are named.
  await found("2026-10-03", "l@example.invalid");
  // Someone else asked about x or e: naming `late` can't make it theirs.
  await assert.rejects(found("2026-10-03", x), UNPROVEN);
  await assert.rejects(found("2026-10-03", "e@example.invalid"), UNPROVEN);
  // Asked about l once `late` had left it: not provably theirs either.
  await assert.rejects(found("2026-10-07", "l@example.invalid"), UNPROVEN);
  // `early` was moved onto x on the 4th and left it some way nobody recorded.
  // `late` has it now, so they got it after that, and after the request.
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId = 'late'");
  await plantEmailChange("early", "e-0@example.invalid", x, "done", october(4));
  await assert.rejects(found("2026-10-03"), FORMER);
  await found("2026-10-05");
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId = 'early'");
});

void test("an account named on a request had the address asked about when it was made", async () => {
  const asked = (address: string, requested = "2026-10-03", through: object = db) =>
    checkOwner(mail("n"), {
      at: requested,
      owner: "named",
      userId: "named",
      asked: mail(address),
      db: Object.assign(Object.create(db), through),
    });
  // l -> m on the 4th, m -> n on the 6th.
  await plantEmailChange("named", mail("m"), mail("n"), "done", october(6));
  await plantEmailChange("named", mail("l"), mail("m"), "done", october(4));
  await asked("l");
  await asked("m", "2026-10-05");
  // They left m after this request too, but only reached it after the request.
  await assert.rejects(asked("m"), UNPROVEN);
  await assert.rejects(asked("l", "2026-10-05"), UNPROVEN);
  await assert.rejects(asked("n"), UNPROVEN);
  // Another member's move off the address asked about proves nothing, even
  // when a request in the same file names them too.
  await plantEmailChange("another", mail("p"), mail("q"), "done", october(3));
  const hash = (name: string) => suppressionHmac(mail(name), key);
  const [n, p, q, l] = [await hash("n"), await hash("p"), await hash("q"), await hash("l")];
  const file = (askedHmac: string) =>
    refuseWrongAccount(
      db,
      columns,
      [
        { hmac: n, requestedAt: "2026-10-02T00:00:00.000Z", userId: "named", askedHmac },
        { hmac: q, requestedAt: "2026-10-02T00:00:00.000Z", userId: "another", askedHmac: p },
      ],
      new Map([
        ["named", { hmac: n }],
        ["another", { hmac: q }],
      ]),
    );
  await assert.rejects(file(p), UNPROVEN);
  await file(l);
  // Moved exactly when they asked: nothing says which came first.
  await assert.rejects(asked("l", "2026-10-04T00:00:00.000Z"), UNPROVEN);
  // One unreadable date among their own moves: it could be the first, so the
  // readable one proves nothing.
  const unreadable = {
    execute: async (sql: string, values: string[]) => {
      const [rows] = await db.query(sql, values);
      return [
        z
          .array(z.record(z.string(), z.unknown()))
          .parse(rows)
          .map((row) =>
            row["newHmac"] === n ? Object.assign(row, { movedAt: "0000-00-00 00:00:00.000" }) : row,
          ),
      ];
    },
  };
  await asked("l");
  await assert.rejects(asked("l", "2026-10-03", unreadable), UNPROVEN);
  // Two first moves at one moment: a person has to work out which it was.
  await plantEmailChange("named", mail("l"), mail("z"), "done", october(4));
  await assert.rejects(asked("l"), UNPROVEN);
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId IN ('named', 'another')");
});

void test("a named account never answers for someone else who had the address since the request", async () => {
  // Olga left a on the 2nd. Uma got it in a way nobody recorded, then left it
  // for b on the 4th.
  const [a, b] = [mail("a"), mail("b")];
  await plantEmailChange("olga", a, mail("o"), "done", october(2));
  await plantEmailChange("uma", a, b, "done", october(4));
  const uma = (at: string) => checkOwner(b, { at, owner: "uma", userId: "uma", asked: a });
  // Olga's request about a, made while it was hers.
  await assert.rejects(uma("2026-10-01"), UNPROVEN);
  await assert.rejects(uma("2026-10-02T00:00:00.000Z"), UNPROVEN);
  // Uma's own, made once Olga had gone: Olga's earlier move doesn't count.
  await uma("2026-10-02T00:00:00.001Z");
  await uma("2026-10-03");
  // Someone else had it for a while since then, even if that was undone.
  await plantEmailChange("pat", mail("p"), a, "done", october(5));
  await assert.rejects(uma("2026-10-03"), UNPROVEN);
  await db.execute("UPDATE egghead_MemberEmailChange SET state = 'undone' WHERE userId = 'pat'");
  // Undone, but nothing says when: that is a broken record, whatever its date.
  await assert.rejects(uma("2026-10-03"), FORMER);
  await db.execute(
    "UPDATE egghead_MemberEmailChange SET createdAt = '2026-10-01' WHERE userId = 'pat'",
  );
  await assert.rejects(uma("2026-10-03"), FORMER);
  await plantEmailChange("pat", a, mail("p"), "moved_back", october(5));
  await assert.rejects(uma("2026-10-03"), UNPROVEN);
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId = 'pat'");
  await uma("2026-10-03");
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId IN ('olga', 'uma')");
});

const namedFile = (requested: string, named: boolean) =>
  `${JSON.stringify({
    version: 2,
    approval: "desk-review-fixture",
    requests: [
      {
        hmac: "b".repeat(64),
        requestedAt: requested,
        reviewer: "desk",
        supportReference: "case-1",
        provenBy: "own-address" as const,
        ...(named ? { userId: "uma", askedHmac: "a".repeat(64) } : {}),
      },
    ],
  })}\n`;
void test("a request that names its account needs the time of day, or it can name the wrong person", async () => {
  // Uma is moved off a at 10:00. Its next owner signs up there and asks at 15:00.
  const [a, b] = [mail("a"), mail("b")];
  await plantEmailChange("uma", a, b, "done", "2026-10-03 10:00:00.000");
  const uma = (at: string) => checkOwner(b, { at, owner: "uma", userId: "uma", asked: a });
  await assert.rejects(uma("2026-10-03T15:00:00.000Z"), UNPROVEN);
  // Filed as the day alone, it would mean midnight, and Uma would be erased.
  await uma("2026-10-03T00:00:00.000Z");
  // So does a bare date something turned into a time, and a minute alone means
  // its first second.
  for (const at of [
    "2026-10-03",
    "2026-10-03T00:00:00Z",
    "2026-10-03T00:00:00.000Z",
    "2026-10-03T15:00Z",
  ])
    assert.throws(
      () => parseNativeRequests(namedFile(at, true)),
      { code: "NATIVE_REQUEST_TIME_REQUIRED" },
      at,
    );
  for (const at of ["2026-10-03T15:00:00Z", "2026-10-03T00:00:00.001Z", "2026-10-03T00:00:01Z"])
    assert.equal(parseNativeRequests(namedFile(at, true)).requests.length, 1, at);
  // By address alone, an earlier time only makes it refuse more.
  assert.equal(parseNativeRequests(namedFile("2026-10-03", false)).requests.length, 1);
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId = 'uma'");
});

void test("two members who swapped addresses are never taken for each other", async () => {
  const [a, b, spare] = ["a@example.invalid", "b@example.invalid", "spare@example.invalid"];
  await plantEmailChange("ann", a, spare, "done", october(2));
  await plantEmailChange("bob", b, a, "done", october(3));
  await plantEmailChange("ann", spare, b, "done", october(4));
  // Before, and between the moves, each address could mean the other member.
  await sequence(["2026-10-01", "2026-10-02T12:00:00Z"], async (at) => {
    await assert.rejects(checkOwner(a, { at, owner: "bob" }), FORMER);
    await assert.rejects(checkOwner(b, { at, owner: "ann" }), FORMER);
  });
  await assert.rejects(checkOwner(b, { at: "2026-10-03T12:00:00Z", owner: "ann" }), FORMER);
  await checkOwner(a, { at: "2026-10-05", owner: "bob" });
  await checkOwner(b, { at: "2026-10-05", owner: "ann" });
  // Nobody has the spare address, so it may still be Ann asking.
  await assert.rejects(checkOwner(spare, { at: "2026-10-05" }), FORMER);
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId IN ('ann', 'bob')");
});

void test("an undone change without its move back stops every request for either address", async () => {
  const [home, typo] = ["home@example.invalid", "typo@example.invalid"];
  const both = async (refused: boolean) =>
    sequence([home, typo], async (address) => {
      const check = checkOwner(address, { at: "2026-10-09", owner: "holder" });
      await (refused ? assert.rejects(check, FORMER) : check);
    });
  await sequence(["undo_pending", "undone"], async (state) => {
    await plantEmailChange("back", home, typo, state, october(5));
    await both(true);
    // None of these is this undo: another member's, the same way, or earlier.
    await plantEmailChange("someone", typo, home, "moved_back", october(6));
    await plantEmailChange("back", home, typo, "moved_back", october(6));
    await plantEmailChange("back", typo, home, "moved_back", october(4));
    await both(true);
    await plantEmailChange("back", typo, home, "moved_back", october(6));
    await both(false);
    await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId IN ('back', 'someone')");
  });
});

void test("a change made twice and undone twice needs both moves back on record", async () => {
  const [home, typo] = [mail("home"), mail("typo")];
  const check = () => checkOwner(home, { at: "2026-10-09", owner: "twice" });
  await plantEmailChange("twice", home, typo, "undone", october(2));
  await plantEmailChange("twice", home, typo, "undone", october(4));
  // Only the second undo was recorded, so the first is still a gap.
  await plantEmailChange("twice", typo, home, "moved_back", october(5));
  await assert.rejects(check(), FORMER);
  // Two moves back, but both before the second change.
  await db.execute(
    "UPDATE egghead_MemberEmailChange SET createdAt = '2026-10-03' WHERE userId = 'twice' AND state = 'moved_back'",
  );
  await plantEmailChange("twice", typo, home, "moved_back", october(3));
  await assert.rejects(check(), FORMER);
  await plantEmailChange("twice", typo, home, "moved_back", october(5));
  await check();
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId = 'twice'");
});

void test("two different changes, each undone, each count their own move back", async () => {
  const [home, typo, other] = [mail("home"), mail("typo"), mail("other")];
  const check = () => checkOwner(home, { at: "2026-10-09", owner: "pair" });
  await plantEmailChange("pair", home, typo, "undone", october(2));
  await plantEmailChange("pair", typo, home, "moved_back", october(3));
  await plantEmailChange("pair", home, other, "undone", october(4));
  await assert.rejects(check(), FORMER);
  await plantEmailChange("pair", other, home, "moved_back", october(5));
  await check();
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId = 'pair'");
});

void test("an undo counts from when it happened, for both addresses", async () => {
  const [home, typo] = ["home@example.invalid", "typo@example.invalid"];
  // `back` was moved off home on the 2nd and back onto it on the 6th.
  await plantEmailChange("back", home, typo, "undone", october(2));
  await plantEmailChange("back", typo, home, "moved_back", october(6));
  // Made while `back` wasn't there, so it could be anyone's.
  await assert.rejects(checkOwner(home, { at: "2026-10-04", owner: "back" }), FORMER);
  // They had the other address then, so only a request about that one is theirs.
  const own = { owner: "back", userId: "back" };
  await assert.rejects(checkOwner(home, { ...own, at: "2026-10-04", asked: home }), UNPROVEN);
  await checkOwner(home, { ...own, at: "2026-10-04", asked: typo });
  // Before either move they had home, though that change was undone.
  await checkOwner(home, { ...own, at: "2026-10-01", asked: home });
  await assert.rejects(checkOwner(home, { ...own, at: "2026-10-01", asked: typo }), UNPROVEN);
  await checkOwner(home, { at: "2026-10-07", owner: "back" });
  // Made before either move: theirs, but it refuses, and they ask again.
  await assert.rejects(checkOwner(home, { at: "2026-10-01", owner: "back" }), FORMER);
  // The other address was `back`'s until the 6th, and someone else has it now.
  const next = { owner: "next" };
  await assert.rejects(checkOwner(typo, { ...next, at: "2026-10-04" }), FORMER);
  await assert.rejects(checkOwner(typo, { ...next, at: "2026-10-04", userId: "next" }), FORMER);
  await checkOwner(typo, { ...next, at: "2026-10-07" });
  // Nobody has it: it may still be `back` asking.
  await assert.rejects(checkOwner(typo, { at: "2026-10-04" }), FORMER);
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId = 'back'");
});

void test("a request filed by account needs that account to have the address now", async () => {
  const x = "x@example.invalid";
  await plantEmailChange("first", x, "y@example.invalid", "done", october(2));
  await plantEmailChange("first", "y@example.invalid", x, "done", october(3));
  // Back on an address it once left: only the account id can say who is meant.
  const early = "2026-10-01";
  await assert.rejects(checkOwner(x, { at: early, owner: "first" }), FORMER);
  await checkOwner(x, { at: early, owner: "first", userId: "first", asked: x });
  // Out of date: someone else has the address, or the account is gone.
  const stale = { userId: "first" };
  await assert.rejects(checkOwner("y@example.invalid", { ...stale, owner: "second" }), MISMATCH);
  await assert.rejects(checkOwner("y@example.invalid", stale), MISMATCH);
  // The pass erases by address, so a second account on it would go too.
  await sequence(
    [
      ["first", "twin"],
      ["twin", "first"],
    ],
    (owner) => assert.rejects(checkOwner("x@example.invalid", { ...stale, owner }), MISMATCH),
  );
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId = 'first'");
});

void test("the runbook's former-address query names every past owner, each with only their current hash", async () => {
  const runbook = await readFile(
    new URL("../docs/runbooks/erasure-cb-pass.md", import.meta.url),
    "utf8",
  );
  const query = /```sql\n(SELECT latest\.userId[^`]*)```/.exec(runbook)?.[1];
  assert.ok(query);
  const placeholder = "<suppression HMAC of the address in the request>";
  assert.equal(query.split(placeholder).length, 2);
  const owners = async (address: string) => {
    const hash = await suppressionHmac(address, key);
    const [rows] = await db.query(query.replace(placeholder, hash));
    return z.array(z.object({ userId: z.string(), newHmac: z.string() })).parse(rows);
  };
  const now = (userId: string, address: string) =>
    suppressionHmac(address, key).then((newHmac) => ({ userId, newHmac }));
  // `first` moved off the shared address, then moved again. `second` had it
  // next and moved off it later; their newest change was undone.
  await plantEmailChange(
    "first",
    "shared@example.invalid",
    "f-1@example.invalid",
    "done",
    october(1),
  );
  await plantEmailChange("first", "f-1@example.invalid", "f-2@example.invalid", "done", october(4));
  await plantEmailChange(
    "second",
    "shared@example.invalid",
    "s-1@example.invalid",
    "done",
    october(3),
  );
  await plantEmailChange(
    "second",
    "s-1@example.invalid",
    "s-2@example.invalid",
    "undone",
    october(5),
  );
  await plantEmailChange(
    "second",
    "s-2@example.invalid",
    "s-1@example.invalid",
    "moved_back",
    october(7),
  );
  // Undone: this member is back on the shared address.
  await plantEmailChange(
    "third",
    "shared@example.invalid",
    "t-1@example.invalid",
    "undone",
    october(6),
  );
  await plantEmailChange(
    "third",
    "t-1@example.invalid",
    "shared@example.invalid",
    "moved_back",
    october(8),
  );
  assert.deepEqual(await owners("shared@example.invalid"), [
    await now("first", "f-2@example.invalid"),
    await now("second", "s-1@example.invalid"),
  ]);
  // Asked while on an address a later undo took them off.
  assert.deepEqual(await owners("t-1@example.invalid"), [
    await now("third", "shared@example.invalid"),
  ]);
  assert.deepEqual(await owners("f-1@example.invalid"), [
    await now("first", "f-2@example.invalid"),
  ]);
  assert.deepEqual(await owners("stranger@example.invalid"), []);
  // Two changes at the same moment: both come back, and the runbook says stop.
  await plantEmailChange("first", "f-2@example.invalid", "f-3@example.invalid", "done", october(4));
  assert.equal((await owners("f-1@example.invalid")).length, 2);
  await db.execute(
    "DELETE FROM egghead_MemberEmailChange WHERE userId IN ('first', 'second', 'third')",
  );
});

void test("the change table joins to users whatever the database's default collation", async () => {
  const other = `${database}_unicode`;
  await db.query(
    `CREATE DATABASE ${identifier(other)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  try {
    await db.query(`USE ${identifier(other)}`);
    const ddl = await readFile(
      new URL("../apps/builder-egghead/test/fixtures/live-schema.sql", import.meta.url),
      "utf8",
    );
    await sequence(
      [
        ...fixtureStatements(ddl).filter((sql) => sql.startsWith("CREATE TABLE `egghead_User` ")),
        ...(await migration("0004-member-email-change.sql")),
      ],
      async (sql) => {
        await db.query(sql);
      },
    );
    // Plain queries: the driver's prepared statements stay on the first database.
    await db.query("INSERT INTO egghead_User (id, email) VALUES ('joined', 'j@example.invalid')");
    await db.query(
      "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state) VALUES (?, 'joined', ?, ?, 'done')",
      [randomUUID(), "a".repeat(64), "b".repeat(64)],
    );
    const [joined] = await db.query(
      "SELECT u.id FROM egghead_MemberEmailChange c JOIN egghead_User u ON u.id = c.userId",
    );
    assert.deepEqual(joined, [{ id: "joined" }]);
  } finally {
    await db.query(`USE ${identifier(database)}`);
    await db.query(`DROP DATABASE ${identifier(other)}`);
  }
});

void test("a team owner holds rather than scrubbing a member's seat", async () => {
  const team = find(await capture(), "teamlead");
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

/** Carry a plan out, read it back, and return the subscription's fields as stored. */
async function applied(candidate: Candidate) {
  await db.beginTransaction();
  try {
    await sequence(candidate.changes, (entry) => mutate(db, entry));
    await sequence(candidate.changes, (entry) => verifyChange(db, entry));
    await db.commit();
  } catch (error) {
    await db.rollback();
    throw error;
  }
  const [stored] = await queryRows(db, "SELECT fields FROM egghead_Subscription WHERE id = ?", [
    `cb_sub_${candidate.hmac.slice(0, 12)}`,
  ]);
  assert.ok(stored && typeof stored["fields"] === "string");
  return stored["fields"];
}

void test("a team's invite key stays as it is, and holds nobody up", async () => {
  const plan = await capture();
  const candidate = find(plan, "teamkey");
  assert.equal(candidate.group, "delete");
  assert.deepEqual(candidate.blockers, []);
  const change = subscriptionChange(candidate);
  assert.ok(change?.set && typeof change.set["fields"] === "string");
  const expected = {
    ...fields(ERASURE_SENTINEL_USER_ID),
    membershipKind: "team",
    membershipState: {
      ...fields(ERASURE_SENTINEL_USER_ID).membershipState,
      assignments: [],
    },
    teamInviteKey: inviteKey,
  };
  assert.deepEqual(JSON.parse(change.set["fields"]), expected);
  // Anything else in its place is read by a person first.
  assert.ok(
    find(plan, "teamkeyodd").blockers.includes(
      "unreviewed financial metadata: egghead_Subscription",
    ),
  );
  // And a team that still has members holds as before.
  assert.ok(
    find(plan, "teamkeyshared").blockers.includes("shared money ownership: egghead_Subscription"),
  );
  const stored = await applied(candidate);
  assert.deepEqual(JSON.parse(stored), expected);
  assert.deepEqual(scrubSubscriptionFields(stored, "teamkey", ERASURE_SENTINEL_USER_ID), {
    kind: "unchanged",
  });
});

void test("what a team bought and a deleted customer's marker stay, and hold nobody up", async () => {
  const candidate = find(await capture(), "bought");
  assert.equal(candidate.group, "delete");
  assert.deepEqual(candidate.blockers, []);
  const change = subscriptionChange(candidate);
  assert.ok(change?.set && typeof change.set["fields"] === "string");
  const expected = {
    ...fields(ERASURE_SENTINEL_USER_ID),
    membershipState: {
      ...fields(ERASURE_SENTINEL_USER_ID).membershipState,
      assignments: [],
    },
    teamCheckout: teamReceipt(),
    teamActivated: true,
    deletedStripeCustomerMarker: customerMarker,
  };
  assert.deepEqual(JSON.parse(change.set["fields"]), expected);
  const stored = await applied(candidate);
  assert.deepEqual(JSON.parse(stored), expected);
  assert.deepEqual(scrubSubscriptionFields(stored, "bought", ERASURE_SENTINEL_USER_ID), {
    kind: "unchanged",
  });
});

const marker = (value: unknown) => ({ [DELETED_CUSTOMER_MARKER_FIELD]: value });
void test("anything kept whole holds in any other shape", () => {
  const scrub = (more: Record<string, unknown>) =>
    scrubSubscriptionFields(
      JSON.stringify({ ...fields("bought"), ...more }),
      "bought",
      ERASURE_SENTINEL_USER_ID,
    ).kind;
  const receipt = teamReceipt();
  // The same call lets every known shape through.
  for (const known of [
    { teamCheckout: receipt, teamActivated: true },
    { teamCheckout: { ...receipt, origin: "guest" } },
    { teamCheckout: { ...receipt, quote: { ...receipt.quote, mode: "live" } } },
    marker({}),
    marker({ egghead_owner: "rails" }),
    marker(customerMarker),
    { teamInviteKey: inviteKey },
    { membershipKind: "team" },
    { membershipKind: undefined },
    { membershipState: { ...fields("bought").membershipState, kind: "team" } },
  ])
    assert.equal(scrub(known), "scrubbed", JSON.stringify(known));
  for (const other of [
    { teamCheckout: { ...receipt, version: 2 } },
    { teamCheckout: { ...receipt, email: "someone@example.invalid" } },
    { teamCheckout: { ...receipt, attempt: "someone" } },
    { teamCheckout: { ...receipt, origin: "someone" } },
    { teamCheckout: { ...receipt, quote: { ...receipt.quote, version: 2 } } },
    { teamCheckout: { ...receipt, quote: { ...receipt.quote, note: "more" } } },
    { teamCheckout: { ...receipt, quote: { ...receipt.quote, country: "Someone" } } },
    { teamCheckout: null },
    { teamActivated: false },
    { teamActivated: "true" },
    marker({ ...customerMarker, email: "someone@example.invalid" }),
    marker({ egghead_owner: "someone" }),
    marker({ egghead_owner_timeline: "someone" }),
    marker({ egghead_owner_generation: "someone" }),
    marker(null),
    { teamInviteKey: "someone@example.invalid" },
    { teamInviteKey: null },
    { membershipKind: "someone@example.invalid" },
    { membershipKind: null },
    {
      membershipState: {
        ...fields("bought").membershipState,
        kind: "someone@example.invalid",
      },
    },
  ])
    assert.equal(scrub(other), "hold", JSON.stringify(other));
});

void test("a team that moved here holds its owner, and somebody who had a seat that day", async () => {
  const plan = await capture();
  for (const id of ["handedover", "hadseat"])
    assert.ok(
      find(plan, id).blockers.includes("unreviewed financial metadata: egghead_Subscription"),
      id,
    );
});

void test("a signed-in pilot buyer on the Rails path is scrubbed the same way, reduction included, and reads back", async () => {
  const pilot = find(await capture(), "pilot");
  assert.equal(pilot.group, "delete");
  assert.deepEqual(pilot.blockers, []);
  assert.equal(pilot.authoritySource, "axiom-completed-deletion-start");
  const expected = {
    ...fields(ERASURE_SENTINEL_USER_ID),
    membershipState: {
      ...fields(ERASURE_SENTINEL_USER_ID).membershipState,
      assignments: [],
      // Only the subject leaves `retainedUserIds`; seats, savedAt and periodEnd stay.
      reduction: pilotReduction(),
    },
  };
  const change = subscriptionChange(pilot);
  assert.ok(change?.set && typeof change.set["fields"] === "string");
  assert.deepEqual(JSON.parse(change.set["fields"]), expected);
  await db.beginTransaction();
  try {
    await sequence(pilot.changes, (entry) => mutate(db, entry));
    await sequence(pilot.changes, (entry) => verifyChange(db, entry));
    await db.commit();
  } catch (error) {
    await db.rollback();
    throw error;
  }
  const [stored] = await queryRows(db, "SELECT fields FROM egghead_Subscription WHERE id = ?", [
    `cb_sub_${pilot.hmac.slice(0, 12)}`,
  ]);
  assert.ok(stored && typeof stored["fields"] === "string");
  assert.deepEqual(JSON.parse(stored["fields"]), expected);
});

void test("another user retained in a seat reduction holds", async () => {
  const reducer = find(await capture(), "reducer");
  assert.ok(reducer.blockers.includes("shared money ownership: egghead_Subscription"));
});

void test("a native buyer with a live subscription holds as paid; activity after the request holds as returned", async () => {
  const plan = await capture();
  assert.equal(find(plan, "live").group, "paid");
  assert.equal(find(plan, "pausedsub").group, "paid");
  assert.equal(find(plan, "back").group, "returned");
});

void test("a request for anyone Rails knew holds, and a native row without a request is never deleted", async () => {
  const plan = await capture();
  for (const id of ["linked", "railsrow", "railsknown"]) {
    const candidate = find(plan, id);
    assert.ok(candidate.blockers.includes(NATIVE_REQUEST_INELIGIBLE), id);
  }
  // Rails has nobody there now, and the index still has an old account at the address.
  assert.deepEqual(find(plan, "indexed").blockers, ["SHARED_ADDRESS_UNCLEAR"]);
  // Rails knew it: the request never supplies an erasure time.
  assert.equal(find(plan, "railsknown").group, "erasure-time-unknown");
  const norequest = find(plan, "norequest");
  assert.equal(norequest.group, "erasure-time-unknown");
  assert.equal(norequest.authoritySource, undefined);
  // Without the file, every native subject waits.
  const unfiled = await capture({ requests: [] });
  assert.equal(find(unfiled, "teamlead").group, "erasure-time-unknown");
});

void test("the suppression writer adds only new rows and refuses any existing one, lifted or not", async () => {
  const fresh = await suppressionHmac("fresh-native@example.invalid", key);
  const lifted = await suppressionHmac("lifted@example.invalid", key);
  const asked = (hmac: string) => [{ hmac, requestedAt }];
  await insert("ErasureSuppression", {
    hmac: lifted,
    source: "rails_mailkick",
    liftedAt: "2026-11-01 00:00:00",
  });
  await db.beginTransaction();
  try {
    assert.deepEqual(await appendNativeSuppressions(db, asked(fresh), key), { written: 1 });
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
      appendNativeSuppressions(db, asked(lifted), key),
      /NATIVE_REQUEST_ALREADY_SUPPRESSED/,
    );
    await assert.rejects(
      appendNativeSuppressions(db, asked(fresh), key),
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

/** Writes one request's row as the command does, on its own connection. */
async function writeRow(
  request: { address: string; at?: string; userId?: string; asked?: string },
  writer: Db = db,
) {
  const hmac = await suppressionHmac(mail(request.address), key);
  const askedHmac = request.asked ? await suppressionHmac(mail(request.asked), key) : undefined;
  const row = { hmac, requestedAt: request.at ?? requestedAt, userId: request.userId, askedHmac };
  await writer.beginTransaction();
  try {
    const result = await appendNativeSuppressions(writer, [row], key);
    await writer.commit();
    return result;
  } catch (error) {
    await writer.rollback();
    throw error;
  }
}
const suppressed = async (address: string) =>
  (
    await queryRows(db, "SELECT 1 AS present FROM egghead_ErasureSuppression WHERE hmac = ?", [
      await suppressionHmac(mail(address), key),
    ])
  ).length > 0;
const later = "2026-12-01 10:00:00.000";
const move = (userId: string, from: string, to: string, state = "done", at = later) =>
  plantEmailChange(userId, mail(from), mail(to), state, at);

void test("a move recorded since the preflight stops the suppression rows, and leaves none behind", async () => {
  // Off the address, onto it, and an undo with no move back on record.
  await move("w-1", "w-left", "w-new");
  await move("w-2", "w-old", "w-joined", "stripe_pending");
  await move("w-3", "w-odd", "w-gone", "undone");
  await sequence(["w-left", "w-joined", "w-odd"], async (address) => {
    await assert.rejects(writeRow({ address }), FORMER, address);
    assert.equal(await suppressed(address), false, address);
  });
  // One refusal stops the whole file.
  const clean = await suppressionHmac(mail("w-clean"), key);
  const left = await suppressionHmac(mail("w-left"), key);
  await db.beginTransaction();
  await assert.rejects(
    appendNativeSuppressions(
      db,
      [clean, left].map((hmac) => ({ hmac, requestedAt })),
      key,
    ),
    FORMER,
  );
  await db.rollback();
  assert.equal(await suppressed("w-clean"), false);
  // A move from before the request doesn't count: whoever has it now asked.
  await move("w-4", "w-early", "w-elsewhere", "done", beforeRequest);
  assert.deepEqual(await writeRow({ address: "w-early" }), { written: 1 });
  assert.equal(await suppressed("w-early"), true);
});

void test("an account named on a request must still have the address when the rows are written", async () => {
  const user = (id: string, address: string) =>
    insert("User", { id, email: mail(address), role: "user" });
  const at = "2026-12-01T09:00:00.000Z";
  // Moved from w-a to w-b after asking about w-a. The request names w-b.
  await user("w-named", "W-B");
  await move("w-named", "w-a", "w-b");
  const named = { address: "w-b", at, userId: "w-named", asked: "w-a" };
  // Moved on again since the preflight: their first move still fits the request.
  await db.execute("UPDATE egghead_User SET email = ? WHERE id = 'w-named'", [mail("w-c")]);
  await move("w-named", "w-b", "w-c", "done", "2026-12-01 11:00:00.000");
  await assert.rejects(writeRow(named), MISMATCH);
  // Gone altogether.
  await assert.rejects(writeRow({ ...named, userId: "w-nobody" }), MISMATCH);
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE oldHmac = ?", [
    await suppressionHmac(mail("w-b"), key),
  ]);
  await db.execute("UPDATE egghead_User SET email = ? WHERE id = 'w-named'", [mail("W-B")]);
  // Someone else has had the address asked about since then.
  await move("w-other", "w-x", "w-a", "done", "2026-12-01 12:00:00.000");
  await assert.rejects(writeRow(named), UNPROVEN);
  await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId = 'w-other'");
  assert.equal(await suppressed("w-b"), false);
  assert.deepEqual(await writeRow(named), { written: 1 });
  await db.execute("DELETE FROM egghead_User WHERE id = 'w-named'");
});

void test("before the email-change table exists, only a request that names no account is written", async () => {
  await insert("User", { id: "w-early-named", email: mail("w-no-table"), role: "user" });
  const named = { userId: "w-early-named", asked: "w-asked", at: "2026-12-01T09:00:00.000Z" };
  await db.query("RENAME TABLE egghead_MemberEmailChange TO egghead_MemberEmailChange_away");
  try {
    // Nothing on record can prove which address the account had.
    await assert.rejects(writeRow({ address: "w-no-table", ...named }), UNPROVEN);
    assert.equal(await suppressed("w-no-table"), false);
    assert.deepEqual(await writeRow({ address: "w-no-table" }), { written: 1 });
  } finally {
    await db.query("RENAME TABLE egghead_MemberEmailChange_away TO egghead_MemberEmailChange");
    await db.execute("DELETE FROM egghead_User WHERE id = 'w-early-named'");
  }
});

void test("an email change saved at the same moment is seen, or sees the rows", async () => {
  const [writer, mover] = await Promise.all([connect(), connect()]);
  try {
    await sequence([writer, mover], async (connection) => {
      await connection.query(`USE ${identifier(database)}`);
      await connection.query("SET SESSION innodb_lock_wait_timeout = 10");
    });
    const waiting = async (id: number | null) => {
      const [row] = await queryRows(
        db,
        "SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = ? AND trx_state = 'LOCK WAIT'",
        [id],
      );
      return Number(row?.["n"]) === 1;
    };
    const untilWaiting = async (id: number | null, left = 40): Promise<void> => {
      if (await waiting(id)) return;
      if (!left) assert.fail("never waited");
      // InnoDB serves this table from a cache that only ages out after 100 ms.
      await new Promise((done) => setTimeout(done, 150));
      return untilWaiting(id, left - 1);
    };
    const changeOf = async (userId: string, from: string, to: string) => ({
      userId,
      from: mail(from),
      to: mail(to),
      fromHmac: await suppressionHmac(mail(from), key),
      toHmac: await suppressionHmac(mail(to), key),
      accountKey: "",
      undo: false,
    });
    // The lookup is the email-change tool's own. This stands in for its save,
    // which is moveAccount in member-email-change.ts: the lookup, the address
    // and this row in one transaction. Keep the two alike.
    const look = (change: Awaited<ReturnType<typeof changeOf>>) =>
      readSuppressed(mover, change, " FOR SHARE");
    const save = ({ userId, fromHmac, toHmac }: Awaited<ReturnType<typeof changeOf>>) =>
      mover.execute(
        "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state, createdAt) VALUES (?, ?, ?, ?, 'done', ?)",
        [randomUUID(), userId, fromHmac, toHmac, later],
      );
    const refusedLater = (address: string) =>
      writeRow({ address }, writer).then(
        () => null,
        (error: unknown) => error,
      );

    // A change off the address, then one onto it, whichever comes first.
    await sequence(
      [
        ["w-off", "w-elsewhere-1"],
        ["w-elsewhere-2", "w-on"],
      ] as const,
      async ([from, to]) => {
        const address = from === "w-off" ? from : to;
        // The change looks for an erasure, finds none, and saves. The rows wait for it.
        const change = await changeOf(`w-${address}`, from, to);
        await mover.beginTransaction();
        assert.equal(await look(change), false);
        const late = refusedLater(address);
        await untilWaiting(writer.threadId);
        await save(change);
        await mover.commit();
        assert.equal(z.object({ code: z.string() }).parse(await late).code, FORMER.code, address);
        assert.equal(await suppressed(address), false, address);

        // The rows are in first, and not saved yet. The change waits, then finds one.
        const next = await changeOf("w-next", `${from}-next`, `${to}-next`);
        const hmac = address === from ? next.fromHmac : next.toHmac;
        await writer.beginTransaction();
        await appendNativeSuppressions(writer, [{ hmac, requestedAt }], key);
        await mover.beginTransaction();
        const looked = look(next);
        await untilWaiting(mover.threadId);
        await writer.commit();
        assert.equal(await looked, true, address);
        await mover.rollback();
      },
    );

    // A change already saving, that never looked: only the check's own lock waits for it.
    await mover.beginTransaction();
    await save(await changeOf("w-unlooked", "w-unsaved", "w-elsewhere-3"));
    const late = refusedLater("w-unsaved");
    await untilWaiting(writer.threadId);
    await mover.commit();
    assert.equal(z.object({ code: z.string() }).parse(await late).code, FORMER.code);
    assert.equal(await suppressed("w-unsaved"), false);
  } finally {
    await Promise.all([writer.end(), mover.end()]);
    await db.execute("DELETE FROM egghead_MemberEmailChange WHERE userId LIKE 'w-%'");
  }
});

void test("the request pin covers raw bytes: a BOM or an invalid UTF-8 byte refuses even when pinned", async () => {
  const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? tmpdir(), "native-request-"));
  const canonical = canonicalNativeRequests({
    version: 2,
    approval: "desk-review-fixture",
    requests: [
      {
        hmac: "d".repeat(64),
        requestedAt,
        reviewer: "desk",
        supportReference: "case",
        provenBy: "own-address" as const,
      },
    ],
  });
  const good = path.join(dir, "good.json");
  await writeFile(good, canonical);
  assert.equal(
    readNativeRequests(good, nativeRequestSha(Buffer.from(canonical))).file.requests.length,
    1,
  );
  const variants = {
    bom: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(canonical)]),
    // One byte inside the approval string becomes 0xff: never valid UTF-8.
    invalid: Buffer.from(canonical).fill(0xff, 30, 31),
  };
  await sequence(Object.entries(variants), async ([name, bytes]) => {
    const file = path.join(dir, `${name}.json`);
    await writeFile(file, bytes);
    // Pinned to its own raw bytes, so only the decoding can refuse it.
    assert.throws(
      () => readNativeRequests(file, nativeRequestSha(bytes)),
      /NATIVE_REQUEST_FILE_ENCODING/,
      name,
    );
  });
  // A pin over the decoded text of a BOM file is not a pin over its bytes.
  const bomFile = path.join(dir, "bom.json");
  assert.throws(
    () => readNativeRequests(bomFile, nativeRequestSha(canonical)),
    /NATIVE_REQUEST_PIN_REQUIRED/,
  );
});

void test("the writer's preflight check passes only a fresh, matching receipt where every request is a clean delete", () => {
  const requestSha = "e".repeat(64);
  const ok = {
    hmac: `${"1".repeat(16)}${"0".repeat(48)}`,
    requestedAt,
    reviewer: "d",
    supportReference: "case-ok",
    provenBy: "own-address" as const,
  };
  const held = {
    hmac: `${"2".repeat(16)}${"0".repeat(48)}`,
    requestedAt,
    reviewer: "d",
    supportReference: "case-held",
    provenBy: "own-address" as const,
  };
  const missing = {
    hmac: `${"3".repeat(16)}${"0".repeat(48)}`,
    requestedAt,
    reviewer: "d",
    supportReference: "case-missing",
    provenBy: "own-address" as const,
  };
  const paid = {
    hmac: `${"4".repeat(16)}${"0".repeat(48)}`,
    requestedAt,
    reviewer: "d",
    supportReference: "case-paid",
    provenBy: "own-address" as const,
  };
  const receipt = (overrides: Record<string, unknown> = {}) => {
    const bytes = Buffer.from(
      JSON.stringify({
        mode: "dry-run",
        asOf: new Date(asOf).toISOString(),
        nativePreflight: true,
        nativeRequestSha256: requestSha,
        blockers: [],
        targets: [
          { prefix: "1".repeat(16), group: "delete", blockers: [] },
          {
            prefix: "2".repeat(16),
            group: "held: unresolved coverage",
            blockers: [NATIVE_REQUEST_INELIGIBLE],
          },
          { prefix: "4".repeat(16), group: "paid", blockers: [] },
        ],
        ...overrides,
      }),
    );
    return { receiptBytes: bytes, receiptSha: nativeRequestSha(bytes) };
  };
  const check = (batch: NativeRequest[], overrides: Record<string, unknown> = {}, now = asOf) =>
    checkNativePreflight({ ...receipt(overrides), requests: batch, requestSha, now });
  assert.deepEqual(check([ok]), []);
  assert.deepEqual(check([ok, held, missing, paid]), [
    {
      supportReference: "case-held",
      prefix: "2".repeat(16),
      reason: `GROUP:held: unresolved coverage;BLOCKED:${NATIVE_REQUEST_INELIGIBLE}`,
    },
    { supportReference: "case-missing", prefix: "3".repeat(16), reason: "NO_SINGLE_TARGET" },
    { supportReference: "case-paid", prefix: "4".repeat(16), reason: "GROUP:paid" },
  ]);
  assert.deepEqual(
    check([ok], {
      targets: [{ prefix: "1".repeat(16), group: "delete", blockers: ["Stripe evidence missing"] }],
    }),
    [
      {
        supportReference: "case-ok",
        prefix: "1".repeat(16),
        reason: "BLOCKED:Stripe evidence missing",
      },
    ],
  );
  assert.throws(() => check([ok], { nativePreflight: false }), /NATIVE_PREFLIGHT_RECEIPT_INVALID/);
  assert.throws(
    () => check([ok], { nativeRequestSha256: "f".repeat(64) }),
    /NATIVE_PREFLIGHT_FILE_MISMATCH/,
  );
  assert.throws(() => check([ok], { blockers: ["x"] }), /NATIVE_PREFLIGHT_RUN_BLOCKED/);
  assert.throws(() => check([ok], {}, asOf + 61 * 60 * 1000), /NATIVE_PREFLIGHT_EXPIRED/);
  assert.throws(
    () =>
      checkNativePreflight({
        ...receipt(),
        receiptSha: "0".repeat(64),
        requests: [ok],
        requestSha,
        now: asOf,
      }),
    /NATIVE_PREFLIGHT_PIN_REQUIRED/,
  );
});

void test("native eligibility needs a Rails user count of exactly zero; partial coverage counts only then", () => {
  const none = unknownToRails();
  assert.equal(railsNeverKnew(none), true);
  assert.equal(railsNeverKnew({ ...none, coverage: "complete" }), true);
  // Older evidence has no count, so it never qualifies.
  const { railsUserCount: _omitted, ...older } = none;
  assert.equal(railsNeverKnew(older), false);
  // Nor does a read that didn't say it saw everything.
  assert.equal(railsNeverKnew({ ...none, preAxiomReadComplete: undefined }), false);
  assert.equal(railsNeverKnew({ ...none, preAxiomReadComplete: false }), false);
  assert.equal(railsNeverKnew({ ...none, railsUserCount: 1 }), false);
  assert.equal(railsNeverKnew({ ...none, railsUserCount: 2 }), false);
  // One user with every date null: the exporter calls that complete.
  assert.equal(railsNeverKnew({ ...none, railsUserCount: 1, coverage: "complete" }), false);
  assert.equal(railsNeverKnew({ ...none, resolvedRailsUserId: "77" }), false);
  assert.equal(railsNeverKnew(undefined), false);
});

void test("the writer refuses a preflight read from another database or host, or a confirm that names another database", () => {
  const prod = "mysql://writer:secret@db.example.invalid:3306/egghead_prod";
  // The preflight read with a reader credential: credentials are not part of the fingerprint.
  const receiptBytes = Buffer.from(
    JSON.stringify({
      source: sourceFingerprint(
        "mysql://reader:other@db.example.invalid:3306/egghead_prod",
        key,
        "main",
      ),
      branch: "main",
    }),
  );
  const check = (databaseUrl: string, confirmDatabase: string) =>
    checkPreflightSource({
      receiptBytes,
      databaseUrl,
      key,
      confirmDatabase,
      confirmBranch: "main",
    });
  check(prod, "egghead_prod");
  assert.throws(() => check(prod, "egghead_staging"), /NATIVE_REQUEST_WRONG_DATABASE/);
  assert.throws(
    () => check("mysql://writer:secret@db.example.invalid:3306/egghead_staging", "egghead_staging"),
    /NATIVE_PREFLIGHT_SOURCE_MISMATCH/,
  );
  assert.throws(
    () => check("mysql://writer:secret@staging.example.invalid:3306/egghead_prod", "egghead_prod"),
    /NATIVE_PREFLIGHT_SOURCE_MISMATCH/,
  );
  assert.throws(
    () =>
      checkPreflightSource({
        receiptBytes: Buffer.from("{}"),
        databaseUrl: prod,
        key,
        confirmDatabase: "egghead_prod",
        confirmBranch: "main",
      }),
    /NATIVE_PREFLIGHT_RECEIPT_INVALID/,
  );
});

void test("a valid preflight from one branch never authorizes a write confirmed for another branch behind the same URL", () => {
  // PlanetScale branches share host, port and database: the URL alone can't tell them apart.
  const shared = "mysql://writer:secret@db.example.invalid:3306/egghead";
  const fromDev = Buffer.from(
    JSON.stringify({ source: sourceFingerprint(shared, key, "dev"), branch: "dev" }),
  );
  const write = (receiptBytes: Buffer, confirmBranch: string) =>
    checkPreflightSource({
      receiptBytes,
      databaseUrl: shared,
      key,
      confirmDatabase: "egghead",
      confirmBranch,
    });
  // The dev preflight is valid for dev...
  write(fromDev, "dev");
  // ...and refuses a write confirmed for main.
  assert.throws(() => write(fromDev, "main"), /NATIVE_REQUEST_WRONG_BRANCH/);
  // Relabelling the receipt doesn't help: the fingerprint is recomputed under
  // the confirmed branch, and dev's source never matches main.
  const relabelled = Buffer.from(
    JSON.stringify({ source: sourceFingerprint(shared, key, "dev"), branch: "main" }),
  );
  assert.throws(() => write(relabelled, "main"), /NATIVE_PREFLIGHT_SOURCE_MISMATCH/);
});

void test("an account made after the request is never erased for it", async () => {
  await seedBuyer({ id: "newer" });
  assert.equal(find(await capture(), "newer").group, "delete");
  await db.execute(
    "UPDATE egghead_User SET createdAt = '2026-12-01 09:00:00.001' WHERE id = 'newer'",
  );
  assert.equal(find(await capture(), "newer").group, "returned");
});
