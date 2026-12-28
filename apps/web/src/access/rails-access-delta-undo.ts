// Puts back what an access import changed, in small transactions.
//
// What comes back is access. Grants the import added are deleted and seats it added are
// ended, but the people and teams it created stay: without a grant they give nothing, the
// next import finds them again by their Rails id, and somebody may have bought something
// with such an account since.
//
// The order means nobody who has access both before and after the import is without it at
// any point where the run can stop:
//   1. give:   rows whose old state gives more. Everybody then has the best of both states.
//   2. swap:   rows that give access before and after, but to other people or to something
//              else. All of them that reach the same people go in one transaction.
//   3. rest:   rows whose old state gives less or the same.
//   4. remove: what the import added.
//
// Which rows are left is read from the database every time. Nothing else has to be right
// to carry on after a stop.
import { eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { organizationMemberships, users } from "../db/schema";
import { blockListLookup } from "./blocked-people";
import { membershipGrants, SUBSCRIPTION_SOURCE_TYPE } from "./rails-access-delta";
import {
  readRows,
  rowHash,
  rowHashWithoutSignIn,
  rowKey,
  serial,
  type RowImage,
  type UndoRow,
} from "./rails-access-delta-rollback";
import {
  addressBlocked,
  assertOrganizationNotAdopted,
  assertSourceNotAdopted,
  readBlockList,
  readHandedOver,
  SUPPRESSION_KEY,
  type EggheadDatabase,
  type Reader,
} from "./rails-access-delta-store";

/** PlanetScale ends a transaction after 20 seconds; see the timings in scripts/access-delta.md. */
export const UNDO_BATCH_SIZE = 10;
/** One transaction may be bigger than a batch for people whose rows belong together. */
export const UNDO_MAX_GROUP = 40;

const USER = "egghead_User";
const SEAT = "egghead_OrganizationMembership";
const GRANT = "egghead_Entitlement";
/** What the import writes as `memberRoleClearedBy` when it ends a seat. */
const CLEARED_BY = "rails_access_delta";

export const UNDO_STEPS = ["give", "swap", "rest", "remove"] as const;
export type UndoStep = (typeof UNDO_STEPS)[number];
export type RowRef = Pick<UndoRow, "table" | "id">;
export type UndoRefusal =
  /** Neither as before the import nor as the import left it. */
  | "changed"
  /** CourseBuilder runs this team now. */
  | "team_handed_over"
  /** Somebody else has the address this person had. */
  | "address_taken"
  /** Too many rows that would have to be put back at once. */
  | "group_too_large";
/** Somebody on the block list: `less` was put back because it only takes access away. */
export type BlockedRow = RowRef & { readonly restored: "less" | "nothing" };

export interface UndoCheck {
  readonly rows: number;
  /** As before the import. */
  readonly done: number;
  readonly open: Readonly<Record<UndoStep, number>>;
  readonly blocked: readonly BlockedRow[];
  /** People and teams the import created, which stay. */
  readonly stay: readonly RowRef[];
  readonly refused: readonly (RowRef & { readonly reason: UndoRefusal })[];
  readonly largestGroup: number;
}

export interface UndoBatch {
  readonly batch: number;
  readonly step: UndoStep;
  readonly rows: number;
  /** Wall time of the transaction, commit included. */
  readonly ms: number;
}

export interface UndoProgress {
  readonly batches: readonly UndoBatch[];
  /** Rows put back by this run. */
  readonly written: number;
  readonly left: number;
  readonly blocked: readonly BlockedRow[];
}

/** A row moved while the undo ran. Its batch wrote nothing; the ones before it stay. */
export class UndoRowChangedError extends Error {
  override readonly name = "UndoRowChangedError";
}

type Kind = "restore" | "delete" | "end_seat" | "stays";
type State = "done" | "open" | "changed";
interface Planned {
  readonly row: UndoRow;
  readonly now: RowImage;
  readonly step: UndoStep;
  /** The old state gives less than the row does now. */
  readonly takes: boolean;
}

function kindOf(row: UndoRow): Kind {
  if (row.before !== null) return "restore";
  if (row.table === GRANT) return "delete";
  return row.table === SEAT ? "end_seat" : "stays";
}

function text(value: unknown) {
  return typeof value === "string" && value !== "" ? value : null;
}

function record(value: unknown): RowImage {
  return z.record(z.string(), z.unknown()).catch({}).parse(value);
}

function timeOf(value: unknown) {
  const at = text(value);
  if (at === null) return null;
  const ms = Date.parse(`${at.replace(" ", "T")}Z`);
  if (Number.isNaN(ms)) throw new Error("a stored time does not parse; refusing to guess");
  return ms;
}

/** Only a sign-in since the import: `emailVerified` got a date, or a later one. */
function signedInSince(row: UndoRow, now: RowImage) {
  if (row.table !== USER || row.before === null) return false;
  const [was, is] = [timeOf(row.before["emailVerified"]), timeOf(now["emailVerified"])];
  return is !== null && (was === null || is > was);
}

function isBefore(row: UndoRow, now: RowImage | null) {
  if (rowHash(now) === rowHash(row.before)) return true;
  return (
    now !== null &&
    row.before !== null &&
    signedInSince(row, now) &&
    rowHashWithoutSignIn(now) === rowHashWithoutSignIn(row.before)
  );
}

function isAfter(row: UndoRow, now: RowImage | null) {
  if (row.afterSha256 !== undefined && rowHash(now) === row.afterSha256) return true;
  return (
    now !== null &&
    signedInSince(row, now) &&
    rowHashWithoutSignIn(now) === row.afterWithoutSignInSha256
  );
}

/** A seat the import added and this undo ended, as `membership_revoke` leaves one. */
function isEnded(row: UndoRow, now: RowImage) {
  const { memberRoleClearedBy, ...fields } = record(now["fields"]);
  if (memberRoleClearedBy !== CLEARED_BY || fields["hasAccountMemberRole"] !== false) return false;
  return rowHash({ ...now, fields: { ...fields, hasAccountMemberRole: true } }) === row.afterSha256;
}

function stateOf(row: UndoRow, now: RowImage | null): State {
  const kind = kindOf(row);
  if (kind === "stays") return "done";
  if (isBefore(row, now)) return "done";
  if (kind === "end_seat" && now !== null) {
    if (isEnded(row, now)) return "done";
    // A seat that never gave access: nothing to end.
    if (isAfter(row, now) && !membershipGrants({ fields: record(now["fields"]) })) return "done";
  }
  return isAfter(row, now) ? "open" : "changed";
}

const NEVER = Number.NEGATIVE_INFINITY;

/** What a row gives, and until when. The same reading as `ACCESS_ENTITLEMENT_ROWS_SQL`. */
function gives(table: UndoRow["table"], image: RowImage, nowMs: number) {
  const nothing = { until: NEVER, what: "" };
  if (table === SEAT) {
    return membershipGrants({ fields: record(image["fields"]) })
      ? {
          until: Number.POSITIVE_INFINITY,
          what: JSON.stringify([image["userId"], image["organizationId"]]),
        }
      : nothing;
  }
  if (table !== GRANT || image["deletedAt"] !== null) return nothing;
  const until = timeOf(image["expiresAt"]) ?? Number.POSITIVE_INFINITY;
  if (until <= nowMs) return nothing;
  const metadata = record(image["metadata"]);
  return {
    until,
    what: JSON.stringify([
      image["userId"],
      image["organizationId"],
      image["entitlementType"],
      ...["sellableId", "sellableType", "restrictedToCountry"].map((key) => metadata[key] ?? null),
    ]),
  };
}

function planned(row: UndoRow, now: RowImage, nowMs: number): Planned {
  if (row.before === null) return { row, now, step: "remove", takes: true };
  const is = gives(row.table, now, nowMs);
  const was = gives(row.table, row.before, nowMs);
  const swaps = is.until !== NEVER && was.until !== NEVER && is.what !== was.what;
  return {
    row,
    now,
    step: swaps ? "swap" : was.until > is.until ? "give" : "rest",
    takes: !swaps && was.until < is.until,
  };
}

function chunks<T>(items: readonly T[], size: number) {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );
}

