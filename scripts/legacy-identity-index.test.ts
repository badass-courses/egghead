// Pure contract for the legacy identity index and start-time sign-up routing.
// The native MySQL proof is legacy-identity-index.mysql.test.ts.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { mysqlConnectionOptionsFromUrl } from "../apps/web/src/db/local-docker";
import { normalizeEmail } from "../apps/web/src/access/rails-access-delta";
import { FORMER_ADDRESS_STATES } from "../apps/web/src/db/member-email-changes";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { allowedMembershipStatement } from "../apps/web/src/subscriptions/writer-statements";
import {
  LEGACY_IDENTITY_KEY_FINGERPRINT_LABEL,
  LegacyIdentityKeyRefused,
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  legacyRailsIdMarker,
  normalizeLegacyIdentityEmail,
} from "../apps/web/src/signup/legacy-identity-hmac";
import {
  LegacyIdentityStoreFailed,
  assertSourceRunId,
  legacyIdentityIndexReader,
  legacyIdentityIndexWriter,
  legacyIdentityRunId,
  parseRailsUserId,
  type CompletedRun,
  type LegacyIdentityHit,
  type SqlQueryClient,
  NO_BLOCKED_ROWS,
} from "../apps/web/src/signup/legacy-identity-index";
import {
  LegacyIdentityLoadFailed,
  LegacyIdentityLoadRefused,
  applyLegacyIdentityLoad,
  exportFileSha256,
  parseLegacyIdentityExport,
  planLegacyIdentityLoad,
  previewLegacyIdentityLoad,
} from "../apps/web/src/signup/legacy-identity-load";
import {
  LEGACY_INDEX_MAX_AGE_MS,
  LEGACY_INDEX_MAX_SKEW_MS,
  LEGACY_INDEX_SEAL_ENV,
  SignupRouteReadFailed,
  isNativeSignupEnabled,
  mysqlSignupRouteReaders,
  resolvePaidSignupRoute,
  resolveSignupRoute,
  type SignupRouteReaders,
} from "../apps/web/src/signup/signup-route";
import { EndedPlanUnreadError } from "../apps/web/src/subscriptions/pilot";
import { connectionTarget, databaseTarget } from "./legacy-identity-index";
import {
  deletedPeople,
  judgeSeal,
  readSealFacts,
  sealReport,
  type SealFacts,
  type SealTerms,
} from "./legacy-identity-seal";
import {
  EXPECTED_COUNTS,
  LEGACY_KEY,
  PEOPLE,
  RAILS_IDS,
  SUPPRESSION_KEY,
  exportLines,
  forbiddenLogText,
  runLoader,
  withEnv,
} from "./legacy-identity-index.fixtures";

const env = { EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY };
const NOW = 1_800_000_000_000;
/** The real fingerprint of the test index key, as the loader stores it. */
const KEY_FINGERPRINT = await legacyIdentityKeyFingerprint(await legacyIdentityKey(env));
const RUN: CompletedRun = { seq: 41, completedAt: NOW - 1000, keyFingerprint: KEY_FINGERPRINT };
const on = <T>(work: () => Promise<T>) => withEnv({ EGGHEAD_NATIVE_SIGNUP_ENABLED: "1" }, work);

void test("key: missing, malformed or uppercase is refused, and the message carries no key", async () => {
  await Promise.all(
    [undefined, "", "a1".repeat(31), "A1".repeat(32), "zz".repeat(32), ` ${LEGACY_KEY}`].map(
      (raw) =>
        assert.rejects(
          legacyIdentityKey({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: raw }),
          LegacyIdentityKeyRefused,
        ),
    ),
  );
  // Never falls back to the suppression key.
  await assert.rejects(
    legacyIdentityKey({ EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: LEGACY_KEY }),
    LegacyIdentityKeyRefused,
  );
  await assert.rejects(
    legacyIdentityKey({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "b2".repeat(31) }),
    (error: unknown) => error instanceof Error && !error.message.includes("b2b2"),
  );
});

const hexOf = (text: string) => Buffer.from(text, "utf8").toString("hex");
const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** HMAC-SHA256 under raw key bytes, independent of the module under test. */
async function hmacWithBytes(keyHex: string, email: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    Buffer.from(keyHex, "hex"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(normalizeSuppressionEmail(email)),
  );
  return Buffer.from(bytes).toString("hex");
}

void test("key reuse: refused on equal effective HMAC keys (prehash, zero padding, both readings, both names), proven against core", async () => {
  const short = "0123456789abcdefghijklmnopqrstuv"; // 32 ASCII bytes
  const long = `${"long-suppression-key-".repeat(4)}end`; // > 64 bytes: SHA-256 prehashed
  // [index key hex, suppression key, env name, does core's HMAC really collide?]
  const reuse: readonly [string, string, string, boolean][] = [
    // UTF-8 reading: the suppression string's bytes are the index key.
    [hexOf(short), short, "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", true],
    // Zero padding: trailing NULs to the 64-byte block change nothing in HMAC.
    [hexOf(short), `${short}\0\0\0`, "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", true],
    // Prehash: a key longer than 64 bytes acts as its SHA-256.
    [sha256Hex(long), long, "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", true],
    // The unprefixed name Rails and custody tools read.
    [sha256Hex(long), long, "ERASURE_SUPPRESSION_HMAC_KEY", true],
    // Hex reading (policy, not a core collision): same decoded bytes, any case.
    [LEGACY_KEY, LEGACY_KEY, "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", false],
    [LEGACY_KEY, LEGACY_KEY.toUpperCase(), "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", false],
  ];
  const email = "parity.check@example.test";
  await mapInOrder(reuse, async ([indexHex, suppression, name, collides]) => {
    await assert.rejects(
      legacyIdentityKey({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: indexHex, [name]: suppression }),
      LegacyIdentityKeyRefused,
    );
    // The refusal targets a real collision: core's own HMAC equals the index key's.
    const [core, index] = await Promise.all([
      suppressionHmac(email, suppression),
      hmacWithBytes(indexHex, email),
    ]);
    assert.equal(core === index, collides);
  });
  // Distinct effective keys under every reading are accepted.
  await Promise.all(
    [SUPPRESSION_KEY, "b2".repeat(32), short, long].map((suppression) =>
      legacyIdentityKey({
        EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY,
        EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: suppression,
        ERASURE_SUPPRESSION_HMAC_KEY: suppression,
      }),
    ),
  );
});

void test("normalisation parity: exactly the suppression normaliser, so both agree on who a person is", async () => {
  const key = await legacyIdentityKey(env);
  const variants = [
    "Dormant.Rails@Example.test",
    "  dormant.rails@example.TEST ",
    "\tDORMANT.RAILS@EXAMPLE.TEST\n",
    "\0dormant.rails@example.test\r",
  ];
  const samples = [...variants, "ΣΑΣ@example.test", "İ@example.test", "\u00a0nbsp@example.test"];
  for (const sample of samples)
    assert.equal(normalizeLegacyIdentityEmail(sample), normalizeSuppressionEmail(sample));
  const digests = await Promise.all(variants.map((email) => legacyIdentityHmac(email, key)));
  assert.equal(new Set(digests).size, 1);
  const suppressionDigests = await Promise.all(
    variants.map((email) => suppressionHmac(email, SUPPRESSION_KEY)),
  );
  assert.equal(new Set(suppressionDigests).size, 1);
  // Separate key families never produce joinable digests.
  assert.notEqual(digests[0], suppressionDigests[0]);
  assert.notEqual(digests[0], await suppressionHmac(variants[0] ?? "", LEGACY_KEY));
  // Unicode whitespace is not stripped, matching Ruby String#strip.
  assert.notEqual(
    await legacyIdentityHmac("\u00a0x@example.test", key),
    await legacyIdentityHmac("x@example.test", key),
  );
  await assert.rejects(legacyIdentityHmac(" \t ", key), /missing/);
});

void test("key fingerprint: HMAC-SHA256 of the fixed label under the index key, never an email digest", async () => {
  const key = await legacyIdentityKey(env);
  const other = await legacyIdentityKey({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "b7".repeat(32) });
  const expected = createHmac("sha256", Buffer.from(LEGACY_KEY, "hex"))
    .update(LEGACY_IDENTITY_KEY_FINGERPRINT_LABEL, "utf8")
    .digest("hex");
  assert.equal(await legacyIdentityKeyFingerprint(key), expected);
  assert.match(expected, /^[0-9a-f]{64}$/);
  assert.notEqual(await legacyIdentityKeyFingerprint(other), expected);
  // The label is not an email, so no row digest can equal the fingerprint.
  assert.ok(!LEGACY_IDENTITY_KEY_FINGERPRINT_LABEL.includes("@"));
  // The plan, and every row in it, carries the fingerprint of the key that hashed it.
  const plan = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(exportLines()),
    key,
    SUPPRESSION_KEY,
  );
  assert.equal(plan.keyFingerprint, expected);
  assert.ok(plan.rows.length > 0);
  assert.ok(plan.rows.every((row) => row.keyFingerprint === expected));
});

