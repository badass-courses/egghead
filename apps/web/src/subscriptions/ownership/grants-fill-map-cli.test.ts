import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

it("the real CLI stdout/stderr omit row values on insert and rollback failure", async () => {
  const require = createRequire(import.meta.url);
  const stripe = "sub_cli_private_fixture";
  const source = "9000000000004242";
  const entry = fileURLToPath(new URL("../grants/fill-map.ts", import.meta.url));
  const snapshot = new URL("../grants/read-snapshot.ts", import.meta.url).href;
  const mysql = pathToFileURL(require.resolve("mysql2/promise")).href;
  const directory = await mkdtemp(
    join(process.env["TMPDIR"] || join(homedir(), ".cache"), "grant-cli-"),
  );
  try {
    const script = join(directory, "forced-failure.mjs");
    const proof = join(directory, "executed.json");
    await writeFile(
      script,
      `
import { mock } from "node:test";
import { writeFileSync } from "node:fs";
import { Socket } from "node:net";
Socket.prototype.connect = function () { throw new Error("Network forbidden in CLI fixture"); };
const stripe = ${JSON.stringify(stripe)};
const source = ${JSON.stringify(source)};
const failure = () => Object.assign(new Error(stripe + " " + source), {
  code: "ER_DUP_ENTRY", errno: 1062, sqlMessage: stripe + source, sql: stripe + source,
  cause: new Error(stripe + source),
});
let inserts = 0, rollbacks = 0;
const db = {
  beginTransaction: async () => {},
  execute: async (sql) => { if (sql.startsWith("INSERT")) { inserts += 1; throw failure(); } return [[], []]; },
  commit: async () => {}, rollback: async () => { rollbacks += 1; throw failure(); }, end: async () => {},
};
mock.module(${JSON.stringify(mysql)}, { defaultExport: { createConnection: async () => db } });
mock.module(${JSON.stringify(snapshot)}, { namedExports: {
  snapshotMysqlOptions: () => ({}),
  readImportedGrants: async () => [{ id: "fixture", sourceId: source, beneficiary: "fixture", expiresAt: null, deleted: false, organizationGrant: false, teamBilling: false }],
  readRailsGrantMapping: () => [{ sourceId: source, stripeSubscriptionId: stripe, status: "active", periodEnd: null }],
} });
process.argv = [process.execPath, ${JSON.stringify(entry)}, "--apply", "--out", ${JSON.stringify(join(directory, "compared.json"))}];
await import(${JSON.stringify(pathToFileURL(entry).href)});
writeFileSync(${JSON.stringify(proof)}, JSON.stringify({ inserts, rollbacks }));
`,
    );
    const result = spawnSync(
      process.execPath,
      ["--experimental-test-module-mocks", "--import", require.resolve("tsx"), script],
      {
        encoding: "utf8",
        timeout: 15_000,
        env: {
          ...process.env,
          TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../../tsconfig.json", import.meta.url)),
          GRANT_REPLAY_CB_READER_URL: "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead",
          GRANT_REPLAY_RAILS_READER_URL: "postgres://reader:synthetic@localhost/fixture",
          GRANT_REPLAY_RAILS_CA: "synthetic-ca",
          GRANT_MAP_PROVISION_DATABASE_URL:
            "mysql://provision:synthetic@aws.connect.psdb.cloud/egghead",
          GRANT_MAP_PROVISION_USERNAME: "provision",
          GRANT_MAP_PROVISION_DATABASE_NAME: "egghead",
          GRANT_MAP_APPLY_APPROVED: "1",
          STRIPE_SHADOW_READ_KEY: "synthetic",
        },
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(JSON.parse(await readFile(proof, "utf8"))).toEqual({ inserts: 1, rollbacks: 1 });
    expect(result.stderr).toContain(
      '{"name":"subscription.grants.map.failed","reason":"snapshot_or_identity_validation_failed"}',
    );
    for (const output of [result.stdout, result.stderr]) {
      expect(output).not.toContain(stripe);
      expect(output).not.toContain(source);
    }
    console.info(
      JSON.stringify({
        event: "grant-fill-cli-forced-failure",
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        inserts: 1,
        rollbacks: 1,
      }),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("--apply compares with Stripe after the insert", () => {
  const stripeId = "sub_cli_private_fixture";
  const end = 4_000_000_000;
  /** Runs the real CLI on a fake database and Stripe; `log` is the order of what it did. */
  async function apply(options: {
    ourEnd: number;
    stripeStatus?: number;
    args?: (directory: string) => string[];
  }) {
    const require = createRequire(import.meta.url);
    const entry = fileURLToPath(new URL("../grants/fill-map.ts", import.meta.url));
    const directory = await mkdtemp(
      join(process.env["TMPDIR"] || join(homedir(), ".cache"), "grant-cli-"),
    );
    try {
      const script = join(directory, "apply.mjs");
      const proof = join(directory, "log.json");
      const settings = {
        entry,
        args: options.args?.(directory) ?? ["--apply", "--out", join(directory, "compared.json")],
        stripeId,
        end,
        ourEnd: options.ourEnd,
        stripeStatus: options.stripeStatus ?? 200,
        mysql: pathToFileURL(require.resolve("mysql2/promise")).href,
        snapshot: new URL("../grants/read-snapshot.ts", import.meta.url).href,
        proof,
      };
      await writeFile(
        script,
        `
import { mock } from "node:test";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const s = ${JSON.stringify(settings)};
const log = [], map = [];
const db = {
  beginTransaction: async () => {}, rollback: async () => {}, end: async () => {},
  commit: async () => { log.push("commit"); },
  execute: async (sql, values) => {
    if (sql.startsWith("INSERT")) { map.push({ stripeSubscriptionId: values[0], sourceId: values[1] }); return [{}, []]; }
    return [sql.startsWith("SELECT COUNT") ? [{ rowCount: map.length }] : [...map], []];
  },
  query: async (sql) => { log.push("read"); return [sql.includes("GrantSubscriptionMap") ? map : [], []]; },
};
globalThis.fetch = async (url) => {
  log.push("stripe");
  const active = new URL(url).searchParams.get("status") === "active";
  return Response.json({ has_more: false, data: active ? [{ id: s.stripeId, status: "active", current_period_end: s.end, latest_invoice: { status: "paid", billing_reason: "subscription_cycle" }, metadata: {}, items: {} }] : [] }, { status: s.stripeStatus });
};
mock.module(s.mysql, { defaultExport: { createConnection: async () => db } });
mock.module(s.snapshot, { namedExports: {
  snapshotMysqlOptions: () => ({}),
  readImportedGrants: async () => [{ id: "fixture", sourceId: "4242", beneficiary: JSON.stringify(["user", "org", "seat"]), expiresAt: s.ourEnd, deleted: false, organizationGrant: false, teamBilling: false }],
  readRailsGrantMapping: () => [{ sourceId: "4242", stripeSubscriptionId: s.stripeId, status: "active", periodEnd: null }],
} });
process.argv = [process.execPath, s.entry, ...s.args];
await import(pathToFileURL(s.entry).href);
writeFileSync(s.proof, JSON.stringify(log));
`,
      );
      const result = spawnSync(
        process.execPath,
        ["--experimental-test-module-mocks", "--import", require.resolve("tsx"), script],
        {
          encoding: "utf8",
          timeout: 15_000,
          env: {
            ...process.env,
            TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../../tsconfig.json", import.meta.url)),
            GRANT_REPLAY_CB_READER_URL: "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead",
            GRANT_REPLAY_RAILS_READER_URL: "postgres://reader:synthetic@localhost/fixture",
            GRANT_REPLAY_RAILS_CA: "synthetic-ca",
            GRANT_MAP_PROVISION_DATABASE_URL:
              "mysql://provision:synthetic@aws.connect.psdb.cloud/egghead",
            GRANT_MAP_PROVISION_USERNAME: "provision",
            GRANT_MAP_PROVISION_DATABASE_NAME: "egghead",
            GRANT_MAP_APPLY_APPROVED: "1",
            STRIPE_SHADOW_READ_KEY: "synthetic",
          },
        },
      );
      expect(result.stdout).not.toContain(stripeId);
      expect(result.stderr).not.toContain(stripeId);
      return {
        status: result.status,
        lines: result.stdout.split("\n").filter(Boolean),
        stderr: result.stderr,
        log: JSON.parse(await readFile(proof, "utf8")) as unknown,
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  const order = ["commit", "stripe", "stripe", "stripe", "stripe", "read", "read", "read"];

  it("exits 0 when the new row's grant has Stripe's end", async () => {
    const { status, lines, log } = await apply({ ourEnd: end });
    expect(status).toBe(0);
    expect(log).toEqual(order);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"inserted":1');
    expect(lines[1]).toContain('"behind":0');
  });

  it("exits 2 when a payment came before the row, and keeps the row", async () => {
    const { status, lines, log } = await apply({ ourEnd: end - 86_400 });
    expect(status).toBe(2);
    expect(log).toEqual(order);
    expect(lines[0]).toContain('"inserted":1');
    expect(lines[1]).toContain('"behind":1');
  });

  it("exits 1 when Stripe can't be read, and still says what it inserted", async () => {
    const { status, lines, stderr } = await apply({ ourEnd: end, stripeStatus: 401 });
    expect(status).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"inserted":1');
    expect(stderr).toContain('{"name":"subscription.grants.not_compared","stage":"stripe"}');
  });

  it("inserts nothing without a file for the list, or with both modes", async () => {
    const withoutFile = await apply({ ourEnd: end, args: () => ["--apply"] });
    expect(withoutFile).toMatchObject({ status: 1, lines: [], log: [] });
    // Nothing was read, so it doesn't blame the snapshot too.
    expect(withoutFile.stderr).toContain('"stage":"configuration"');
    expect(withoutFile.stderr).not.toContain("map.failed");
    expect(
      await apply({
        ourEnd: end,
        args: (directory) => ["--apply", "--dry-run", "--out", join(directory, "x.json")],
      }),
    ).toMatchObject({ status: 1, lines: [], log: [] });
  });
});
