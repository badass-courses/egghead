// Members an operator moved to another address (egghead_MemberEmailChange).
//
// Rails never hears of such a change, so its evidence about a moved member stands
// under the address they left. That address can be somebody else's by now.
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import type { MovedMember } from "./erasure-cb-native-request";
import { sequence } from "./erasure-cb-sequence";
import { queryRows, type Db } from "./erasure-cb-store";

const table = "egghead_MemberEmailChange";
const marks = (values: readonly string[]) => values.map(() => "?").join(", ");
const inHundreds = (values: readonly string[]) =>
  Array.from({ length: Math.ceil(values.length / 100) }, (_, index) =>
    values.slice(index * 100, (index + 1) * 100),
  );
const movedRows = z.array(
  z.object({ former: z.string(), state: z.string(), railsUserId: z.string(), email: z.string() }),
);

/** Members from Rails who left one of these addresses and don't have it again. */
export async function readMovedMembers(
  db: Db,
  tables: ReadonlySet<string>,
  key: string,
  hashes: readonly string[],
): Promise<MovedMember[]> {
  if (!tables.has(table)) return [];
  const found: MovedMember[] = [];
  await sequence(inHundreds(hashes), async (batch) => {
    const rows = movedRows.parse(
      await queryRows(
        db,
        `SELECT c.oldHmac AS former, c.state AS state, CAST(u.legacyRailsUserId AS CHAR) AS railsUserId, u.email AS email FROM ${table} AS c INNER JOIN egghead_User AS u ON u.id = c.userId WHERE c.oldHmac IN (${marks(batch)}) AND c.state NOT IN ('undo_pending', 'undone') AND u.legacyRailsUserId IS NOT NULL`,
        batch,
      ),
    );
    const moved = await Promise.all(
      rows.map(async ({ former, state, railsUserId, email }) => ({
        former,
        railsUserId,
        now: await suppressionHmac(email, key),
        released: state === "released",
      })),
    );
    found.push(...moved.filter(({ former, now }) => former !== now));
  });
  return found;
}

/**
 * Hashes of the addresses these people had before, as far as they are recorded.
 * The Rails evidence has to cover them too: it's where Rails still has them.
 */
export async function readFormerHashes(
  db: Db,
  tables: ReadonlySet<string>,
  hashes: readonly string[],
): Promise<string[]> {
  if (!tables.has(table) || !hashes.length) return [];
  // `newHmac` has no index. Only an operator adds rows, so a scan is cheap.
  const rows = await queryRows(
    db,
    `SELECT DISTINCT former.oldHmac AS former FROM ${table} AS former INNER JOIN ${table} AS here ON here.userId = former.userId WHERE here.newHmac IN (${marks(hashes)}) AND former.oldHmac <> here.newHmac`,
    [...hashes],
  );
  return rows.map((row) => z.string().parse(row["former"])).toSorted();
}