type Fake = {
  suppressed?: boolean;
  lifted?: boolean;
  existing?: boolean;
  former?: boolean;
  linkedElsewhere?: boolean;
  hits?: readonly LegacyIdentityHit[];
  run?: CompletedRun | null;
  indexError?: boolean;
  /** This process's key fingerprint; defaults to the run's. */
  keyFingerprint?: string;
  /** The seal setting is there: the load it names, and whether an old plan runs. */
  seal?: {
    run: CompletedRun | null;
    oldPlan?: boolean | "unread";
    /** Rails ids of members who left the address before it was opened again. */
    released?: readonly string[] | "unread";
  };
};

function fakeReaders(fake: Fake) {
  const calls: string[] = [];
  const floors: number[] = [];
  const { seal } = fake;
  const readers: SignupRouteReaders = {
    ...(seal && {
      seal: {
        run: async () => (calls.push("seal"), seal.run),
        hasRunningOldPlan: async ({ emailNormalized, railsUserId }) => {
          calls.push(`old-plan ${emailNormalized} ${railsUserId}`);
          if (seal.oldPlan === "unread") throw new EndedPlanUnreadError("plans", null);
          return seal.oldPlan ?? false;
        },
        releasedRailsIds: async () => {
          calls.push("released");
          if (seal.released === "unread") throw new Error("released read failed");
          return new Set(seal.released ?? []);
        },
      },
    }),
    isSuppressed: async () => (calls.push("suppression"), fake.suppressed ?? false),
    isLifted: async () => (calls.push("lift"), fake.lifted ?? false),
    cbUserExists: async () => (calls.push("cb-user"), fake.existing ?? false),
    isFormerAddress: async () => (calls.push("former"), fake.former ?? false),
    railsIdHeldByOtherCbUser: async () => (calls.push("cb-link"), fake.linkedElsewhere ?? false),
    legacyIndex: {
      lookup: async (_email, eligibleFrom) => {
        calls.push("index");
        floors.push(eligibleFrom);
        if (fake.indexError) throw new Error("index read failed");
        return fake.hits ?? [];
      },
      newestCompletedRun: async () => (
        calls.push("freshness"),
        fake.run === undefined ? RUN : fake.run
      ),
      keyFingerprint: async () => (
        calls.push("fingerprint"),
        fake.keyFingerprint ?? KEY_FINGERPRINT
      ),
    },
  };
  return { readers, calls, floors };
}

const hit = (id: number, live = false): LegacyIdentityHit => ({
  railsUserId: parseRailsUserId(id),
  hasLiveRailsSubscription: live,
});
const route = async (fake: Fake, emailNormalized = "buyer@example.test") => {
  const { readers, calls, floors } = fakeReaders(fake);
  const result = await on(() => resolveSignupRoute({ emailNormalized, now: NOW }, readers));
  return { result, calls, floors };
};

void test("erased Rails id marker: HMAC-SHA256 of its own fixed label plus the decimal id, never an email digest", async () => {
  const key = await legacyIdentityKey(env);
  const expected = createHmac("sha256", Buffer.from(LEGACY_KEY, "hex"))
    .update("egghead-legacy-identity-erasure:rails-user-id:777", "utf8")
    .digest("hex");
  assert.equal(await legacyRailsIdMarker("777", key), expected);
  // Not the digest of the bare id, nor of an address made of it, nor the key fingerprint.
  for (const other of [
    createHmac("sha256", Buffer.from(LEGACY_KEY, "hex")).update("777", "utf8").digest("hex"),
    await legacyIdentityHmac("777@example.invalid", key),
    await legacyIdentityKeyFingerprint(key),
  ])
    assert.notEqual(expected, other);
  for (const invalid of ["0", "0777", "-1", "7.5", "", "777 "])
    assert.throws(() => legacyRailsIdMarker(invalid, key));
});

void test("flag: exactly '1' in process.env is on; anything else routes to Rails without reading", async () => {
  // Ordered: process.env is shared, so cases must not overlap.
  await mapInOrder([undefined, "", "true", "yes", " 1", "1 ", "01", "on"], async (value) => {
    assert.equal(isNativeSignupEnabled({ EGGHEAD_NATIVE_SIGNUP_ENABLED: value }), false);
    const { readers, calls } = fakeReaders({ hits: [] });
    const result = await withEnv({ EGGHEAD_NATIVE_SIGNUP_ENABLED: value }, () =>
      resolveSignupRoute({ emailNormalized: "buyer@example.test", now: NOW }, readers),
    );
    assert.deepEqual(result, { kind: "rails", reason: "flag_off" });
    assert.deepEqual(calls, []);
  });
  assert.equal(isNativeSignupEnabled({ EGGHEAD_NATIVE_SIGNUP_ENABLED: "1" }), true);
  assert.deepEqual((await route({ hits: [] })).result, { kind: "cb_new" });
});

void test("no public flag seam: a smuggled enabled flag is ignored while the env is unset", async () => {
  const { readers, calls } = fakeReaders({ hits: [] });
  // Not part of any exported type; a structural caller can still pass it. It must do nothing.
  const smuggled = { ...readers, enabled: true, env: { EGGHEAD_NATIVE_SIGNUP_ENABLED: "1" } };
  const result = await withEnv({ EGGHEAD_NATIVE_SIGNUP_ENABLED: undefined }, () =>
    resolveSignupRoute({ emailNormalized: "buyer@example.test", now: NOW }, smuggled),
  );
  assert.deepEqual(result, { kind: "rails", reason: "flag_off" });
  assert.deepEqual(calls, []);
  const exported = await import("../apps/web/src/signup/signup-route");
  assert.ok(!("createSignupRouter" in exported));
});

void test("routing table: every route and reason, index before the CB account", async () => {
  const cases: readonly [Fake, unknown][] = [
    [
      { suppressed: true, existing: true },
      { kind: "rails", reason: "suppressed" },
    ],
    [{ existing: true, hits: [] }, { kind: "existing_cb_account" }],
    // An imported CB user whose own Rails id is the hit is still just an account.
    [{ existing: true, hits: [hit(1)] }, { kind: "existing_cb_account" }],
    // An existing CB account with a live Rails subscription goes to Rails.
    [
      { existing: true, hits: [hit(1, true)] },
      { kind: "rails", reason: "live_rails_subscription" },
    ],
    [
      { existing: true, hits: [hit(1), hit(2)] },
      { kind: "rails", reason: "ambiguous_index" },
    ],
    [
      { existing: true, indexError: true },
      { kind: "rails", reason: "index_unavailable" },
    ],
    [{ hits: [] }, { kind: "cb_new" }],
    [
      { hits: [hit(RAILS_IDS.linkable)] },
      { kind: "cb_link", railsUserId: String(RAILS_IDS.linkable) },
    ],
    [{ hits: [hit(1), hit(2)] }, { kind: "rails", reason: "ambiguous_index" }],
    [{ hits: [hit(1), hit(2, true)] }, { kind: "rails", reason: "ambiguous_index" }],
    [{ hits: [hit(1, true)] }, { kind: "rails", reason: "live_rails_subscription" }],
    [
      { hits: [hit(1)], linkedElsewhere: true },
      { kind: "rails", reason: "rails_id_already_linked" },
    ],
    // The index still lists the old address of a member who came from Rails and
    // was moved here: their account keeps its Rails id.
    [
      { former: true, hits: [hit(1)], linkedElsewhere: true },
      { kind: "rails", reason: "former_address" },
    ],
    [
      { former: true, hits: [hit(1, true)], linkedElsewhere: true },
      { kind: "rails", reason: "live_rails_subscription" },
    ],
    // An address a recorded change moved a member off starts no account and no
    // link, whatever the index says. Whoever holds it now is still a member.
    [
      { former: true, hits: [] },
      { kind: "rails", reason: "former_address" },
    ],
    [
      { former: true, hits: [hit(RAILS_IDS.linkable)] },
      { kind: "rails", reason: "former_address" },
    ],
    [{ former: true, existing: true, hits: [] }, { kind: "existing_cb_account" }],
    [{ indexError: true }, { kind: "rails", reason: "index_unavailable" }],
    [{ run: null }, { kind: "rails", reason: "index_unavailable" }],
    [
      { run: { ...RUN, seq: 1, completedAt: NOW - LEGACY_INDEX_MAX_AGE_MS - 1 } },
      { kind: "rails", reason: "index_unavailable" },
    ],
    [
      { run: { ...RUN, seq: 1, completedAt: NOW - LEGACY_INDEX_MAX_AGE_MS }, hits: [] },
      { kind: "cb_new" },
    ],
    // A completion in the future: within the stated skew it counts, beyond it never.
    [
      { run: { ...RUN, seq: 1, completedAt: NOW + LEGACY_INDEX_MAX_SKEW_MS }, hits: [] },
      { kind: "cb_new" },
    ],
    [
      { run: { ...RUN, seq: 1, completedAt: NOW + LEGACY_INDEX_MAX_SKEW_MS + 1 }, hits: [] },
      { kind: "rails", reason: "index_unavailable" },
    ],
    [
      { run: { ...RUN, seq: 1, completedAt: NOW + 365 * 24 * 60 * 60 * 1000 }, hits: [] },
      { kind: "rails", reason: "index_unavailable" },
    ],
    // Loaded under another key: a live subscriber would be a miss, so no index at all.
    [
      { keyFingerprint: "0".repeat(64), hits: [hit(1, true)] },
      { kind: "rails", reason: "index_unavailable" },
    ],
    [
      { keyFingerprint: "0".repeat(64), hits: [] },
      { kind: "rails", reason: "index_unavailable" },
    ],
  ];
  const results = await on(() => Promise.all(cases.map(([fake]) => route(fake))));
  assert.deepEqual(
    results.map(({ result }) => result),
    cases.map(([, expected]) => expected),
  );
});