const imagesOf = ({ row, now }: Pick<Planned, "row" | "now">) =>
  row.before === null ? [now] : [now, row.before];
const textsIn = (images: readonly RowImage[], column: string) =>
  images.flatMap((image) => text(image[column]) ?? []);

/**
 * The rows of the swap step that must change at the same moment: they share a person or a
 * team, also through somebody who has a seat in the team of a grant.
 */
async function swapGroups(db: Reader, swaps: readonly Planned[], rows: readonly UndoRow[]) {
  const teams = new Set(
    swaps.flatMap((item) =>
      item.row.table === GRANT ? textsIn(imagesOf(item), "organizationId") : [],
    ),
  );
  const seats = await chunks([...teams], 500).reduce<Promise<[string, string][]>>(
    async (previous, ids) => {
      const before = await previous;
      const found = await db
        .select({
          organizationId: organizationMemberships.organizationId,
          userId: organizationMemberships.userId,
        })
        .from(organizationMemberships)
        .where(inArray(organizationMemberships.organizationId, ids));
      return [
        ...before,
        ...found.map((seat): [string, string] => [seat.organizationId ?? "", seat.userId]),
      ];
    },
    Promise.resolve([]),
  );
  // Seats as they will be again: their team may be another one now.
  for (const row of rows) {
    const team = text(row.before?.["organizationId"]);
    const person = text(row.before?.["userId"]);
    if (row.table === SEAT && team !== null && person !== null && teams.has(team))
      seats.push([team, person]);
  }
  const membersOf = new Map<string, string[]>();
  for (const [team, person] of seats) membersOf.set(team, [...(membersOf.get(team) ?? []), person]);

  const groups: { readonly keys: Set<string>; readonly items: Planned[] }[] = [];
  for (const item of swaps) {
    const images = imagesOf(item);
    const itemTeams = textsIn(images, "organizationId");
    const people = [
      ...textsIn(images, "userId"),
      ...(item.row.table === GRANT ? itemTeams.flatMap((team) => membersOf.get(team) ?? []) : []),
    ];
    const merged = {
      keys: new Set([
        ...itemTeams.map((id) => `team ${id}`),
        ...people.map((id) => `person ${id}`),
      ]),
      items: [item],
    };
    for (const group of groups.filter(({ keys }) =>
      [...keys].some((key) => merged.keys.has(key)),
    )) {
      groups.splice(groups.indexOf(group), 1);
      for (const key of group.keys) merged.keys.add(key);
      merged.items.unshift(...group.items);
    }
    groups.push(merged);
  }
  return groups.map(({ items }) => items);
}

