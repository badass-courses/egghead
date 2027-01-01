// Refusals of marketing mail that are still on the list after somebody was deleted. The
// final scan looks for the account id and the address in every text column. A refusal can
// name somebody by neither: only by their contact number, their profile number, or the
// list's own hash of the address. The sealed plan has the rows that were deleted, and
// those say which numbers were theirs. Reads only.
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { date } from "./erasure-cb-date";
import { refuse } from "./erasure-cb-evidence";
import { marketingProfileOwners, type Change, type Column, type Row } from "./erasure-cb-model";
import { deadlineTimeout, queryRows, type Db } from "./erasure-cb-store";

const LIST = "egghead_MarketingOptOut";
/** Its key is the profile number, so a new choice for the same profile looks like the deleted
 * one. Only `refusalsLeft` can tell them apart. */
export const CHOICES = "egghead_MarketingSavedChoice";

/** A click on the site's own unsubscribe page, `source` in `marketing/page-choices.ts`. */
const CLICKED = "mail-page";

const kinds = ["address", "contact", "cio"] as const;
type Names = Record<(typeof kinds)[number], ReadonlySet<string>>;

/** What is left, without a number, a hash or a row's id. */
type Left = {
  kind: string;
  source: string | null;
  at: string;
  /** False: the deletion didn't know this number. Another refusal led to it, so it can be
   * somebody else's. */
  known: boolean;
};

const shown = (rows: readonly Left[]): Left[] =>
  rows.map(({ kind, source, at, known }) => ({ kind, source, at, known }));
const text = (value: unknown) => (typeof value === "string" && value ? [value] : []);
const unique = (rows: readonly Row[], column: string) => [
  ...new Map(rows.map((row) => [JSON.stringify(row[column]), row])).values(),
];

/** What the deleted rows say about the person: how the list can name them. */
async function namesOf(
  person: { hmac: string; changes: readonly Change[] },
  key: string,
  marketingKey: string,
): Promise<Names> {
  const deleted = (table: string) =>
    person.changes.flatMap((change) =>
      change.table === table && change.set === null ? [change.before] : [],
    );
  const users = deleted("egghead_User");
  const stops = deleted(LIST);
  const of = (kind: string) =>
    stops.flatMap((row) => (row["kind"] === kind ? text(row["identifier"]) : []));
  const addresses = await Promise.all(
    users
      .flatMap((row) => text(row["email"]))
      .map(async (email) =>
        // Another address than the blocked one keeps its refusals: see `keepHashes`.
        (await suppressionHmac(email, key)) === person.hmac
          ? [await suppressionHmac(email, marketingKey)]
          : [],
      ),
  );
  return {
    address: new Set(addresses.flat()),
    contact: new Set([
      ...users.flatMap((row) => text(row["legacyContactId"])).map((id) => id.toLowerCase()),
      ...of("contact"),
    ]),
    cio: new Set([...of("cio"), ...deleted(CHOICES).flatMap((row) => text(row["cioId"]))]),
  };
}

