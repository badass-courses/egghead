// Pure contract for the legacy identity index and start-time sign-up routing.
// The native MySQL proof is legacy-identity-index.mysql.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  LegacyIdentityKeyRefused,
  legacyIdentityHmac,
  legacyIdentityKey,
  normalizeLegacyIdentityEmail,
} from "../apps/web/src/signup/legacy-identity-hmac";
import {
  assertSourceRunId,
  legacyIdentityRunId,
  parseRailsUserId,
  type LegacyIdentityHit,
  type SqlQueryClient,
} from "../apps/web/src/signup/legacy-identity-index";
import {
  LegacyIdentityLoadRefused,
  parseLegacyIdentityExport,
  planLegacyIdentityLoad,
} from "../apps/web/src/signup/legacy-identity-load";
import {
  LEGACY_INDEX_MAX_AGE_MS,
  SignupRouteReadFailed,
  createSignupRouter,
  isNativeSignupEnabled,
  mysqlSignupRouteReaders,
  resolveSignupRoute,
  type SignupRouteReaders,
} from "../apps/web/src/signup/signup-route";
import {
  EXPECTED_COUNTS,
  LEGACY_KEY,
  PEOPLE,
  RAILS_IDS,
  SUPPRESSION_KEY,
  exportLines,
  forbiddenLogText,
  runLoader,
} from "./legacy-identity-index.fixtures";

const env = { EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY };
const ON = { EGGHEAD_NATIVE_SIGNUP_ENABLED: "1" };
const NOW = 1_800_000_000_000;

void test("key: missing, malformed or uppercase is refused, and the message carries no key", () => {
  for (const raw of [
    undefined,
    "",
    "a1".repeat(31),
    "A1".repeat(32),
    "zz".repeat(32),
    ` ${LEGACY_KEY}`,
  ])
    assert.throws(
      () => legacyIdentityKey({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: raw }),
      LegacyIdentityKeyRefused,
    );
  // Never falls back to the suppression key.
  assert.throws(
    () => legacyIdentityKey({ EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: LEGACY_KEY }),
    LegacyIdentityKeyRefused,
  );
  assert.throws(
    () => legacyIdentityKey({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "b2".repeat(31) }),
    (error: unknown) => error instanceof Error && !error.message.includes("b2b2"),
  );
});

void test("key reuse: refused when the index key's bytes equal the suppression key's effective bytes under either reading", () => {
  // 32 ASCII characters: core HMACs with these UTF-8 bytes.
  const utf8Suppression = "0123456789abcdefghijklmnopqrstuv";
  const utf8AsHex = Buffer.from(utf8Suppression, "utf8").toString("hex");
  const reuse: readonly [string, string][] = [
    // Hex reading: same decoded bytes, whatever the case.
    [LEGACY_KEY, LEGACY_KEY],
    [LEGACY_KEY, LEGACY_KEY.toUpperCase()],
    // UTF-8 reading: the suppression string's raw bytes are the index key.
    [utf8AsHex, utf8Suppression],
  ];
  for (const [index, suppression] of reuse)
    assert.throws(
      () =>
        legacyIdentityKey({
          EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: index,
          EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: suppression,
        }),
      LegacyIdentityKeyRefused,
    );
  // Distinct bytes under both readings are accepted.
  for (const suppression of [SUPPRESSION_KEY, "b2".repeat(32)])
    assert.doesNotThrow(() =>
      legacyIdentityKey({
        EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY,
        EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: suppression,
      }),
    );
});

