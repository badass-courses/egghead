import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";

// Lifecycle: unit-only | prove fresh name -> web -> builder -> repeat -> cleanup.
// Cleanup owns only this invocation's UUID name, proved absent before launch.
// --keep deliberately retains synthetic evidence on success or child failure.
const cwd = fileURLToPath(new URL("../", import.meta.url));
const raw = process.env["ERASURE_WIRING_MYSQL_URL"];
const keep = process.argv.includes("--keep");
const env = { ...process.env };
let owned: { admin: mysql.Connection; name: string } | undefined;
if (raw) {
  const url = new URL(raw);
  if (
    url.protocol !== "mysql:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    !url.pathname.endsWith("_test")
  )
    throw new Error("Native wiring requires a disposable loopback test service");
  const name = `erasure_wiring_${randomUUID().replaceAll("-", "")}_test`;
  url.pathname = "/";
  const admin = await mysql.createConnection({ uri: url.toString(), timezone: "Z" });
  try {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?",
      [name],
    );
    if (rows.length !== 0)
      throw new Error("Wiring UUID database already exists; refusing ownership");
    owned = { admin, name };
  } catch (error) {
    await admin.end();
    throw error;
  }
  url.pathname = `/${name}`;
  env["ERASURE_WIRING_MYSQL_URL"] = url.toString();
  env["ERASURE_BUILDER_MYSQL_URL"] = url.toString();
}
function run(args: string[]) {
  const result = spawnSync("pnpm", args, { cwd, env, stdio: "inherit" });
  if (result.status !== 0)
    throw new Error(`Erasure wiring child failed (${result.status ?? "signal"})`);
}
try {
  run(["--filter", "@egghead/web", "exec", "vitest", "run", "--config", "vitest.auth.config.ts"]);
  if (raw) {
    const builder = [
      "--filter",
      "@egghead/builder",
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.erasure.config.ts",
    ];
    run(builder);
    run(builder);
  }
} finally {
  if (owned) {
    try {
      if (keep) console.info(`erasure_wiring_fixture_kept database=${owned.name}`);
      else {
        await owned.admin.query(`DROP DATABASE IF EXISTS \`${owned.name}\``);
        console.info("erasure_wiring_fixture_cleaned count=1");
      }
    } finally {
      await owned.admin.end();
    }
  }
}
