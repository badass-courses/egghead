// Refusals of marketing mail that are still on the list after somebody was deleted. The
// final scan looks for the account id and the address in every text column. A refusal can
// name somebody by neither: only by their contact number, their profile number, or the
// list's own hash of the address. The sealed plan has the rows that were deleted, and
// those say which numbers were theirs. The same goes for the shortcuts from old mails to a
// contact number: they have hashes only. Reads only.
import { createHash } from "node:crypto";
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { contactHash, linkTable } from "../apps/web/src/old-mail/identity";
import { oldMailSources } from "../apps/web/src/old-mail/stops";
import { date } from "./erasure-cb-date";
import { openedContacts } from "./erasure-cb-delivery-links";
import { refuse } from "./erasure-cb-evidence";
import { marketingProfileOwners, type Change, type Column, type Row } from "./erasure-cb-model";
import { deadlineTimeout, queryRows, type Db } from "./erasure-cb-store";

const LIST = "egghead_MarketingOptOut";
const CHOICES = "egghead_MarketingSavedChoice";
/** A row that comes back can have the key of the deleted one: a new choice for the same
 * profile, or a shortcut that an import loads again. Only `refusalsLeft` can say what it is. */
export const SAME_KEY_AGAIN: ReadonlySet<string> = new Set([CHOICES, linkTable]);

/** The sources that write down when somebody clicked: our own unsubscribe page, `source` in
 * `marketing/page-choices.ts`, and the links in old mails, `oldMailSources` in `old-mail/stops.ts`. */
const CLICKED: ReadonlySet<unknown> = new Set(["mail-page", ...Object.values(oldMailSources)]);

const kinds = ["address", "contact", "cio"] as const;
type Names = Record<(typeof kinds)[number], ReadonlySet<string>>;

/** What is left, without a number, an address or its hash. */
type Left = {
  /** Finds exactly this row again, see `rowCode`. */
  row: string;
  kind: string;
  source: string | null;
  at: string;
  /** False: the deletion didn't know this number. Another refusal led to it, so it can be
   * somebody else's. */
  known: boolean;
};
/** A shortcut from an old mail that is left. `unsure` can be somebody else's. */
type Link = { row: string; whose: "theirs" | "unsure" };
/** A row that names them, but not as theirs for sure: a later line names another member, or
 * only a mail to their address knew the number. The pass leaves these alone, so they are no
 * fault. Somebody has to find out whose they are, so they are never left out without a word. */
type Disputed = {
  row: string;
  kind: string;
  source: string | null;
  at: string | null;
  /** Who else has the number: a member by a line on the list, another account, or nobody. */
  claimedBy: "member" | "account" | null;
};
type Found = {
  left: Left[];
  later: Left[];
  links: Link[];
  disputed: Disputed[];
  /** False: no deleted account had the blocked address, so nobody could look for the list's
   * own hash of it. */
  addressSearched: boolean;
};

const numberOf = (row: Row) => JSON.stringify([row["kind"], row["identifier"]]);
const shown = (rows: readonly Left[]): Left[] =>
  rows.map(({ row, kind, source, at, known }) => ({ row, kind, source, at, known }));
/** Kind, source and time can fit more than one row: an import gives many lines the same time.
 * In SQL it's `LEFT(SHA2(<column>, 256), 16)`. The columns are `id` on the list, a random
 * one, `refusalId` of a saved choice and `deliveryHash` of a shortcut. */
const rowCode = (value: unknown) =>
  createHash("sha256").update(z.string().parse(value)).digest("hex").slice(0, 16);
