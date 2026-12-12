// Dry-run by default: validates the hash-only file without opening a database.
// Lockjaw alone runs --apply after manual DDL and explicit database confirmation.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Connection } from "mysql2/promise";
import type { RowDataPacket } from "mysql2";
import mysql from "mysql2/promise";
import {
  assertDatabaseUrlForRuntime,
  getDatabaseUrl,
  mysqlConnectionOptionsFromUrl,
} from "../apps/web/src/db/local-docker";
import { parseSuppressionHashes, suppressionFileDigest } from "./erasure-suppression-file";

const replayRows = z.array(
  z.strictObject({
    hmac: z.string().regex(/^[0-9a-f]{64}$/),
    liftedAt: z
      .union([z.date(), z.string().refine((at) => Number.isFinite(Date.parse(at)))])
      .nullable(),
  }),
);
/** Caller owns the transaction. Replay is missing-only, never a re-erasure. */
export async function appendSuppressionHashes(
  db: Pick<Connection, "execute">,
  hashes: readonly string[],
) {
  z.array(z.string().regex(/^[0-9a-f]{64}$/)).parse(hashes);
  if (new Set(hashes).size !== hashes.length || !hashes.length)
    throw new Error("Invalid replay scope");
  let liftedInReplay = 0;
  await Array.from({ length: Math.ceil(hashes.length / 500) }, (_, index) =>
    hashes.slice(index * 500, (index + 1) * 500),
  ).reduce(async (previous, batch) => {
    await previous;
    await db.execute(
      `INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES ${batch.map(() => "(?, 'rails_mailkick')").join(", ")} ON DUPLICATE KEY UPDATE hmac = hmac`,
      batch,
    );
    const [raw] = await db.execute<RowDataPacket[]>(
      `SELECT hmac, liftedAt FROM egghead_ErasureSuppression WHERE hmac IN (${batch.map(() => "?").join(", ")})`,
      batch,
    );
    const rows = replayRows.parse(raw);
    if (rows.length !== batch.length || rows.some((row) => !batch.includes(row.hmac)))
      throw new Error("Suppression load readback mismatch");
    liftedInReplay += rows.filter((row) => row.liftedAt !== null).length;
  }, Promise.resolve());
  return { verified: hashes.length, liftedInReplay };
}

async function main() {
  const { values } = parseArgs({
    options: {
      file: { type: "string" },
      apply: { type: "boolean", default: false },
      "confirm-database": { type: "string" },
      "expect-sha256": { type: "string" },
    },
  });
  if (!values.file) throw new Error("Expected --file");
  const hashes = parseSuppressionHashes(readFileSync(values.file, "utf8"));
  if (!hashes.length) throw new Error("Empty suppression load refused");
  const sha256 = suppressionFileDigest(hashes);
  if (!values.apply) {
    console.info(JSON.stringify({ mode: "dry-run", hashes: hashes.length, sha256, writes: 0 }));
    return;
  }
  if (
    process.env["EGGHEAD_ERASURE_SUPPRESSION_LOAD_APPROVED"] !== "true" ||
    !values["confirm-database"] ||
    values["expect-sha256"] !== sha256
  ) {
    throw new Error(
      "Suppression load needs approval, database confirmation and reviewed file digest",
    );
  }
  // Operator-only maintenance capability, not app/commerce write access. Keep
  // the target allowlist and beta approval, but do not use the app's read-only pool.
  assertDatabaseUrlForRuntime();
  if (process.env["EGGHEAD_DB_READ_ONLY"] === "true")
    throw new Error("Read-only connection requested");
  const db = await mysql.createConnection(mysqlConnectionOptionsFromUrl(getDatabaseUrl()));
  try {
    const [identity] = await db.query<RowDataPacket[]>("SELECT DATABASE() AS databaseName");
    if (identity[0]?.["databaseName"] !== values["confirm-database"])
      throw new Error("Wrong target database");
    await db.beginTransaction();
    const replay = await appendSuppressionHashes(db, hashes);
    await db.commit();
    console.info(JSON.stringify({ mode: "apply", ...replay, sha256 }));
  } catch {
    await db.rollback();
    throw new Error("Suppression load failed; transaction rolled back");
  } finally {
    await db.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error("Suppression load refused or failed; no credentials or row data logged.");
    process.exitCode = 1;
  });
}
