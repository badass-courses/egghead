// Refusals of marketing mail (egghead_MarketingOptOut) for somebody who only ever had an
// account on the old site. They have no member id here, so only their address leads to
// them. The links are the ones the erasure pass follows (apps/web/src/marketing/README.md).
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { markerMatches, markerSql } from "../apps/web/src/marketing/marker";
import { refuse } from "./erasure-cb-evidence";
import type { Column } from "./erasure-cb-model";
import { queryRows, type Db } from "./erasure-cb-store";

const TABLE = "egghead_MarketingOptOut";
/** One person has a handful. More than this is an id that many share. */
const MOST = 100;
const rowSchema = z.object({
  id: z.string(),
  eventKey: z.string(),
  kind: z.string(),
  identifier: z.string(),
  originalId: z.string().nullable(),
});
type Refusal = z.infer<typeof rowSchema>;

const among = (column: string, values: readonly string[]) =>
  `${column} IN (${values.map(() => "?").join(", ")})`;

/** The list's own key, exactly when the database has the list. As in the pass. */
export function refusalKey(columns: readonly Column[], env: NodeJS.ProcessEnv, key: string) {
  const own =
    env["EGGHEAD_MARKETING_OPT_OUT"] === "true" ? env["EGGHEAD_MARKETING_HMAC_KEY"] : undefined;
  const usable = own !== undefined && own !== "" && own === own.trim() && own !== key;
  if (columns.some((column) => column.table === TABLE) !== usable)
    refuse("MARKETING_LIST_UNAVAILABLE");
  return usable ? own : null;
}

/**
 * Refuses unless the list was made with this key. Under another one every address has
 * another hash, and a person's refusals would look like none.
 */
export async function assertRefusalKey(db: Db, key: string | null, lock: "" | " FOR SHARE" = "") {
  if (key !== null && !markerMatches(await queryRows(db, `${markerSql}${lock}`), key))
    refuse("MARKETING_LIST_UNAVAILABLE");
}

/**
 * Every refusal that hangs together with this address, and whether anybody else's does
 * too: a member's, another address's, a second profile's of one kind, or one id that too
 * many share. Then a person has to say whose is whose.
 */
export async function readRefusals(
  db: Db,
  key: string | null,
  email: string,
  lock: "" | " FOR UPDATE" = "",
): Promise<{ readonly ids: readonly string[]; readonly shared: boolean }> {
  if (key === null) return { ids: [], shared: false };
  const address = await suppressionHmac(email, key);
  const found = new Map<string, Refusal>();
  // A row of kind `key` is the list's own marker, and nobody's refusal.
  const read = async (where: string, values: readonly string[]) => {
    const rows = z
      .array(rowSchema)
      .parse(
        await queryRows(
          db,
          `SELECT id, eventKey, kind, identifier, originalId FROM ${TABLE} WHERE kind <> 'key' AND (${where}) ORDER BY id LIMIT ${MOST + 1}${lock}`,
          [...values],
        ),
      );
    const added = rows.filter((row) => !found.has(row.id));
    for (const row of added) found.set(row.id, row);
    return added;
  };
  const asked = new Set<string>();
  const follow = async (rows: readonly Refusal[]): Promise<void> => {
    if (!rows.length || found.size > MOST) return;
    const ids = rows.map((row) => row.id);
    const events = rows.map((row) => row.eventKey);
    const originals = rows.flatMap((row) => row.originalId ?? []);
    const profiles = rows.filter((row) => {
      const profile = `${row.kind}:${row.identifier}`;
      if ((row.kind !== "contact" && row.kind !== "cio") || asked.has(profile)) return false;
      asked.add(profile);
      return true;
    });
    const links: [string, string[]][] = [
      [among("eventKey", events), events],
      [among("originalId", ids), ids],
      ...(originals.length ? [[among("id", originals), originals] as [string, string[]]] : []),
      ...profiles.map((row): [string, string[]] => [
        "kind = ? AND identifier = ?",
        [row.kind, row.identifier],
      ]),
    ];
    const next: Refusal[] = [];
    await links.reduce(async (before, [where, values]) => {
      await before;
      next.push(...(await read(where, values)));
    }, Promise.resolve());
    await follow(next);
  };
  await follow(await read("kind = 'address' AND identifier = ?", [address]));
  const all = [...found.values()];
  /** One person has one profile in each of our lists. */
  const profilesOf = (kind: string) =>
    new Set(all.filter((row) => row.kind === kind).map((row) => row.identifier)).size;
  return {
    ids: all.map((row) => row.id).toSorted(),
    shared:
      all.length > MOST ||
      profilesOf("cio") > 1 ||
      profilesOf("contact") > 1 ||
      all.some(
        (row) => row.kind === "user" || (row.kind === "address" && row.identifier !== address),
      ),
  };
}

/** Deletes exactly these. The block list has the address from then on. */
export async function deleteRefusals(db: Db, ids: readonly string[]) {
  if (!ids.length) return;
  const [result] = await db.execute(
    {
      sql: `DELETE FROM ${TABLE} WHERE ${among("id", ids)}`,
      timeout: 5000,
    },
    [...ids],
  );
  if (z.object({ affectedRows: z.number() }).parse(result).affectedRows !== ids.length)
    refuse("OLD_SITE_ROWS_CHANGED");
}