const numbered = (row: Row) => row["kind"] === "contact" || row["kind"] === "cio";
/** A saved choice as the list would name its profile. */
const profileOf = (row: Row): Row => ({ kind: "cio", identifier: row["cioId"] ?? null });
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
    // The pass deletes an address refusal only for the blocked address.
    address: new Set([...addresses.flat(), ...of("address")]),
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
}): Promise<Found> {
  const { db, columns, marketingKey, person } = input;
  const has = (table: string) => columns.some((column) => column.table === table);
  if (![LIST, CHOICES, linkTable].some(has))
    return { left: [], later: [], links: [], disputed: [], addressSearched: true };
  if (!marketingKey) return refuse("MARKETING_LIST_UNAVAILABLE");
  const read = (table: string, column: string, values: readonly string[]) =>
    values.length && has(table)
      ? queryRows(
          db,
          `SELECT * FROM ${table} WHERE ${column} IN (${values.map(() => "?").join(",")})`,
          [...values],
          deadlineTimeout(input.deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
        )
      : Promise.resolve([]);
  const names = await namesOf(person, input.key, marketingKey);
  const deleted = (name: string) =>
    person.changes.flatMap(({ table, before }) => (table === name ? [before] : []));
  // An operator's link to the deleted person is gone with them. It still says whose the number
  // was. A line that names another member since then doesn't change that, only an operator's
  // link to that member does.
  const checkedTheirs = new Set(
    deleted(LIST)
      .filter((row) => row["source"] === "operator-link" && row["kind"] !== "user")
      .map(numberOf),
  );
  const ownersOf = (owners: ReturnType<typeof marketingProfileOwners>, row: Row) =>
    checkedTheirs.has(numberOf(row)) ? owners.checked(row) : owners.of(row);
  const values = (rows: readonly Row[], column: string) => [
    ...new Set(rows.flatMap((row) => text(row[column]))),
  ];
  // An operator looked and linked the number to somebody else. Nobody has to look again.
  const settled = (owners: ReturnType<typeof marketingProfileOwners>, row: Row) => {
    const who = owners.checked(row);
    return who !== undefined && !who.has(person.id);
  };
  // A report that comes again saves its rows under the key of the deleted ones, and a choice
  // for the deleted refusal, also for a number that the deletion didn't know.
  const gone = person.changes.flatMap(({ table, set, before }) =>
    table === LIST && set === null ? [before] : [],
  );
  const goneEvents = values(gone, "eventKey");
  const goneIds = values(gone, "id");

  // Only these pages write down when somebody really clicked. An import's or a
  // report's time can be the moment it was saved, for a refusal from before the delete.
  // The link in an old mail goes on working. Somebody who uses it after they were deleted
  // says no again, and that stays.
  const deletedAt = date(input.committedAt);
  const isAfter = (at: Parameters<typeof date>[0]) => {
    const said = date(at);
    return deletedAt !== null && said !== null && said > deletedAt + input.requestsEndAfterMs;
  };
  /** The ids of what somebody said later: a click, and what was saved for it. Each row has to
   * be as new as the click. An old one under the same key is still an old one. */
  const saidLater = (rows: readonly Row[]): ReadonlySet<string> => {
    const late = rows.filter((row) => isAfter(row["refusedAt"]));
    const clicked = new Set(
      values(
        late.filter((row) => CLICKED.has(row["source"])),
        "eventKey",
      ),
    );
    return new Set(
      values(
        late.filter((row) => text(row["eventKey"]).some((event) => clicked.has(event))),
        "id",
      ),
    );
  };
  // A choice has the time it was read, also for an old refusal. So that alone says nothing.
  const choiceIsLater = (row: Row, later: ReadonlySet<string>) =>
    isAfter(row["readAt"]) && text(row["refusalId"]).some((id) => later.has(id));

  /** Everything on the list that leads back to these numbers. A refusal can name a number
   * that nobody knew was theirs, and that one can stand in other refusals. So it looks again
   * until no new number turns up: what it didn't say now would be out of reach once the row
   * that leads there is gone. */
  const connected = async (
    known: Names,
  ): Promise<{
    stops: Row[];
    choices: Row[];
    contacts: ReadonlySet<string>;
    later: ReadonlySet<string>;
    inDoubt: { stops: Row[]; choices: Row[] };
  }> => {
    const about = await read(LIST, "identifier", [
      ...new Set([...known.address, ...known.contact, ...known.cio]),
    ]);
    const events = await read(LIST, "eventKey", [
      ...new Set([...values(about, "eventKey"), ...goneEvents]),
    ]);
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
      const who = ownersOf(owners, row);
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
    const inEvent = (row: Row, of: ReadonlySet<string>) =>
      text(row["eventKey"]).some((event) => of.has(event));
    const theirEvents = new Set([...values(named, "eventKey"), ...goneEvents]);
    // The pass cuts another address loose from their event, unless another member is in it.
    // So one that is there again came later.
    const shared = new Set(
      values(
        all.filter((row) => row["kind"] === "user" && row["identifier"] !== person.id),
        "eventKey",
      ),
    );
    const again = new Set(goneEvents.filter((event) => !shared.has(event)));
    const stops = all.filter(
      (row) =>
        named.includes(row) ||
        (row["kind"] === "address" && inEvent(row, again)) ||
        (numbered(row) && inEvent(row, theirEvents) && !anothers(row)),
    );
    const everyChoice = unique(
      [
        ...(await read(CHOICES, "refusalId", [...new Set([...values(stops, "id"), ...goneIds])])),
        ...(await read(CHOICES, "cioId", [...known.cio])),
      ],
      "cioId",
    );
    const choices = everyChoice.filter((row) => !anothers(profileOf(row)));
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
    if (next.contact.size !== known.contact.size || next.cio.size !== known.cio.size)
      return connected(next);
    const reasons = await read(LIST, "id", values(everyChoice, "refusalId"));
    const later = saidLater(unique([...all, ...savedFor, ...reasons], "id"));
    const theirNumber = (row: Row) =>
      numbered(row) &&
      text(row["identifier"]).some((id) =>
        names[row["kind"] === "cio" ? "cio" : "contact"].has(id),
      );
    const inDoubt = (row: Row) => anothers(row) && !settled(owners, row);
    const ids = new Set([...goneIds, ...values(stops, "id")]);
    const savedForIds = new Set(values(choices, "refusalId"));
    return {
      stops,
      choices,
      contacts: known.contact,
      later,
      inDoubt: {
        // Beside a row of theirs too, also if the pass left it as that other member's.
        stops: all.filter(
          (row) =>
            numbered(row) &&
            (theirNumber(row) ||
              inEvent(row, theirEvents) ||
              text(row["id"]).some((id) => savedForIds.has(id))) &&
            inDoubt(row),
        ),
        choices: everyChoice.filter(
          (row) =>
            inDoubt(profileOf(row)) &&
            (theirNumber(profileOf(row)) || text(row["refusalId"]).some((id) => ids.has(id))),
        ),
      },
    };
  };
  const { stops, choices, contacts, later, inDoubt } = await connected(names);

  /** A shortcut has no time and no text. Loading an old export again can bring it back. */
  const linksLeft = async (): Promise<{
    links: Link[];
    disputed: Disputed[];
    mailed: readonly string[];
    listed: ReadonlySet<string>;
  }> => {
    const former = deleted("egghead_MemberEmailChange").flatMap((row) => text(row["oldHmac"]));
    const byAddress = await read(linkTable, "blockHash", [...new Set([person.hmac, ...former])]);
    // A deleted shortcut can be the only thing that knew its number. An import leaves that one
    // out, by its blocked address, but not another with the same number. These numbers stay
    // out of the search for refusals: for the pass too, a shortcut proves nothing about one.
    const goneLinks = deleted(linkTable);
    // Somebody else can have a former address by now, so only mail to the blocked one proves
    // a number.
    const toBlocked = goneLinks.filter((row) => row["blockHash"] === person.hmac);
    // But any of them can lead to a refusal that somebody has to look at.
    const mailed = openedContacts([...goneLinks, ...byAddress]);
    const numbers = [...new Set([...contacts, ...mailed])];
    const hashOf = (id: string) => contactHash(marketingKey, id);
    const goneHashes = values(goneLinks, "contactHash");
    const byNumber = await read(linkTable, "contactHash", [
      ...new Set([...numbers.map(hashOf), ...goneHashes, ...values(byAddress, "contactHash")]),
    ]);
    const rows = unique([...byAddress, ...byNumber], "deliveryHash");
    // As in the pass: a number that another member has now, or that an operator has linked to
    // one, is that member's. So is its shortcut, whatever address the mail went to.
    const accounts = await read("egghead_User", "legacyContactId", numbers);
    const about = await read(LIST, "identifier", numbers);
    const all = unique(
      [...about, ...(await read(LIST, "eventKey", values(about, "eventKey")))],
      "id",
    );
    const owners = marketingProfileOwners(all);
    // A deleted refusal is enough to keep a shortcut theirs: with it still there, the pass
    // would delete the shortcut, whoever else a later line names.
    const provenTheirs = new Set(
      deleted(LIST)
        .filter((row) => row["kind"] === "contact")
        .map(numberOf),
    );
    const whoseNumber = (row: Row) =>
      provenTheirs.has(numberOf(row)) ? owners.checked(row) : owners.of(row);
    const anothers = new Set([
      ...values(accounts, "legacyContactId").map((id) => hashOf(id.toLowerCase())),
      ...about
        .filter((row) => {
          const who = row["kind"] === "contact" ? whoseNumber(row) : undefined;
          return who?.size === 1 && !who.has(person.id);
        })
        .flatMap((row) => text(row["identifier"]).map(hashOf)),
    ]);
    const own = new Set([...[...names.contact].map(hashOf), ...values(toBlocked, "contactHash")]);
    const hashIn = (row: Row, of: ReadonlySet<string>) =>
      text(row["contactHash"]).some((hash) => of.has(hash));
    const namesThem = (row: Row) => row["blockHash"] === person.hmac || hashIn(row, own);
    const left = rows.filter((row) => !hashIn(row, anothers));
    const settledHashes = new Set(
      numbers.filter((id) => settled(owners, { kind: "contact", identifier: id })).map(hashOf),
    );
    const onAccount = new Set(
      values(accounts, "legacyContactId").map((id) => hashOf(id.toLowerCase())),
    );
    const doubtful = rows.filter((row) => hashIn(row, anothers) && !hashIn(row, settledHashes));
    return {
      links: left.map((row) => ({
        row: rowCode(row["deliveryHash"]),
        whose: namesThem(row) ? "theirs" : "unsure",
      })),
      listed: new Set(values([...left, ...doubtful], "deliveryHash")),
      disputed: doubtful.map((row) => ({
        row: rowCode(row["deliveryHash"]),
        kind: "shortcut",
        source: null,
        at: null,
        claimedBy: hashIn(row, onAccount) ? "account" : "member",
      })),
      mailed,
    };
  };
  const shortcuts = await linksLeft();

  /** Every row in doubt, and everything that such a row leads to: once it's settled and gone,
   * nobody could find the rest any more. It stops at a number that an operator has linked to
   * somebody else, and at one on another account. */
  const disputes = async (): Promise<Disputed[]> => {
    const spread = async (
      rows: readonly Row[],
      saved: readonly Row[],
    ): Promise<{
      rows: readonly Row[];
      saved: readonly Row[];
      all: Row[];
      onAccount: Names["contact"];
    }> => {
      const kindOf = (kind: string) =>
        values(
          rows.filter((row) => row["kind"] === kind),
          "identifier",
        );
      const accounts = await read("egghead_User", "legacyContactId", kindOf("contact"));
      const onAccount = new Set(values(accounts, "legacyContactId").map((id) => id.toLowerCase()));
      const about = await read(LIST, "identifier", [
        ...new Set([...kindOf("contact"), ...kindOf("cio"), ...values(saved, "cioId")]),
      ]);
      const events = await read(LIST, "eventKey", [
        ...new Set(values([...rows, ...about], "eventKey")),
      ]);
      const savedFor = await read(LIST, "id", values(saved, "refusalId"));
      const all = unique([...rows, ...about, ...events, ...savedFor], "id");
      const owners = marketingProfileOwners(all);
      const leading = rows.filter((row) => !settled(owners, row));
      const ledBy = new Set([
        ...leading
          .filter((row) => !text(row["identifier"]).some((id) => onAccount.has(id)))
          .map(numberOf),
        ...saved.map((row) => numberOf(profileOf(row))),
      ]);
      const inEvents = new Set(values(leading, "eventKey"));
      const reasons = new Set(values(saved, "refusalId"));
      const nextRows = unique(
        [
          ...rows,
          ...all.filter(
            (row) =>
              numbered(row) &&
              (ledBy.has(numberOf(row)) ||
                text(row["eventKey"]).some((event) => inEvents.has(event)) ||
                text(row["id"]).some((id) => reasons.has(id))),
          ),
        ],
        "id",
      );
      const nextSaved = unique(
        [
          ...saved,
          ...(await read(CHOICES, "refusalId", values(leading, "id"))),
          ...(await read(
            CHOICES,
            "cioId",
            values(
              leading.filter((row) => row["kind"] === "cio"),
              "identifier",
            ),
          )),
        ],
        "cioId",
      );
      return nextRows.length === rows.length && nextSaved.length === saved.length
        ? { rows, saved, all, onAccount }
        : spread(nextRows, nextSaved);
    };
    // For the pass a mail proves nothing about a refusal, so what only it leads to stays.
    const mailed = (await read(LIST, "identifier", shortcuts.mailed)).filter(numbered);
    const { rows, saved, all, onAccount } = await spread(
      unique([...inDoubt.stops, ...mailed], "id"),
      inDoubt.choices,
    );
    const owners = marketingProfileOwners(all);
    const said = saidLater(all);
    const reported = new Set(values(stops, "id"));
    const reportedChoices = new Set(values(choices, "cioId"));
    const claimedBy = (row: Row): Disputed["claimedBy"] => {
      if ([...(owners.of(row) ?? [])].some((member) => member !== person.id)) return "member";
      return text(row["identifier"]).some((id) => onAccount.has(id)) ? "account" : null;
    };
    const openRows = rows.filter((row) => !settled(owners, row));
    const more = openRows.filter(
      (row) => row["kind"] === "contact" && claimedBy(row) !== "account",
    );
    const byHash = new Map(
      more.flatMap((row) =>
        text(row["identifier"]).map(
          (id) => [contactHash(marketingKey, id), claimedBy(row)] as const,
        ),
      ),
    );
    const links = (await read(linkTable, "contactHash", [...byHash.keys()])).filter(
      (row) => !text(row["deliveryHash"]).some((id) => shortcuts.listed.has(id)),
    );
    const dated = [
      ...openRows
        .filter((row) => !text(row["id"]).some((id) => reported.has(id) || said.has(id)))
        .map((row) => ({
          row: rowCode(row["id"]),
          kind: z.string().parse(row["kind"]),
          source: z.string().parse(row["source"]),
          at: z.string().parse(row["refusedAt"]),
          claimedBy: claimedBy(row),
        })),
      ...saved
        .filter(
          (row) =>
            !settled(owners, profileOf(row)) &&
            !choiceIsLater(row, said) &&
            !text(row["cioId"]).some((id) => reportedChoices.has(id)),
        )
        .map((row) => ({
          row: rowCode(row["refusalId"]),
          kind: "saved-choice",
          source: null,
          at: z.string().parse(row["readAt"]),
          claimedBy: claimedBy(profileOf(row)),
        })),
    ].toSorted((a, b) => a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind));
    return [
      ...dated,
      ...links.map((row) => ({
        row: rowCode(row["deliveryHash"]),
        kind: "shortcut",
        source: null,
        at: null,
        claimedBy: text(row["contactHash"]).map((hash) => byHash.get(hash) ?? null)[0] ?? null,
      })),
    ];
  };
  const found = [
    ...stops.map((row) => ({
      isLater: text(row["id"]).some((id) => later.has(id)),
      known: kinds.some(
        (kind) => row["kind"] === kind && text(row["identifier"]).some((id) => names[kind].has(id)),
      ),
      row: rowCode(row["id"]),
      kind: z.string().parse(row["kind"]),
      source: z.string().parse(row["source"]),
      at: z.string().parse(row["refusedAt"]),
    })),
    ...choices.map((row) => ({
      isLater: choiceIsLater(row, later),
      known: text(row["cioId"]).some((id) => names.cio.has(id)),
      row: rowCode(row["refusalId"]),
      kind: "saved-choice",
      source: null,
      at: z.string().parse(row["readAt"]),
    })),
  ].toSorted((a, b) => a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind));
  return {
    left: shown(found.filter((row) => !row.isLater)),
    later: shown(found.filter((row) => row.isLater)),
    links: shortcuts.links,
    disputed: [...(await disputes()), ...shortcuts.disputed],
    addressSearched: names.address.size > 0,
  };
}