void test("a lift opens an address for the account it has here, and for nobody new", async () => {
  const lifted = { suppressed: true, lifted: true };
  const cases: readonly [Fake, unknown][] = [
    [{ ...lifted, existing: true, hits: [] }, { kind: "existing_cb_account" }],
    [{ ...lifted, existing: true, former: true, hits: [] }, { kind: "existing_cb_account" }],
    // Every other rule still holds for that account.
    [
      { ...lifted, existing: true, hits: [hit(1, true)] },
      { kind: "rails", reason: "live_rails_subscription" },
    ],
    [
      { ...lifted, existing: true, hits: [hit(1), hit(2)] },
      { kind: "rails", reason: "ambiguous_index" },
    ],
    [
      { ...lifted, existing: true, hits: [hit(1)], linkedElsewhere: true },
      { kind: "rails", reason: "rails_id_already_linked" },
    ],
    // Without an account it stays suppressed, whatever else would be said about it.
    ...[{ hits: [] }, { hits: [hit(1)] }, { indexError: true }, { former: true, hits: [] }].map(
      (rest): [Fake, unknown] => [
        Object.assign({}, lifted, rest),
        { kind: "rails", reason: "suppressed" },
      ],
    ),
    // Not lifted, or erased again.
    [
      { suppressed: true, existing: true, hits: [] },
      { kind: "rails", reason: "suppressed" },
    ],
  ];
  const results = await on(() => Promise.all(cases.map(([fake]) => route(fake))));
  assert.deepEqual(
    results.map(({ result }) => result),
    cases.map(([, expected]) => expected),
  );
  // Nobody else's lift is looked up, and without an account nothing more is read.
  assert.ok(!(await route({ existing: true, hits: [] })).calls.includes("lift"));
  assert.deepEqual((await route({ ...lifted, hits: [] })).calls, [
    "suppression",
    "lift",
    "cb-user",
  ]);
});

void test("a lift that can't be read fails like a block list that can't be read", async () => {
  const { readers } = fakeReaders({ suppressed: true, existing: true, hits: [] });
  const down = async (): Promise<boolean> => {
    throw new Error(LEAK);
  };
  const failures = [
    { ...readers, isSuppressed: down },
    { ...readers, isLifted: down },
  ];
  await on(() =>
    Promise.all(
      failures.map((failing) =>
        assert.rejects(
          resolveSignupRoute({ emailNormalized: "buyer@example.test", now: NOW }, failing),
          (error) => assertValueFree(error, SignupRouteReadFailed, "suppression_read_failed"),
        ),
      ),
    ),
  );
});

void test("a lifted address whose account goes away during the reads starts no new one", async () => {
  const { readers } = fakeReaders({ suppressed: true, lifted: true, hits: [hit(1)] });
  let looks = 0;
  const vanishing = { ...readers, cbUserExists: async () => (looks += 1) === 1 };
  const result = await on(() =>
    resolveSignupRoute({ emailNormalized: "buyer@example.test", now: NOW }, vanishing),
  );
  assert.equal(looks, 2);
  assert.deepEqual(result, { kind: "rails", reason: "suppressed" });
});

void test("read order and eligibility floor: the index lookup is bounded by the newest completed run's seq", async () => {
  assert.deepEqual((await route({ suppressed: true, existing: true })).calls, [
    "suppression",
    "lift",
  ]);
  const { calls, floors } = await route({ existing: true, hits: [hit(1)] });
  assert.deepEqual(calls, [
    "suppression",
    "freshness",
    "fingerprint",
    "index",
    "cb-link",
    "cb-user",
  ]);
  assert.deepEqual(floors, [RUN.seq]);
  // Former addresses are read last, once no account holds the address.
  assert.deepEqual((await route({ hits: [] })).calls.slice(-2), ["cb-user", "former"]);
  // A key mismatch stops before the lookup: no digest under the wrong key is read.
  const mismatch = await route({ keyFingerprint: "0".repeat(64), hits: [hit(1)] });
  assert.deepEqual(mismatch.calls, ["suppression", "freshness", "fingerprint"]);
  assert.deepEqual(mismatch.floors, []);
});

const LEAK = "leaky.person@example.test";
const MIXED_CASE = " \tMixed.Case@Example.TEST\n ";
const LEAK_HMAC = "d".repeat(64);
/** A driver error shaped like mysql2's, quoting an address and a digest. */
function driverError() {
  return Object.assign(
    new Error(`ER_SYNTHETIC near '${LEAK}' and '${LEAK_HMAC}' in WHERE email = '${LEAK}'`),
    {
      code: "ER_SYNTHETIC",
      sqlMessage: `value '${LEAK}' digest '${LEAK_HMAC}'`,
      sql: `SELECT 1 FROM egghead_User WHERE email = '${LEAK}' OR emailHmac = '${LEAK_HMAC}'`,
    },
  );
}

const failRead = async () => {
  throw driverError();
};
const unavailableCases: Record<string, Partial<SignupRouteReaders["legacyIndex"]>> = {
  no_run: { newestCompletedRun: async () => null },
  stale: {
    newestCompletedRun: async () => ({ ...RUN, completedAt: NOW - LEGACY_INDEX_MAX_AGE_MS - 1 }),
  },
  future: {
    newestCompletedRun: async () => ({ ...RUN, completedAt: NOW + LEGACY_INDEX_MAX_SKEW_MS + 1 }),
  },
  key_mismatch: { keyFingerprint: async () => "0".repeat(64) },
  key_refused: { keyFingerprint: failRead },
  run_read_failed: { newestCompletedRun: failRead },
  lookup_failed: { lookup: failRead },
};

for (const [cause, overrides] of Object.entries(unavailableCases)) {
  void test(`index fallback: ${cause} logs only the fixed cause, never driver details`, async (t) => {
    const log = t.mock.method(console, "error", () => {});
    const { readers } = fakeReaders({});
    const result = await on(() =>
      resolveSignupRoute(
        { emailNormalized: LEAK, now: NOW },
        {
          ...readers,
          legacyIndex: { ...readers.legacyIndex, ...overrides },
        },
      ),
    );
    assert.deepEqual(result, { kind: "rails", reason: "index_unavailable" });
    assert.deepEqual(
      log.mock.calls.map((call) => call.arguments),
      [[`[egghead-subscriptions] alert=signup-index-unavailable {"cause":"${cause}"}`]],
    );
  });
}

void test("healthy, suppressed and live Rails routes do not alert", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  assert.deepEqual((await route({})).result, { kind: "cb_new" });
  assert.deepEqual((await route({ suppressed: true })).result, {
    kind: "rails",
    reason: "suppressed",
  });
  assert.deepEqual((await route({ hits: [hit(1, true)] })).result, {
    kind: "rails",
    reason: "live_rails_subscription",
  });
  assert.equal(log.mock.callCount(), 0);
});

void test("a failed index alert still routes to Rails", async (t) => {
  const log = t.mock.method(console, "error", () => {
    throw new Error("log unavailable");
  });
  assert.deepEqual((await route({ run: null })).result, {
    kind: "rails",
    reason: "index_unavailable",
  });
  assert.equal(log.mock.callCount(), 1);
});

const DAY = 24 * 60 * 60 * 1000;
const sealUnknown = (cause: string) => [
  `[egghead-subscriptions] alert=signup-index-seal-unknown {"cause":"${cause}"}`,
];
const askedAboutPlan = (calls: readonly string[]) =>
  calls.some((call) => call.startsWith("old-plan"));
const daysAgo = (days: number): CompletedRun => ({ ...RUN, completedAt: NOW - days * DAY });

void test("a sealed index has no age limit, and an unsealed one still ends after 72 hours", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  await mapInOrder([0, 4, 400], async (days) => {
    const run = daysAgo(days);
    const sealed = await route({ run, seal: { run }, hits: [hit(7)] });
    assert.deepEqual(sealed.result, { kind: "cb_link", railsUserId: hit(7).railsUserId });
    assert.deepEqual((await route({ run, seal: { run }, hits: [] })).result, { kind: "cb_new" });
    assert.equal(log.mock.callCount(), 0);
  });
  assert.deepEqual((await route({ run: daysAgo(4) })).result, {
    kind: "rails",
    reason: "index_unavailable",
  });
  assert.equal(log.mock.callCount(), 1);
});

void test("sealed, the floor is the named load, however new the newest one is", async () => {
  const named: CompletedRun = { ...daysAgo(9), seq: 12 };
  const { calls, floors } = await route({ seal: { run: named } });
  assert.deepEqual(floors, [12]);
  assert.ok(!calls.includes("freshness"));
  // Nothing named: the newest load's floor, as ever.
  assert.deepEqual((await route({})).floors, [RUN.seq]);
});

