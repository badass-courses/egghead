import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { runCli, sealPlan } from "./erasure-cb-pass";
import { keyed, sha } from "./erasure-cb-model";
import { inventory, identifier, queryRows, mutate, verifyChange } from "./erasure-cb-store";
import { schemaSql, discover, targeted, findingsFor } from "./erasure-cb-reads";
import { sequence } from "./erasure-cb-sequence";
import { ErasureError, temporalEvidence } from "./erasure-cb-evidence";

const emptyHttp: typeof fetch = () => Promise.resolve(Response.json({ data: [], has_more: false }));
const key = "synthetic-cli-fixture-key";
const socketPath = process.env["ERASURE_MYSQL_FIXTURE_SOCKET"];
const base = new URL(process.env["ERASURE_MYSQL_FIXTURE_URL"] ?? "mysql://root@localhost/");
if (
  (!socketPath && !process.env["ERASURE_MYSQL_FIXTURE_URL"]) ||
  !["localhost", "127.0.0.1"].includes(base.hostname)
)
  throw new Error("local fixture required");
async function fixture(run: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const context = await setup();
  try {
    await run(context);
  } finally {
    await context.db.query(`DROP DATABASE ${identifier(context.database)}`);
    await context.db.end();
  }
}
const http: typeof fetch = async (request) => {
  const u = new URL(request instanceof Request ? request.url : request);
  if (u.pathname === "/v1/subscriptions/sub_saved")
    return Response.json({
      id: "sub_saved",
      customer: "cus_saved",
      created: 100,
      status: "canceled",
    });
  if (u.pathname === "/v1/customers")
    assert.equal(u.searchParams.get("email"), "erase@example.invalid");
  else {
    assert.ok(["/v1/subscriptions", "/v1/charges"].includes(u.pathname));
    assert.equal(u.searchParams.get("customer"), "cus_saved");
  }
  return Response.json({ data: [], has_more: false });
};
const emit = (_value: unknown) => {};
async function setup() {
  const db = await mysql.createConnection({
    ...(socketPath ? { socketPath } : { host: base.hostname, port: Number(base.port || 3306) }),
    user: decodeURIComponent(base.username),
    password: decodeURIComponent(base.password),
    dateStrings: true,
    jsonStrings: true,
    timezone: "Z",
  });
  const database = `erasure_fixture_${randomUUID().replaceAll("-", "")}`;
  await db.query(
    `CREATE DATABASE ${identifier(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`,
  );
  await db.query(`USE ${identifier(database)}`);
  const ddl = await readFile(
    new URL("../apps/builder-egghead/test/fixtures/live-schema.sql", import.meta.url),
    "utf8",
  );
  const suppression = await readFile(
    new URL("sql/erasure-suppression.sql", import.meta.url),
    "utf8",
  );
  await sequence(
    `${ddl}\n${suppression}`
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean),
    async (sql) => {
      await db.query(sql);
    },
  );
  const hmac = await suppressionHmac("erase@example.invalid", key);
  await db.execute(
    "INSERT INTO egghead_User (id,email,name,createdAt) VALUES ('target','erase@example.invalid','Synthetic','2020-01-02 00:00:00')",
  );
  await db.execute(
    "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,'fixture','2023-01-01 00:00:00')",
    [hmac],
  );
  await db.execute(
    "INSERT INTO egghead_Purchase (id,userId,productId,totalAmount,createdAt) VALUES ('money','target','fixture-product',42,'2020-01-02 00:00:00')",
  );
  const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? tmpdir(), "cb-erasure-cli-"));
  const url = new URL(base);
  url.pathname = `/${database}`;
  const raw = url.toString();
  const now = Date.now();
  const sourceProof = {
    verifiedBy: "Lockjaw",
    livenessTable: "egghead_User",
    branch: "main",
    credentialId: "fixture-reader",
    credentialBinding: keyed(raw, key),
    role: "reader",
    verifiedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600000).toISOString(),
  };
  const sourcePath = path.join(dir, "reader.json");
  const sourceBytes = JSON.stringify(sourceProof);
  await writeFile(sourcePath, sourceBytes);
  const columns = await inventory(db);
  const schemaPath = path.join(dir, "schema.sql");
  await writeFile(schemaPath, await schemaSql(db, columns));
  const candidates = JSON.stringify({ version: 2, hmacs: [hmac] }) + "\n";
  const evidence = {
    version: 2,
    capturedAt: new Date(now).toISOString(),
    candidateSha256: sha(candidates),
    erasureDateAuthority: "synthetic-approved-event",
    erasureAuthoritySha256: sha("synthetic-approved-authority"),
    facts: [
      {
        hmac,
        evidence: {
          erasureAt: "2023-01-01T00:00:00.000Z",
          userCreatedAt: "2020-01-02T00:00:00.000Z",
          lastSignInAt: null,
          customerIds: [],
          subscriptions: [],
          purchases: [],
          coverage: "complete" as const,
        },
      },
    ],
  };
  const railsPath = path.join(dir, "rails.sealed");
  const railsBytes = sealPlan(evidence, key);
  await writeFile(railsPath, railsBytes);
  const args = [
    "--source-proof",
    sourcePath,
    "--source-sha",
    sha(sourceBytes),
    "--schema-file",
    schemaPath,
    "--rails-evidence",
    railsPath,
    "--rails-sha",
    sha(railsBytes),
  ];
  const env = {
    ...process.env,
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
    ERASURE_CB_DATABASE_URL: raw,
    ERASURE_STRIPE_READ_KEY: "synthetic",
    EGGHEAD_ERASURE_OPERATOR: "Lockjaw",
  };
  const out = path.join(dir, "dry.json");
  const dry = async () =>
    assert.equal(await runCli([...args, "--out", out], env, { http, emit }), 0);
  const applyArgs = async () => {
    const bytes = await readFile(out, "utf8");
    const writerPath = path.join(dir, "writer.json"),
      writer = JSON.stringify({
        ...sourceProof,
        credentialId: "fixture-writer",
        role: "readwriter",
      });
    await writeFile(writerPath, writer);
    const backup = {
      verifiedBy: "Lockjaw",
      sourceBranch: "main",
      sourceCredentialId: "fixture-writer",
      branch: "erasure-backup-fixture",
      createdAt: "2020-01-01T00:00:00.000Z",
      verifiedAt: new Date().toISOString(),
      restoredFromBackup: true,
      dataReadbackSha256: sha("synthetic-data"),
      approval: "fixture-approval",
      destroyPolicy: "7 days after clean readback",
    };
    const backupPath = path.join(dir, "backup.json"),
      backupBytes = JSON.stringify(backup);
    await writeFile(backupPath, backupBytes);
    const writerArgs = [...args];
    writerArgs[writerArgs.indexOf("--source-proof") + 1] = writerPath;
    writerArgs[writerArgs.indexOf("--source-sha") + 1] = sha(writer);
    return {
      argv: [
        "--apply",
        ...writerArgs,
        "--receipt",
        out,
        "--receipt-sha",
        sha(bytes),
        "--sealed-plan",
        `${out}.sealed-plan`,
        "--backup-proof",
        backupPath,
        "--backup-sha",
        sha(backupBytes),
        "--out",
        path.join(dir, "apply.jsonl"),
      ],
      backup,
      backupPath,
      writerPath,
      backupBytes,
    };
  };
  return {
    db,
    database,
    dir,
    hmac,
    raw,
    env,
    args,
    out,
    http,
    emit,
    dry,
    applyArgs,
    evidence,
    railsPath,
    schemaPath,
    sourcePath,
    sourceProof,
  };
}
void test("native CLI end to end: pinned backup, transaction, money readback and seven-day retention", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,createdAt) VALUES ('mc','target','account','cus_saved','2020-01-01 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_MerchantCharge (id,userId,merchantAccountId,merchantProductId,merchantCustomerId,identifier,createdAt) VALUES ('charge','target','account','product','mc','ch_saved','2020-01-01 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_MerchantSubscription (id,merchantAccountId,merchantProductId,merchantCustomerId,identifier,label,createdAt) VALUES ('ms','account','product','mc','sub_saved','Personal label','2020-01-01 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_Subscription (id,productId,merchantSubscriptionId,status,fields,createdAt) VALUES ('sub','product','ms','canceled','{}','2020-01-01 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_MerchantSession (id,merchantAccountId,identifier) VALUES ('session','account','cs_saved')",
    );
    await f.db.execute(
      "UPDATE egghead_Purchase SET merchantChargeId='charge',merchantSessionId='session' WHERE id='money'",
    );
    await f.dry();
    const apply = await f.applyArgs();
    const preload = path.join(f.dir, "fake-stripe.mjs");
    await writeFile(
      preload,
      'globalThis.fetch = async (raw, init) => { const u = new URL(raw); if (u.origin !== "https://api.stripe.com" || init.method !== "GET") throw new Error("unexpected network"); return u.pathname === "/v1/subscriptions/sub_saved" ? Response.json({ id: "sub_saved", customer: "cus_saved", created: 100, status: "canceled" }) : Response.json({ data: [], has_more: false }); };',
    );
    const child = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        preload,
        fileURLToPath(new URL("erasure-cb-pass.ts", import.meta.url)),
        ...apply.argv,
      ],
      { env: f.env, timeout: 30000 },
    );
    assert.equal(child.stderr, "");
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      0,
    );
    assert.equal(
      (
        await queryRows(f.db, "SELECT userId,totalAmount FROM egghead_Purchase WHERE id='money'")
      )[0]?.["userId"],
      null,
    );
    assert.equal(
      (
        await queryRows(
          f.db,
          "SELECT identifier,userId FROM egghead_MerchantCustomer WHERE id='mc'",
        )
      )[0]?.["identifier"],
      "cus_saved",
    );
    assert.equal(
      (
        await queryRows(
          f.db,
          "SELECT identifier,userId FROM egghead_MerchantCustomer WHERE id='mc'",
        )
      )[0]?.["userId"],
      "erased",
    );
    assert.equal(
      (
        await queryRows(f.db, "SELECT identifier FROM egghead_MerchantCharge WHERE id='charge'")
      )[0]?.["identifier"],
      "ch_saved",
    );
    assert.equal(
      (
        await queryRows(f.db, "SELECT identifier FROM egghead_MerchantSubscription WHERE id='ms'")
      )[0]?.["identifier"],
      "sub_saved",
    );
    assert.equal(
      (
        await queryRows(f.db, "SELECT identifier FROM egghead_MerchantSession WHERE id='session'")
      )[0]?.["identifier"],
      "cs_saved",
    );
    const lines = (await readFile(path.join(f.dir, "apply.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    assert.ok(JSON.stringify(lines).includes("clean_readback"));
    assert.ok(JSON.stringify(lines).includes("fixture-writer"));
    assert.equal(JSON.stringify(lines).includes("erase@example"), false);
  }));
