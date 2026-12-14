// Legacy identity index loader. Dry-run by default: hashes the export in
// process and prints counts only, without opening a database.
// --apply needs EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED=true, --confirm-database
// and --expect-sha256 matching the pinned export file. It upserts in batches
// and never deletes. Output is counts and fixed refusal codes only: never an
// email, a digest or a Rails id.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import mysql from "mysql2/promise";
import { z } from "zod";
import {
  assertDatabaseUrlForRuntime,
  getDatabaseUrl,
  mysqlConnectionOptionsFromUrl,
} from "../apps/web/src/db/local-docker";
import {
  LegacyIdentityKeyRefused,
  legacyIdentityKey,
} from "../apps/web/src/signup/legacy-identity-hmac";
import {
  assertSourceRunId,
  legacyIdentityIndexWriter,
} from "../apps/web/src/signup/legacy-identity-index";
import {
  LegacyIdentityLoadRefused,
  applyLegacyIdentityLoad,
  defaultLegacyIdentityRunId,
  exportFileSha256,
  parseLegacyIdentityExport,
  planLegacyIdentityLoad,
} from "../apps/web/src/signup/legacy-identity-load";

async function main() {
  const { values } = parseArgs({
    options: {
      file: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      "confirm-database": { type: "string" },
      "expect-sha256": { type: "string" },
      "run-id": { type: "string" },
      "batch-size": { type: "string", default: "1000" },
    },
  });
  if (!values.file) throw new LegacyIdentityLoadRefused("file_missing");
  if (values.apply && values["dry-run"]) throw new LegacyIdentityLoadRefused("mode_conflict");
  // Refuse before reading the export: no key, no hashing, no counts.
  const key = legacyIdentityKey(process.env);
  const bytes = readFileSync(values.file);
  const sha256 = exportFileSha256(bytes);
  // A pinned digest is checked in either mode; apply requires one.
  if (values["expect-sha256"] !== undefined && values["expect-sha256"] !== sha256)
    throw new LegacyIdentityLoadRefused("input_sha_mismatch");
  if (values.apply && values["expect-sha256"] === undefined)
    throw new LegacyIdentityLoadRefused("input_sha_unpinned");
  const plan = await planLegacyIdentityLoad(parseLegacyIdentityExport(bytes.toString("utf8")), key);
  if (!values.apply) {
    console.info(JSON.stringify({ mode: "dry-run", sha256, ...plan.counts, writes: 0 }));
    return;
  }
  if (process.env["EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED"] !== "true")
    throw new LegacyIdentityLoadRefused("approval_missing");
  if (!values["confirm-database"]) throw new LegacyIdentityLoadRefused("database_unconfirmed");
  const runId = values["run-id"] ?? defaultLegacyIdentityRunId(sha256);
  try {
    assertSourceRunId(runId);
  } catch {
    throw new LegacyIdentityLoadRefused("run_id_invalid");
  }
  // Operator maintenance capability: keep the runtime target allowlist, and
  // refuse a read-only request rather than silently writing nothing.
  try {
    assertDatabaseUrlForRuntime();
  } catch {
    throw new LegacyIdentityLoadRefused("database_target_refused");
  }
  if (process.env["EGGHEAD_DB_READ_ONLY"] === "true")
    throw new LegacyIdentityLoadRefused("read_only_requested");
  const db = await mysql.createConnection(mysqlConnectionOptionsFromUrl(getDatabaseUrl()));
  try {
    const [identity] = await db.query("SELECT DATABASE() AS databaseName");
    const name = z.array(z.object({ databaseName: z.string().nullable() })).parse(identity)[0];
    if (name?.databaseName !== values["confirm-database"])
      throw new LegacyIdentityLoadRefused("wrong_database");
    const result = await applyLegacyIdentityLoad(legacyIdentityIndexWriter(db), plan, {
      runId,
      refreshedAt: Date.now(),
      batchSize: Number(values["batch-size"]),
    });
    console.info(JSON.stringify({ mode: "apply", sha256, runId, ...plan.counts, ...result }));
  } finally {
    await db.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    // Only fixed refusal codes are printed. Driver errors can quote SQL values.
    const reason =
      error instanceof LegacyIdentityLoadRefused
        ? error.message
        : error instanceof LegacyIdentityKeyRefused
          ? "legacy_identity_load_refused: key_missing_or_malformed"
          : "legacy_identity_load_failed: details withheld (no credentials or row data logged)";
    console.error(reason);
    process.exitCode = 1;
  });
}
