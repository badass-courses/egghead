import { readFile } from "node:fs/promises";
import { z } from "zod";
import { renewalDependencies } from "../apps/web/src/subscriptions/renewal/runtime";
import { renewalSuppression } from "../apps/web/src/subscriptions/renewal/delivery";
import {
  compareRenewalParity,
  dryRunRenewals,
} from "../apps/web/src/subscriptions/renewal/dry-run";
import { renewalDay } from "../apps/web/src/subscriptions/renewal/policy";

const railRow = z.object({ subscriptionSuffix: z.string(), ownerUserId: z.string().nullable() });
async function main() {
  const [day, railsFile] = process.argv.slice(2);
  if (!day || process.argv.length > 4)
    throw new Error("Expected Chicago day and optional Rails NDJSON file");
  renewalDay(day);
  const runtime = await renewalDependencies(process.env, true);
  try {
    const rows = await dryRunRenewals(runtime.deps, day, (email, created) =>
      renewalSuppression({
        db: runtime.db,
        subscriptionCreated: created,
        key: process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
        now: Date.now,
      })(email),
    );
    const rails = railsFile
      ? (await readFile(railsFile, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => railRow.parse(JSON.parse(line)))
      : null;
    const parity = rails ? compareRenewalParity(rows, rails) : null;
    console.info(JSON.stringify({ mode: "dry-run", day, journal: "not-checked", rows, parity }));
    if (parity && !parity.matches) process.exitCode = 2;
  } finally {
    await runtime.close();
  }
}
main().catch(() => {
  console.error(
    JSON.stringify({
      name: "subscription.renewal.dry-run.failed",
      reason: "read_or_validation_failed",
    }),
  );
  process.exitCode = 1;
});