void test("CLI gates operator, receipt expiry/future, source/schema and backup identity/liveness", async () =>
  fixture(async (f) => {
    await f.dry();
    const expectCode = async (argv: string[], env: NodeJS.ProcessEnv, code: string) =>
      assert.rejects(
        runCli(argv, env, { http: f.http, emit: f.emit }),
        (e: unknown) => e instanceof ErasureError && e.code === code,
      );
    const apply = await f.applyArgs();
    await expectCode(
      apply.argv,
      { ...f.env, EGGHEAD_ERASURE_OPERATOR: "other" },
      "LOCKJAW_OPERATOR_REQUIRED",
    );
    const original = await readFile(f.out, "utf8");
    await sequence(
      [
        new Date(Date.now() - 2 * 86400000).toISOString(),
        new Date(Date.now() + 3600000).toISOString(),
      ],
      async (value) => {
        const changed: Record<string, unknown> = JSON.parse(original);
        changed["asOf"] = value;
        const bytes = JSON.stringify(changed);
        await writeFile(f.out, bytes);
        const argv = [...apply.argv];
        argv[argv.indexOf("--receipt-sha") + 1] = sha(bytes);
        await expectCode(argv, f.env, "RECEIPT_EXPIRED_OR_FUTURE");
      },
    );
    await writeFile(f.out, original);
    await sequence(
      [
        [{ credentialBinding: sha("wrong-credential") }, "CREDENTIAL_BINDING_MISMATCH"],
        [{ verifiedAt: "2020-01-01T00:00:00.000Z" }, "SOURCE_ATTESTATION_EXPIRED"],
        [{ expiresAt: "2020-01-01T00:00:00.000Z" }, "SOURCE_ATTESTATION_EXPIRED"],
        [{ role: "reader" }, "WRITER_ROLE_REQUIRED"],
      ] as const,
      async ([change, code]) => {
        const bytes = JSON.stringify({
          ...f.sourceProof,
          credentialId: "fixture-writer",
          role: "readwriter",
          ...change,
        });
        await writeFile(apply.writerPath, bytes);
        const argv = [...apply.argv];
        argv[argv.indexOf("--source-sha") + 1] = sha(bytes);
        await expectCode(argv, f.env, code);
      },
    );
    const writerBytes = JSON.stringify({
      ...f.sourceProof,
      credentialId: "fixture-writer",
      branch: "wrong",
      role: "readwriter",
    });
    await writeFile(apply.writerPath, writerBytes);
    const sourceArgs = [...apply.argv];
    sourceArgs[sourceArgs.indexOf("--source-sha") + 1] = sha(writerBytes);
    await expectCode(sourceArgs, f.env, "SOURCE_MISMATCH");
    await writeFile(
      apply.writerPath,
      JSON.stringify({ ...f.sourceProof, credentialId: "fixture-writer", role: "readwriter" }),
    );
    const originalSchema = await readFile(f.schemaPath, "utf8");
    await writeFile(f.schemaPath, "wrong");
    await expectCode(apply.argv, f.env, "SCHEMA_MISMATCH");
    await writeFile(f.schemaPath, originalSchema);
    await sequence(
      [
        [{ sourceCredentialId: "wrong" }, "BACKUP_BRANCH_BINDING_MISMATCH"],
        [{ verifiedAt: "2020-01-01T00:00:00.000Z" }, "BACKUP_PROOF_EXPIRED"],
        [{ createdAt: new Date(Date.now() + 1000).toISOString() }, "BACKUP_PROOF_EXPIRED"],
        [
          { createdAt: new Date(Date.now() - 1).toISOString() },
          "PRODUCTION_LIVENESS_NOT_NEWER_THAN_BACKUP",
        ],
      ] as const,
      async ([change, code]) => {
        const bytes = JSON.stringify({ ...apply.backup, ...change });
        await writeFile(apply.backupPath, bytes);
        const argv = [...apply.argv];
        argv[argv.indexOf("--backup-sha") + 1] = sha(bytes);
        await expectCode(argv, f.env, code);
      },
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
void test("native CLI detects locked per-user drift and journals cause before rollback", async () =>
  fixture(async (f) => {
    await f.dry();
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        beforeTransaction: async (_candidate, db) => {
          await db.execute("UPDATE egghead_User SET name='changed' WHERE id='target'");
        },
      }),
      /PER_USER_DELETE_DRIFT/,
    );
    const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
    assert.ok(journal.includes('"code":"PER_USER_DELETE_DRIFT"'));
    assert.ok(journal.includes('"rollbackRequested":true'));
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
void test("held Stripe changes are journaled, not fatal; held CB rows remain unchanged", async () =>
  fixture(async (f) => {
    const heldHmac = await suppressionHmac("held@example.invalid", key);
    await f.db.execute(
      "INSERT INTO egghead_User (id,email,createdAt) VALUES ('held','held@example.invalid','2020-02-02 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,'fixture','2023-02-01 00:00:00')",
      [heldHmac],
    );
    const original = f.evidence.facts[0];
    assert.ok(original);
    const evidence = {
      ...f.evidence,
      candidateSha256: sha(
        JSON.stringify({ version: 2, hmacs: [f.hmac, heldHmac].toSorted() }) + "\n",
      ),
      facts: [
        original,
        {
          hmac: heldHmac,
          evidence: { ...original.evidence, erasureAt: "2023-02-01T00:00:00.000Z" },
        },
      ],
    };
    const bytes = sealPlan(evidence, key);
    await writeFile(f.railsPath, bytes);
    f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
    let phase: "dry" | "apply" = "dry";
    const billingHttp: typeof fetch = async (request) => {
      const url = new URL(request instanceof Request ? request.url : request);
      if (url.pathname === "/v1/customers")
        return Response.json({
          data:
            url.searchParams.get("email") === "held@example.invalid"
              ? [{ id: "cus_held", email: "held@example.invalid" }]
              : [],
          has_more: false,
        });
      if (url.pathname === "/v1/charges") return Response.json({ data: [], has_more: false });
      assert.equal(url.pathname, "/v1/subscriptions");
      return Response.json({
        data: Array.from({ length: phase === "dry" ? 1 : 2 }, (_, i) => ({
          id: `sub_held${i}`,
          created: 100,
          status: "active",
        })),
        has_more: false,
      });
    };
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: billingHttp, emit: f.emit }),
      0,
    );
    const apply = await f.applyArgs(),
      before = await queryRows(f.db, "SELECT * FROM egghead_User WHERE id='held'");
    phase = "apply";
    assert.equal(await runCli(apply.argv, f.env, { http: billingHttp, emit: f.emit }), 0);
    assert.deepEqual(await queryRows(f.db, "SELECT * FROM egghead_User WHERE id='held'"), before);
    assert.ok(
      (await readFile(path.join(f.dir, "apply.jsonl"), "utf8")).includes("held_billing_changed"),
    );
  }));
void test("sentinel collision and incomplete Rails billing coverage refuse without deleting", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_Invite (id,inviteEmail,invitedById,createdAt) VALUES ('sentinel-needed','other@example.invalid','target','2020-01-01 00:00:00')",
    );
    await f.dry();
    const apply = await f.applyArgs();
    await f.db.execute(
      "INSERT INTO egghead_User (id,email,createdAt) VALUES ('erased','other@example.invalid','2020-01-01 00:00:00')",
    );
    await assert.rejects(
      runCli(apply.argv, f.env, { http: f.http, emit: f.emit }),
      /SENTINEL_COLLISION/,
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
    const facts = f.evidence.facts.map((row) => ({
      ...row,
      evidence: { ...row.evidence, coverage: "partial" },
    }));
    const sealed = sealPlan({ ...f.evidence, facts }, key);
    await writeFile(f.railsPath, sealed);
    const argv = [...f.args];
    argv[argv.indexOf("--rails-sha") + 1] = sha(sealed);
    const out = path.join(f.dir, "partial.json");
    assert.equal(await runCli([...argv, "--out", out], f.env, { http: f.http, emit: f.emit }), 2);
    assert.ok((await readFile(out, "utf8")).includes("Stripe evidence missing"));
  }));
