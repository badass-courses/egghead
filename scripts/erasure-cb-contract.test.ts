import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { mkdtemp, mkdir, readdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertWriterCoverage,
  createdTables,
  isSuppressionRead,
  writerSqlFiles,
} from "./erasure-writer-schema-guard";
import { sequence } from "./erasure-cb-sequence";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import { connect } from "./erasure-cb-store";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  readStripe,
  createGuestLedger,
  guestLedgerDiagnostics,
  type BillingIdentity,
} from "./erasure-cb-stripe";
import { openPlan, sealPlan } from "./erasure-cb-pass";
import {
  creationExceptionsSchema,
  reviewedBlockerExceptionSchema,
  reviewedExceptionFailure,
  type ReviewedBlockerException,
} from "./erasure-cb-exceptions";
import { createAuthJsAdapter } from "../apps/web/src/server/auth-js-adapter";
import { GITHUB_LINK_RULE_FROM, isGithubLinkWithoutSignIn } from "./erasure-cb-github-link";
import {
  sha,
  keyed,
  publicReceipt,
  identityColumn,
  policyTables,
  buildPlan,
  type Candidate,
  type StripeEvidence,
  scalar,
  type Row,
  type Snapshot,
} from "./erasure-cb-model";
import { purchaseSchema } from "@coursebuilder/core/schemas";
import {
  sourceProofSchema,
  checkBackup,
  livenessColumns,
  livenessTimestamp,
} from "./erasure-cb-evidence";
const key = "synthetic-contract-key";
void test("grant receipt is an allowlisted production liveness witness", () => {
  assert.equal(sourceProofSchema.shape.livenessTable.safeParse("GrantEventReceipt").success, true);
  assert.equal(sourceProofSchema.shape.livenessTable.parse(undefined), "egghead_LessonProgress");
  assert.deepEqual(livenessColumns, {
    egghead_User: "updatedAt",
    egghead_LessonProgress: "updatedAt",
    egghead_ResourceProgress: "updatedAt",
    egghead_MerchantEvents: "createdAt",
    GrantEventReceipt: "observedAt",
  });
});
void test("grant receipt liveness uses exact epoch milliseconds and refuses both unit errors", () => {
  const now = Date.parse("2026-12-13T04:00:00.000Z");
  const backupAt = now - 3600000;
  const source = sourceProofSchema.parse({
    verifiedBy: "Lockjaw",
    livenessTable: "GrantEventReceipt",
    branch: "main",
    credentialId: "synthetic-writer",
    credentialBinding: "a".repeat(64),
    role: "readwriter",
    verifiedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600000).toISOString(),
  });
  const backup = {
    verifiedBy: "Lockjaw" as const,
    sourceBranch: "main",
    sourceCredentialId: "synthetic-writer",
    branch: "erasure-backup-synthetic",
    createdAt: new Date(backupAt).toISOString(),
    verifiedAt: new Date(now).toISOString(),
    restoredFromBackup: true as const,
    dataReadbackSha256: "b".repeat(64),
    approval: "synthetic",
    destroyPolicy: "7 days after clean readback" as const,
  };
  for (const raw of [backupAt + 1, String(backupAt + 1)]) {
    const newest = livenessTimestamp("GrantEventReceipt", raw);
    assert.equal(newest, backupAt + 1);
    assert.ok(newest !== null);
    assert.doesNotThrow(() => checkBackup(backup, source, now, newest));
  }
  for (const raw of [backupAt - 1, backupAt, backupAt / 1000, backupAt * 1000]) {
    const newest = livenessTimestamp("GrantEventReceipt", raw);
    assert.equal(newest, raw);
    assert.ok(newest !== null);
    assert.throws(
      () => checkBackup(backup, source, now, newest),
      /PRODUCTION_LIVENESS_NOT_NEWER_THAN_BACKUP/,
    );
  }
  for (const raw of [undefined, null, "", "bad", "1.5", 1.5, -1, "9007199254740993", true]) {
    assert.equal(livenessTimestamp("GrantEventReceipt", raw), null);
  }
});
void test("existing liveness tables keep their original date parsing", () => {
  const timestamp = "2026-12-13 03:00:00.001";
  for (const table of [
    "egghead_User",
    "egghead_LessonProgress",
    "egghead_ResourceProgress",
    "egghead_MerchantEvents",
  ] as const) {
    assert.equal(sourceProofSchema.shape.livenessTable.parse(table), table);
    assert.equal(livenessTimestamp(table, timestamp), Date.parse("2026-12-13T03:00:00.001Z"));
    assert.equal(livenessTimestamp(table, null), null);
    assert.equal(livenessTimestamp(table, Date.parse("2026-12-13T03:00:00.001Z")), null);
  }
});
void test("all recursive migration and scripts/sql CREATEs have explicit erasure ownership", async () => {
  const result = await assertWriterCoverage(fileURLToPath(new URL("../", import.meta.url)));
  const auditDdl = await readFile(
    new URL("./sql/returned-payer-lift.sql", import.meta.url),
    "utf8",
  );
  assert.deepEqual(createdTables(auditDdl, "scripts/sql/returned-payer-lift.sql"), [
    "egghead_ErasureSuppressionAudit",
  ]);
  // 15: egghead_LegacyIdentityIndex, its run table, its lock table and the erased-Rails-id
  // marker table. The index's emailHmac and railsUserId are mapped by the index erasure policy
  // (erasure-cb-legacy-index.ts); the same columns on any other table still refuse
  // (erasure-cb-pass.test.ts proves both natively). egghead_LegacyIdentityErasure holds only
  // keyed digests of erased Rails ids and is retained, like egghead_ErasureSuppression: the
  // erasure pass writes it and never deletes from it.
  // 16: egghead_NativeSignupIntent (CB sign-up slice 2), deleted per subject by
  // identityHmac and userId with its signup-checkout:/signup-link: VerificationToken rows.
  // 17: SubscriptionReceiptClaim (CB payment receipts), one row per Stripe invoice id with
  // only a state; retained like RenewalNoticeClaim (keyed-claim), never an identity.
  // 18: egghead_PaymentResolution retains only attempt UUIDs and staff decision codes.
  // 19: egghead_MemberEmailChange (operator email changes), deleted per subject by userId.
  // 20: egghead_MarketingOptOut (one identifier per row).
  // 21: egghead_OldAddress, paths of lessons and courses only. Both columns start with a slash and
  // can't hold an @ (apps/web/src/routing/old-address.ts), so no row equals an id or an address.
  // 22: egghead_MarketingSavedChoice. No writer until erasure follows refusalId.
  // 23: egghead_MarketingDeliveryLink, deleted by block hash or contact hash.
  // 24: TeamSeatHistory belongs only in a disposable local test database.
  // Keep erasure blocked on its userId until both userId and removedBy have a policy.
  assert.equal(identityColumn("userId"), true);
  assert.equal(policyTables.has("egghead_TeamSeatHistory"), false);
  assert.equal(result.tables, 24);
  assert.ok(result.files >= 10);
});
/** Every place a source file adds an email change, up to the end of the statement. */
const emailChangeWrites = (source: string) =>
  source.match(
    /INTO\s+`?egghead_MemberEmailChange\b[^;]*|\.insert\(\s*memberEmailChanges\b[^;]*/gi,
  ) ?? [];
const recordsUtc = (write: string) =>
  /^INTO/i.test(write)
    ? /\([^)]*\bcreatedAt\b[^)]*\)[^"]*\bUTC_TIMESTAMP\(3\)/.test(write)
    : /\bcreatedAt:/.test(write);
void test("every email change writer sets createdAt itself: the column's default is the connection's local time", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const folders = ["apps/web/src", "apps/builder-egghead/src", "packages", "scripts"];
  const files = (
    await Promise.all(folders.map((folder) => readdir(join(root, folder), { recursive: true })))
  ).flatMap((names, n) => names.map((name) => join(folders[n] ?? "", name)));
  const sources = files.filter(
    (file) =>
      /\.(?:m?[jt]s|tsx)$/.test(file) &&
      !/\.test\.tsx?$|(?:^|\/)(?:node_modules|dist|\.next)\//.test(file) &&
      // Helpers of the tests, on databases made for one test.
      !file.startsWith("scripts/fixtures/"),
  );
  const found = await Promise.all(
    sources.map(async (file) => ({
      file,
      writes: emailChangeWrites(await readFile(join(root, file), "utf8")),
    })),
  );
  const writers = found.filter((entry) => entry.writes.length);
  assert.deepEqual(
    writers.map((entry) => entry.file),
    ["scripts/member-email-change.ts"],
    "a new writer: check that it stores UTC, then add it here",
  );
  for (const { file, writes } of writers) assert.ok(writes.every(recordsUtc), file);
  // The check itself: a writer that leaves the time out, or uses local time.
  const verdicts = [
    'q("INSERT INTO egghead_MemberEmailChange (id, state) VALUES (?, ?)");',
    'q("INSERT INTO egghead_MemberEmailChange (id, createdAt) VALUES (?, NOW(3))");',
    "db.insert(memberEmailChanges).values({ id, state });",
    'q("INSERT INTO egghead_MemberEmailChange (id, createdAt) VALUES (?, UTC_TIMESTAMP(3))");',
    "db.insert(memberEmailChanges).values({ id, createdAt: new Date() });",
  ].map((source) => emailChangeWrites(source).map(recordsUtc));
  assert.deepEqual(verdicts, [[false], [false], [false], [true], [true]]);
});
void test("CREATE parser handles quotes, qualifiers and IF NOT EXISTS; never silently misses a second CREATE", () => {
  assert.deepEqual(
    createdTables(
      'CREATE TABLE IF NOT EXISTS "public"."Quoted" (id int); CREATE TABLE `db`.`Backtick` (id int); CREATE TABLE bare.Qualified (id int);',
      "fixture.sql",
    ),
    ["Quoted", "Backtick", "Qualified"],
  );
  assert.throws(
    () => createdTables("CREATE TABLE Known (id int); CREATE TABLE [Missed] (id int);", "two.sql"),
    /counted 2, parsed 1/,
  );
  assert.deepEqual(
    createdTables(
      "/* CREATE TABLE Fake (id int); */ -- CREATE TABLE AlsoFake (id int);\nCREATE TABLE Real (id int);",
      "comments.sql",
    ),
    ["Real"],
  );
});
void test("unknown double-quoted, qualified, second and block-comment-hidden writer names fail coverage", async () => {
  const root = await mkdtemp(join(tmpdir(), "erasure-guard-"));
  try {
    await mkdir(join(root, "migrations"));
    const file = join(root, "migrations", "fixture.sql");
    await sequence(
      [
        'CREATE TABLE "MissingQuoted" (id int);',
        'CREATE TABLE "main"."MissingQualified" (id int);',
        'CREATE TABLE Known (id int); CREATE TABLE "MissingSecond" (id int);',
        "/* CREATE TABLE Known (id int); */ CREATE TABLE MissingReal (id int);",
      ],
      async (sql) => {
        await writeFile(file, sql);
        await assert.rejects(
          assertWriterCoverage(root, new Map([["Known", "fixture"]])),
          /Missing retained-writer policy/,
        );
      },
    );
    await writeFile(file, "/* CREATE TABLE Known (id int); */");
    await assert.rejects(
      assertWriterCoverage(root, new Map([["Known", "fixture"]])),
      /no discovered CREATE TABLE/,
    );
  } finally {
    await rm(root, { recursive: true });
  }
});
void test("nested migrations and scripts/sql are discovered; node_modules is excluded", async () => {
  const root = await mkdtemp(join(tmpdir(), "erasure-guard-tree-"));
  try {
    await Promise.all(
      [
        "area/migrations/nested/deeper",
        "scripts/sql/nested/deeper",
        "node_modules/pkg/migrations",
      ].map((directory) => mkdir(join(root, directory), { recursive: true })),
    );
    const nested = join(root, "area/migrations/nested/deeper/new.sql");
    const script = join(root, "scripts/sql/nested/deeper/new.sql");
    await writeFile(nested, 'CREATE TABLE "db"."NestedMissing" (id int);');
    await writeFile(script, "CREATE TABLE ScriptMissing (id int);");
    await writeFile(
      join(root, "node_modules/pkg/migrations/ignore.sql"),
      "CREATE TABLE Ignored (id int);",
    );
    assert.deepEqual(await writerSqlFiles(root), [nested, script]);
    await assert.rejects(assertWriterCoverage(root, new Map()), /NestedMissing/);
    await writeFile(nested, "CREATE TABLE egghead_PrefixOwned (id int);");
    await assert.rejects(assertWriterCoverage(root, new Map()), /ScriptMissing/);
    await writeFile(script, "CREATE TABLE ShadowRecord (id int);");
    assert.deepEqual(await assertWriterCoverage(root, new Map()), { files: 2, tables: 2 });
  } finally {
    await rm(root, { recursive: true });
  }
});
void test("suppression spy detects unquoted, quoted and schema-qualified ledger reads", () => {
  for (const name of [
    "egghead_ErasureSuppression",
    "`egghead_ErasureSuppression`",
    "db.egghead_ErasureSuppression",
    "`db`.`egghead_ErasureSuppression`",
    '"db"."egghead_ErasureSuppression"',
  ])
    assert.ok(isSuppressionRead("SELECT hmac FROM " + name + " WHERE 1=1"));
  assert.equal(isSuppressionRead("SELECT hmac FROM egghead_ErasureSuppressionOther"), false);
});
void test("fixture comments preserve native semicolon-split CREATE statements", async () => {
  const sql = await readFile(
    new URL("../apps/builder-egghead/test/fixtures/live-schema.sql", import.meta.url),
    "utf8",
  );
  const statements = fixtureStatements(sql)
    .map((part) => part.replace(/--[^\r\n]*/g, "").trim())
    .filter(Boolean);
  assert.equal(statements.length, createdTables(sql, "live-schema.sql").length);
  assert.ok(
    statements.every((statement) => /^CREATE\s+TABLE\b/i.test(statement)),
    "A comment delimiter must not become executable fixture SQL",
  );
});
void test("published CourseBuilder purchase schema accepts retained money with NULL buyer/user", () => {
  const parsed = purchaseSchema.safeParse({
    id: "retained",
    userId: null,
    user: null,
    createdAt: new Date(),
    totalAmount: 42,
    productId: "fixture",
    fields: {},
  });
  assert.equal(parsed.success, true);
});
for (const mode of ["read-only", "read-write"] as const)
  void test(`PlanetScale ${mode} factory receives certificate, hostname and TLS minimum verification`, async () => {
    const captured = new Error("factory captured without connecting");
    await assert.rejects(
      connect("mysql://fixture.psdb.cloud/fixture", mode, (options) => {
        assert.equal(options.host, "fixture.psdb.cloud");
        assert.deepEqual(options.ssl, {
          rejectUnauthorized: true,
          verifyIdentity: true,
          minVersion: "TLSv1.2",
        });
        return Promise.reject(captured);
      }),
      (error: unknown) => error === captured,
    );
  });
async function identity(): Promise<BillingIdentity> {
  return {
    id: "target",
    hmac: await suppressionHmac("erase@example.invalid", key),
    emails: ["erase@example.invalid"],
    customerIds: ["cus_changed"],
    rails: {
      erasureAt: "1970-01-01T00:05:00.000Z",
      activityAfterDeletion: 0,
      userCreatedAt: "1970-01-01T00:00:00.000Z",
      lastSignInAt: null,
      customerIds: [],
      subscriptions: [],
      purchases: [],
      coverage: "complete",
    },
  };
}
for (const status of [400, 404])
  for (const kind of ["subscription", "customer"])
    void test(`specific ${kind} ${status} holds only its owner`, async () => {
      const bad = await identity();
      bad.customerIds = kind === "customer" ? ["cus_bad"] : [];
      bad.subscriptionIds = kind === "subscription" ? ["sub_bad"] : [];
      const clean = {
        ...(await identity()),
        id: "clean",
        emails: ["clean@example.invalid"],
        customerIds: ["cus_clean"],
        hmac: await suppressionHmac("clean@example.invalid", key),
      };
      const http: typeof fetch = (raw) => {
        const url = new URL(raw instanceof Request ? raw.url : raw);
        return Promise.resolve(
          url.pathname === "/v1/subscriptions/sub_bad" ||
            url.searchParams.get("customer") === "cus_bad"
            ? new Response("", { status })
            : Response.json({ data: [], has_more: false }),
        );
      };
      const evidence = await readStripe({
        key: "synthetic",
        hmacKey: key,
        identities: [bad, clean],
        asOf: Date.now(),
        http,
        onFault: () => {},
      });
      assert.deepEqual(evidence.get(bad.id)?.coverageGaps, ["STRIPE_ID_UNRESOLVED"]);
      assert.equal(evidence.get(bad.id)?.complete, false);
      assert.deepEqual(evidence.get(clean.id)?.coverageGaps, []);
      assert.equal(evidence.get(clean.id)?.complete, true);
    });
for (const status of [401, 403, 429, 500, 503])
  void test(`specific provider ${status} remains a run-level failure`, async () => {
    const target = await identity();
    target.subscriptionIds = ["sub_bad"];
    const http: typeof fetch = (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      return Promise.resolve(
        url.pathname === "/v1/subscriptions/sub_bad"
          ? new Response("", { status })
          : Response.json({ data: [], has_more: false }),
      );
    };
    await assert.rejects(
      readStripe({
        key: "synthetic",
        hmacKey: key,
        identities: [target],
        asOf: Date.now(),
        http,
        wait: async () => {},
        onFault: () => {},
      }),
      new RegExp(
        status === 429
          ? "STRIPE_RATE_LIMIT_RETRIES_EXHAUSTED"
          : `STRIPE_READ_FAILED_HTTP_${status}`,
      ),
    );
  });
void test("candidate-scoped GETs, subscriptions use creation only, charges and faults carry prefixes", async () => {
  const target = await identity();
  const faults: unknown[] = [],
    calls: string[] = [];
  const http: typeof fetch = async (raw, init) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    assert.equal(url.origin, "https://api.stripe.com");
    assert.equal(init?.method, "GET");
    assert.equal(init.redirect, "error");
    calls.push(url.pathname);
    if (url.pathname === "/v1/customers/search") {
      assert.equal(
        url.searchParams.get("query"),
        "email:" + JSON.stringify("erase@example.invalid"),
      );
      return Response.json({ data: [], has_more: false });
    }
    if (url.pathname === "/v1/subscriptions")
      return Response.json({
        data: [
          {
            id: "sub_old",
            status: "active",
            created: 100,
            current_period_start: 900,
            canceled_at: 800,
          },
          { id: "sub_closed", status: "canceled", created: 200, ended_at: 1000 },
        ],
        has_more: false,
      });
    assert.equal(url.pathname, "/v1/charges");
    assert.ok(url.searchParams.has("created[gte]"));
    return Response.json({
      data: [
        {
          id: "ch_recent",
          customer: "cus_changed",
          created: 400,
          paid: true,
          refunded: false,
          invoice: { subscription: "sub_old", billing_reason: "subscription_cycle" },
        },
      ],
      has_more: false,
    });
  };
  const evidence = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    onFault: (fault) => faults.push(fault),
    http,
  });
  assert.deepEqual(evidence.get(target.id), {
    live: 1,
    latest: 200000,
    paidChargesAfterErasure: 1,
    paidChargeIdsAfterErasure: ["ch_recent"],
    returnedChargeIds: [],
    earlierCharges: [],
    paidSinceErasure: true,
    // The fixture's charge has no status.
    moneyInFlight: true,
    recentPaid: true,
    complete: true,
    coverageGaps: [],
  });
  assert.equal(calls.length, 4);
  assert.deepEqual(faults, [
    { prefix: target.hmac.slice(0, 16), kind: "live_subscription" },
    { prefix: target.hmac.slice(0, 16), kind: "charge_after_erasure" },
  ]);
  target.checkoutChargeIds = ["ch_recent"];
  const conflict = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    onFault: () => {},
    http,
  });
  assert.deepEqual(conflict.get(target.id)?.coverageGaps, ["CHECKOUT_ORIGIN_CONFLICT"]);
  assert.equal(conflict.get(target.id)?.paidChargesAfterErasure, 0);
});
void test("partial Rails coverage leaves missing Stripe evidence reachable", async () => {
  const target = await identity();
  assert.ok(target.rails);
  target.rails.coverage = "partial";
  const evidence = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: Date.now(),
    onFault: () => assert.fail(),
    http: () => Promise.resolve(Response.json({ data: [], has_more: false })),
  });
  assert.equal(evidence.get(target.id)?.complete, false);
});
void test("429 retry honors backoff, failures never become empty billing", async () => {
  let calls = 0;
  const waits: number[] = [];
  const http: typeof fetch = () =>
    Promise.resolve(
      ++calls === 1
        ? new Response("", { status: 429, headers: { "retry-after": "1" } })
        : Response.json({ data: [], has_more: false }),
    );
  const target = await identity();
  target.customerIds = [];
  const evidence = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: Date.now(),
    onFault: () => assert.fail(),
    http,
    wait: async (ms) => {
      waits.push(ms);
    },
  });
  assert.equal(evidence.get(target.id)?.live, 0);
  assert.deepEqual(waits, [1000]);
  await assert.rejects(
    readStripe({
      key: "synthetic",
      hmacKey: key,
      identities: [target],
      asOf: Date.now(),
      onFault: () => assert.fail(),
      http: () => Promise.resolve(new Response("private detail", { status: 403 })),
    }),
    /STRIPE_READ_FAILED/,
  );
});
void test("customer/subscription/charge pagination and exhausted 429 retries are bounded", async () => {
  const target = await identity();
  target.customerIds = [];
  let calls = 0;
  const http: typeof fetch = async (request) => {
    calls++;
    const url = new URL(request instanceof Request ? request.url : request),
      cursor = url.searchParams.get("starting_after") ?? url.searchParams.get("page");
    if (url.pathname === "/v1/customers/search")
      return Response.json({
        data: cursor ? [] : [{ id: "cus_pages", email: "erase@example.invalid" }],
        has_more: !cursor,
        next_page: cursor ? null : "customer-next",
      });
    if (url.pathname === "/v1/subscriptions")
      return Response.json({
        data: [
          { id: cursor ? "sub_b" : "sub_a", created: 100, status: cursor ? "canceled" : "active" },
        ],
        has_more: !cursor,
      });
    assert.equal(url.pathname, "/v1/charges");
    return Response.json({
      data: [
        { id: cursor ? "ch_b" : "ch_a", created: 250, paid: Boolean(cursor), refunded: false },
      ],
      has_more: !cursor,
    });
  };
  const state = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    onFault: () => {},
    http,
  });
  assert.equal(calls, 8);
  assert.equal(state.get(target.id)?.live, 1);
  assert.equal(state.get(target.id)?.latest, 100000);
  let attempts = 0;
  await assert.rejects(
    readStripe({
      key: "synthetic",
      hmacKey: key,
      identities: [target],
      asOf: 500000,
      onFault: () => {},
      http: () => {
        attempts++;
        return Promise.resolve(new Response("", { status: 429 }));
      },
      wait: async () => {},
    }),
    /STRIPE_RATE_LIMIT_RETRIES_EXHAUSTED/,
  );
  assert.equal(attempts, 5); // exhausted global guest rate limit stops the run before Search/list fallback
});
void test("shared paid-charge observations stay per user but the public aggregate counts unique charges", async () => {
  const target = await identity(),
    other = { ...target, id: "other" };
  const http: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === "/v1/charges" && url.searchParams.has("customer"))
      assert.ok(target.customerIds.includes(url.searchParams.get("customer") ?? ""));
    return Promise.resolve(
      Response.json(
        url.pathname === "/v1/charges"
          ? {
              data: [
                {
                  id: "ch_shared",
                  customer: "cus_changed",
                  created: 400,
                  paid: true,
                  refunded: false,
                  invoice: { subscription: "sub_shared", billing_reason: "subscription_cycle" },
                },
              ],
              has_more: false,
            }
          : url.pathname === "/v1/subscriptions"
            ? { data: [{ id: "sub_shared", created: 100, status: "canceled" }], has_more: false }
            : { data: [], has_more: false },
      ),
    );
  };
  const evidence = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target, other],
    asOf: 500000,
    http,
    onFault: () => {},
  });
  assert.equal(evidence.size, 2);
  const candidates: Candidate[] = [target, other].map((subject) => ({
    id: subject.id,
    hmac: subject.hmac,
    group: "held: unresolved coverage",
    activity: { any: false, noneSinceImport: null },
    liveSubscriptions: 0,
    paidChargesAfterErasure: evidence.get(subject.id)?.paidChargesAfterErasure ?? 0,
    paidChargeIdsAfterErasure: evidence.get(subject.id)?.paidChargeIdsAfterErasure ?? [],
    authorityCommitment: "fixture",
    blockers: ["SHARED_TOMBSTONE_HMAC"],
    changes: [],
  }));
  assert.ok(candidates.every((candidate) => candidate.paidChargesAfterErasure === 1));
  const receipt = publicReceipt({
    plan: { candidates, blockers: [] },
    key,
    source: "fixture",
    schema: "fixture",
    asOf: 500000,
  });
  assert.equal(receipt.paidChargesAfterErasure, 1);
  assert.equal(JSON.stringify(receipt).includes("ch_shared"), false);
});
void test("customer-less paid charges are matched by normalized billing email; unreadable guest coverage is explicit", async () => {
  const target = await identity();
  target.customerIds = [];
  const faults: unknown[] = [];
  let guestCalls = 0;
  const http: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === "/v1/charges") {
      assert.equal(url.searchParams.has("customer"), false);
      guestCalls++;
      return Promise.resolve(
        Response.json({
          data: [
            {
              id: "ch_guest",
              customer: null,
              billing_details: { email: " ERASE@EXAMPLE.INVALID " },
              created: 400,
              paid: true,
              refunded: false,
              invoice: null,
            },
            { id: "ch_unpaid", customer: null, created: 400, paid: false, refunded: false },
          ],
          has_more: false,
        }),
      );
    }
    return Promise.resolve(Response.json({ data: [], has_more: false }));
  };
  const result = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    http,
    onFault: (fault) => faults.push(fault),
  });
  assert.equal(guestCalls, 1);
  assert.deepEqual(result.get(target.id)?.coverageGaps, ["CHARGE_ORIGIN_UNRESOLVED"]);
  assert.equal(result.get(target.id)?.recentPaid, true);
  assert.equal(result.get(target.id)?.paidChargesAfterErasure, 0);
  assert.equal(faults.length, 1);
  assert.equal(JSON.stringify(faults).includes("charge_origin_unresolved"), true);
  const forbidden: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    return url.pathname === "/v1/charges"
      ? Promise.resolve(new Response("", { status: 400 }))
      : http(raw);
  };
  const unchecked = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    http: forbidden,
    onFault: () => {},
  });
  assert.deepEqual(unchecked.get(target.id)?.coverageGaps, ["GUEST_CHARGES_UNCHECKED"]);
});
void test("one guest history scan is reused; per-user refreshes use inclusive cursor deltas and global unattributed counts", async () => {
  const target = await identity();
  target.customerIds = [];
  const other = {
    ...target,
    id: "other",
    emails: ["other@example.invalid"],
    hmac: await suppressionHmac("other@example.invalid", key),
  };
  const ledger = createGuestLedger(),
    windows: number[] = [];
  const now = Math.floor(Date.now() / 1000);
  const http: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === "/v1/charges" && !url.searchParams.has("customer")) {
      windows.push(Number(url.searchParams.get("created[gte]")));
      return Promise.resolve(
        Response.json({
          data:
            windows.length === 1
              ? [
                  {
                    id: "ch_unattributed",
                    customer: null,
                    created: now - 100,
                    paid: true,
                    refunded: false,
                  },
                ]
              : [
                  {
                    id: "ch_late",
                    customer: null,
                    billing_details: { email: "OTHER@EXAMPLE.INVALID" },
                    created: now,
                    paid: true,
                    refunded: false,
                  },
                ],
          has_more: false,
        }),
      );
    }
    return Promise.resolve(Response.json({ data: [], has_more: false }));
  };
  const input = {
    key: "synthetic",
    hmacKey: key,
    identities: [target, other],
    asOf: Date.now(),
    http,
    onFault: () => {},
    guestLedger: ledger,
  };
  const initial = await readStripe(input);
  assert.deepEqual(initial.get(target.id)?.coverageGaps, []);
  assert.equal(ledger.unattributedPaidCharges, 1);
  assert.equal(ledger.state.kind, "ready");
  const cursor = ledger.state.kind === "ready" ? ledger.state.cursorSeconds : 0;
  await readStripe({ ...input, identities: [target] });
  const fresh = await readStripe({ ...input, identities: [other] });
  assert.equal(ledger.fullScans, 1);
  assert.equal(ledger.deltaScans, 2);
  assert.equal(windows[1], cursor);
  assert.ok((windows[2] ?? 0) >= cursor);
  assert.equal(ledger.unattributedPaidCharges, 1);
  assert.deepEqual(fresh.get(other.id)?.coverageGaps, ["CHARGE_ORIGIN_UNRESOLVED"]);
  assert.equal(ledger.matches.get(other.id)?.length, 1);
});
void test("case-insensitive customer search finds mixed-case live billing, rejects false positives and gaps failed search", async () => {
  const target = await identity();
  target.customerIds = [];
  const seen: string[] = [];
  const http: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    seen.push(url.pathname);
    if (url.pathname === "/v1/customers/search") {
      assert.equal(url.searchParams.get("query"), "email:" + JSON.stringify(target.emails[0]));
      return Promise.resolve(
        Response.json({
          data: [
            { id: "cus_case", email: "ERASE@Example.INVALID" },
            { id: "cus_other", email: "noterase@example.invalid" },
          ],
          has_more: false,
        }),
      );
    }
    if (url.pathname === "/v1/subscriptions") {
      assert.equal(url.searchParams.get("customer"), "cus_case");
      return Promise.resolve(
        Response.json({
          data: [{ id: "sub_case", created: 100, status: "active" }],
          has_more: false,
        }),
      );
    }
    return Promise.resolve(Response.json({ data: [], has_more: false }));
  };
  const state = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: Date.now(),
    http,
    onFault: () => {},
  });
  assert.equal(state.get(target.id)?.live, 1);
  assert.deepEqual(state.get(target.id)?.coverageGaps, []);
  assert.equal(seen.includes("/v1/customers"), false);
  const unsupported: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === "/v1/customers/search")
      assert.equal(url.searchParams.get("query"), "email:" + JSON.stringify(target.emails[0]));
    return Promise.resolve(
      url.pathname === "/v1/customers/search"
        ? new Response("", { status: 400 })
        : Response.json({ data: [], has_more: false }),
    );
  };
  const fallback = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: Date.now(),
    http: unsupported,
    onFault: () => {},
  });
  assert.deepEqual(fallback.get(target.id)?.coverageGaps, ["STRIPE_EMAIL_SEARCH_UNCHECKED"]);
});
void test("receipt SHA is standard and encrypted targets authenticate", () => {
  assert.equal(sha("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const payload = { targets: [{ id: "synthetic-id", hmac: "synthetic-hmac" }] };
  const bytes = sealPlan(payload, key);
  assert.deepEqual(openPlan(bytes, key), payload);
  assert.equal(bytes.includes("synthetic-id"), false);
  assert.throws(() => openPlan(bytes, "wrong-key"));
  assert.throws(() => openPlan(bytes, key, "rails-evidence"));
  const rails = sealPlan(payload, key, "rails-evidence");
  assert.throws(() => openPlan(rails, key));
  assert.deepEqual(openPlan(rails, key, "rails-evidence"), payload);
  assert.equal(sha({ b: 2, a: 1 }), sha({ a: 1, b: 2 }));
});
void test("guest JSON shape mismatch is a run-level error, never an unchecked coverage gap", async () => {
  await assert.rejects(
    readStripe({
      key: "synthetic",
      hmacKey: key,
      identities: [await identity()],
      asOf: Date.now(),
      onFault: () => {},
      http: async () =>
        Response.json({ data: [{ id: "bad", invoice: { unexpected: true } }], has_more: false }),
    }),
    /STRIPE_GUEST_SHAPE_INVALID/,
  );
});
void test("a ready ledger still repeats email customer Search and finds newly created billing", async () => {
  const target = await identity();
  target.customerIds = [];
  const ledger = createGuestLedger();
  let searches = 0;
  const http: typeof fetch = async (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === "/v1/customers/search") {
      searches++;
      return Response.json({
        data: searches > 1 ? [{ id: "cus_new", email: target.emails[0] }] : [],
        has_more: false,
      });
    }
    return Response.json(
      url.pathname === "/v1/subscriptions" && url.searchParams.get("customer") === "cus_new"
        ? { data: [{ id: "sub_new", created: 100, status: "active" }], has_more: false }
        : { data: [], has_more: false },
    );
  };
  const input = {
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: Date.now(),
    onFault: () => {},
    http,
    guestLedger: ledger,
  };
  assert.equal((await readStripe(input)).get(target.id)?.live, 0);
  assert.equal((await readStripe(input)).get(target.id)?.live, 1);
  assert.equal(searches, 2);
});

async function billingCandidate(
  target: BillingIdentity,
  stripe: StripeEvidence,
  extra: Snapshot = {},
  reviewedBlockerExceptions: readonly ReviewedBlockerException[] = [],
  asOf = 500000,
) {
  assert.ok(target.rails);
  const snapshot: Snapshot = {
    egghead_User: [
      { id: target.id, email: target.emails[0] ?? "", createdAt: "1970-01-01T00:00:00Z" },
    ],
    egghead_ErasureSuppression: [{ hmac: target.hmac, liftedAt: null }],
    ...extra,
  };
  const plan = await buildPlan({
    snapshot,
    columns: Object.entries(snapshot).flatMap(([table, records]) =>
      Object.keys(records[0] ?? {}).map((column) => ({
        table,
        column,
        dataType: "varchar",
        primary:
          column === "id" ||
          column === "hmac" ||
          (table === "egghead_Account" && ["provider", "providerAccountId"].includes(column)),
      })),
    ),
    key,
    asOf,
    stripe,
    rails: new Map([[target.hmac, target.rails]]),
    reviewedBlockerExceptions,
  });
  const candidate = plan.candidates[0];
  assert.ok(candidate);
  return candidate;
}
void test("round10 independent paid and historical charge evidence outranks a proved new checkout", async () => {
  const target = await identity();
  const purchase = {
    id: "checkout",
    userId: target.id,
    status: "Valid",
    createdAt: "1970-01-01T00:06:40Z",
    totalAmount: 10,
    merchantSessionId: "session",
  };
  const extra = {
    egghead_Purchase: [purchase],
    egghead_MerchantSession: [{ id: "session", identifier: "cs_return" }],
  };
  const state = { live: 0, latest: 0, complete: true };
  await sequence(
    [
      [state, "returned"],
      [{ ...state, live: 1 }, "paid"],
      [{ ...state, paidChargesAfterErasure: 1 }, "charged after erasure"],
      [{ ...state, recentPaid: true }, "paid"],
    ] as const,
    async ([billing, expected]) => {
      assert.equal(
        (await billingCandidate(target, new Map([[target.id, billing]]), extra)).group,
        expected,
      );
    },
  );
  assert.equal(
    (
      await billingCandidate(target, new Map([[target.id, state]]), {
        ...extra,
        egghead_Purchase: [
          ...extra.egghead_Purchase,
          {
            ...purchase,
            id: "independent",
            createdAt: "1970-01-01T00:03:20Z",
            merchantSessionId: null,
          },
        ],
      })
    ).group,
    "paid",
  );
  assert.ok(target.rails);
  target.rails.purchases = [
    { createdAt: "1970-01-01T00:06:40Z", selfInitiated: true, unrefunded: true },
  ];
  assert.equal((await billingCandidate(target, new Map([[target.id, state]]))).group, "returned");
  target.rails.purchases.push({
    createdAt: "1970-01-01T00:03:20Z",
    selfInitiated: false,
    unrefunded: true,
  });
  assert.equal((await billingCandidate(target, new Map([[target.id, state]]))).group, "paid");
});
for (const created of [100, 350])
  for (const billingReason of ["subscription_create", "subscription_cycle"])
    for (const status of ["canceled", "active"])
      void test(`round10 subscription created=${created} reason=${billingReason} status=${status} has honest group and faults`, async () => {
        const target = await identity();
        const faults: string[] = [];
        const http: typeof fetch = (raw) => {
          const url = new URL(raw instanceof Request ? raw.url : raw);
          return Promise.resolve(
            Response.json(
              url.pathname === "/v1/subscriptions"
                ? { data: [{ id: "sub_case", created, status }], has_more: false }
                : url.pathname === "/v1/charges" && url.searchParams.has("customer")
                  ? {
                      data: [
                        {
                          id: "ch_case",
                          customer: "cus_changed",
                          created: 400,
                          paid: true,
                          status: "succeeded",
                          captured: true,
                          refunded: false,
                          invoice: { subscription: "sub_case", billing_reason: billingReason },
                        },
                      ],
                      has_more: false,
                    }
                  : { data: [], has_more: false },
            ),
          );
        };
        const evidence = await readStripe({
          key: "synthetic",
          hmacKey: key,
          identities: [target],
          asOf: 500000,
          http,
          onFault: (fault) => faults.push(fault.kind),
        });
        const newSubscription = created > 300;
        const historicalCycle = !newSubscription && billingReason === "subscription_cycle";
        assert.equal(evidence.get(target.id)?.recentPaid, !newSubscription);
        assert.equal(evidence.get(target.id)?.paidChargesAfterErasure, historicalCycle ? 1 : 0);
        assert.equal(
          faults.includes("charge_origin_unresolved"),
          !newSubscription && !historicalCycle,
        );
        assert.equal(faults.includes("charge_after_erasure"), historicalCycle);
        if (newSubscription && status === "canceled") assert.deepEqual(faults, []);
        const extra: Snapshot = newSubscription
          ? {
              egghead_Purchase: [
                {
                  id: "own-subscription",
                  userId: target.id,
                  status: "Valid",
                  totalAmount: 10,
                  createdAt: "1970-01-01T00:06:40Z",
                  merchantChargeId: "charge-row",
                },
              ],
              egghead_MerchantCharge: [
                {
                  id: "charge-row",
                  userId: target.id,
                  identifier: "ch_case",
                  merchantSubscriptionId: "subscription-row",
                },
              ],
            }
          : {};
        const candidate = await billingCandidate(target, evidence, extra);
        assert.equal(
          candidate.group,
          historicalCycle
            ? "charged after erasure"
            : status === "active" || !newSubscription
              ? "paid"
              : "returned",
        );
        if (newSubscription)
          assert.equal(candidate.blockers.includes("PURCHASE_ORIGIN_UNRESOLVED"), false);
      });

function guestRetryCharge(id: string) {
  return {
    id,
    customer: null,
    created: 400,
    paid: true,
    refunded: false,
    billing_details: { email: "erase@example.invalid" },
    invoice: null,
  };
}

// A small Stripe that filters and pages as the real one does, newest first.
function chargesApi(charges: { id: string; created: number }[]) {
  const asked: { from: number; until: number | null }[] = [];
  let open = 0;
  const seen = { most: 0, pages: 0 };
  const http = async (raw: Parameters<typeof fetch>[0]) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname !== "/v1/charges" || url.searchParams.has("customer"))
      return Response.json({ data: [], has_more: false });
    open++;
    seen.pages++;
    seen.most = Math.max(seen.most, open);
    await new Promise((resolve) => setImmediate(resolve));
    open--;
    const from = Number(url.searchParams.get("created[gte]"));
    const lt = url.searchParams.get("created[lt]");
    const until = lt === null ? null : Number(lt);
    const cursor = url.searchParams.get("starting_after");
    if (!cursor) asked.push({ from, until });
    const fitting = charges
      .filter(({ created }) => created >= from && (until === null || created < until))
      .toSorted((a, b) => b.created - a.created || a.id.localeCompare(b.id));
    const start = cursor ? fitting.findIndex(({ id }) => id === cursor) + 1 : 0;
    return Response.json({
      data: fitting.slice(start, start + 100),
      has_more: fitting.length > start + 100,
    });
  };
  return { http, asked, seen };
}
const YEAR = 365 * 86400;
/** Without a customer at Stripe. Somebody deleted more than a year ago makes the read longer. */
async function deletedLately(): Promise<BillingIdentity> {
  const target = await identity();
  target.customerIds = [];
  if (target.rails) target.rails.erasureAt = new Date(Date.now() - 30 * 86400_000).toISOString();
  return target;
}
const guestAt = (id: string, created: number, email: string | null = "erase@example.invalid") => ({
  ...guestRetryCharge(id),
  created,
  billing_details: { email },
});

void test("guest charges read in three stretches of time are the ones a single read finds", async (t) => {
  const now = Date.parse("2026-12-31T20:00:00.500Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const target = await deletedLately();
  const last = Math.floor(now / 1000);
  const since = Math.floor(now / 1000 - YEAR);
  const read = async (
    charges: Parameters<typeof chargesApi>[0],
    guestWindows: number | undefined,
  ) => {
    const api = chargesApi(charges);
    const ledger = createGuestLedger();
    await readStripe({
      key: "synthetic",
      hmacKey: key,
      identities: [target],
      asOf: now,
      guestLedger: ledger,
      onFault: () => {},
      http: api.http,
      ...(guestWindows === undefined ? {} : { guestWindows }),
    });
    assert.equal(ledger.state.kind, "ready");
    return { api, ledger, found: (ledger.matches.get(target.id) ?? []).map(({ id }) => id) };
  };

  const { api: empty } = await read([], 3);
  const stretches = empty.asked.toSorted((a, b) => a.from - b.from);
  assert.equal(stretches.length, 3);
  assert.equal(stretches[0]?.from, since);
  assert.equal(stretches[1]?.from, stretches[0]?.until);
  assert.equal(stretches[2]?.from, stretches[1]?.until);
  assert.equal(stretches[2]?.until, null, "what is paid while we read has to be found too");

  // On each border, a second to either side, and enough in between for several pages.
  const edges = [...stretches.map(({ from }) => from), last].flatMap((at) => [at - 1, at, at + 1]);
  const charges = [
    ...edges.map((at, n) => guestAt(`ch_edge_${n}`, at)),
    ...edges.map((at, n) => guestAt(`ch_nameless_${n}`, at, null)),
    ...Array.from({ length: 900 }, (_, n) =>
      guestAt(
        `ch_${String(n).padStart(4, "0")}`,
        since + Math.floor((n * YEAR) / 900),
        n % 3 ? "somebody@example.invalid" : "erase@example.invalid",
      ),
    ),
  ];
  const single = await read(charges, undefined);
  const three = await read(charges, 3);
  assert.equal(single.api.asked.length, 1);
  assert.equal(single.api.seen.most, 1);
  assert.equal(three.api.seen.most, 3);
  assert.equal(single.found.length, 300 + edges.length - 1, "one edge is before the year");
  assert.equal(new Set(three.found).size, three.found.length, "nobody's charge counts twice");
  assert.deepEqual(three.found.toSorted(), single.found.toSorted());
  assert.deepEqual([...three.ledger.seen].toSorted(), [...single.ledger.seen].toSorted());
  assert.equal(three.ledger.unattributedPaidCharges, single.ledger.unattributedPaidCharges);
  assert.equal(three.ledger.unattributedPaidCharges, edges.length - 1);
  assert.deepEqual(three.ledger.state, single.ledger.state);

  // The later reads stay one request each, from the time the first one began.
  t.mock.timers.setTime(now + 600_000);
  const later = chargesApi([guestAt("ch_later", last)]);
  await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: now,
    guestLedger: three.ledger,
    guestWindows: 3,
    onFault: () => {},
    http: later.http,
  });
  assert.deepEqual(later.asked, [{ from: last, until: null }]);
  assert.ok(three.ledger.matches.get(target.id)?.some(({ id }) => id === "ch_later"));
});

for (const failure of ["503", "pagination", "429", "429 once"] as const)
  void test(`one stretch of guest charges with ${failure} never leaves a part missing`, async () => {
    const now = Date.now();
    const target = await deletedLately();
    const charges = Array.from({ length: 900 }, (_, n) =>
      guestAt(`ch_${String(n).padStart(4, "0")}`, Math.floor(now / 1000 - YEAR + 1 + n * 35000)),
    );
    const api = chargesApi(charges);
    const waits: number[] = [];
    let refused = 0;
    const ledger = createGuestLedger();
    const run = readStripe({
      key: "synthetic",
      hmacKey: key,
      identities: [target],
      asOf: now,
      guestLedger: ledger,
      guestWindows: 3,
      onFault: () => {},
      wait: async (ms) => {
        waits.push(ms);
      },
      http: async (raw) => {
        const url = new URL(raw instanceof Request ? raw.url : raw);
        const middle =
          url.pathname === "/v1/charges" &&
          url.searchParams.has("created[lt]") &&
          Number(url.searchParams.get("created[gte]")) > now / 1000 - YEAR + 5;
        if (middle && url.searchParams.has("starting_after")) {
          if (failure === "503") return new Response("", { status: 503 });
          if (failure === "pagination") return Response.json({ data: [], has_more: true });
          if (failure === "429" || refused++ === 0) return new Response("", { status: 429 });
        }
        return api.http(raw);
      },
    });
    if (failure === "429") {
      await assert.rejects(run, /STRIPE_RATE_LIMIT_RETRIES_EXHAUSTED/);
      return;
    }
    const evidence = await run;
    if (failure === "429 once") {
      assert.deepEqual(waits, [250]);
      assert.equal(ledger.state.kind, "ready");
      assert.equal(ledger.matches.get(target.id)?.length, 900);
      return;
    }
    assert.equal(ledger.state.kind, "unavailable");
    assert.ok(evidence.get(target.id)?.coverageGaps?.includes("GUEST_CHARGES_UNCHECKED"));
    const { guestFailure } = guestLedgerDiagnostics(ledger);
    assert.equal(guestFailure?.code, failure === "503" ? "http" : "pagination_invalid");
    assert.ok((guestFailure?.failingPageMs ?? -1) >= 0);
    assert.equal(guestLedgerDiagnostics(ledger).unattributedPaidGuestCharges, null);
  });

void test("a number of stretches that would leave some charges unread is refused", async () => {
  const target = await deletedLately();
  await sequence([0, -1, 2.5, Number.NaN], async (guestWindows) => {
    const ledger = createGuestLedger();
    await assert.rejects(
      readStripe({
        key: "synthetic",
        hmacKey: key,
        identities: [target],
        asOf: Date.now(),
        guestLedger: ledger,
        guestWindows,
        onFault: () => {},
        http: chargesApi([]).http,
      }),
      /INVALID_GUEST_WINDOWS/,
    );
    assert.equal(ledger.state.kind, "initial");
  });
});

/** The last stretch fails at once. The first one's answer comes a little later. */
async function twoFailures(second: () => Response, first = 400) {
  const now = Date.now();
  const target = await deletedLately();
  const ledger = createGuestLedger();
  const evidence = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: now,
    guestLedger: ledger,
    guestWindows: 3,
    onFault: () => {},
    wait: async () => {},
    http: async (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      if (url.pathname !== "/v1/charges" || url.searchParams.has("customer"))
        return Response.json({ data: [], has_more: false });
      if (!url.searchParams.has("created[lt]")) return new Response("", { status: first });
      if (Number(url.searchParams.get("created[gte]")) > now / 1000 - YEAR + 5)
        return Response.json({ data: [], has_more: false });
      await new Promise((resolve) => setTimeout(resolve, 400));
      return second();
    },
  });
  return { ledger, gaps: evidence.get(target.id)?.coverageGaps };
}
void test("a failure that has to stop the run isn't hidden by a milder one before it", async () => {
  await assert.rejects(
    twoFailures(() => new Response("", { status: 429 })),
    /STRIPE_RATE_LIMIT_RETRIES_EXHAUSTED/,
  );
  await assert.rejects(
    twoFailures(() => new Response("", { status: 401 })),
    /STRIPE_READ_FAILED_HTTP_401/,
  );
  await assert.rejects(
    twoFailures(() => Response.json({ data: "none", has_more: false })),
    /STRIPE_GUEST_SHAPE_INVALID/,
  );
  // The same the other way round.
  await assert.rejects(
    twoFailures(() => new Response("", { status: 400 }), 401),
    /STRIPE_READ_FAILED_HTTP_401/,
  );
  const { ledger, gaps } = await twoFailures(() => Response.json({ data: [], has_more: false }));
  assert.deepEqual(gaps, ["GUEST_CHARGES_UNCHECKED"]);
  const { guestFailure } = guestLedgerDiagnostics(ledger);
  assert.equal(guestFailure?.code === "http" && guestFailure.status, 400);
  // Its own time, not the wait for the others.
  assert.ok((guestFailure?.failingPageMs ?? 0) < 300, String(guestFailure?.failingPageMs));
  assert.ok((guestFailure?.elapsedMs ?? 0) >= 300);
});

void test("the other stretches stop once one has failed", async () => {
  const now = Date.now();
  const target = await deletedLately();
  const charges = Array.from({ length: 6000 }, (_, n) =>
    guestAt(`ch_${String(n).padStart(4, "0")}`, Math.floor(now / 1000 - YEAR + 1 + n * 5250)),
  );
  const api = chargesApi(charges);
  const ledger = createGuestLedger();
  await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: now,
    guestLedger: ledger,
    guestWindows: 3,
    onFault: () => {},
    http: async (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      if (url.pathname === "/v1/charges" && !url.searchParams.has("created[lt]"))
        return new Response("", { status: 400 });
      return api.http(raw);
    },
  });
  assert.equal(ledger.state.kind, "unavailable");
  assert.ok(api.seen.pages <= 6, `${api.seen.pages} pages after the failure`);
});

void test("guest page transient retry keeps the later cursor and attributes each charge once", async () => {
  const target = await identity();
  target.customerIds = [];
  const ledger = createGuestLedger();
  const cursors: string[] = [];
  const waits: number[] = [];
  const result = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    guestLedger: ledger,
    onFault: () => {},
    wait: async (ms) => {
      waits.push(ms);
    },
    http: async (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      if (url.pathname !== "/v1/charges") return Response.json({ data: [], has_more: false });
      const cursor = url.searchParams.get("starting_after") ?? "";
      cursors.push(cursor);
      if (!cursor) return Response.json({ data: [guestRetryCharge("ch_first")], has_more: true });
      if (cursors.length === 2) throw new DOMException("private fixture detail", "TimeoutError");
      return Response.json({
        data: [guestRetryCharge("ch_first"), guestRetryCharge("ch_second")],
        has_more: false,
      });
    },
  });
  assert.equal(ledger.state.kind, "ready");
  assert.deepEqual(cursors, ["", "ch_first", "ch_first"]);
  assert.deepEqual(waits, [250]);
  assert.equal(ledger.matches.get(target.id)?.length, 2);
  assert.equal(ledger.seen.size, 2);
  assert.equal(result.get(target.id)?.coverageGaps?.includes("GUEST_CHARGES_UNCHECKED"), false);
});

const guestFailureCases = [
  {
    name: "timeout",
    fail: () => {
      throw new DOMException("private fixture detail", "TimeoutError");
    },
    expected: { code: "timeout" },
    attempts: 4,
  },
  {
    name: "abort",
    fail: () => {
      throw new DOMException("private fixture detail", "AbortError");
    },
    expected: { code: "timeout" },
    attempts: 4,
  },
  {
    name: "nested network reset",
    fail: () => {
      throw new TypeError("private fixture detail", {
        cause: Object.assign(new Error("private socket detail"), { code: "ECONNRESET" }),
      });
    },
    expected: { code: "network" },
    attempts: 4,
  },
  {
    name: "undici timeout",
    fail: () => {
      throw Object.assign(new Error("private fixture detail"), { code: "UND_ERR_HEADERS_TIMEOUT" });
    },
    expected: { code: "timeout" },
    attempts: 4,
  },
  {
    name: "503",
    fail: () => new Response("private response body", { status: 503 }),
    expected: { code: "http", status: 503 },
    attempts: 4,
  },
  {
    name: "599",
    fail: () => new Response("private response body", { status: 599 }),
    expected: { code: "http", status: 599 },
    attempts: 4,
  },
  {
    name: "400",
    fail: () => new Response("private response body", { status: 400 }),
    expected: { code: "http", status: 400 },
    attempts: 1,
  },
  {
    name: "pagination invalid",
    fail: () => Response.json({ data: [], has_more: true }),
    expected: { code: "pagination_invalid" },
    attempts: 1,
  },
  {
    name: "unknown TypeError",
    fail: () => {
      throw new TypeError("private fixture detail");
    },
    expected: { code: "other" },
    attempts: 1,
  },
  {
    name: "untrusted transport code",
    fail: () => {
      throw Object.assign(new Error("private fixture detail"), { code: "PRIVATE_CUSTOMER_VALUE" });
    },
    expected: { code: "other" },
    attempts: 1,
  },
];
for (const scenario of guestFailureCases)
  void test(`guest page failure ${scenario.name} is bounded, private and fail-closed`, async () => {
    const target = await identity();
    target.customerIds = [];
    const ledger = createGuestLedger();
    const waits: number[] = [],
      cursors: string[] = [];
    const input = {
      key: "synthetic",
      hmacKey: key,
      identities: [target],
      asOf: 500000,
      guestLedger: ledger,
      onFault: () => {},
      wait: async (ms: number) => {
        waits.push(ms);
      },
      http: async (raw: Parameters<typeof fetch>[0]) => {
        const url = new URL(raw instanceof Request ? raw.url : raw);
        if (url.pathname !== "/v1/charges") return Response.json({ data: [], has_more: false });
        cursors.push(url.searchParams.get("starting_after") ?? "");
        return scenario.fail();
      },
    };
    const evidence = await readStripe(input);
    assert.equal(ledger.state.kind, "unavailable");
    assert.equal(cursors.length, scenario.attempts);
    assert.ok(cursors.every((cursor) => cursor === ""));
    assert.deepEqual(waits, scenario.attempts === 4 ? [250, 500, 1000] : []);
    const diagnostics = guestLedgerDiagnostics(ledger);
    assert.equal(diagnostics.unattributedPaidGuestCharges, null);
    assert.equal(diagnostics.guestCursorSeconds, null);
    assert.equal(diagnostics.guestFullScans, 1);
    assert.equal(diagnostics.guestDeltaScans, 0);
    const failure = diagnostics.guestFailure;
    assert.ok(failure);
    const { pagesRead, elapsedMs, failingPageMs, ...cause } = failure;
    assert.deepEqual(cause, scenario.expected);
    assert.equal(pagesRead, 0);
    assert.ok(elapsedMs >= failingPageMs && failingPageMs >= 0);
    assert.ok(diagnostics.guestMaxPageMs >= failingPageMs);
    assert.ok(diagnostics.guestFullScanMs >= elapsedMs);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private|CUSTOMER|socket|response body/);
    assert.ok(evidence.get(target.id)?.coverageGaps?.includes("GUEST_CHARGES_UNCHECKED"));
    await readStripe(input);
    assert.equal(cursors.length, scenario.attempts, "unavailable never starts another guest scan");
    assert.deepEqual(guestLedgerDiagnostics(ledger).guestFailure, failure);
  });

for (const status of [503, 599])
  void test(`guest page ${status} mid-scan retries the same cursor without duplicate attribution`, async () => {
    const target = await identity();
    target.customerIds = [];
    const ledger = createGuestLedger();
    const cursors: string[] = [],
      windows: string[] = [],
      waits: number[] = [];
    await readStripe({
      key: "synthetic",
      hmacKey: key,
      identities: [target],
      asOf: 500000,
      guestLedger: ledger,
      onFault: () => {},
      wait: async (ms) => {
        waits.push(ms);
      },
      http: async (raw) => {
        const url = new URL(raw instanceof Request ? raw.url : raw);
        if (url.pathname !== "/v1/charges") return Response.json({ data: [], has_more: false });
        const cursor = url.searchParams.get("starting_after") ?? "";
        cursors.push(cursor);
        windows.push(url.searchParams.get("created[gte]") ?? "");
        if (!cursor) return Response.json({ data: [guestRetryCharge("ch_first")], has_more: true });
        if (cursors.length === 2) return new Response("", { status });
        return Response.json({
          data: [guestRetryCharge("ch_first"), guestRetryCharge("ch_second")],
          has_more: false,
        });
      },
    });
    assert.equal(ledger.state.kind, "ready");
    assert.deepEqual(cursors, ["", "ch_first", "ch_first"]);
    assert.equal(new Set(windows).size, 1);
    assert.deepEqual(waits, [250]);
    assert.equal(ledger.matches.get(target.id)?.length, 2);
    assert.equal(ledger.seen.size, 2);
  });

void test("guest page exhaustion after a consumed page keeps partial counts private and every identity blocked", async () => {
  const target = await identity();
  target.customerIds = [];
  const other = { ...target, id: "other" };
  const ledger = createGuestLedger();
  const cursors: string[] = [];
  const evidence = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target, other],
    asOf: 500000,
    guestLedger: ledger,
    onFault: () => {},
    wait: async () => {},
    http: async (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      if (url.pathname !== "/v1/charges") return Response.json({ data: [], has_more: false });
      const cursor = url.searchParams.get("starting_after") ?? "";
      cursors.push(cursor);
      if (!cursor)
        return Response.json({
          data: [
            { id: "ch_unattributed", customer: null, created: 400, paid: true, refunded: false },
          ],
          has_more: true,
        });
      return new Response("", { status: 503 });
    },
  });
  assert.deepEqual(cursors, [
    "",
    "ch_unattributed",
    "ch_unattributed",
    "ch_unattributed",
    "ch_unattributed",
  ]);
  assert.equal(ledger.unattributedPaidCharges, 1);
  const diagnostics = guestLedgerDiagnostics(ledger);
  assert.equal(diagnostics.unattributedPaidGuestCharges, null);
  assert.equal(diagnostics.guestFailure?.pagesRead, 1);
  assert.equal(diagnostics.guestFailure?.code, "http");
  for (const subject of [target, other])
    assert.ok(evidence.get(subject.id)?.coverageGaps?.includes("GUEST_CHARGES_UNCHECKED"));
});

void test("guest delta failure preserves its cause and never certifies a prior unattributed count", async () => {
  const target = await identity();
  target.customerIds = [];
  const ledger = createGuestLedger();
  assert.equal(guestLedgerDiagnostics(ledger).unattributedPaidGuestCharges, null);
  let calls = 0;
  const windows: number[] = [];
  const input = {
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    guestLedger: ledger,
    onFault: () => {},
    wait: async () => {},
    http: async (raw: Parameters<typeof fetch>[0]) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      if (url.pathname !== "/v1/charges") return Response.json({ data: [], has_more: false });
      calls++;
      windows.push(Number(url.searchParams.get("created[gte]")));
      if (calls > 1)
        throw Object.assign(new Error("private fixture detail"), { code: "ECONNRESET" });
      return Response.json({
        data: [{ id: "ch_unknown", customer: null, created: 400, paid: true, refunded: false }],
        has_more: false,
      });
    },
  };
  await readStripe(input);
  const ready = guestLedgerDiagnostics(ledger);
  assert.equal(ready.unattributedPaidGuestCharges, 1);
  await readStripe(input);
  const failed = guestLedgerDiagnostics(ledger);
  assert.equal(failed.guestFullScans, 1);
  assert.equal(failed.guestDeltaScans, 1);
  assert.equal(failed.guestFailure?.code, "network");
  assert.equal(failed.unattributedPaidGuestCharges, null);
  assert.deepEqual(windows.slice(1), Array(4).fill(ready.guestCursorSeconds));
});

void test("reviewed exceptions parse only direct requests for the single allowed code", () => {
  const entry = {
    subject: "a".repeat(16),
    code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
    reason: "direct_request",
    requestedAt: "2026-12-11T00:00:00.001Z",
    reviewer: "fixture-reviewer",
  };
  const file = { version: 1, approval: "fixture-approval", subjects: [], entries: [entry] };
  assert.deepEqual(creationExceptionsSchema.parse(file).entries, [entry]);
  assert.deepEqual(
    creationExceptionsSchema.parse({ version: 1, approval: "legacy", subjects: [] }).entries,
    [],
  );
  for (const change of [
    { code: "SOURCE_DATE_MISSING" },
    { reason: "imported" },
    { reviewer: "   " },
    { requestedAt: "2026-02-30" },
    { requestedAt: "2026-12-11T12:00:00" },
    { requestedAt: "2026-12-11T00:00:00.0011Z" },
    { subject: "short" },
    { arbitrary: true },
  ]) {
    assert.equal(
      creationExceptionsSchema.safeParse({ ...file, entries: [{ ...entry, ...change }] }).success,
      false,
    );
  }
  assert.equal(
    creationExceptionsSchema.safeParse({ ...file, entries: [entry, entry] }).success,
    false,
  );
});

void test("reviewed request rejects submillisecond future precision before Date.parse truncates it", () => {
  const value = "2026-12-11T00:00:00.0011Z";
  const asOf = Date.parse("2026-12-11T00:00:00.001Z");
  assert.equal(Date.parse(value), asOf);
  assert.equal(
    reviewedBlockerExceptionSchema.safeParse({
      subject: "a".repeat(16),
      code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
      reason: "direct_request",
      requestedAt: value,
      reviewer: "fixture-reviewer",
    }).success,
    false,
  );
});

void test("reviewed request comparison preserves milliseconds and conservative midnight UTC", () => {
  const subject = "a".repeat(16);
  const base = {
    subject,
    code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
    reason: "direct_request",
    reviewer: "fixture-reviewer",
  };
  const erasedAt = Date.parse("2026-12-10T23:59:59.999Z");
  const check = (
    requestedAt: string,
    erasures: ReadonlyMap<string, number | null> = new Map([[subject, erasedAt]]),
  ) =>
    reviewedExceptionFailure({
      entries: [reviewedBlockerExceptionSchema.parse({ ...base, requestedAt })],
      erasures,
      asOf: Date.parse("2026-12-12T00:00:00Z"),
    });
  assert.equal(check("2026-12-10T23:59:59.998Z"), "EXCEPTION_REQUEST_BEFORE_ERASURE");
  assert.equal(check("2026-12-10T23:59:59.999Z"), "EXCEPTION_REQUEST_BEFORE_ERASURE");
  assert.equal(check("2026-12-11T00:00:00.000Z"), null);
  assert.equal(check("2026-12-10"), "EXCEPTION_REQUEST_BEFORE_ERASURE");
  assert.equal(check("2026-12-11"), null);
  assert.equal(check("2026-12-13"), "EXCEPTION_REQUEST_DATE_INVALID");
  assert.equal(check("2026-12-11", new Map()), "EXCEPTION_SUBJECT_NOT_DISCOVERED");
  assert.equal(check("2026-12-11", new Map([[subject, null]])), "EXCEPTION_ERASURE_TIME_REQUIRED");
});

void test("a GitHub link no sign-in made is no hold; anything else undated is", async () => {
  const target = await identity();
  const { rails } = target;
  assert.ok(rails);
  const erased = (erasureAt: string): BillingIdentity => ({
    ...target,
    rails: { ...rails, erasureAt },
  });
  const stripe: StripeEvidence = new Map([[target.id, { live: 0, latest: 0, complete: true }]]);
  const member: Row = {
    id: target.id,
    email: target.emails[0] ?? "",
    createdAt: "1970-01-01T00:00:00Z",
    legacyRailsUserId: "17",
    fields: '{"legacyRailsUserId":"17"}',
  };
  const link: Row = {
    userId: target.id,
    type: "oauth",
    provider: "github",
    providerAccountId: "4242",
    refresh_token: null,
    access_token: null,
    oauth_token: null,
    oauth_token_secret: null,
    expires_at: null,
    token_type: null,
    scope: null,
    id_token: null,
    session_state: null,
    refresh_token_expires_in: null,
  };
  const decide = (
    account: Row,
    user = member,
    extra: Snapshot = {},
    erasedAt = "2026-06-10T00:05:00.000Z",
  ) =>
    billingCandidate(
      erased(erasedAt),
      stripe,
      { egghead_User: [user], egghead_Account: [account], ...extra },
      [],
      Date.parse("2026-06-11T00:00:00.000Z"),
    );

  const signedInAt = (time: string): Row => ({
    ...member,
    fields: JSON.stringify({ legacyRailsUserId: "17", githubSignedInAt: time }),
  });

  const clean = await decide(link);
  assert.deepEqual(clean.blockers, []);
  assert.equal(clean.group, "delete");
  assert.ok(clean.changes.some((c) => c.table === "egghead_Account" && c.set === null));
  // The same once the table has a creation date that old rows don't have.
  assert.equal((await decide({ ...link, createdAt: null })).group, "delete");

  const holds = async (name: string, account: Row, user = member) => {
    const held = await decide(account, user);
    assert.deepEqual(held.blockers, ["OAUTH_ACCOUNT_CREATION_UNKNOWN"], name);
    assert.equal(held.group, "held: unresolved coverage", name);
  };
  await sequence(
    Object.keys(link).filter((column) => link[column] === null),
    async (column) => {
      await holds(`${column} filled`, { ...link, [column]: "synthetic" });
      await holds(`${column} empty text`, { ...link, [column]: "" });
      const unread = { ...link };
      delete unread[column];
      await holds(`${column} not read`, unread);
    },
  );
  await holds("a column nobody knows", { ...link, linkedBy: "synthetic" });
  await holds("another provider", { ...link, provider: "egghead" });
  await holds("another type", { ...link, type: "oidc" });
  const from = GITHUB_LINK_RULE_FROM;
  assert.equal(isGithubLinkWithoutSignIn(link, target.id, from), true);
  assert.equal(isGithubLinkWithoutSignIn(link, "somebody-else", from), false);
  await holds("no Rails id", link, { ...member, legacyRailsUserId: null, fields: "{}" });
  await holds("two different Rails ids", link, { ...member, legacyRailsUserId: "18" });

  // Only for deletions from the date on which GitHub sign-in is known to have been off.
  const first = await decide(link, member, {}, "2026-06-09T00:00:00.000Z");
  assert.equal(first.group, "delete");
  const before = await decide(link, member, {}, "2026-06-08T23:59:59.999Z");
  assert.deepEqual(before.blockers, ["OAUTH_ACCOUNT_CREATION_UNKNOWN"]);
  assert.equal(before.group, "held: unresolved coverage");

  // It clears nothing else: these people came back.
  const returned = await Promise.all([
    decide({ ...link, createdAt: "2026-06-10T00:06:00Z" }),
    decide({ ...link, updatedAt: "2026-06-10T00:06:00Z" }),
    decide(link, { ...member, emailVerified: "2026-06-10T00:06:00Z" }),
    // Signed in through the link and out again: only this time is left.
    decide(link, signedInAt("2026-06-10T00:06:00.000Z")),
    decide(link, member, {
      egghead_Session: [
        { userId: target.id, sessionToken: "synthetic", expires: "2026-06-10T00:06:00Z" },
      ],
    }),
  ]);
  assert.deepEqual(
    returned.map((candidate) => candidate.group),
    returned.map(() => "returned"),
  );
  assert.equal((await decide(link, signedInAt("2026-06-10T00:04:00.000Z"))).group, "delete");
});

void test("a link a GitHub sign-in makes is never taken for one it didn't, in either way we store it", async () => {
  await sequence([true, false], async (fixedAccountInsert) => {
    const written: Row[] = [];
    const storage = {
      linkAccount: async (account: object) => {
        written.push(z.record(z.string(), scalar).parse(account));
      },
    };
    await createAuthJsAdapter(storage, { fixedAccountInsert }).linkAccount?.({
      userId: "target",
      type: "oauth",
      provider: "github",
      providerAccountId: "4242",
      access_token: "synthetic",
    });
    assert.equal(written[0]?.["access_token"], "synthetic");
    // As the table gives it back: what wasn't stored is null.
    const columns = [
      "refresh_token",
      "id_token",
      "oauth_token",
      "oauth_token_secret",
      "token_type",
      "scope",
      "expires_at",
      "refresh_token_expires_in",
      "session_state",
    ];
    const row = { ...Object.fromEntries(columns.map((name) => [name, null])), ...written[0] };
    const from = GITHUB_LINK_RULE_FROM;
    assert.equal(isGithubLinkWithoutSignIn(row, "target", from), false);
    assert.equal(isGithubLinkWithoutSignIn({ ...row, access_token: null }, "target", from), true);
  });
});

void test("direct request clears only its subject's unknown Account creation, never another hold or return", async () => {
  const target = await identity();
  const entry = reviewedBlockerExceptionSchema.parse({
    subject: keyed(target.id, key).slice(0, 16),
    code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
    reason: "direct_request",
    requestedAt: "1970-01-01T00:05:00.001Z",
    reviewer: "fixture-reviewer",
  });
  const account = {
    userId: target.id,
    type: "oauth",
    provider: "github",
    providerAccountId: "synthetic-provider",
  };
  const extra: Snapshot = { egghead_Account: [account] };
  const state = { live: 0, latest: 0, complete: true };
  const stripe: StripeEvidence = new Map([[target.id, state]]);
  const without = await billingCandidate(target, stripe, extra);
  assert.deepEqual(without.blockers, ["OAUTH_ACCOUNT_CREATION_UNKNOWN"]);
  assert.equal(without.group, "held: unresolved coverage");
  const reviewed = await billingCandidate(target, stripe, extra, [entry]);
  assert.deepEqual(reviewed.blockers, []);
  assert.equal(reviewed.group, "delete");
  await sequence(
    [
      { ...entry, subject: keyed("another-subject", key).slice(0, 16) },
      { ...entry, requestedAt: "1970-01-01T00:04:59.999Z" },
      { ...entry, requestedAt: "1970-01-01T00:05:00.000Z" },
      { ...entry, requestedAt: "1970-01-01T00:09:00.000Z" },
    ],
    async (invalid) => {
      assert.deepEqual(await billingCandidate(target, stripe, extra, [invalid]), without);
    },
  );

  const variants: {
    name: string;
    extra: Snapshot;
    state: NonNullable<ReturnType<StripeEvidence["get"]>>;
  }[] = [
    {
      name: "emailVerified",
      extra: {
        egghead_User: [
          {
            id: target.id,
            email: target.emails[0] ?? "",
            createdAt: "1970-01-01T00:00:00Z",
            emailVerified: "1970-01-01T00:06:00Z",
          },
        ],
      },
      state,
    },
    {
      name: "session",
      extra: {
        egghead_Session: [
          { userId: target.id, sessionToken: "synthetic-session", expires: "1970-01-01T00:06:00Z" },
        ],
      },
      state,
    },
    {
      name: "progress",
      extra: {
        egghead_LessonProgress: [
          {
            id: "fixture-progress",
            userId: target.id,
            lessonId: "fixture-lesson",
            createdAt: "1970-01-01T00:06:00Z",
          },
        ],
      },
      state,
    },
    {
      name: "Account update",
      extra: { egghead_Account: [{ ...account, updatedAt: "1970-01-01T00:06:00Z" }] },
      state,
    },
    {
      name: "known Account creation",
      extra: { egghead_Account: [{ ...account, createdAt: "1970-01-01T00:06:00Z" }] },
      state,
    },
    {
      name: "missing user date",
      extra: { egghead_User: [{ id: target.id, email: target.emails[0] ?? "", createdAt: null }] },
      state,
    },
    { name: "subscriptions", extra: {}, state: { ...state, live: 1 } },
    {
      name: "coverage",
      extra: {},
      state: { ...state, complete: false, coverageGaps: ["STRIPE_READ_TIMEOUT"] },
    },
    {
      name: "paid charge",
      extra: {},
      state: {
        ...state,
        paidChargesAfterErasure: 1,
        paidChargeIdsAfterErasure: ["synthetic-paid-charge"],
      },
    },
  ];
  await sequence(variants, async (variant) => {
    const billing: StripeEvidence = new Map([[target.id, variant.state]]);
    const snapshot = { ...extra, ...variant.extra };
    const before = await billingCandidate(target, billing, snapshot);
    const after = await billingCandidate(target, billing, snapshot, [entry]);
    assert.notEqual(after.group, "delete", variant.name);
    assert.equal(after.group, before.group, variant.name);
    assert.deepEqual(
      after.blockers,
      before.blockers.filter((code) => code !== entry.code),
      variant.name,
    );
  });
});

for (const status of [401, 403, 429])
  void test(`guest page ${status} retains existing run-level behavior`, async () => {
    let calls = 0;
    await assert.rejects(
      readStripe({
        key: "synthetic",
        hmacKey: key,
        identities: [await identity()],
        asOf: 500000,
        onFault: () => {},
        wait: async () => {},
        http: async () => {
          calls++;
          return new Response("", { status });
        },
      }),
      new RegExp(
        status === 429
          ? "STRIPE_RATE_LIMIT_RETRIES_EXHAUSTED"
          : `STRIPE_READ_FAILED_HTTP_${status}`,
      ),
    );
    assert.equal(calls, status === 429 ? 5 : 1);
  });

for (const status of ["paused", "incomplete"])
  void test(`${status === "incomplete" ? "an" : "a"} ${status} Stripe subscription is not counted live but leaves coverage incomplete, so it holds`, async () => {
    const target = await identity();
    target.subscriptionIds = ["sub_resumable"];
    const http: typeof fetch = (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      return Promise.resolve(
        url.pathname === "/v1/subscriptions/sub_resumable"
          ? Response.json({ id: "sub_resumable", created: 100, status, customer: "cus_changed" })
          : Response.json({ data: [], has_more: false }),
      );
    };
    const evidence = await readStripe({
      key: "synthetic",
      hmacKey: key,
      identities: [target],
      asOf: Date.now(),
      http,
      onFault: () => {},
    });
    assert.equal(evidence.get(target.id)?.live, 0);
    // The model turns incomplete Stripe evidence into the "Stripe evidence missing" blocker.
    assert.equal(evidence.get(target.id)?.complete, false);
  });