void test("normalisation parity: exactly the suppression normaliser, so both agree on who a person is", async () => {
  const key = legacyIdentityKey(env);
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

type Fake = {
  suppressed?: boolean;
  existing?: boolean;
  linkedElsewhere?: boolean;
  hits?: readonly LegacyIdentityHit[];
  newest?: number | null;
  indexError?: boolean;
};

function fakeReaders(fake: Fake) {
  const calls: string[] = [];
  const readers: SignupRouteReaders = {
    isSuppressed: async () => (calls.push("suppression"), fake.suppressed ?? false),
    cbUserExists: async () => (calls.push("cb-user"), fake.existing ?? false),
    railsIdHeldByOtherCbUser: async () => (calls.push("cb-link"), fake.linkedElsewhere ?? false),
    legacyIndex: {
      lookup: async () => {
        calls.push("index");
        if (fake.indexError) throw new Error("index read failed");
        return fake.hits ?? [];
      },
      newestCompletedRunAt: async () => (
        calls.push("freshness"),
        fake.newest === undefined ? NOW : fake.newest
      ),
    },
  };
  return { readers, calls };
}

const hit = (id: number, live = false): LegacyIdentityHit => ({
  railsUserId: parseRailsUserId(id),
  hasLiveRailsSubscription: live,
});
const route = async (fake: Fake, emailNormalized = "buyer@example.test") => {
  const { readers, calls } = fakeReaders(fake);
  const result = await createSignupRouter(ON, readers)({ emailNormalized, now: NOW });
  return { result, calls };
};

void test("flag: exactly '1' is on; off routes to Rails without reading anything", async () => {
  assert.equal(isNativeSignupEnabled({ EGGHEAD_NATIVE_SIGNUP_ENABLED: "1" }), true);
  for (const value of [undefined, "", "true", "yes", " 1", "1 ", "01", "on"])
    assert.equal(isNativeSignupEnabled({ EGGHEAD_NATIVE_SIGNUP_ENABLED: value }), false);
  const { readers, calls } = fakeReaders({ hits: [] });
  assert.deepEqual(
    await createSignupRouter({}, readers)({ emailNormalized: "buyer@example.test", now: NOW }),
    { kind: "rails", reason: "flag_off" },
  );
  assert.deepEqual(calls, []);
});

void test("flag is read at the boundary: a caller-supplied enabled flag is ignored while the env is unset", async () => {
  const saved = process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"];
  delete process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"];
  try {
    const { readers, calls } = fakeReaders({ hits: [] });
    // Not part of the type; a structural caller can still pass it. It must do nothing.
    const smuggled = { ...readers, enabled: true };
    assert.deepEqual(
      await resolveSignupRoute({ emailNormalized: "buyer@example.test", now: NOW }, smuggled),
      { kind: "rails", reason: "flag_off" },
    );
    assert.deepEqual(calls, []);
  } finally {
    if (saved !== undefined) process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"] = saved;
  }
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
    [{ indexError: true }, { kind: "rails", reason: "index_unavailable" }],
    [{ newest: null }, { kind: "rails", reason: "index_unavailable" }],
    [{ newest: NOW - LEGACY_INDEX_MAX_AGE_MS - 1 }, { kind: "rails", reason: "index_unavailable" }],
    [{ newest: NOW - LEGACY_INDEX_MAX_AGE_MS, hits: [] }, { kind: "cb_new" }],
  ];
  const results = await Promise.all(cases.map(([fake]) => route(fake)));
  assert.deepEqual(
    results.map(({ result }) => result),
    cases.map(([, expected]) => expected),
  );
});

void test("read order: suppression, then the index, then CB users", async () => {
  assert.deepEqual((await route({ suppressed: true, existing: true })).calls, ["suppression"]);
  assert.deepEqual((await route({ existing: true, hits: [hit(1)] })).calls, [
    "suppression",
    "freshness",
    "index",
    "cb-link",
    "cb-user",
  ]);
});

const LEAK = "leaky.person@example.test";
/** A driver error shaped like mysql2's, quoting the SQL parameter. */
function driverError() {
  return Object.assign(new Error(`ER_SYNTHETIC near '${LEAK}' in WHERE email = '${LEAK}'`), {
    code: "ER_SYNTHETIC",
    sqlMessage: `value '${LEAK}'`,
    sql: `SELECT 1 FROM egghead_User WHERE email = '${LEAK}'`,
  });
}

function assertValueFree(error: unknown, code: string) {
  assert.ok(error instanceof SignupRouteReadFailed);
  assert.equal(error.code, code);
  assert.equal(error.cause, undefined);
  // Every own property plus the non-enumerable message and stack.
  const surface = JSON.stringify({
    own: Object.entries(error),
    message: error.message,
    stack: error.stack,
  });
  assert.ok(!surface.includes(LEAK) && !surface.includes("ER_SYNTHETIC"));
  return true;
}

/** The readers need only `query`; this stands in for the mysql2 client. */
function failingClient(pattern: RegExp): SqlQueryClient {
  return {
    query: async (sql: string) => {
      if (pattern.test(sql)) throw driverError();
      if (sql.includes("LegacyIdentityIndexRun")) return [[{ newest: String(NOW) }], []];
      // One Rails hit, so the linked-id read is reached too.
      if (sql.includes("FROM egghead_LegacyIdentityIndex WHERE"))
        return [[{ railsUserId: "7001", hasLiveRailsSubscription: 0 }], []];
      return [[], []];
    },
  };
}

void test("driver errors quoting the email never surface from routing reads", async () => {
  const keyed = { ...env, EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: SUPPRESSION_KEY };
  const run = (pattern: RegExp) =>
    createSignupRouter(
      ON,
      mysqlSignupRouteReaders(failingClient(pattern), keyed),
    )({ emailNormalized: LEAK, now: NOW });
  await assert.rejects(run(/ErasureSuppression/), (error) =>
    assertValueFree(error, "suppression_read_failed"),
  );
  await assert.rejects(run(/WHERE email = \?/), (error) =>
    assertValueFree(error, "cb_user_read_failed"),
  );
  await assert.rejects(run(/legacyRailsUserId = \?/), (error) =>
    assertValueFree(error, "cb_user_read_failed"),
  );
  // Index failures never throw at all: they degrade to Rails.
  assert.deepEqual(await run(/FROM egghead_LegacyIdentityIndex WHERE/), {
    kind: "rails",
    reason: "index_unavailable",
  });
});

void test("input must already be normalised", async () => {
  await Promise.all(
    ["", " buyer@example.test", "Buyer@example.test"].map((email) =>
      assert.rejects(route({}, email), TypeError),
    ),
  );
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

void test("loader plan: counts, duplicate fold, ambiguity kept and malformed lines refused by number", async () => {
  const plan = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(exportLines()),
    legacyIdentityKey(env),
  );
  assert.deepEqual(plan.counts, EXPECTED_COUNTS);
  const ambiguousHmac = await legacyIdentityHmac(PEOPLE.ambiguous, legacyIdentityKey(env));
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
      legacyIdentityKey(env),
    );
    const forbidden = forbiddenLogText(plan.rows.map((row) => row.emailHmac));
    const base = {
      EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY,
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
    const refusals: [readonly string[], Record<string, string>, RegExp][] = [
      [["--file", file], { DATABASE_URL: "deliberately-invalid" }, /key_missing_or_malformed/],
      [
        ["--file", file],
        { ...base, EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "short" },
        /key_missing_or_malformed/,
      ],
      [["--file", file, "--expect-sha256", "0".repeat(64)], base, /input_sha_mismatch/],
      [["--file", file, "--apply"], base, /input_sha_unpinned/],
      // The retired --run-id cannot carry a digest into the table or stdout.
      [["--file", file, "--run-id", digest], base, /arguments_invalid/],
      [["--file", file, "--apply", "--expect-sha256", sha256], base, /approval_missing/],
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