void test("a setting that names nothing usable seals nothing, and says so", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const foreign: CompletedRun = { ...daysAgo(4), keyFingerprint: "0".repeat(64) };
  const cases = [
    [null, "no_completed_run"],
    [foreign, "key_mismatch"],
  ] as const;
  await mapInOrder(cases, async ([run, cause]) => {
    log.mock.resetCalls();
    // The daily load is fresh: every sale goes on.
    const fresh = await route({ seal: { run }, hits: [] });
    assert.deepEqual(fresh.result, { kind: "cb_new" });
    assert.deepEqual(fresh.floors, [RUN.seq]);
    // Its mark is as good as today's, so nothing is asked.
    const marked = await route({ seal: { run, oldPlan: false }, hits: [hit(1, true)] });
    assert.deepEqual(marked.result, { kind: "rails", reason: "live_rails_subscription" });
    assert.deepEqual(
      log.mock.calls.map((call) => call.arguments),
      [sealUnknown(cause), sealUnknown(cause)],
    );
    // It is old: closed, as without the setting.
    const stale = await route({ run: daysAgo(4), seal: { run }, hits: [] });
    assert.deepEqual(stale.result, { kind: "rails", reason: "index_unavailable" });
  });
});

void test("a sealed index under a key this process doesn't have, or one it can't read, opens nothing", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const run = daysAgo(400);
  const { readers } = fakeReaders({ run, seal: { run } });
  assert.ok(readers.seal);
  const broken: SignupRouteReaders[] = [
    fakeReaders({ run, seal: { run }, keyFingerprint: "0".repeat(64) }).readers,
    { ...readers, legacyIndex: { ...readers.legacyIndex, keyFingerprint: failRead } },
    { ...readers, seal: { ...readers.seal, run: failRead } },
    { ...readers, legacyIndex: { ...readers.legacyIndex, lookup: failRead } },
  ];
  assert.deepEqual(
    await on(() =>
      mapInOrder(broken, (each) =>
        resolveSignupRoute({ emailNormalized: "buyer@example.test", now: NOW }, each),
      ),
    ),
    broken.map(() => ({ kind: "rails", reason: "index_unavailable" })),
  );
  const causes = log.mock.calls.map((call) => String(call.arguments[0]).split("] ")[1]);
  assert.deepEqual(causes, [
    'alert=signup-index-seal-unknown {"cause":"key_mismatch"}',
    'alert=signup-index-unavailable {"cause":"stale"}',
    'alert=signup-index-unavailable {"cause":"key_refused"}',
    'alert=signup-index-unavailable {"cause":"run_read_failed"}',
    'alert=signup-index-unavailable {"cause":"lookup_failed"}',
  ]);
});

void test("sealed, the mark asks whether the old plan still runs, and is no answer by itself", async () => {
  const run = daysAgo(400);
  const marked = (oldPlan: boolean | "unread", rest: Fake = {}) =>
    route({ run, seal: { run, oldPlan }, hits: [hit(1, true)], ...rest });
  assert.deepEqual((await marked(true)).result, {
    kind: "rails",
    reason: "live_rails_subscription",
  });
  // Over: every later rule still holds.
  const over = await marked(false);
  assert.deepEqual(over.result, { kind: "cb_link", railsUserId: hit(1).railsUserId });
  assert.ok(over.calls.includes("old-plan buyer@example.test 1"));
  assert.deepEqual((await marked(false, { existing: true })).result, {
    kind: "existing_cb_account",
  });
  assert.deepEqual((await marked(false, { linkedElsewhere: true })).result, {
    kind: "rails",
    reason: "rails_id_already_linked",
  });
  // Nobody else is asked about: not without a mark, and not for two people at once.
  assert.equal(askedAboutPlan((await marked(true, { hits: [hit(1)] })).calls), false);
  const two = await marked(true, { hits: [hit(1, true), hit(2)] });
  assert.deepEqual(two.result, { kind: "rails", reason: "ambiguous_index" });
  assert.equal(askedAboutPlan(two.calls), false);
});

void test("sealed, a row whose member left a released address is no hit, and its mark asks nothing", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const run = daysAgo(400);
  const at = (hits: Fake["hits"], released: readonly string[] | "unread") =>
    route({ run, seal: { run, oldPlan: true, released }, ...(hits && { hits }) });
  const theirs = await at([hit(1, true)], ["1"]);
  assert.deepEqual(theirs.result, { kind: "cb_new" });
  assert.equal(askedAboutPlan(theirs.calls), false);
  // Somebody else's row at the same address still counts, with its mark.
  assert.deepEqual((await at([hit(1, true), hit(2)], ["1"])).result, {
    kind: "cb_link",
    railsUserId: hit(2).railsUserId,
  });
  assert.deepEqual((await at([hit(2, true)], ["1"])).result, {
    kind: "rails",
    reason: "live_rails_subscription",
  });
  // An address the index doesn't have costs no second read.
  assert.ok(!(await at([], ["1"])).calls.includes("released"));
  assert.equal(log.mock.callCount(), 0);
  // Unread, the row could be anybody's: closed.
  assert.deepEqual((await at([hit(1)], "unread")).result, {
    kind: "rails",
    reason: "index_unavailable",
  });
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments),
    [['[egghead-subscriptions] alert=signup-index-unavailable {"cause":"lookup_failed"}']],
  );
  // Nothing sealed: the next load still moves the row, so nobody is asked.
  const foreign = await route({ seal: { run: null, released: ["1"] }, hits: [hit(1)] });
  assert.deepEqual(foreign.result, { kind: "cb_link", railsUserId: hit(1).railsUserId });
  assert.ok(!foreign.calls.includes("released"));
});

void test("sealed, an old plan that can't be read is no answer: an email says try again, a payment is retried", async () => {
  const run = daysAgo(400);
  const fake: Fake = { run, seal: { run, oldPlan: "unread" }, hits: [hit(1, true)] };
  // What the sign-up form and the emailed link ask.
  assert.deepEqual((await route(fake)).result, { kind: "rails", reason: "old_plan_unread" });
  // What a paid order asks. A route would park it; this makes Stripe send it again.
  await assert.rejects(
    resolvePaidSignupRoute(
      { emailNormalized: "buyer@example.test", now: NOW },
      fakeReaders(fake).readers,
    ),
    EndedPlanUnreadError,
  );
});

void test("only the setting seals, read on every request; only a load's own id is looked up", async () => {
  const asked: unknown[] = [];
  const client: SqlQueryClient = {
    query: async (sql, values) => {
      assert.ok(allowedMembershipStatement(sql), sql);
      asked.push(values);
      return [[{ seq: "12", completedAt: "1", keyFingerprint: KEY_FINGERPRINT }], []];
    },
  };
  const sealedBy = (value: string | undefined) =>
    withEnv({ [LEGACY_INDEX_SEAL_ENV]: value }, async () => {
      const { seal } = mysqlSignupRouteReaders(client);
      return seal ? await seal.run() : "unsealed";
    });
  assert.equal(await sealedBy(undefined), "unsealed");
  assert.deepEqual(
    await mapInOrder(["", "1", "true", " lii-20261228T120000Z-0123abcd", "lii-2026"], sealedBy),
    [null, null, null, null, null],
  );
  assert.deepEqual(asked, []);
  const named = await sealedBy("lii-20261228T120000Z-0123abcd");
  assert.deepEqual(named, { seq: 12, completedAt: 1, keyFingerprint: KEY_FINGERPRINT });
  assert.deepEqual(asked, [["lii-20261228T120000Z-0123abcd"]]);
});

const LOAD = {
  rowCount: 1000,
  completed: true,
  keyMatches: true,
  exportCapturedAt: Date.UTC(2026, 11, 28, 12),
};
const WHOLE: SealFacts = {
  run: LOAD,
  rows: 1000,
  marked: 40,
  erasures: 3,
  foreignErasures: 0,
  deletedPeople: 0,
  deletedRows: 0,
  leftOut: 0,
  leftOutSinceLastLoad: 0,
  newerRuns: 0,
  newerCompletedRuns: 0,
};
/** The first check, with only the marks confirmed. */
const FIRST: SealTerms = {
  baseline: null,
  missing: 0,
  marked: 40,
  leftOut: 0,
  leftOutSinceLastLoad: 0,
  trial: false,
};
const DAILY: SealTerms = {
  ...FIRST,
  marked: null,
  baseline: { rows: 1000, marked: 40, erasures: 3 },
};