void test("unknown erasure time is a held fourth group with aggregate activity facts", async () =>
  fixture(async (f) => {
    await f.db.execute("DELETE FROM egghead_Purchase WHERE id='money'");
    const facts = f.evidence.facts.map((row) => ({
      hmac: row.hmac,
      evidence: { ...row.evidence, erasureAt: null },
    }));
    const bytes = sealPlan({ ...f.evidence, facts }, key);
    await writeFile(f.railsPath, bytes);
    const argv = [...f.args];
    argv[argv.indexOf("--rails-sha") + 1] = sha(bytes);
    assert.equal(await runCli([...argv, "--out", f.out], f.env, { http: f.http, emit: f.emit }), 0);
    const receipt: Record<string, unknown> = JSON.parse(await readFile(f.out, "utf8"));
    assert.deepEqual(receipt["groups"], {
      returned: 0,
      paid: 0,
      delete: 0,
      "erasure-time-unknown": 1,
    });
    assert.deepEqual(receipt["unknownTimeActivity"], {
      anyCbActivity: 0,
      noneSinceImport: 1,
      importBoundaryOrActivityTimeUnknown: 0,
    });
  }));
void test("late payload pages are scanned without loading unrelated progress into the target closure", async () =>
  fixture(async (f) => {
    const values = Array.from({ length: 501 }, (_, i) => [
      "unrelated",
      `resource-${String(i).padStart(4, "0")}`,
      JSON.stringify({ note: i === 500 ? "erase@example.invalid" : "fixture" }),
    ]);
    await f.db.query(
      `INSERT INTO egghead_ResourceProgress (userId,resourceId,fields) VALUES ${values.map(() => "(?,?,?)").join(",")}`,
      values.flat(),
    );
    const columns = await inventory(f.db),
      discovery = await discover(f.db, columns, key);
    assert.ok(discovery.scannedRows >= 502);
    assert.ok(discovery.hits.some((hit) => hit.key["resourceId"] === "resource-0500"));
    const match = discovery.matches.get("target");
    assert.ok(match);
    const data = await targeted({ db: f.db, columns, id: "target", match, discovery });
    // Only the matched payload key is loaded for review, never all 501 other-person rows.
    assert.equal(data["egghead_ResourceProgress"]?.length, 1);
  }));
