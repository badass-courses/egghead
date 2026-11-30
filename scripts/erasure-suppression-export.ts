// Run only by an approved operator. Credentials are loaded by Node --env-file,
// never sourced by a shell, passed in argv, printed, or written to the export.
import { spawnSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSuppressionHashes } from "./erasure-suppression-file";

function main() {
  const file = process.argv[2];
  if (!file || process.argv.length !== 3) throw new Error("Expected one output path");
  const target = resolve(realpathSync(dirname(resolve(file))), basename(file));
  const repo = fileURLToPath(new URL("../", import.meta.url));
  if (!relative(repo, target).startsWith("../"))
    throw new Error("Export must be outside the checkout");
  const url = new URL(process.env["DATABASE_URL"] ?? "");
  if (!["postgres:", "postgresql:"].includes(url.protocol))
    throw new Error("Expected Rails Postgres URL");
  const result = spawnSync(
    "psql",
    [
      "--no-psqlrc",
      "--no-password",
      "--quiet",
      "--tuples-only",
      "--no-align",
      "--set",
      "ON_ERROR_STOP=1",
    ],
    {
      env: {
        NODE_ENV: process.env.NODE_ENV ?? "production",
        PATH: process.env["PATH"],
        HOME: process.env["HOME"],
        PGPASSFILE: "/dev/null",
        PGSERVICEFILE: "/dev/null",
        PGHOST: url.hostname,
        PGPORT: url.port || "5432",
        PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
        PGUSER: decodeURIComponent(url.username),
        PGPASSWORD: decodeURIComponent(url.password),
        PGSSLMODE: url.searchParams.get("sslmode") ?? "require",
        PGOPTIONS: "-c default_transaction_read_only=on",
      },
      input:
        "BEGIN READ ONLY;\nSET LOCAL default_transaction_read_only = on;\nSELECT DISTINCT email_hmac FROM mailkick_opt_outs WHERE email_hmac IS NOT NULL AND email_hmac <> '' ORDER BY email_hmac;\nCOMMIT;\n",
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  // Do not echo stderr: Postgres diagnostics can contain credentials or row data.
  if (result.error || result.status !== 0)
    throw new Error("Read-only Rails suppression export failed");
  const hashes = parseSuppressionHashes(result.stdout);
  if (!hashes.length) throw new Error("Empty suppression export refused");
  writeFileSync(target, `${hashes.join("\n")}\n`, { mode: 0o600, flag: "wx" });
  console.info(JSON.stringify({ exported: hashes.length, format: "hmac-sha256-lines" }));
}

try {
  main();
} catch {
  console.error(
    "Suppression export failed; no credentials or row data logged. Check input and operator connection.",
  );
  process.exitCode = 1;
}
