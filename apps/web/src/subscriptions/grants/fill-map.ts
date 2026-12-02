import { pathToFileURL } from "node:url";
import mysql from "mysql2/promise";
import { z } from "zod";
import { planGrantMapping } from "./mapping";
import { mapInOrder } from "./in-order";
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
    await db.beginTransaction();
    try {
      const [raw] = await db.execute(
        "SELECT stripeSubscriptionId, sourceId FROM GrantSubscriptionMap",
      );
      const existing = z
        .array(z.object({ stripeSubscriptionId: z.string(), sourceId: z.string() }))
        .parse(raw);
      const prior = new Map(existing.map((row) => [row.stripeSubscriptionId, row.sourceId]));
      // Never rewrite or delete existing identity. A different snapshot needs a
      // reviewed cutover reconciliation, not an upsert or partial replacement.
      for (const row of existing)
        if (plan.mapping.get(row.stripeSubscriptionId)?.[0] !== row.sourceId)
          throw new Error("Existing map conflicts with snapshot");
      const additions = [...plan.mapping].filter(([id]) => !prior.has(id));
      await mapInOrder(additions, async ([id, sources]) => {
        const source = sources[0];
        if (!source) throw new Error("Empty mapping");
        await db.execute(
          "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
          [id, source],
        );
      });
      await db.commit();
      return { mode: "apply", ...plan.counts, inserted: additions.length };
    } catch (error) {
      await db.rollback();
      throw error;
    }
  } finally {
    await db.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const mode = process.argv[2];
    if (process.argv.length !== 3 || !["--dry-run", "--apply"].includes(mode ?? ""))
      throw new Error("Expected explicit mapping mode");
    console.info(JSON.stringify(await fillGrantMap(process.env, mode === "--apply")));
  } catch {
    console.error(
      JSON.stringify({
        name: "subscription.grants.map.failed",
        reason: "snapshot_or_identity_validation_failed",
      }),
    );
    process.exitCode = 1;
  }
}
