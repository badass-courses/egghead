import { readFile } from "node:fs/promises";
import { ERASURE_READ_INDEXES } from "@egghead/core/erasure-read-indexes";
import type { Db } from "../../erasure-cb-store";
import { sequence } from "../../erasure-cb-sequence";

// Keep the last operator live capture unchanged. Native fixtures add the reviewed
// target indexes locally, so their NEW schema pins are not represented as deployed.
export async function applyFixtureReadIndexes(db: Db) {
  const ddl = await readFile(
    new URL("../../sql/erasure-read-indexes.sql", import.meta.url),
    "utf8",
  );
  const actual = ddl
    .replace(/^--.*$/gm, "")
    .split(";")
    .map((sql) => sql.trim())
    .filter(Boolean);
  const expected = Object.entries(ERASURE_READ_INDEXES).map(
    ([table, indexes]) =>
      "ALTER TABLE egghead_" +
      table +
      " " +
      Object.entries(indexes)
        .map(([name, column]) => "ADD INDEX " + name + " (" + column + ")")
        .join(", "),
  );
  if (actual.length !== 8 || actual.some((sql, n) => sql.replace(/\s+/g, " ") !== expected[n]))
    throw new Error("Approved fixture index DDL drift");
  await sequence(actual, async (sql) => {
    await db.query(sql);
  });
}
