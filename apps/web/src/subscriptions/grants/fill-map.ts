import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import mysql from "mysql2/promise";
import { NotCompared, prepareComparison, reportNotCompared } from "./compare-stripe";
import { planGrantMapping } from "./mapping";
import { fillGrantMapTransaction } from "./fill-map-transaction";
import { assertSameGrantDatabase, grantDatabaseOptions } from "./mysql-store";
import { readImportedGrants, readRailsGrantMapping } from "./read-snapshot";

export async function fillGrantMap(env: Record<string, string | undefined>, apply: boolean) {
  const reader = env["GRANT_REPLAY_CB_READER_URL"];
  const rails = env["GRANT_REPLAY_RAILS_READER_URL"];
  const certificate = env["GRANT_REPLAY_RAILS_CA"];
  if (!reader || !rails || !certificate) throw new Error("Mapping snapshot configuration missing");
  const grants = await readImportedGrants(reader);
  const snapshot = readRailsGrantMapping(
    rails,
    certificate,
    grants.map((grant) => grant.sourceId),
  );
  const plan = planGrantMapping(
    grants.map((grant) => grant.sourceId),
    snapshot,
  );
  if (!apply) return { mode: "dry-run", ...plan.counts, inserted: 0 };
  const writer = env["GRANT_MAP_PROVISION_DATABASE_URL"];
  const username = env["GRANT_MAP_PROVISION_USERNAME"];
  const database = env["GRANT_MAP_PROVISION_DATABASE_NAME"];
  if (
    env["GRANT_MAP_APPLY_APPROVED"] !== "1" ||
    !writer ||
    !username ||
    !database ||
    plan.counts.duplicates
  )
    throw new Error("Mapping fill not approved or duplicate identities exist");
  assertSameGrantDatabase(reader, writer);
  const db = await mysql.createConnection(grantDatabaseOptions(writer, username, database));
  try {
    const inserted = await fillGrantMapTransaction(db, plan);
    return { mode: "apply", ...plan.counts, inserted };
  } finally {
    await db.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        "dry-run": { type: "boolean" },
        apply: { type: "boolean" },
        out: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    });
    if (Boolean(values.apply) === Boolean(values["dry-run"]))
      throw new Error("Expected explicit mapping mode");
    if (values.apply) {
      // First: without a key or a file for the list, nothing is inserted. Whether the
      // key works only shows after the insert.
      const comparison = await prepareComparison(process.env, values.out);
      try {
        console.info(JSON.stringify(await fillGrantMap(process.env, true)));
        // After the insert, not before it: from here on the grant writer handles a
        // new payment, and one that came earlier shows up as a plan that is behind.
        process.exitCode = await comparison.run();
      } finally {
        await comparison.close();
      }
    } else console.info(JSON.stringify(await fillGrantMap(process.env, false)));
  } catch (error) {
    if (error instanceof NotCompared) reportNotCompared(error);
    else
      console.error(
        JSON.stringify({
          name: "subscription.grants.map.failed",
          reason: "snapshot_or_identity_validation_failed",
        }),
      );
    process.exitCode = 1;
  }
}
