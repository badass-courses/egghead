import { readFileSync } from "node:fs";

// The erasure fixture already has the base table. All three receiver
// fixtures need the columns from the first statement of the lift migration.
export const suppressionTable = readFileSync(
  new URL("./sql/erasure-suppression.sql", import.meta.url),
  "utf8",
);
const ddl = readFileSync(new URL("./sql/returned-payer-lift.sql", import.meta.url), "utf8");
const [columns] = ddl
  .replace(/^--.*$/gm, "")
  .trim()
  .split(";");
if (!columns?.startsWith("ALTER TABLE egghead_ErasureSuppression")) {
  throw new Error("Missing account lift columns");
}
export const liftColumns = columns;