void test("check-seal: what may seal, with every missing row and person confirmed by number", () => {
  const sealing = (facts: Partial<SealFacts>, terms: Partial<SealTerms> = {}) =>
    judgeSeal({ ...WHOLE, ...facts }, { ...FIRST, ...terms }).problems;
  assert.deepEqual(sealing({}), []);
  assert.deepEqual(sealing({ run: null }), ["run_unknown"]);
  assert.deepEqual(sealing({ run: { ...LOAD, completed: false } }), ["run_not_completed"]);
  assert.deepEqual(sealing({ run: { ...LOAD, keyMatches: false } }), ["key_mismatch"]);
  assert.deepEqual(sealing({ foreignErasures: 1 }), ["erasure_key_mismatch"]);
  assert.deepEqual(sealing({ deletedRows: 1 }), ["deleted_people_back"]);
  // Deletions are no excuse here: the load says how many rows it withheld.
  assert.deepEqual(sealing({ rows: 999, erasures: 500 }), ["rows_missing"]);
  assert.deepEqual(sealing({ rows: 975 }, { missing: 25 }), []);
  assert.deepEqual(sealing({ rows: 974 }, { missing: 25 }), ["rows_missing"]);
  assert.deepEqual(sealing({ rows: 976 }, { missing: 25 }), ["rows_missing"]);
  assert.deepEqual(sealing({ rows: 0 }, { missing: 1000 }), ["rows_missing"]);
  // Whole by its own count, and it knows a thousand of a million people.
  assert.deepEqual(sealing({ leftOut: 999_000 }), ["people_left_out"]);
  assert.deepEqual(sealing({ leftOut: 12 }, { leftOut: 12 }), []);
  assert.deepEqual(sealing({ leftOut: 12 }, { leftOut: 13 }), ["people_left_out"]);
  // 4,000 have left over the years. The total alone hides 150 more that a cut-off export lost.
  const cutOff = { leftOut: 4150, leftOutSinceLastLoad: 150 };
  assert.deepEqual(sealing(cutOff, { leftOut: 4150 }), ["people_left_out_since_last_load"]);
  assert.deepEqual(sealing(cutOff, { ...cutOff, leftOutSinceLastLoad: 149 }), [
    "people_left_out_since_last_load",
  ]);
  assert.deepEqual(sealing(cutOff, cutOff), []);
  // And after a second such export only the total still shows it.
  assert.deepEqual(sealing({ leftOut: 4150 }, { leftOut: 4000 }), ["people_left_out"]);
  // An export that lost its marks is whole in every other way. Nobody said how many there
  // should be, none included, or the number is another one.
  assert.deepEqual(sealing({}, { marked: null }), ["marks_unconfirmed"]);
  assert.deepEqual(sealing({ marked: 0 }, { marked: null }), ["marks_unconfirmed"]);
  for (const marked of [0, 39, 41])
    assert.deepEqual(sealing({ marked }), ["marks_unconfirmed"], String(marked));
  assert.deepEqual(sealing({ marked: 0 }, { trial: true }), ["marks_unconfirmed"]);
  // Finished or not, a later load means that this one isn't the last.
  assert.deepEqual(sealing({ newerRuns: 1 }), ["newer_run"]);
  assert.deepEqual(sealing({ newerRuns: 1, newerCompletedRuns: 1 }), ["newer_run"]);
});

void test("check-seal: what a sealed index may lose is one row and one mark for each deletion since", () => {
  const judged = (facts: Partial<SealFacts>, terms: Partial<SealTerms> = {}) =>
    judgeSeal({ ...WHOLE, ...facts }, { ...DAILY, ...terms });
  const daily = (...input: Parameters<typeof judged>) => judged(...input).problems;
  assert.deepEqual(daily({}), []);
  assert.deepEqual(daily({ rows: 999 }), ["rows_missing"]);
  assert.deepEqual(daily({ rows: 999, erasures: 4 }), []);
  assert.deepEqual(daily({ rows: 998, erasures: 4 }), ["rows_missing"]);
  assert.deepEqual(daily({ rows: 0, erasures: 9999 }), ["rows_missing"]);
  assert.deepEqual(daily({ erasures: 2 }), ["erasures_missing"]);
  // A restored copy: the counts can fit, and deleted people are in it again.
  assert.deepEqual(daily({ erasures: 4, deletedRows: 1 }), ["deleted_people_back"]);
  // The row is still there, and says that they never paid on the old site.
  assert.deepEqual(daily({ marked: 39 }), ["marks_missing"]);
  assert.deepEqual(daily({ rows: 999, marked: 39, erasures: 4 }), []);
  assert.deepEqual(daily({ rows: 999, marked: 38, erasures: 4 }), ["marks_missing"]);
  // A deletion can take one of the people left out, and nothing adds one.
  assert.deepEqual(daily({ leftOut: 11 }, { leftOut: 12 }), []);
  assert.deepEqual(daily({ leftOut: 13 }, { leftOut: 12 }), ["people_left_out"]);
  assert.deepEqual(daily({ newerRuns: 1 }), ["newer_run"]);
  assert.deepEqual(daily({ newerRuns: 1, newerCompletedRuns: 1, marked: 39 }), [
    "marks_missing",
    "newer_run",
  ]);
  assert.deepEqual(daily({ run: null }), ["run_unknown"]);

  // Whom the load before still had was settled on the day of the seal.
  assert.deepEqual(daily({ leftOut: 12, leftOutSinceLastLoad: 5 }, { leftOut: 12 }), []);

  // While the daily load still runs, newer loads are expected. Marks they take away are a
  // plan that ended or an export that lost them: a person looks.
  const trial = (facts: Partial<SealFacts>) => {
    const { problems, warnings } = judged(facts, { trial: true });
    return [problems, warnings];
  };
  assert.deepEqual(trial({}), [[], []]);
  assert.deepEqual(trial({ newerRuns: 1, newerCompletedRuns: 1 }), [[], ["newer_run"]]);
  assert.deepEqual(trial({ newerRuns: 1, newerCompletedRuns: 1, marked: 39 }), [
    ["marks_changed"],
    ["newer_run"],
  ]);
  assert.deepEqual(
    trial({ newerRuns: 1, newerCompletedRuns: 1, rows: 999, marked: 39, erasures: 4 }),
    [[], ["newer_run"]],
  );
  // With no newer load to explain it, or one that never finished, a lost mark is a loss.
  assert.deepEqual(trial({ marked: 39 }), [["marks_missing"], []]);
  assert.deepEqual(trial({ deletedRows: 1 }), [["deleted_people_back"], []]);
  assert.deepEqual(trial({ newerRuns: 1, marked: 39 }), [["marks_missing"], ["newer_run"]]);
  assert.deepEqual(trial({ newerRuns: 1, newerCompletedRuns: 1, rows: 999 }), [
    ["rows_missing"],
    ["newer_run"],
  ]);
});

void test("check-seal: the setting and the daily check come only with a clean bill, and carry every count", () => {
  const runId = "lii-20261228T120000Z-0123abcd";
  const good = sealReport(runId, { ...WHOLE, leftOut: 7 }, { ...FIRST, leftOut: 7 });
  assert.deepEqual([good.ok, good.warnings], [true, []]);
  assert.equal(good.leftOutSinceLastLoad, 0);
  assert.equal(good.exportTakenAt, "2026-12-28T12:00:00.000Z");
  assert.ok("setting" in good && good.setting === `EGGHEAD_LEGACY_IDENTITY_SEALED_RUN=${runId}`);
  const daily = `--check-seal ${runId} --expect-rows 1000 --expect-marked 40 --expect-erasures 3 --expect-left-out 7`;
  assert.equal(good.daily, daily);
  const trial = sealReport(
    runId,
    { ...WHOLE, leftOut: 7, newerRuns: 1 },
    { ...FIRST, leftOut: 7, trial: true },
  );
  assert.deepEqual([trial.ok, trial.warnings], [true, ["newer_run"]]);
  assert.ok("daily" in trial && trial.daily === `${daily} --trial`);
  const bad = sealReport(runId, { ...WHOLE, run: null }, FIRST);
  assert.deepEqual([bad.ok, bad.problems, bad.exportTakenAt], [false, ["run_unknown"], null]);
  assert.ok(!("setting" in bad) && !("daily" in bad));
});

void test("check-seal reads in transactions that can't write, and always ends them", async () => {
  const runId = "lii-20261228T120000Z-0123abcd";
  const key = await legacyIdentityKey(env);
  const mark = await legacyRailsIdMarker("7", key);
  const read = async (failsAt: number | null) => {
    const asked: string[] = [];
    const client: SqlQueryClient = {
      query: async (sql) => {
        if (asked.push(sql) - 1 === failsAt) throw driverError();
        if (sql.startsWith("SELECT railsIdHmac")) return [[{ railsIdHmac: mark }], []];
        if (sql.includes("AS person")) return [[{ railsUserId: "7", total: "2" }], []];
        return [sql.includes("AS total") ? [{ total: "0", part: "0" }] : [], []];
      },
    };
    const facts = readSealFacts(client, runId, key);
    if (failsAt === null) {
      const { run, deletedPeople: people, deletedRows } = await facts;
      assert.deepEqual([run, people, deletedRows], [null, 1, 2]);
    } else
      await assert.rejects(facts, (error) =>
        assertValueFree(error, LegacyIdentityStoreFailed, "index_run_read_failed"),
      );
    // Between START and ROLLBACK stands nothing but a SELECT.
    const text = asked
      .map((sql) => sql.replace(/^SELECT [^;]*$/, "SELECT"))
      .join(" ")
      .replaceAll("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY", "START");
    assert.match(text, /^(START( SELECT)* ROLLBACK ?)+$/);
    return asked.length;
  };
  const all = await read(null);
  assert.ok(all > 10);
  // Every SELECT once: a START that fails has nothing to end.
  await Promise.all(
    [...Array(all).keys()].filter((at) => at % 3 === 1).map((failsAt) => read(failsAt)),
  );
});