/** Whole groups, filled up to the batch size; a bigger group is a batch of its own. */
function packGroups(groups: readonly (readonly Planned[])[], size: number) {
  const batches: Planned[][] = [];
  for (const group of groups) {
    const last = batches.at(-1);
    if (last !== undefined && last.length + group.length <= size) last.push(...group);
    else batches.push([...group]);
  }
  return batches;
}

interface Person {
  readonly emails: readonly string[];
  readonly railsUserId: string | null;
}
type IsBlocked = (person: Person) => Promise<boolean>;
/** The addresses people had before the import, by account. */
type FormerEmails = ReadonlyMap<string, string>;

function formerEmailsIn(rows: readonly UndoRow[]): FormerEmails {
  return new Map(
    rows.flatMap((row): [string, string][] => {
      const email = row.table === USER ? text(row.before?.["email"]) : null;
      return email === null ? [] : [[row.id, email]];
    }),
  );
}

/** Whom a row is about, with every address of theirs. Null when it names nobody. */
function personOf(
  item: Pick<Planned, "row" | "now">,
  accounts: ReadonlyMap<string, { readonly email: string; readonly railsUserId: string | null }>,
  formerEmails: FormerEmails,
): Person | null {
  const images = imagesOf(item);
  if (item.row.table === USER)
    return {
      emails: images.map((image) => text(image["email"]) ?? ""),
      railsUserId: text(item.now["legacyRailsUserId"]),
    };
  const ids = [...new Set(textsIn(images, "userId"))];
  if (ids.length === 0) return null;
  const named = images.flatMap(
    (image) =>
      text(record(image["metadata"])["railsUserId"]) ??
      text(record(image["fields"])["legacyRailsUserId"]) ??
      [],
  );
  return {
    // An account that is gone has no address to look up, and that is never permission.
    emails: ids.flatMap((id) => [accounts.get(id)?.email ?? "", formerEmails.get(id) ?? []].flat()),
    railsUserId: named[0] ?? accounts.get(ids[0] ?? "")?.railsUserId ?? null,
  };
}

