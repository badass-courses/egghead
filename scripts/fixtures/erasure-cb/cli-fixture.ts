// The CB erasure CLI tests' shared MySQL fixture: one fresh database per test,
// a dry-run-ready subject, pinned evidence and the CLI entry point. Used by
// erasure-cb-cli.test.ts and erasure-cb-legacy-index.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import mysql from "mysql2/promise";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { runCli as productionRunCli, type CliDependencies } from "../../erasure-cb-pass";
import { keyed, sha } from "../../erasure-cb-model";
import { inventory, identifier } from "../../erasure-cb-store";
import { schemaSql } from "../../erasure-cb-reads";
import { sequence } from "../../erasure-cb-sequence";
import { fixtureStatements } from "./schema";
import { fixtureConnect as connect } from "./connection";
import { guardFixture } from "./guard-repo";
import { sealEvidence } from "./rails-evidence";

export async function runCli(argv: string[], env: NodeJS.ProcessEnv, deps: CliDependencies = {}) {
  return productionRunCli(argv, env, { connect, repoDir: (await guardFixture()).dir, ...deps });
}
export const emptyHttp: typeof fetch = () =>
  Promise.resolve(Response.json({ data: [], has_more: false }));
export const chargeBilling: typeof fetch = (raw) => {
  const url = new URL(raw instanceof Request ? raw.url : raw);
  return Promise.resolve(
    Response.json(
      url.pathname === "/v1/subscriptions"
        ? { data: [{ id: "sub_old", created: 100, status: "canceled" }], has_more: false }
        : url.pathname === "/v1/charges"
          ? {
              data: [
                {
                  id: "ch_paid",
                  created: Date.parse("2024-01-01T00:00:00Z") / 1000,
                  paid: true,
                  refunded: true,
                  customer: "cus_saved",
                  invoice: { subscription: "sub_old", billing_reason: "subscription_cycle" },
                },
                {
                  id: "ch_unpaid",
                  customer: "cus_saved",
                  created: Date.now() / 1000,
                  paid: false,
                  refunded: false,
                },
              ],
              has_more: false,
            }
          : { data: [], has_more: false },
    ),
  );
};
export const sharedBilling: typeof fetch = (raw) => {
  const url = new URL(raw instanceof Request ? raw.url : raw);
  return Promise.resolve(
    Response.json(
      url.pathname === "/v1/subscriptions"
        ? { data: [{ id: "sub_active", created: 100, status: "active" }], has_more: false }
        : { data: [], has_more: false },
    ),
  );
};

export const key = "synthetic-cli-fixture-key";
export const wrappedEmails = [
  "[erase@example.invalid]",
  "{erase@example.invalid}",
  "(erase@example.invalid)",
  '"erase@example.invalid"',
  "'erase@example.invalid'",
  "“erase@example.invalid”",
  "‘erase@example.invalid’",
  "*erase@example.invalid*",
  "|erase@example.invalid|",
  "`erase@example.invalid`",
  "erase%40example.invalid",
  "erase&#64;example.invalid",
  "erase&commat;example.invalid",
  "erase&#x40;example.invalid",
];
export const socketPath = process.env["ERASURE_MYSQL_FIXTURE_SOCKET"];
export const base = new URL(process.env["ERASURE_MYSQL_FIXTURE_URL"] ?? "mysql://root@localhost/");
if (
  (!socketPath && !process.env["ERASURE_MYSQL_FIXTURE_URL"]) ||
  !["localhost", "127.0.0.1"].includes(base.hostname)
)
  throw new Error("local fixture required");
export async function fixture(run: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const context = await setup();
  try {
    await run(context);
  } finally {
    await context.db.query(`DROP DATABASE ${identifier(context.database)}`);
    await context.db.end();
  }
}
export const http: typeof fetch = async (request) => {
  const u = new URL(request instanceof Request ? request.url : request);
  if (u.pathname === "/v1/subscriptions/sub_saved")
    return Response.json({
      id: "sub_saved",
      customer: "cus_saved",
      created: 100,
      status: "canceled",
    });
  if (u.pathname === "/v1/customers/search") {
    assert.ok(
      fixtureEmails.some(
        (email) => u.searchParams.get("query") === "email:" + JSON.stringify(email),
      ),
    );
  } else if (u.pathname === "/v1/customers")
    assert.ok(fixtureEmails.includes(u.searchParams.get("email") ?? ""));
  else {
    assert.ok(["/v1/subscriptions", "/v1/charges"].includes(u.pathname));
    if (u.searchParams.has("customer")) assert.equal(u.searchParams.get("customer"), "cus_saved");
  }
  return Response.json({ data: [], has_more: false });
};
export const emit = (_value: unknown) => {};
export const fixtureEmails = [
  "erase@example.invalid",
  "clean@example.invalid",
  "second@example.invalid",
  "b@example.invalid",
  "c@example.invalid",
];
/** What an apply reads to see that live has moved on since the backup. */
export const WITNESS_EVENT = "evt_witness";
export async function setup() {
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
  await db.query("SET time_zone='+00:00'");
  const ddl = await readFile(
    new URL("../../../apps/builder-egghead/test/fixtures/live-schema.sql", import.meta.url),
    "utf8",
  );
  await sequence(fixtureStatements(ddl), async (sql) => {
    await db.query(sql);
  });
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
  await db.execute(
    "INSERT INTO GrantEventReceipt(stripeEventId,observedAt,receipt) VALUES (?,?,JSON_OBJECT())",
    [WITNESS_EVENT, Date.now() - 1000],
  );
  const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? tmpdir(), "cb-erasure-cli-"));
  const url = new URL(base);
  url.pathname = `/${database}`;
  const raw = url.toString();
  const now = Date.now();
  const sourceProof = {
    verifiedBy: "Lockjaw",
    livenessTable: "GrantEventReceipt",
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
          authoritySource: "axiom-completed-deletion-start" as const,
          activityAfterDeletion: 0,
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
  const railsBytes = sealEvidence(evidence, key);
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
  const dry = async (options: string[] = []) =>
    assert.equal(await runCli([...args, ...options, "--out", out], env, { http, emit }), 0);
  const applyArgs = async (receiptPath = out) => {
    const bytes = await readFile(receiptPath, "utf8");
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
      createdAt: new Date(Date.now() - 3600000).toISOString(),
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
        "--sentinel-guard-live",
        (await guardFixture()).sha,
        ...writerArgs,
        "--receipt",
        receiptPath,
        "--receipt-sha",
        sha(bytes),
        "--sealed-plan",
        `${receiptPath}.sealed-plan`,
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