void test("everybody with a deletion mark is found, on every page of a large table", async () => {
  const key = await legacyIdentityKey(env);
  const people = 20_000;
  const marked = new Set(["1", "20000", "20001"]);
  const marks = await Promise.all([...marked].map((id) => legacyRailsIdMarker(id, key)));
  const asked: unknown[] = [];
  const client = (stored: readonly string[]): SqlQueryClient => ({
    query: async (sql, values) => {
      if (sql.startsWith("SELECT railsIdHmac"))
        return [stored.map((railsIdHmac) => ({ railsIdHmac })), []];
      if (!sql.includes("AS person")) return [[], []];
      asked.push(values?.[0]);
      const after = Number(values?.[0]);
      const page = Array.from({ length: after === 0 ? people : 1 }, (_, index) => ({
        railsUserId: String(after + index + 1),
        total: "1",
      }));
      return [page, []];
    },
  });
  const found = await deletedPeople(client(marks), key);
  assert.deepEqual([found.railsUserIds.map(String), found.rows], [[...marked], 3]);
  assert.deepEqual(asked, ["0", "20000"]);
  // Without a mark there is nobody to look for.
  assert.deepEqual(await deletedPeople(client([]), key), { railsUserIds: [], rows: 0 });
  assert.equal(asked.length, 2);
});

void test("somebody deleted while the check looks is no finding", async () => {
  const key = await legacyIdentityKey(env);
  const mark = await legacyRailsIdMarker("7", key);
  // The deletion lands after the first look, whichever that is: rows out, mark in.
  let looks = 0;
  const client: SqlQueryClient = {
    query: async (sql) => {
      if (!sql.startsWith("SELECT")) return [[], []];
      const deleted = looks++ > 0;
      if (sql.startsWith("SELECT railsIdHmac"))
        return [[{ railsIdHmac: "0".repeat(64) }, ...(deleted ? [{ railsIdHmac: mark }] : [])], []];
      return [deleted ? [] : [{ railsUserId: "7", total: "1" }], []];
    },
  };
  assert.deepEqual(await deletedPeople(client, key), { railsUserIds: [], rows: 0 });
  assert.equal(looks, 2);
});

void test("loader CLI: a bad seal check is refused before it connects, and a sealed index keeps its key", () => {
  const runId = "lii-20261228T120000Z-0123abcd";
  const url = "mysql://root:root@127.0.0.1:1/legacy_identity_test";
  const base = { ...env, DATABASE_URL: url };
  const check = ["--check-seal", runId];
  const day = ["--expect-rows", "5", "--expect-marked", "1", "--expect-erasures", "1"];
  const rotation = ["--rotate-markers", "--max-rails-user-id", "10"];
  const cases: readonly [readonly string[], Record<string, string>, string][] = [
    [["--check-seal", "lii-2026"], {}, "run_id_invalid"],
    [[...check, "--apply"], {}, "mode_conflict"],
    [[...check, "--rotate-markers"], {}, "mode_conflict"],
    [[...check, "--sealed-run", "none"], {}, "mode_conflict"],
    [["--sealed-run", "none"], {}, "mode_conflict"],
    // The counts of that day come together.
    [[...check, "--expect-rows", "5"], {}, "seal_baseline_invalid"],
    [[...check, ...day], {}, "seal_baseline_invalid"],
    [[...check, ...day.slice(0, 4), "--expect-left-out", "0"], {}, "seal_baseline_invalid"],
    [[...check, ...day.slice(2), "--expect-left-out", "0"], {}, "seal_baseline_invalid"],
    [[...check, ...day, "--expect-left-out", "x"], {}, "seal_baseline_invalid"],
    [
      [...check, ...day, "--expect-left-out", "0", "--expect-left-out-since-last-load", "0"],
      {},
      "seal_baseline_invalid",
    ],
    [["--expect-left-out-since-last-load", "1"], {}, "seal_baseline_invalid"],
    // Only the first check confirms what the load left out.
    [
      [...check, ...day, "--expect-left-out", "0", "--expect-missing", "0"],
      {},
      "seal_baseline_invalid",
    ],
    [[...check, "--expect-missing", "all"], {}, "seal_baseline_invalid"],
    [day, {}, "seal_baseline_invalid"],
    [["--expect-left-out", "1"], {}, "seal_baseline_invalid"],
    [["--expect-missing", "1"], {}, "seal_baseline_invalid"],
    [["--trial"], {}, "seal_baseline_invalid"],
    [check, {}, "target_unconfirmed"],
    [[...check, "--expect-missing", "1", "--trial"], {}, "target_unconfirmed"],
    [
      [...check, "--expect-marked", "1", "--expect-left-out-since-last-load", "0"],
      {},
      "target_unconfirmed",
    ],
    [[...check, ...day, "--expect-left-out", "0"], {}, "target_unconfirmed"],
    [[...check, "--confirm-target", "elsewhere"], {}, "wrong_target"],
    // The setting is on web. Whoever rotates looks there and says that there is none.
    [rotation, {}, "sealed_run_unstated"],
    [[...rotation, "--sealed-run", runId], {}, "index_sealed"],
    [[...rotation, "--sealed-run", ""], {}, "index_sealed"],
    [[...rotation, "--sealed-run", "none"], { [LEGACY_INDEX_SEAL_ENV]: runId }, "index_sealed"],
    // The one mode that deletes needs the number, the approval and the target.
    [["--delete-deleted-rows", "0"], {}, "deleted_rows_count_invalid"],
    [["--delete-deleted-rows", "all"], {}, "deleted_rows_count_invalid"],
    [["--delete-deleted-rows", "2", "--apply"], {}, "mode_conflict"],
    [[...check, "--delete-deleted-rows", "2"], {}, "mode_conflict"],
    [
      ["--delete-deleted-rows", "2"],
      { EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED: "" },
      "approval_missing",
    ],
    [
      ["--delete-deleted-rows", "2"],
      { EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED: "true" },
      "target_unconfirmed",
    ],
  ];
  for (const [args, extra, code] of cases) {
    const run = runLoader(args, { ...base, ...extra });
    assert.equal(run.status, 1, code);
    assert.equal(run.stderr.trim(), `legacy_identity_load_refused: ${code}`, args.join(" "));
    assert.equal(run.stdout, "");
  }
});

function assertValueFree(error: unknown, expected: new (...args: never[]) => Error, code: string) {
  assert.ok(error instanceof expected);
  assert.ok("code" in error && error.code === code);
  assert.equal(error.cause, undefined);
  // Every own property plus the non-enumerable message and stack.
  const surface = JSON.stringify({
    own: Object.entries(error),
    message: error.message,
    stack: error.stack,
  });
  for (const text of [LEAK, LEAK_HMAC, "ER_SYNTHETIC"]) assert.ok(!surface.includes(text));
  return true;
}

/** Fails every query. The readers and writer need only `query`. */
const broken: SqlQueryClient = {
  query: async () => {
    throw driverError();
  },
};

/** Fails only matching SQL; the rest look like an empty, fresh index. */
function failingOn(pattern: RegExp): SqlQueryClient {
  return {
    query: async (sql: string) => {
      if (pattern.test(sql)) throw driverError();
      if (sql.includes("LegacyIdentityIndexRun"))
        return [
          [
            {
              seq: String(RUN.seq),
              completedAt: String(RUN.completedAt),
              keyFingerprint: RUN.keyFingerprint,
            },
          ],
          [],
        ];
      // One Rails hit, so the linked-id read is reached too.
      if (sql.includes("FROM egghead_LegacyIdentityIndex AS li WHERE"))
        return [[{ railsUserId: "7001", hasLiveRailsSubscription: 0 }], []];
      return [[], []];
    },
  };
}

const keyed = { ...env, EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: SUPPRESSION_KEY };

/** A store failure carrying an address, as an injected client might throw it. */
function impostor() {
  return Object.assign(new LegacyIdentityStoreFailed("index_run_open"), {
    databaseError: LEAK,
    email: LEAK,
    sqlMessage: `value '${LEAK}' digest '${LEAK_HMAC}'`,
    cause: driverError(),
  });
}

/** Throws a LegacyIdentityStoreFailed itself, not a driver error. */
const impersonating: SqlQueryClient = {
  query: async () => {
    throw impostor();
  },
};

void test("every exported store method throws a new value-free fixed error, even for a thrown store error", async () => {
  await mapInOrder([broken, impersonating], (client) => storeCases(client));
});

async function storeCases(client: SqlQueryClient) {
  const reader = legacyIdentityIndexReader(client);
  const writer = legacyIdentityIndexWriter(client);
  const runId = legacyIdentityRunId("c".repeat(64), NOW);
  const started = { runId, seq: 1, refreshedAt: NOW };
  const cases: readonly [Promise<unknown>, string][] = [
    [reader.lookup(LEAK_HMAC, 1), "index_lookup_failed"],
    [reader.newestCompletedRun(), "index_run_read_failed"],
    [
      writer.startRun({
        runId,
        inputSha256: "c".repeat(64),
        rowCount: 1,
        startedAt: NOW,
        exportCapturedAt: Date.now(),
        keyFingerprint: KEY_FINGERPRINT,
        suppressionKeyFingerprint: KEY_FINGERPRINT,
      }),
      "index_run_start_failed",
    ],
    [
      writer.upsert(
        [
          {
            emailHmac: LEAK_HMAC,
            railsUserId: parseRailsUserId(1),
            hasLiveRailsSubscription: false,
            keyFingerprint: KEY_FINGERPRINT,
            suppressionKeyFingerprint: KEY_FINGERPRINT,
            suppressionHmac: LEAK_HMAC,
            railsIdMarker: LEAK_HMAC,
            startedDeletion: "no",
          },
        ],
        started,
      ),
      "index_upsert_failed",
    ],
    [writer.countRun(started), "index_count_failed"],
    [writer.deleteRowsOf([parseRailsUserId(1)], 1, KEY_FINGERPRINT), "index_deleted_rows_failed"],
    [writer.completeRun(started, KEY_FINGERPRINT, NOW), "index_run_complete_failed"],
    [writer.abandonRun(runId, NOW), "index_run_abandon_failed"],
  ];
  // Each method's own code: never the thrown error's code, object or properties.
  await Promise.all(
    cases.map(([pending, code]) =>
      assert.rejects(pending, (error) => assertValueFree(error, LegacyIdentityStoreFailed, code)),
    ),
  );
}