void test("Rails-only provider references reach merchant event review; unknown JSON keys and no-key tables block", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_MerchantEvents (id,merchantAccountId,identifier,payload,createdAt) VALUES ('event','account','evt_fixture',?,'2020-01-01 00:00:00')",
      [JSON.stringify({ customer: "cus_fromRails", billing_details: { name: "Synthetic" } })],
    );
    const facts = f.evidence.facts.map((row) => ({
      hmac: row.hmac,
      evidence: { ...row.evidence, customerIds: ["cus_fromRails"] },
    }));
    const bytes = sealPlan({ ...f.evidence, facts }, key);
    await writeFile(f.railsPath, bytes);
    f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      2,
    );
    assert.ok((await readFile(f.out, "utf8")).includes("provider event financial payload"));
    await f.db.query("CREATE TABLE ErasureCopy (id varchar(32) PRIMARY KEY,payload JSON)");
    await f.db.execute("INSERT INTO ErasureCopy (id,payload) VALUES ('copy',?)", [
      JSON.stringify({ target: true }),
    ]);
    await f.db.query("CREATE TABLE CopyWithoutKey (payload JSON)");
    const discovery = await discover(f.db, await inventory(f.db), key);
    assert.ok(
      discovery.hits.some((hit) => hit.table === "ErasureCopy" && hit.kind === "reference"),
    );
    assert.ok(
      findingsFor(discovery)
        .get(f.hmac)
        ?.some((finding) => finding.includes("ErasureCopy")),
    );
    assert.ok(discovery.blockers.includes("UNSCANNABLE_TABLE:CopyWithoutKey"));
  }));