async function readAccounts(db: Reader, items: readonly Pick<Planned, "row" | "now">[]) {
  const ids = [...new Set(items.flatMap((item) => textsIn(imagesOf(item), "userId")))];
  const accounts = new Map<string, { email: string; railsUserId: string | null }>();
  await serial(chunks(ids, 500), async (chunk) => {
    const found = await db
      .select({ id: users.id, email: users.email, railsUserId: users.legacyRailsUserId })
      .from(users)
      .where(inArray(users.id, chunk));
    for (const { id, email, railsUserId } of found) accounts.set(id, { email, railsUserId });
  });
  return accounts;
}

/** The restores of people on the block list. What the import added is removed for them too. */
async function blockedAmong(
  db: Reader,
  items: readonly Planned[],
  formerEmails: FormerEmails,
  isBlocked: IsBlocked,
) {
  const restores = items.filter((item) => item.row.before !== null);
  const accounts = await readAccounts(db, restores);
  const blocked = new Map<string, BlockedRow>();
  await serial(restores, async (item) => {
    const person = personOf(item, accounts, formerEmails);
    if (person === null || !(await isBlocked(person))) return;
    const { table, id } = item.row;
    blocked.set(rowKey(item.row), { table, id, restored: item.takes ? "less" : "nothing" });
  });
  return blocked;
}

function suppressionKey() {
  const key = process.env[SUPPRESSION_KEY];
  if (!key) throw new Error("Erasure suppression key missing; access undo refused");
  return key;
}

async function addressesTaken(db: Reader, items: readonly Planned[]) {
  const wanted = items.flatMap((item) => {
    const email = item.row.table === USER ? text(item.row.before?.["email"]) : null;
    return email === null || email === item.now["email"] ? [] : [{ id: item.row.id, email }];
  });
  const taken = new Set<string>();
  // One address a query: the column's own collation says who has it.
  await serial(wanted, async ({ id, email }) => {
    const holders = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (holders.some((holder) => holder.id !== id)) taken.add(id);
  });
  return taken;
}

interface Prepared {
  readonly check: UndoCheck;
  readonly batches: readonly { readonly step: UndoStep; readonly rows: readonly UndoRow[] }[];
}

/** Reads every row and writes nothing. Lists everything that stands in the way, not the first. */
async function prepare(
  db: Reader,
  rows: readonly UndoRow[],
  size: { readonly batch: number; readonly group: number },
  nowMs: number,
): Promise<Prepared> {
  const key = suppressionKey();
  const found = await readRows(db, rows);
  const items: Planned[] = [];
  const refused: { table: UndoRow["table"]; id: string; reason: UndoRefusal }[] = [];
  const refuse = ({ table, id }: RowRef, reason: UndoRefusal) =>
    refused.push({ table, id, reason });
  let done = 0;
  for (const row of rows) {
    const now = found.get(rowKey(row)) ?? null;
    const state = stateOf(row, now);
    if (state === "changed") refuse(row, "changed");
    else if (state === "open" && now !== null) items.push(planned(row, now, nowMs));
    else if (kindOf(row) !== "stays") done++;
  }

  const lookup = blockListLookup(await readBlockList(db), key, Date.now());
  const blocked = await blockedAmong(
    db,
    items,
    formerEmailsIn(rows),
    async ({ emails, railsUserId }) => {
      const verdicts = await Promise.all(
        emails.map(async (email) =>
          normalizeSuppressionEmail(email) === "" ? "blocked" : lookup(email, railsUserId),
        ),
      );
      return verdicts.includes("blocked");
    },
  );
  const open = items.filter(({ row }) => blocked.get(rowKey(row))?.restored !== "nothing");

  const handedOver = await readHandedOver(db);
  const adopted = {
    teams: new Set(handedOver.map((team) => team.organizationId)),
    plans: new Set(handedOver.map((team) => team.sourceId)),
  };
  const taken = await addressesTaken(db, open);
  for (const item of open) {
    const touch = teamsOf([item]);
    if (
      touch.organizations.some((id) => adopted.teams.has(id)) ||
      touch.sources.some((id) => adopted.plans.has(id))
    )
      refuse(item.row, "team_handed_over");
    if (item.row.table === USER && taken.has(item.row.id)) refuse(item.row, "address_taken");
  }

  const inStep = (step: UndoStep) => open.filter((item) => item.step === step);
  const groups = await swapGroups(db, inStep("swap"), rows);
  for (const { row } of groups.filter((group) => group.length > size.group).flat())
    refuse(row, "group_too_large");
  const batches = UNDO_STEPS.flatMap((step) =>
    (step === "swap" ? packGroups(groups, size.batch) : chunks(inStep(step), size.batch)).map(
      (batch) => ({ step, rows: batch.map(({ row }) => row) }),
    ),
  );
  return {
    check: {
      rows: rows.length,
      done,
      open: {
        give: inStep("give").length,
        swap: inStep("swap").length,
        rest: inStep("rest").length,
        remove: inStep("remove").length,
      },
      blocked: [...blocked.values()],
      stay: rows
        .filter((row) => kindOf(row) === "stays" && found.has(rowKey(row)))
        .map(({ table, id }) => ({ table, id })),
      refused,
      largestGroup: Math.max(0, ...groups.map((group) => group.length)),
    },
    batches,
  };
}

