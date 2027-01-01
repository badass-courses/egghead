import { openedContacts } from "./erasure-cb-delivery-links";
import { contactHash, linkTable } from "../apps/web/src/old-mail/identity";
// Refusals of marketing mail (egghead_MarketingOptOut) for somebody who only ever had an
// account on the old site, and the choices saved before we stopped their mail
// (egghead_MarketingSavedChoice). They have no member id here, so only their address leads
// to the refusals, and only the refusals to the choices. The links are the ones the erasure
// pass follows (apps/web/src/marketing/README.md).
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { markerMatches, markerSql } from "../apps/web/src/marketing/marker";
import { refuse } from "./erasure-cb-evidence";
import { marketingListFits, type Column } from "./erasure-cb-model";
import { queryRows, type Db } from "./erasure-cb-store";

const TABLE = "egghead_MarketingOptOut";
const CHOICES = "egghead_MarketingSavedChoice";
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
const choiceSchema = z.object({ cioId: z.string(), refusalId: z.string() });
type Choice = z.infer<typeof choiceSchema>;

const among = (column: string, values: readonly string[]) =>
  `${column} IN (${values.map(() => "?").join(", ")})`;

/** The list's own key, exactly when the database has the list. As in the pass. */
export function refusalKey(columns: readonly Column[], env: NodeJS.ProcessEnv, key: string) {
  const own =
    env["EGGHEAD_MARKETING_OPT_OUT"] === "true" ? env["EGGHEAD_MARKETING_HMAC_KEY"] : undefined;
  const usable = own !== undefined && own !== "" && own === own.trim() && own !== key;
  if (!marketingListFits(columns, usable)) refuse("MARKETING_LIST_UNAVAILABLE");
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
 * Every refusal and every saved choice that hangs together with this address, and whether
 * anybody else's does too: a member's, another address's, a second profile's of one kind,
 * or one id that too many share. Then a person has to say whose is whose.
 */
export async function readRefusals(
  db: Db,
  columns: readonly Column[],
  key: string | null,
  email: string,
  lock: "" | " FOR UPDATE" = "",
): Promise<{
  readonly ids: readonly string[];
  /** The profiles whose saved choices these are. */
  readonly choices: readonly string[];
  readonly shared: boolean;
}> {
  if (key === null) return { ids: [], choices: [], shared: false };
  const hasChoices = columns.some((column) => column.table === CHOICES);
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
  const choices = new Map<string, Choice>();
  const readChoices = async (rows: readonly Refusal[]) => {
    if (!hasChoices) return [];
    const refusals = rows.map((row) => row.id);
    const profiles = rows.filter((row) => row.kind === "cio").map((row) => row.identifier);
    // One at a time, so that each is found by its own index and locks only that.
    const byRefusal = await queryRows(
      db,
      `SELECT cioId, refusalId FROM ${CHOICES} WHERE ${among("refusalId", refusals)} ORDER BY cioId LIMIT ${MOST + 1}${lock}`,
      refusals,
    );
    const byProfile = profiles.length
      ? await queryRows(
          db,
          `SELECT cioId, refusalId FROM ${CHOICES} WHERE ${among("cioId", profiles)} ORDER BY cioId${lock}`,
          profiles,
        )
      : [];
    const added = z
      .array(choiceSchema)
      .parse([...byRefusal, ...byProfile])
      .filter((row) => !choices.has(row.cioId));
    for (const row of added) choices.set(row.cioId, row);
    return added;
  };
  const asked = new Set<string>();
  const follow = async (rows: readonly Refusal[]): Promise<void> => {
    if (!rows.length || found.size > MOST || choices.size > MOST) return;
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
    // The list can say more about a choice's profile and about the refusal it was saved for.
    await (
      await readChoices(rows)
    ).reduce(async (before, choice) => {
      await before;
      next.push(...(await read("id = ?", [choice.refusalId])));
      next.push(...(await read("kind = 'cio' AND identifier = ?", [choice.cioId])));
    }, Promise.resolve());
    await follow(next);
  };
  await follow(await read("kind = 'address' AND identifier = ?", [address]));
  const all = [...found.values()];
  // Mail to this address was stopped for every profile that had it. So a choice saved for
  // the address's own refusal is theirs like that refusal, however many profiles there are.
  const byAddress = new Set(all.filter((row) => row.kind === "address").map((row) => row.id));
  const linked = [...choices.values()].filter((choice) => !byAddress.has(choice.refusalId));
  /** Otherwise one person has one profile in each of our lists. */
  const profilesOf = (kind: string) =>
    new Set([
      ...all.filter((row) => row.kind === kind).map((row) => row.identifier),
      ...(kind === "cio" ? linked.map((choice) => choice.cioId) : []),
    ]).size;
  return {
    ids: all.map((row) => row.id).toSorted(),
    choices: [...choices.keys()].toSorted(),
    shared:
      all.length > MOST ||
      choices.size > MOST ||
      profilesOf("cio") > 1 ||
      profilesOf("contact") > 1 ||
      all.some(
        (row) => row.kind === "user" || (row.kind === "address" && row.identifier !== address),
      ),
  };
}

// Only the person's own login and unshared contact addresses reach here.
// A contact found here can have earlier deliveries to an older address.
// It proves nothing about ownership of any refusal.
export async function readDeliveryLinks(
  db: Db,
  columns: readonly Column[],
  hashes: string[],
  key: string | null,
  lock: "" | " FOR UPDATE",
) {
  if (!columns.some((c) => c.table === linkTable)) return [];
  if (key === null) refuse("MARKETING_LIST_UNAVAILABLE");
  const read = (column: string, values: string[]) =>
    queryRows(db, `SELECT * FROM ${linkTable} WHERE ${among(column, values)}${lock}`, values);
  const matches = await read("blockHash", hashes);
  const contacts = openedContacts(matches);
  const protectedHashes = new Set<string>();
  if (contacts.length) {
    const linked = await queryRows(
      db,
      `SELECT p.identifier AS contact FROM ${TABLE} p
      JOIN ${TABLE} u ON u.eventKey=p.eventKey AND u.kind='user' AND u.originalId IS NULL
      JOIN egghead_User m ON m.id=u.identifier
      WHERE p.kind='contact' AND ${among("p.identifier", contacts)}${lock}`,
      contacts,
    );
    const accounts = await queryRows(
      db,
      `SELECT legacyContactId AS contact FROM egghead_User WHERE ${among("legacyContactId", contacts)}${lock}`,
      contacts,
    );
    for (const row of [...accounts, ...linked])
      protectedHashes.add(contactHash(key, z.string().parse(row["contact"])));
  }
  const rows = z
    .array(z.object({ deliveryHash: z.string(), contactHash: z.string().nullable() }))
    .parse(matches)
    .filter((r) => !r.contactHash || !protectedHashes.has(r.contactHash));
  const own = [...new Set(rows.flatMap((r) => r.contactHash ?? []))];
  const others = own.length ? await read("contactHash", own) : [];
  return [
    ...new Set([
      ...rows.map((r) => r.deliveryHash),
      ...others.map((r) => z.string().parse(r["deliveryHash"])),
    ]),
  ].toSorted();
}

/** Deletes exactly these. The block list has the address from then on. */
export async function deleteRefusals(
  db: Db,
  {
    ids,
    choices,
    links,
  }: {
    readonly links: readonly string[];
    readonly ids: readonly string[];
    readonly choices: readonly string[];
  },
) {
  const exactly = async (table: string, column: string, values: readonly string[]) => {
    if (!values.length) return;
    const [result] = await db.execute(
      { sql: `DELETE FROM ${table} WHERE ${among(column, values)}`, timeout: 5000 },
      [...values],
    );
    if (z.object({ affectedRows: z.number() }).parse(result).affectedRows !== values.length)
      refuse("OLD_SITE_ROWS_CHANGED");
  };
  await exactly(linkTable, "deliveryHash", links);
  await exactly(CHOICES, "cioId", choices);
  await exactly(TABLE, "id", ids);
}