void test("expired monotonic read/write/readback budgets refuse before any statement", async () =>
  fixture(async (f) => {
    const columns = await inventory(f.db),
      discovery = await discover(f.db, columns, key),
      match = discovery.matches.get("target");
    assert.ok(match);
    await assert.rejects(
      targeted({ db: f.db, columns, id: "target", match, discovery, lock: true, deadlineAt: -1 }),
      /TRANSACTION_READ_BUDGET_EXCEEDED/,
    );
    const change = { table: "egghead_User", key: { id: "target" }, before: {}, set: null };
    await assert.rejects(mutate(f.db, change, -1), /TRANSACTION_WRITE_BUDGET_EXCEEDED/);
    await assert.rejects(verifyChange(f.db, change, -1), /TRANSACTION_READBACK_BUDGET_EXCEEDED/);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
void test("Account-email candidate, unmapped text hit, bounded pagination and import-shaped-date refusal", async () =>
  fixture(async (f) => {
    await f.db.execute("UPDATE egghead_User SET email='changed@example.invalid' WHERE id='target'");
    await f.db.query("ALTER TABLE egghead_Account ADD COLUMN email varchar(255)");
    await f.db.execute(
      "INSERT INTO egghead_Account (userId,type,provider,providerAccountId,email) VALUES ('target','oauth','fixture','fixture-account','erase@example.invalid')",
    );
    await f.db.execute(
      "INSERT INTO egghead_Comment (id,userId,text) VALUES ('text-copy','target','erase@example.invalid')",
    );
    const columns = await inventory(f.db),
      discovered = await discover(f.db, columns, key);
    assert.equal(discovered.matches.get("target")?.hmac, f.hmac);
    assert.ok(discovered.hits.some((h) => h.column === "text"));
    const match = discovered.matches.get("target");
    assert.ok(match);
    const data = await targeted({
      db: f.db,
      columns,
      id: "target",
      match,
      discovery: discovered,
      lock: false,
    });
    assert.equal(data["egghead_Account"]?.length, 1);
    const fact = f.evidence.facts[0];
    assert.ok(fact);
    const dates = temporalEvidence({
      data: {
        egghead_User: [
          { id: "a", createdAt: "2020-01-01 00:00:00" },
          { id: "b", createdAt: "2020-01-01 00:00:00" },
          { id: "c", createdAt: "2020-01-01 00:00:00" },
        ],
        egghead_ErasureSuppression: [{ hmac: f.hmac, createdAt: "2023-01-01 00:00:00" }],
      },
      matches: new Map(["a", "b", "c"].map((id) => [id, match])),
      rails: new Map([[f.hmac, fact.evidence]]),
    });
    assert.ok(dates.codes.includes("IMPORT_SHAPED_DATES_REQUIRE_REVIEW"));
  }));