/** The teams and Rails plans these rows are in, now and before the import. */
function teamsOf(items: readonly Pick<Planned, "row" | "now">[]) {
  const images = items.flatMap((item) => (item.row.table === USER ? [] : imagesOf(item)));
  return {
    organizations: [...new Set(textsIn(images, "organizationId"))].toSorted(),
    sources: [
      ...new Set(
        textsIn(
          images.filter((image) => image["sourceType"] === SUBSCRIPTION_SOURCE_TYPE),
          "sourceId",
        ),
      ),
    ].toSorted(),
  };
}

type Columns = ReadonlyMap<UndoRow["table"], ReadonlySet<string>>;

/** Every column MySQL lets us write; it fills the generated ones itself. */
async function writableColumns(db: Reader, rows: readonly UndoRow[]): Promise<Columns> {
  const columns = new Map<UndoRow["table"], ReadonlySet<string>>();
  await serial([...new Set(rows.map((row) => row.table))], async (table) => {
    const [found] = await db.execute(sql`SHOW COLUMNS FROM ${sql.identifier(table)}`);
    columns.set(
      table,
      new Set(
        z
          .array(z.object({ Field: z.string(), Extra: z.string() }))
          .parse(found)
          .filter((column) => !/(?:VIRTUAL|STORED) GENERATED/.test(column.Extra))
          .map((column) => column.Field),
      ),
    );
  });
  return columns;
}

async function writeRow(db: Reader, { row, now }: Planned, columns: Columns) {
  const table = sql.identifier(row.table);
  if (row.before === null) {
    await db.execute(
      row.table === GRANT
        ? sql`DELETE FROM ${table} WHERE id = ${row.id}`
        : // The same write as `membership_revoke`: the next import opens the seat again.
          sql`UPDATE ${table} SET fields = JSON_SET(COALESCE(fields, JSON_OBJECT()), '$.hasAccountMemberRole', CAST('false' AS JSON), '$.memberRoleClearedBy', ${CLEARED_BY}) WHERE id = ${row.id}`,
    );
    return;
  }
  const keep = signedInSince(row, now) ? "emailVerified" : null;
  const assignments = Object.entries(row.before)
    .filter(([column]) => column !== "id" && column !== keep && columns.get(row.table)?.has(column))
    .map(
      ([column, value]) =>
        sql`${sql.identifier(column)} = ${value !== null && typeof value === "object" ? JSON.stringify(value) : value}`,
    );
  await db.execute(sql`UPDATE ${table} SET ${sql.join(assignments, sql`, `)} WHERE id = ${row.id}`);
}

/**
 * One transaction. Locks follow the import's own order: the Rails plans, the rows, then the
 * teams' subscriptions. Every row is looked at again once it is locked.
 */