const twiceLine = (fields: object) =>
  JSON.stringify({
    railsUserId: 1,
    email: "twice@example.test",
    hasLiveRailsSubscription: false,
    ...fields,
  });

void test("an account named twice stays out when either line says a deletion may have begun", async () => {
  const said = { canContact: true, ownOptOut: false };
  const started = async (...lines: object[]) => {
    const planned = await planLegacyIdentityLoad(
      parseLegacyIdentityExport(lines.map((fields) => twiceLine(fields) + "\n").join("")),
      await legacyIdentityKey(env),
      SUPPRESSION_KEY,
    );
    return planned.rows.map((row) => row.startedDeletion);
  };
  const paying = { ...said, hasLiveRailsSubscription: true };
  const off = { canContact: false, ownOptOut: false };
  assert.deepEqual(
    await Promise.all([
      started(said, said),
      started(said, {}),
      started({}, said),
      started(off, paying),
      started(paying, off),
      started({ canContact: true, ownOptOut: true }, paying),
    ]),
    [["no"], ["notStated"], ["notStated"], ["contactOff"], ["contactOff"], ["ownOptOut"]],
  );
});

void test("of a driver error only its number comes out, and only a real one", async () => {
  const key = await legacyIdentityKey(env);
  const plan = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(exportLines()),
    key,
    SUPPRESSION_KEY,
  );
  const failure = async (errno: unknown) => {
    const client: SqlQueryClient = {
      query: async () => {
        throw Object.assign(driverError(), { errno });
      },
    };
    const said = async (work: Promise<unknown>) => {
      const error = await work.then(
        () => null,
        (reason: unknown) => reason,
      );
      assert.ok(error instanceof Error);
      assert.ok(![LEAK, LEAK_HMAC, "ER_SYNTHETIC"].some((text) => error.stack?.includes(text)));
      return error.message;
    };
    return [
      await said(legacyIdentityIndexReader(client).newestCompletedRun()),
      await said(readSealFacts(client, "lii-20261228T120000Z-0123abcd", key)),
      await said(previewLegacyIdentityLoad(client, plan, NOW)),
    ];
  };
  const read = "legacy_identity_store_failed: index_run_read_failed";
  const preview = "legacy_identity_load_failed: index_preview_failed";
  const number = " (database error 1105)";
  assert.deepEqual(await failure(1105), [read + number, read + number, preview + number]);
  // Node's own network errors have a negative one.
  await mapInOrder([undefined, null, LEAK, "1105", 7001, -111, 11.5, 1e9], async (errno) =>
    assert.deepEqual(
      await failure(errno),
      errno === 7001
        ? [read, read, preview].map((text) => `${text} (database error 7001)`)
        : [read, read, preview],
    ),
  );
});

void test("apply: whatever the writer throws, a new fixed value-free error comes out", async () => {
  const key = await legacyIdentityKey(env);
  const plan = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(exportLines()),
    key,
    SUPPRESSION_KEY,
  );
  const real = legacyIdentityIndexWriter(broken);
  const started = {
    runId: legacyIdentityRunId("c".repeat(64), NOW),
    seq: 1,
    refreshedAt: NOW,
  };
  const healthy: typeof real = {
    ...real,
    startRun: async () => started,
    upsert: async (rows) => ({ written: rows.length, erased: 0, blocked: NO_BLOCKED_ROWS }),
    countRun: async () => plan.rows.length,
    completeRun: async () => undefined,
  };
  const leaky = async () => {
    throw new Error(`write failed for ${LEAK} (${LEAK_HMAC})`);
  };
  // A store error whose code was overwritten with an address: not a known code.
  const forged = async () => {
    throw Object.assign(impostor(), { code: LEAK });
  };
  const genuine = async () => {
    throw impostor();
  };
  const writers: readonly [typeof real, string][] = [
    [{ ...healthy, startRun: leaky }, "writer_failed"],
    [{ ...healthy, upsert: leaky }, "writer_failed"],
    [{ ...healthy, countRun: leaky }, "writer_failed"],
    [{ ...healthy, completeRun: leaky }, "writer_failed"],
    [{ ...healthy, upsert: forged }, "writer_failed"],
    // A genuine store failure keeps its known code, and nothing else.
    [{ ...healthy, completeRun: genuine }, "index_run_open"],
  ];
  await mapInOrder(writers, ([writer, code]) =>
    assert.rejects(
      applyLegacyIdentityLoad(writer, plan, {
        inputSha256: "c".repeat(64),
        startedAt: NOW,
        exportCapturedAt: Date.now(),
        batchSize: 2,
      }),
      (error) => assertValueFree(error, LegacyIdentityLoadFailed, code),
    ),
  );
  // The healthy double completes, so the wrapper adds nothing on success.
  assert.equal(
    (
      await applyLegacyIdentityLoad(healthy, plan, {
        inputSha256: "c".repeat(64),
        startedAt: NOW,
        exportCapturedAt: Date.now(),
        batchSize: 2,
      })
    ).stamped,
    plan.rows.length,
  );
});

void test("every exported MySQL routing reader rethrows a driver error as a value-free fixed code", async () => {
  const readers = mysqlSignupRouteReaders(broken);
  await withEnv(keyed, async () => {
    const cases: readonly [Promise<unknown>, string][] = [
      [readers.isSuppressed(LEAK), "suppression_read_failed"],
      [readers.isLifted(LEAK), "suppression_read_failed"],
      [readers.cbUserExists(LEAK), "cb_user_read_failed"],
      [readers.isFormerAddress(LEAK), "former_address_read_failed"],
      [readers.railsIdHeldByOtherCbUser(parseRailsUserId(1), LEAK), "cb_user_read_failed"],
      [readers.legacyIndex.lookup(LEAK, 1), "index_read_failed"],
      [readers.legacyIndex.newestCompletedRun(), "index_read_failed"],
    ];
    await Promise.all(
      cases.map(([pending, code]) =>
        assert.rejects(pending, (error) => assertValueFree(error, SignupRouteReadFailed, code)),
      ),
    );
  });
  // A missing key on the index path is the same fixed error, never the key error.
  await withEnv({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: undefined }, () =>
    assert.rejects(mysqlSignupRouteReaders(failingOn(/^$/)).legacyIndex.lookup(LEAK, 1), (error) =>
      assertValueFree(error, SignupRouteReadFailed, "index_read_failed"),
    ),
  );
});

void test("the former-address read names exactly FORMER_ADDRESS_STATES, and hashes as the import does", async () => {
  const sent: { sql: string; values: readonly unknown[] | undefined }[] = [];
  const client: SqlQueryClient = {
    query: async (sql: string, values?: unknown[]) => {
      sent.push({ sql, values });
      return [[], []];
    },
  };
  await withEnv(keyed, () =>
    mysqlSignupRouteReaders(client).isFormerAddress(normalizeLegacyIdentityEmail(MIXED_CASE)),
  );
  const [read] = sent;
  assert.ok(read);
  const states = /state IN \(([^)]*)\)/.exec(read.sql)?.[1];
  assert.deepEqual(
    states?.split(", ").map((state) => state.replaceAll("'", "")),
    [...FORMER_ADDRESS_STATES],
  );
  // The membership writer allows this exact statement, so its list is the same.
  assert.equal(allowedMembershipStatement(read.sql), true);
  // The import trims the Rails email, then takes the suppression HMAC.
  assert.deepEqual(read.values, [
    await suppressionHmac(normalizeEmail(MIXED_CASE), SUPPRESSION_KEY),
  ]);
  assert.deepEqual(read.values, [
    await suppressionHmac("mixed.case@example.test", SUPPRESSION_KEY),
  ]);
});

void test("through the router, driver errors never surface; index failures route to Rails", async () => {
  const run = (pattern: RegExp) =>
    withEnv({ ...keyed, EGGHEAD_NATIVE_SIGNUP_ENABLED: "1" }, () =>
      resolveSignupRoute(
        { emailNormalized: LEAK, now: NOW },
        mysqlSignupRouteReaders(failingOn(pattern)),
      ),
    );
  await assert.rejects(run(/ErasureSuppression/), (error) =>
    assertValueFree(error, SignupRouteReadFailed, "suppression_read_failed"),
  );
  await assert.rejects(run(/WHERE email = \?/), (error) =>
    assertValueFree(error, SignupRouteReadFailed, "cb_user_read_failed"),
  );
  await assert.rejects(run(/legacyRailsUserId = \?/), (error) =>
    assertValueFree(error, SignupRouteReadFailed, "cb_user_read_failed"),
  );
  await assert.rejects(run(/MemberEmailChange/), (error) =>
    assertValueFree(error, SignupRouteReadFailed, "former_address_read_failed"),
  );
  // Ordered: process.env is shared, so cases must not overlap.
  assert.deepEqual(
    await mapInOrder(
      [/FROM egghead_LegacyIdentityIndex AS li WHERE/, /LegacyIdentityIndexRun/],
      run,
    ),
    Array.from({ length: 2 }, () => ({ kind: "rails", reason: "index_unavailable" })),
  );
});

