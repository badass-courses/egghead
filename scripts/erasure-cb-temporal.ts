import { z } from "zod";
import { deadlineTimeout, PRIMARY_KEY_BATCH_SIZE, queryRows, type Db } from "./erasure-cb-store";
import { refuse } from "./erasure-cb-evidence";
import { sequence } from "./erasure-cb-sequence";
import type { Match, Row, Snapshot } from "./erasure-cb-model";

// Only primary-key identity and creation time, never unselected target closures.
// One indexed query per 100 discovered identities, sharing a single deadline.
export async function readCreationCensus(
  db: Db,
  matches: Map<string, Match>,
  deadlineAt: number,
): Promise<Snapshot> {
  const ids = [...matches.keys()];
  const users: Row[] = [];
  await sequence(
    Array.from({ length: Math.ceil(ids.length / PRIMARY_KEY_BATCH_SIZE) }, (_, index) => index),
    async (index) => {
      const chunk = ids.slice(index * PRIMARY_KEY_BATCH_SIZE, (index + 1) * PRIMARY_KEY_BATCH_SIZE);
      users.push(
        ...(await queryRows(
          db,
          `SELECT id,createdAt FROM egghead_User WHERE id IN (${chunk.map(() => "?").join(",")}) LIMIT ${PRIMARY_KEY_BATCH_SIZE}`,
          chunk,
          deadlineTimeout(deadlineAt, "TEMPORAL_CENSUS_READ_BUDGET_EXCEEDED"),
          "temporal.creation_census",
        )),
      );
    },
  );
  deadlineTimeout(deadlineAt, "TEMPORAL_CENSUS_READ_BUDGET_EXCEEDED");
  const found = new Set(users.map((row) => z.string().parse(row["id"])));
  if (found.size !== ids.length || users.length !== ids.length || ids.some((id) => !found.has(id)))
    refuse("TEMPORAL_CENSUS_INCOMPLETE");
  deadlineTimeout(deadlineAt, "TEMPORAL_CENSUS_READ_BUDGET_EXCEEDED");
  return { egghead_User: users };
}