async function writeBatch(
  db: EggheadDatabase,
  rows: readonly UndoRow[],
  columns: Columns,
  formerEmails: FormerEmails,
  nowMs: number,
) {
  const key = suppressionKey();
  return db.transaction(async (tx) => {
    const unlocked = await readRows(tx, rows);
    const withNow = (found: ReadonlyMap<string, RowImage>) =>
      rows.flatMap((row) => {
        const now = found.get(rowKey(row));
        return now === undefined ? [] : [{ row, now }];
      });
    const checked = teamsOf(withNow(unlocked));
    await serial(checked.sources, (sourceId) => assertSourceNotAdopted(tx, sourceId));
    const locked = await readRows(tx, rows, true);
    const touched = teamsOf(withNow(locked));
    if (touched.sources.some((id) => !checked.sources.includes(id)))
      throw new UndoRowChangedError("a grant moved to another plan while the undo ran");
    await serial(touched.organizations, (id) => assertOrganizationNotAdopted(tx, id));

    const open: Planned[] = [];
    for (const row of rows) {
      const now = locked.get(rowKey(row)) ?? null;
      const state = stateOf(row, now);
      if (state === "changed")
        throw new UndoRowChangedError(`${row.table}/${row.id} changed while the undo ran`);
      if (state === "open" && now !== null) open.push(planned(row, now, nowMs));
    }
    const blocked = await blockedAmong(tx, open, formerEmails, async ({ emails, railsUserId }) => {
      const verdicts = await Promise.all(
        [...new Set(emails)].map((email) => addressBlocked(tx, email, railsUserId, key)),
      );
      return verdicts.includes(true);
    });
    const writes = open.filter(({ row }) => blocked.get(rowKey(row))?.restored !== "nothing");
    await serial(writes, (item) => writeRow(tx, item, columns));
    const written = await readRows(
      tx,
      writes.map(({ row }) => row),
    );
    for (const { row } of writes)
      if (stateOf(row, written.get(rowKey(row)) ?? null) !== "done")
        throw new Error(`${row.table}/${row.id} did not come back as it was; nothing written`);
    return { written: writes.length, blocked: [...blocked.values()] };
  });
}

export interface UndoOptions {
  readonly batchSize?: number;
  readonly maxGroup?: number;
  /** Stop after this many committed batches; the same call goes on from there. */
  readonly maxBatches?: number;
  readonly now?: () => number;
  /** Before the first batch and after each committed one. For people; no later run reads it. */
  readonly onProgress?: (progress: UndoProgress) => Promise<void>;
}

function sizes(options: UndoOptions) {
  return {
    batch: Math.max(1, options.batchSize ?? UNDO_BATCH_SIZE),
    group: options.maxGroup ?? UNDO_MAX_GROUP,
  };
}

/** What an undo would do now. Writes nothing. */
export async function checkUndo(
  db: EggheadDatabase,
  rows: readonly UndoRow[],
  options: UndoOptions = {},
): Promise<UndoCheck> {
  return (await prepare(db, rows, sizes(options), (options.now ?? Date.now)())).check;
}

export interface UndoResult {
  readonly start: UndoCheck;
  readonly progress: UndoProgress;
  /** The same check once more, after the last batch. Null when it stopped before that. */
  readonly end: UndoCheck | null;
}

/** Puts the rows back. Writes nothing at all when the check at the start refuses a row. */
export async function undoImport(
  db: EggheadDatabase,
  rows: readonly UndoRow[],
  options: UndoOptions = {},
): Promise<UndoResult> {
  const nowMs = (options.now ?? Date.now)();
  const { check: start, batches } = await prepare(db, rows, sizes(options), nowMs);
  const blocked = new Map(start.blocked.map((row) => [rowKey(row), row]));
  const total = batches.reduce((sum, batch) => sum + batch.rows.length, 0);
  let progress: UndoProgress = { batches: [], written: 0, left: total, blocked: start.blocked };
  if (start.refused.length > 0) return { start, progress, end: null };

  const columns = await writableColumns(db, rows);
  const formerEmails = formerEmailsIn(rows);
  const todo = batches.slice(0, options.maxBatches ?? batches.length);
  await options.onProgress?.(progress);
  await serial(todo, async ({ step, rows: batch }) => {
    const from = performance.now();
    const result = await writeBatch(db, batch, columns, formerEmails, nowMs);
    for (const row of result.blocked) blocked.set(rowKey(row), row);
    progress = {
      batches: [
        ...progress.batches,
        {
          batch: progress.batches.length + 1,
          step,
          rows: batch.length,
          ms: Math.round(performance.now() - from),
        },
      ],
      written: progress.written + result.written,
      left: progress.left - batch.length,
      blocked: [...blocked.values()],
    };
    await options.onProgress?.(progress);
  });
  if (todo.length < batches.length) return { start, progress, end: null };
  return { start, progress, end: await checkUndo(db, rows, options) };
}