void test("input must already be normalised", async () => {
  await on(() =>
    Promise.all(
      ["", " buyer@example.test", "Buyer@example.test"].map((email) =>
        assert.rejects(route({}, email), TypeError),
      ),
    ),
  );
});

void test("Rails id parser: refuses with a fixed message and never echoes its input", () => {
  const bad: readonly unknown[] = [
    LEAK,
    `7001${LEAK}`,
    "12a",
    "",
    "0",
    "-1",
    "1.5",
    " 7001",
    "18446744073709551616", // BIGINT UNSIGNED max + 1
    "9".repeat(21),
    1.5,
    -1,
    Number.MAX_SAFE_INTEGER + 2,
    null,
    { toString: () => LEAK },
  ];
  for (const value of bad)
    assert.throws(
      () => parseRailsUserId(value),
      (error: unknown) =>
        error instanceof Error &&
        !(error instanceof SyntaxError) &&
        error.message === "Invalid Rails user id" &&
        error.cause === undefined &&
        !String(error.stack).includes(LEAK),
    );
  assert.equal(parseRailsUserId("18446744073709551615"), "18446744073709551615");
  assert.equal(parseRailsUserId(7001), "7001");
});

void test("run ids: only lii-<UTC second>-<8 hex>, derived from the input sha", () => {
  const sha = "c".repeat(64);
  assert.equal(
    legacyIdentityRunId(sha, Date.parse("2026-12-14T18:05:09.123Z")),
    "lii-20261214T180509Z-cccccccc",
  );
  for (const bad of [
    "a".repeat(64),
    String(RAILS_IDS.linkable),
    "legacy-identity-0123456789abcdef",
    "lii-20261214T180509Z-cccccccc0",
    `lii-20261214T180509Z-${PEOPLE.fresh}`,
  ])
    assert.throws(() => assertSourceRunId(bad), /Invalid legacy identity run id/);
  assert.throws(() => legacyIdentityRunId(PEOPLE.fresh, NOW), /Invalid input digest/);
});

void test("loader target is built from the exact connection options it connects with", () => {
  const cases: readonly [
    string,
    string,
    { user: string; host: string; port: number; database: string },
  ][] = [
    [
      "mysql://root:pw@127.0.0.1:38931/legacy_identity_test",
      "root@127.0.0.1:38931/legacy_identity_test",
      { user: "root", host: "127.0.0.1", port: 38931, database: "legacy_identity_test" },
    ],
    // Default port is explicit in the target, as it is in the options.
    [
      "mysql://root@localhost/coursebuilder_test",
      "root@localhost:3306/coursebuilder_test",
      { user: "root", host: "localhost", port: 3306, database: "coursebuilder_test" },
    ],
    // Encoded usernames are decoded exactly as the driver receives them.
    [
      "mysql://branch%2Buser:pw@aws.connect.psdb.cloud/egghead?sslaccept=strict",
      "branch+user@aws.connect.psdb.cloud:3306/egghead",
      { user: "branch+user", host: "aws.connect.psdb.cloud", port: 3306, database: "egghead" },
    ],
  ];
  for (const [url, target, expected] of cases) {
    const options = mysqlConnectionOptionsFromUrl(url);
    assert.deepEqual(
      { user: options.user, host: options.host, port: options.port, database: options.database },
      expected,
    );
    assert.equal(connectionTarget(options), target);
    assert.equal(databaseTarget(url), target);
    // The password never appears in what an operator types back.
    assert.ok(!target.includes("pw"));
  }
  // Two PlanetScale branches share a host and schema name; the user tells them apart.
  assert.notEqual(
    databaseTarget("mysql://main_user:x@aws.connect.psdb.cloud/egghead"),
    databaseTarget("mysql://dev_user:x@aws.connect.psdb.cloud/egghead"),
  );
});

void test("loader plan: counts, duplicate fold, ambiguity kept and malformed lines refused by number", async () => {
  const key = await legacyIdentityKey(env);
  const plan = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(exportLines()),
    key,
    SUPPRESSION_KEY,
  );
  assert.deepEqual(plan.counts, EXPECTED_COUNTS);
  const ambiguousHmac = await legacyIdentityHmac(PEOPLE.ambiguous, key);
  assert.deepEqual(
    plan.rows.filter((row) => row.emailHmac === ambiguousHmac).map((row) => row.railsUserId),
    [String(RAILS_IDS.ambiguousA), String(RAILS_IDS.ambiguousB)],
  );
  const live = plan.rows.filter((row) => row.railsUserId === String(RAILS_IDS.live));
  assert.equal(live.length, 1);
  assert.equal(live[0]?.hasLiveRailsSubscription, true);
  const secret = "leaky.secret@example.test";
  for (const text of [
    `{"railsUserId":1,"email":"${secret}"}\n`,
    `{"railsUserId":1,"email":"${secret}","hasLiveRailsSubscription":false,"name":"x"}\n`,
    `${secret}\n`,
    "",
  ])
    assert.throws(
      () => parseLegacyIdentityExport(text),
      (error: unknown) =>
        error instanceof LegacyIdentityLoadRefused && !error.message.includes(secret),
    );
});

void test("loader CLI: dry-run prints counts only; refuses a missing key, a bad pin, a run id and unapproved apply", async () => {
  const dir = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "legacy-identity-"));
  try {
    const file = join(dir, "export.jsonl");
    writeFileSync(file, exportLines(), { mode: 0o600 });
    const plan = await planLegacyIdentityLoad(
      parseLegacyIdentityExport(exportLines()),
      await legacyIdentityKey(env),
      SUPPRESSION_KEY,
    );
    const forbidden = forbiddenLogText(plan.rows.map((row) => row.emailHmac));
    const base = {
      EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY,
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: SUPPRESSION_KEY,
      DATABASE_URL: "deliberately-invalid",
    };

    const dry = runLoader(["--file", file], base);
    assert.equal(dry.status, 0, dry.stderr);
    const { sha256, ...summary } = z
      .object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) })
      .catchall(z.unknown())
      .parse(JSON.parse(dry.stdout));
    assert.deepEqual(summary, { mode: "dry-run", ...EXPECTED_COUNTS, writes: 0 });

    const digest = plan.rows[0]?.emailHmac ?? "";
    const manifest = join(dirname(file), "export.manifest.json");
    writeFileSync(
      manifest,
      JSON.stringify({
        version: 1,
        exportSha256: sha256,
        capturedAt: new Date(NOW).toISOString(),
        capturedBy: "Lockjaw",
      }),
    );
    const manifestArgs = [
      "--manifest",
      manifest,
      "--expect-manifest-sha256",
      exportFileSha256(readFileSync(manifest)),
    ];
    const refusals: [readonly string[], Record<string, string>, RegExp][] = [
      [["--file", file], { DATABASE_URL: "deliberately-invalid" }, /key_missing_or_malformed/],
      [
        ["--file", file],
        { ...base, EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "short" },
        /key_missing_or_malformed/,
      ],
      [
        ["--file", file],
        { ...base, EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: LEGACY_KEY },
        /key_missing_or_malformed/,
      ],
      // The erasure fence needs the pass's suppression key; the Rails-only name is not it.
      [
        ["--file", file],
        { EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY, DATABASE_URL: "deliberately-invalid" },
        /suppression_key_missing/,
      ],
      [
        ["--file", file],
        {
          EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY,
          ERASURE_SUPPRESSION_HMAC_KEY: SUPPRESSION_KEY,
          DATABASE_URL: "deliberately-invalid",
        },
        /suppression_key_missing/,
      ],
      [["--file", file, "--expect-sha256", "0".repeat(64)], base, /input_sha_mismatch/],
      [["--file", file, "--apply"], base, /input_sha_unpinned/],
      // The retired --run-id cannot carry a digest into the table or stdout.
      [["--file", file, "--run-id", digest], base, /arguments_invalid/],
      // Apply needs the export's pinned Lockjaw manifest before anything else.
      [["--file", file, "--apply", "--expect-sha256", sha256], base, /manifest_unpinned/],
      [
        ["--file", file, "--apply", "--expect-sha256", sha256, ...manifestArgs],
        base,
        /approval_missing/,
      ],
      // Abandoning a run is approved, target-confirmed work, with a valid run id only.
      [["--abandon-run", digest], base, /run_id_invalid/],
      [["--abandon-run", legacyIdentityRunId(sha256, NOW)], base, /approval_missing/],
      [
        ["--abandon-run", legacyIdentityRunId(sha256, NOW), "--file", file],
        { ...base, EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED: "true" },
        /mode_conflict/,
      ],
    ];
    const outputs = [dry.stdout, dry.stderr];
    for (const [args, childEnv, reason] of refusals) {
      // spawnSync: each refusal runs to completion before the next.
      const run = runLoader(args, childEnv);
      assert.equal(run.status, 1);
      assert.match(run.stderr, reason);
      assert.equal(run.stdout, "");
      outputs.push(run.stdout, run.stderr);
    }
    for (const output of outputs)
      for (const text of forbidden)
        assert.ok(!output.includes(text), "log line leaked identity data");
  } finally {
    rmSync(dir, { recursive: true });
  }
});
