import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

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
  readImportedGrants: async () => [{ id: "fixture", sourceId: source, beneficiary: "fixture", expiresAt: null, deleted: false, organizationGrant: false, teamBilling: false }],
  readRailsGrantMapping: () => [{ sourceId: source, stripeSubscriptionId: stripe, status: "active", periodEnd: null }],
} });
process.argv = [process.execPath, ${JSON.stringify(entry)}, "--apply"];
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