export async function refusalsLeft(input: {
  db: Db;
  columns: readonly Column[];
  key: string;
  marketingKey: string | undefined;
  person: { id: string; hmac: string; changes: readonly Change[] };
  /** When they were deleted, on the database's clock. Null: nobody knows exactly. */
  committedAt: string | null;
  /** No request from before the delete is still under way after this long. */
  requestsEndAfterMs: number;
  deadlineAt: number;
}): Promise<{ left: Left[]; later: Left[] }> {
  const { db, columns, marketingKey, person } = input;
  if (!columns.some((column) => column.table === LIST)) return { left: [], later: [] };
  if (!marketingKey) return refuse("MARKETING_LIST_UNAVAILABLE");
  const read = (table: string, column: string, values: readonly string[]) =>
    values.length
      ? queryRows(
          db,
          `SELECT * FROM ${table} WHERE ${column} IN (${values.map(() => "?").join(",")})`,
          [...values],
          deadlineTimeout(input.deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
        )
      : Promise.resolve([]);
  const names = await namesOf(person, input.key, marketingKey);
  const values = (rows: readonly Row[], column: string) => [
    ...new Set(rows.flatMap((row) => text(row[column]))),
  ];
  const hasChoices = columns.some((column) => column.table === CHOICES);
  const choicesOf = (column: string, of: readonly string[]) =>
    hasChoices ? read(CHOICES, column, of) : Promise.resolve([]);

  /** Everything on the list that leads back to these numbers. A refusal can name a number
   * that nobody knew was theirs, and that one can stand in other refusals. So it looks again
   * until no new number turns up: what it didn't say now would be out of reach once the row
   * that leads there is gone. */
  const connected = async (known: Names): Promise<{ stops: Row[]; choices: Row[] }> => {
    const about = await read(LIST, "identifier", [
      ...new Set([...known.address, ...known.contact, ...known.cio]),
    ]);
    const events = await read(LIST, "eventKey", values(about, "eventKey"));
    const all = unique([...about, ...events], "id");
    const owners = marketingProfileOwners(all);
    // Somebody who said no without signing in has no row with their account. Their contact
    // number is still on it. The deleted person's own numbers stay theirs.
    const accounts = await read(
      "egghead_User",
      "legacyContactId",
      [...known.contact].filter((id) => !names.contact.has(id)),
    );
    const living = new Set(values(accounts, "legacyContactId").map((id) => id.toLowerCase()));
    // The pass leaves another member's number alone, so it isn't left over.
    const anothers = (row: Row) => {
      const who = owners.of(row);
      return who !== undefined
        ? !who.has(person.id)
        : row["kind"] === "contact" && text(row["identifier"]).some((id) => living.has(id));
    };
    const named = all.filter(
      (row) =>
        kinds.some(
          (kind) =>
            row["kind"] === kind && text(row["identifier"]).some((id) => known[kind].has(id)),
        ) && !anothers(row),
    );
    const theirEvents = new Set(values(named, "eventKey"));
    const stops = all.filter(
      (row) =>
        named.includes(row) ||
        ((row["kind"] === "contact" || row["kind"] === "cio") &&
          text(row["eventKey"]).some((event) => theirEvents.has(event)) &&
          !anothers(row)),
    );
    const choices = unique(
      [
        ...(await choicesOf("refusalId", values(stops, "id"))),
        ...(await choicesOf("cioId", [...known.cio])),
      ],
      "cioId",
    ).filter((row) => !anothers({ kind: "cio", identifier: row["cioId"] ?? null }));
    // The refusal a choice was saved for can name them by yet another number.
    const savedFor = await read(LIST, "id", values(choices, "refusalId"));
    const numbers = (kind: "contact" | "cio") =>
      values(
        [...stops, ...savedFor].filter((row) => row["kind"] === kind),
        "identifier",
      );
    const next = {
      address: known.address,
      contact: new Set([...known.contact, ...numbers("contact")]),
      cio: new Set([...known.cio, ...numbers("cio"), ...values(choices, "cioId")]),
    };
    return next.contact.size === known.contact.size && next.cio.size === known.cio.size
      ? { stops, choices }
      : connected(next);
  };
  const { stops, choices } = await connected(names);
  // Only the unsubscribe page writes down when somebody really clicked. An import's or a
  // report's time can be the moment it was saved, for a refusal from before the delete.
  const clicked = new Set(
    values(
      stops.filter((row) => row["source"] === CLICKED),
      "eventKey",
    ),
  );
  // The link in an old mail goes on working. Somebody who uses it after they were deleted
  // says no again, and that stays.
  const deletedAt = date(input.committedAt);
  const isLater = (row: Row) => {
    const said = date(row["refusedAt"]);
    return (
      text(row["eventKey"]).some((event) => clicked.has(event)) &&
      deletedAt !== null &&
      said !== null &&
      said > deletedAt + input.requestsEndAfterMs
    );
  };
  // A choice has the time it was read, also for an old refusal. It goes with its refusal.
  const laterIds = new Set(values(stops.filter(isLater), "id"));
  const found = [
    ...stops.map((row) => ({
      isLater: isLater(row),
      known: kinds.some(
        (kind) => row["kind"] === kind && text(row["identifier"]).some((id) => names[kind].has(id)),
      ),
      kind: z.string().parse(row["kind"]),
      source: z.string().parse(row["source"]),
      at: z.string().parse(row["refusedAt"]),
    })),
    ...choices.map((row) => ({
      isLater: text(row["refusalId"]).some((id) => laterIds.has(id)),
      known: text(row["cioId"]).some((id) => names.cio.has(id)),
      kind: "saved-choice",
      source: null,
      at: z.string().parse(row["readAt"]),
    })),
  ].toSorted((a, b) => a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind));
  return {
    left: shown(found.filter((row) => !row.isLater)),
    later: shown(found.filter((row) => row.isLater)),
  };
}
