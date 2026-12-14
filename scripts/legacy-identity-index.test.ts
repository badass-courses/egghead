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
  parseRailsUserId,
  type LegacyIdentityHit,
} from "../apps/web/src/signup/legacy-identity-index";
import {
  LegacyIdentityLoadRefused,
  parseLegacyIdentityExport,
  planLegacyIdentityLoad,
} from "../apps/web/src/signup/legacy-identity-load";
import {
  LEGACY_INDEX_MAX_AGE_MS,
  isNativeSignupEnabled,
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
const NOW = 1_800_000_000_000;

void test("key: missing, malformed, uppercase or reused suppression key is refused", () => {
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
  // Never falls back to the suppression key, and never shares its value.
  assert.throws(
    () => legacyIdentityKey({ EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: LEGACY_KEY }),
    LegacyIdentityKeyRefused,
  );
  assert.throws(
    () =>
      legacyIdentityKey({
        EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY,
        EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: LEGACY_KEY,
      }),
    LegacyIdentityKeyRefused,
  );
  try {
    legacyIdentityKey({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "b2".repeat(31) });
  } catch (error) {
    assert.ok(error instanceof Error && !error.message.includes("b2b2"));
  }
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
  linked?: boolean;
  hits?: readonly LegacyIdentityHit[];
  newest?: number | null;
  indexError?: boolean;
};

function fakeReaders(fake: Fake) {
  const calls: string[] = [];
  const readers: SignupRouteReaders = {
    isSuppressed: async () => (calls.push("suppression"), fake.suppressed ?? false),
    cbUserExists: async () => (calls.push("cb-user"), fake.existing ?? false),
    cbUserLinkedToRailsId: async () => (calls.push("cb-link"), fake.linked ?? false),
    legacyIndex: {
      lookup: async () => {
        calls.push("index");
        if (fake.indexError) throw new Error("index read failed");
        return fake.hits ?? [];
      },
      newestRefreshedAt: async () => (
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
const route = (fake: Fake, enabled = true, emailNormalized = "buyer@example.test") => {
  const { readers, calls } = fakeReaders(fake);
  return resolveSignupRoute({ emailNormalized, now: NOW }, { enabled, readers }).then((result) => ({
    result,
    calls,
  }));
};

void test("flag: exactly '1' is on; off routes to Rails without reading anything", async () => {
  assert.equal(isNativeSignupEnabled({ EGGHEAD_NATIVE_SIGNUP_ENABLED: "1" }), true);
  for (const value of [undefined, "", "true", "yes", " 1", "1 ", "01", "on"])
    assert.equal(isNativeSignupEnabled({ EGGHEAD_NATIVE_SIGNUP_ENABLED: value }), false);
  const off = await route({ suppressed: true, existing: true }, false);
  assert.deepEqual(off.result, { kind: "rails", reason: "flag_off" });
  assert.deepEqual(off.calls, []);
});

void test("routing table: every route and reason", async () => {
  const cases: readonly [Fake, unknown][] = [
    [
      { suppressed: true, existing: true },
      { kind: "rails", reason: "suppressed" },
    ],
    [{ existing: true, hits: [hit(1)] }, { kind: "existing_cb_account" }],
    [{ hits: [] }, { kind: "cb_new" }],
    [
      { hits: [hit(RAILS_IDS.linkable)] },
      { kind: "cb_link", railsUserId: String(RAILS_IDS.linkable) },
    ],
    [{ hits: [hit(1), hit(2)] }, { kind: "rails", reason: "ambiguous_index" }],
    [{ hits: [hit(1), hit(2, true)] }, { kind: "rails", reason: "ambiguous_index" }],
    [{ hits: [hit(1, true)] }, { kind: "rails", reason: "live_rails_subscription" }],
    [
      { hits: [hit(1)], linked: true },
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

void test("suppression is read first, then CB users; suppression read failures propagate", async () => {
  const suppressed = await route({ suppressed: true, existing: true });
  assert.deepEqual(suppressed.calls, ["suppression"]);
  const existing = await route({ existing: true });
  assert.deepEqual(existing.calls, ["suppression", "cb-user"]);
  const { readers } = fakeReaders({});
  await assert.rejects(
    resolveSignupRoute(
      { emailNormalized: "buyer@example.test", now: NOW },
      {
        enabled: true,
        readers: { ...readers, isSuppressed: () => Promise.reject(new Error("down")) },
      },
    ),
    /down/,
  );
});

void test("input must already be normalised", async () => {
  await Promise.all(
    ["", " buyer@example.test", "Buyer@example.test"].map((email) =>
      assert.rejects(route({}, true, email), TypeError),
    ),
  );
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
  ]) {
    try {
      parseLegacyIdentityExport(text);
      assert.fail("expected refusal");
    } catch (error) {
      assert.ok(error instanceof LegacyIdentityLoadRefused);
      assert.ok(!error.message.includes(secret));
    }
  }
});

void test("loader CLI: dry-run prints counts only, refuses a missing key, a bad pin and unapproved apply", async () => {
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

    const refusals: [readonly string[], Record<string, string>, RegExp][] = [
      [["--file", file], { DATABASE_URL: "deliberately-invalid" }, /key_missing_or_malformed/],
      [
        ["--file", file],
        { ...base, EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "short" },
        /key_missing_or_malformed/,
      ],
      [["--file", file, "--expect-sha256", "0".repeat(64)], base, /input_sha_mismatch/],
      [["--file", file, "--apply"], base, /input_sha_unpinned/],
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
