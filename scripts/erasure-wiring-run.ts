import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Test lifecycle: unit-only | fresh fixture -> web -> builder -> builder rerun
// -> complete. Child failure is terminal; never recycle or clear an existing DB.
const cwd = fileURLToPath(new URL("../", import.meta.url));
const raw = process.env["ERASURE_WIRING_MYSQL_URL"];
const env = { ...process.env };
if (raw) {
  const url = new URL(raw);
  if (
    url.protocol !== "mysql:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    !url.pathname.endsWith("_test")
  )
    throw new Error("Native wiring requires a disposable loopback test service");
  url.pathname = `/erasure_wiring_${randomUUID().replaceAll("-", "")}_test`;
  env["ERASURE_WIRING_MYSQL_URL"] = url.toString();
  env["ERASURE_BUILDER_MYSQL_URL"] = url.toString();
}
function run(args: string[]) {
  const result = spawnSync("pnpm", args, { cwd, env, stdio: "inherit" });
  if (result.status !== 0)
    throw new Error(`Erasure wiring child failed (${result.status ?? "signal"})`);
}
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
  // Fresh fixture IDs on each invocation prove a local rerun, not just a new
  // CI service. Previous synthetic rows/data are retained, never cleared.
  run(builder);
}
