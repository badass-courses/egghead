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

/** What is left, without a number, a hash or a row's id. */
type Left = { kind: string; source: string | null; at: string };

const text = (value: unknown) => (typeof value === "string" && value ? [value] : []);

/** What the deleted rows say about the person: how the list can name them. */
async function namesOf(
  person: { hmac: string; changes: readonly Change[] },
  key: string,
  marketingKey: string,
) {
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
  const profilesIn = (rows: readonly Row[]) =>
    values(
      rows.filter((row) => row["kind"] === "contact" || row["kind"] === "cio"),
      "identifier",
    );
  const hasChoices = columns.some((column) => column.table === CHOICES);
  const choicesOf = (column: string, of: readonly string[]) =>
    hasChoices ? read(CHOICES, column, of) : Promise.resolve([]);

  const direct = await read(LIST, "identifier", [
    ...new Set([...names.address, ...names.contact, ...names.cio]),
  ]);
  // The other rows of the same refusals, and the choices saved for any of them. They can
  // lead to a profile that nobody knew was theirs.
  const sameEvents = await read(LIST, "eventKey", values(direct, "eventKey"));
  const saved = await choicesOf("refusalId", values([...direct, ...sameEvents], "id"));
  // Everything the list has about those profiles: whose they are can stand in another refusal.
  const about = await read(LIST, "identifier", [
    ...new Set([...profilesIn(sameEvents), ...values(saved, "cioId"), ...names.cio]),
  ]);
  const theirEvents = await read(LIST, "eventKey", values(about, "eventKey"));
  const stops = [
    ...new Map(
      [...direct, ...sameEvents, ...about, ...theirEvents].map((row) => [
        JSON.stringify(row["id"]),
        row,
      ]),
    ).values(),
  ];
  const owners = marketingProfileOwners(stops);
  // The pass leaves another member's number alone, so it isn't left over.
  const anothers = (row: Row) => {
    const who = owners.of(row);
    return who !== undefined && !who.has(person.id);
  };
  const named = stops.filter(
    (row) =>
      (["address", "contact", "cio"] as const).some(
        (kind) => row["kind"] === kind && text(row["identifier"]).some((id) => names[kind].has(id)),
      ) && !anothers(row),
  );
  const events = new Set(values(named, "eventKey"));
  const theirs = stops.filter(
    (row) =>
      named.includes(row) ||
      ((row["kind"] === "contact" || row["kind"] === "cio") &&
        text(row["eventKey"]).some((event) => events.has(event)) &&
        !anothers(row)),
  );
  const ids = new Set(values(theirs, "id"));
  const profiles = [
    ...new Set([
      ...names.cio,
      ...values(
        theirs.filter((row) => row["kind"] === "cio"),
        "identifier",
      ),
    ]),
  ];
  const choices = new Map(
    [
      ...saved.filter((row) => text(row["refusalId"]).some((id) => ids.has(id))),
      ...(await choicesOf("cioId", profiles)),
    ]
      .filter((row) => !anothers({ kind: "cio", identifier: row["cioId"] ?? null }))
      .map((row) => [JSON.stringify(row["cioId"]), row]),
  );
  const found = [
    ...theirs.map((row) => ({
      kind: z.string().parse(row["kind"]),
      source: z.string().parse(row["source"]),
      at: z.string().parse(row["refusedAt"]),
    })),
    ...[...choices.values()].map((row) => ({
      kind: "saved-choice",
      source: null,
      at: z.string().parse(row["readAt"]),
    })),
  ].toSorted((a, b) => a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind));
  // The link in an old mail goes on working. Somebody who uses it after they were deleted
  // says no again, and that stays. The row says when they said it, not when it was saved.
  const deletedAt = date(input.committedAt);
  const isLater = ({ at }: Left) => {
    const said = date(at);
    return deletedAt !== null && said !== null && said > deletedAt + input.requestsEndAfterMs;
  };
  return { left: found.filter((row) => !isLater(row)), later: found.filter(isLater) };
}
