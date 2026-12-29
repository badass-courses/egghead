// Puts back what an access import changed, in small transactions.
//
// What comes back is access. Grants the import added are deleted and seats it added are
// ended, but the people and teams it created stay: without a grant they give nothing, the
// next import finds them again by their Rails id, and somebody may have bought something
// with such an account since.
//
// The order means nobody who has access both before and after the import is without it at
// any point where the run can stop:
//   1. close:  seats the import opened for somebody on the block list. Nothing stays for
//              their sake, and this way they don't get what comes back for their team.
//   2. give:   rows whose old state gives more. Everybody then has the best of both states.
//   3. swap:   rows that give access before and after, but to other people or to something
//              else. All of them that reach the same people go in one transaction.
//   4. rest:   rows whose old state gives less or the same.
//   5. remove: grants the import added, and only then the seats it opened. A grant that is
//              renewed until its turn then still finds the seat it needs.
//
// A row that somebody changed since the import stays as it is now: the grant writer moves
// an end at every renewal, and its date is the newest there is. If it now gives less than
// before the import, the people it reaches lose nothing in this undo: they get what gives
// more, and keep everything else.
//
// Which rows are left is read from the database every time. Nothing else has to be right
// to carry on after a stop.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { entitlements, organizationMemberships, users } from "../db/schema";
import { blockListLookup } from "./blocked-people";
import {
  membershipGrants,
  opPerson,
  SUBSCRIPTION_SOURCE_TYPE,
  type DeltaOp,
} from "./rails-access-delta";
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
  assertOrganizationNotAdopted,
  assertSourceNotAdopted,
  HandedOverConflictError,
  peopleBlocked,
  readBlockList,
  readHandedOver,
  SUPPRESSION_KEY,
  type EggheadDatabase,
  type ListedPerson,
  type Reader,
} from "./rails-access-delta-store";

/** PlanetScale ends a transaction after 20 seconds; see the timings in scripts/access-delta.md. */
export const UNDO_BATCH_SIZE = 10;
/** One transaction may be bigger than a batch for people whose rows belong together. */
export const UNDO_MAX_GROUP = 40;
/** How often in a row it looks at everything again, without one batch written in between. */
export const UNDO_MAX_RESTARTS = 5;

const USER = "egghead_User";
const SEAT = "egghead_OrganizationMembership";
const GRANT = "egghead_Entitlement";
/** What the import writes as `memberRoleClearedBy` when it ends a seat. */
const CLEARED_BY = "rails_access_delta";

export const UNDO_STEPS = ["close", "give", "swap", "rest", "remove"] as const;
export type UndoStep = (typeof UNDO_STEPS)[number];
export type RowRef = Pick<UndoRow, "table" | "id">;
/** Why a row stays as it is now. */
export type LeftReason =
  /** Neither as before the import nor as the import left it. */
  | "changed"
  /** CourseBuilder runs this team now. */
  | "team_handed_over"
  /** Somebody else has the address this person had. */
  | "address_taken"
  /** A seat the import opened, in a team with a live grant that this undo doesn't settle. */
  | "in_use";
export interface LeftRow extends RowRef {
  readonly reason: LeftReason;
  /** It gave more, or something else, before the import: somebody could be missing that. */
  readonly gaveMore: boolean;
  /** It is about somebody on the block list. */
  readonly blocked: boolean;
}
/** `blocked`: it names somebody on the block list, and stays for a colleague of theirs. */
export type KeptRow = RowRef & { readonly blocked: boolean };
export type UndoRefusal =
  /** Too many rows that would have to be put back at once. */
  "group_too_large";
/**
 * Somebody on the block list. `less`: their old state is back, because it only takes away
 * what the import gave. `nothing`: it would give them something, so the row stays.
 */
export type BlockedRow = RowRef & { readonly restored: "less" | "nothing" };

export interface UndoCheck {
  readonly rows: number;
  /** As before the import. */
  readonly done: number;
  readonly open: Readonly<Record<UndoStep, number>>;
  /** Rows that stay as they are now. Those that gave more before the import come first. */
  readonly left: readonly LeftRow[];
  /** Rows that would take something from somebody who doesn't get all they had back. They stay too. */
  readonly kept: readonly KeptRow[];
  /** Everybody the import touched, and those of them with a row in `left` or `kept`. */
  readonly people: { readonly all: number; readonly leftAlone: number };
  /** The accounts it takes for somebody on the block list. A person checks them first. */
  readonly blockedPeople: readonly string[];
  readonly blocked: readonly BlockedRow[];
  /** Open seats of people on the block list, in teams with a live grant after this undo. */
  readonly blockedSeats: readonly RowRef[];
  /**
   * Other open seats and live grants of people on the block list, as before the import: they
   * were put back before that person came onto the list, or they only got shorter.
   */
  readonly blockedStillIn: readonly RowRef[];
  /** Grants whose old end came after the import and has passed by now. They come back ended. */
  readonly endedSince: readonly RowRef[];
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

/** Everything is as before the import, apart from the people and teams that stay. */
function isAsBefore(check: UndoCheck) {
  return (
    [check.refused, check.left, check.kept, check.blockedSeats, check.blockedStillIn].every(
      (rows) => rows.length === 0,
    ) &&
    Object.values(check.open).every((count) => count === 0) &&
    // `less` is their old state, so that is as before too. `blockedStillIn` has it when it runs.
    check.blocked.every((row) => row.restored === "less")
  );
}

/**
 * The command's exit code when nothing broke. 0: a check, so the real run can start (it can
 * still leave rows alone, the first line says how many), or everything is as before.
 * 1: refused, nothing written. 2: finished, and a person has to look. 3: stopped with rows
 * left.
 */
export function undoExitCode(
  start: UndoCheck,
  /** `null`: it stopped before the end. `"check"`: it was only a check. */
  end: UndoCheck | null | "check",
): 0 | 1 | 2 | 3 {
  if (start.refused.length > 0) return 1;
  if (end === "check") return 0;
  if (end === null) return 3;
  return isAsBefore(end) ? 0 : 2;
}

/** Something moved while the undo ran. That batch wrote nothing; the ones before it stay. */
export class UndoRowChangedError extends Error {
  override readonly name = "UndoRowChangedError";
}
/** It kept moving, so the undo gave up. The batches before it stay. */
export class UndoStoppedError extends Error {
  override readonly name = "UndoStoppedError";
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
  const takes = !swaps && was.until < is.until;
  const endsSeat = takes && row.table === SEAT;
  return {
    row,
    now,
    step: swaps ? "swap" : was.until > is.until ? "give" : endsSeat ? "remove" : "rest",
    takes,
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

interface Seat {
  readonly id: string;
  readonly userId: string;
  /** The row as it is now, or as this undo puts it back. */
  readonly at: "now" | "before";
  readonly isOpen: boolean;
}
type MembersOf = ReadonlyMap<string, readonly Seat[]>;

const isOpenSeat = (fields: unknown) => membershipGrants({ fields: record(fields) });

/** The seats in the teams of these grants, now and before the import. */
async function readMembers(
  db: Reader,
  grants: readonly (readonly RowImage[])[],
  rows: readonly UndoRow[],
): Promise<MembersOf> {
  const teams = new Set(grants.flatMap((images) => textsIn(images, "organizationId")));
  const membersOf = new Map<string, Seat[]>();
  const add = (team: string, seat: Seat) =>
    membersOf.set(team, [...(membersOf.get(team) ?? []), seat]);
  await serial(chunks([...teams], 500), async (ids) => {
    const found = await db
      .select({
        id: organizationMemberships.id,
        organizationId: organizationMemberships.organizationId,
        userId: organizationMemberships.userId,
        fields: organizationMemberships.fields,
      })
      .from(organizationMemberships)
      .where(inArray(organizationMemberships.organizationId, ids));
    for (const { id, organizationId, userId, fields } of found)
      add(organizationId ?? "", { id, userId, at: "now", isOpen: isOpenSeat(fields) });
  });
  // Seats as they will be again: their team may be another one now.
  for (const { table, id, before } of rows) {
    const team = text(before?.["organizationId"]);
    const userId = text(before?.["userId"]);
    if (table === SEAT && team !== null && userId !== null && teams.has(team))
      add(team, { id, userId, at: "before", isOpen: isOpenSeat(before?.["fields"]) });
  }
  return membersOf;
}

/** Everybody a seat or grant reaches in these states. A grant also reaches its whole team. */
function peopleIn(table: UndoRow["table"], images: readonly RowImage[], membersOf: MembersOf) {
  if (table === USER) return [];
  return [
    ...textsIn(images, "userId"),
    ...(table === GRANT
      ? textsIn(images, "organizationId").flatMap((team) =>
          (membersOf.get(team) ?? []).map((seat) => seat.userId),
        )
      : []),
  ];
}

/**
 * The rows of the swap step that must change at the same moment: they share a person or a
 * team, also through somebody who has a seat in the team of a grant.
 */
function swapGroups(swaps: readonly Planned[], membersOf: MembersOf) {
  const groups: { readonly keys: Set<string>; readonly items: Planned[] }[] = [];
  for (const item of swaps) {
    const images = imagesOf(item);
    const merged = {
      keys: new Set([
        ...textsIn(images, "organizationId").map((id) => `team ${id}`),
        ...peopleIn(item.row.table, images, membersOf).map((id) => `person ${id}`),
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

type IsBlocked = (people: readonly ListedPerson[]) => Promise<readonly boolean[]>;
type InState = Pick<Left, "row" | "now">;

/** What an account goes by: every address and every Rails id. */
interface Names {
  readonly emails: Set<string>;
  readonly railsUserIds: Set<string>;
}
type NamesOf = ReadonlyMap<string, Names>;

/**
 * What the import's plan and its rows know of each account, before and after. The undo takes
 * some of it away again, and a later look, a batch, or a later run has to find the same
 * people on the block list as the first look did.
 */
function namesIn(ops: readonly DeltaOp[], items: readonly InState[]): NamesOf {
  const namesOf = new Map<string, Names>();
  const add = (userId: string | null, email: string | null, railsUserId: string | null) => {
    if (userId === null) return;
    const names = namesOf.get(userId) ?? { emails: new Set(), railsUserIds: new Set() };
    if (email !== null) names.emails.add(email);
    if (railsUserId !== null) names.railsUserIds.add(railsUserId);
    namesOf.set(userId, names);
  };
  for (const op of ops) {
    const { userId, railsUserId } = opPerson(op);
    add(userId, op.kind === "user_email_update" ? text(op.email) : null, text(railsUserId));
  }
  for (const item of items)
    for (const image of statesOf(item)) {
      if (item.row.table === USER)
        add(item.row.id, text(image["email"]), text(image["legacyRailsUserId"]));
      else {
        add(text(image["userId"]), null, text(record(image["metadata"])["railsUserId"]));
        add(text(image["userId"]), null, text(record(image["fields"])["legacyRailsUserId"]));
      }
    }
  return namesOf;
}

/** The accounts a row names, now or before. */
const namedIn = (item: InState) =>
  item.row.table === USER ? [item.row.id] : textsIn(statesOf(item), "userId");

/** Which of these accounts belong to somebody on the block list, by any address or Rails id. */
async function blockedAccounts(
  db: Reader,
  ids: readonly string[],
  namesOf: NamesOf,
  isBlocked: IsBlocked,
): Promise<ReadonlySet<string>> {
  const wanted = [...new Set(ids)];
  const accounts = new Map<string, { email: string; railsUserId: string | null }>();
  await serial(chunks(wanted, 500), async (chunk) => {
    const found = await db
      .select({ id: users.id, email: users.email, railsUserId: users.legacyRailsUserId })
      .from(users)
      .where(inArray(users.id, chunk));
    for (const { id, email, railsUserId } of found) accounts.set(id, { email, railsUserId });
  });
  const verdicts = await isBlocked(
    wanted.map((id) => {
      const [account, names] = [accounts.get(id), namesOf.get(id)];
      const railsUserIds = new Set(
        [account?.railsUserId ?? [], ...(names?.railsUserIds ?? [])].flat(),
      );
      return {
        // An account that is gone has no address to look up, and that is never permission.
        emails: [...new Set([account?.email ?? "", ...(names?.emails ?? [])])],
        railsUserIds: railsUserIds.size === 0 ? [null] : [...railsUserIds],
      };
    }),
  );
  return new Set(wanted.filter((_, index) => verdicts[index]));
}

/**
 * The seats a grant finds in its team in this state, once the undo is through. A row of the
 * import counts as it was before, and one that stays or was never touched as it is now.
 */
function holdersOf(
  grant: RowImage | null,
  membersOf: MembersOf,
  seatIds: ReadonlySet<string>,
  staying: ReadonlySet<string>,
): readonly Seat[] {
  const isPutBack = ({ id }: Seat) => seatIds.has(id) && !staying.has(rowKey({ table: SEAT, id }));
  return textsIn(grant === null ? [] : [grant], "organizationId").flatMap((team) =>
    (membersOf.get(team) ?? []).filter(
      (seat) => seat.isOpen && (seat.at === "before") === isPutBack(seat),
    ),
  );
}

/**
 * The restores about somebody on the block list. Only the old state counts: taking a row
 * from them to give it back to somebody else is fine. A grant that names only a team is
 * about them when everybody with a seat there is on the list: else the others need it.
 */
function blockedAmong(
  items: readonly Planned[],
  blockedIds: ReadonlySet<string>,
  holders: (item: InState) => readonly Seat[],
) {
  const isAbout = (item: Planned) => {
    const named =
      item.row.table === USER
        ? [item.row.id]
        : textsIn(item.row.before === null ? [] : [item.row.before], "userId");
    if (named.length > 0) return named.some((id) => blockedIds.has(id));
    const seats = item.row.table === GRANT ? holders(item) : [];
    return seats.length > 0 && seats.every((seat) => blockedIds.has(seat.userId));
  };
  return new Map(
    items
      .filter((item) => item.row.before !== null && isAbout(item))
      .map((item): [string, BlockedRow] => [
        rowKey(item.row),
        Object.assign(refOf(item), { restored: item.takes ? "less" : "nothing" } as const),
      ]),
  );
}

function suppressionKey() {
  const key = process.env[SUPPRESSION_KEY];
  if (!key) throw new Error("Erasure suppression key missing; access undo refused");
  return key;
}

/** The people whose old address nobody else has, or only somebody this undo moves before them. */
async function addressesFree(db: Reader, items: readonly Planned[]) {
  const wanted = items.flatMap((item) => {
    const email = item.row.table === USER ? text(item.row.before?.["email"]) : null;
    return email === null || email === item.now["email"] ? [] : [{ id: item.row.id, email }];
  });
  const holders = new Map<string, string[]>();
  // One address a query: the column's own collation says who has it.
  await serial(wanted, async ({ id, email }) => {
    const found = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    holders.set(
      id,
      found.flatMap((holder) => (holder.id === id ? [] : [holder.id])),
    );
  });
  const free = new Set<string>();
  let before = -1;
  while (before !== free.size) {
    before = free.size;
    for (const { id } of wanted)
      if ((holders.get(id) ?? []).every((holder) => free.has(holder))) free.add(id);
  }
  return { free: [...free], taken: new Set(wanted.flatMap(({ id }) => (free.has(id) ? [] : id))) };
}

/** The live grants of these teams, by team. */
async function liveGrants(db: Reader, teams: readonly string[], nowMs: number, lock: boolean) {
  const byTeam = new Map<string, readonly string[]>();
  await serial(chunks([...new Set(teams)].toSorted(), 500), async (ids) => {
    const query = db
      .select({
        id: entitlements.id,
        organizationId: entitlements.organizationId,
        expiresAt: entitlements.expiresAt,
      })
      .from(entitlements)
      .where(and(inArray(entitlements.organizationId, ids), isNull(entitlements.deletedAt)));
    for (const { id, organizationId, expiresAt } of await (lock ? query.for("share") : query))
      if (organizationId !== null && (expiresAt === null || expiresAt.getTime() > nowMs))
        byTeam.set(organizationId, [...(byTeam.get(organizationId) ?? []), id]);
  });
  return byTeam;
}

/** The team in which this undo ends a seat that is open now, or null. */
function teamLeft(item: Planned) {
  if (item.row.table !== SEAT || !isOpenSeat(item.now["fields"])) return null;
  const { before } = item.row;
  const isSame =
    before !== null &&
    isOpenSeat(before["fields"]) &&
    ["userId", "organizationId"].every((column) => before[column] === item.now[column]);
  return isSame ? null : text(item.now["organizationId"]);
}

/** That team has a live grant the undo doesn't settle. A blocked person's seat ends anyway. */
function leavesTeamInUse(
  item: Planned,
  live: ReadonlyMap<string, readonly string[]>,
  isSettled: (grantId: string) => boolean,
  isBlockedId: (id: string) => boolean,
) {
  const team = teamLeft(item);
  if (team === null || isBlockedId(text(item.now["userId"]) ?? "")) return false;
  return (live.get(team) ?? []).some((id) => !isSettled(id));
}

const idsIn = (rows: readonly UndoRow[], table: UndoRow["table"]) =>
  new Set(rows.flatMap((row) => (row.table === table ? [row.id] : [])));

const refOf = ({ row: { table, id } }: { readonly row: UndoRow }): RowRef => ({ table, id });

interface Batch {
  readonly step: UndoStep;
  readonly rows: readonly UndoRow[];
  /** What else covers the people this batch takes something from. */
  readonly reliesOn: readonly UndoRow[];
}
/** What a batch has to know of the whole undo. */
interface Whole {
  readonly all: readonly UndoRow[];
  readonly nowMs: number;
  /** For the block list. The rows of one batch may not have the address or id that is on it. */
  readonly namesOf: NamesOf;
  /** The keys of the import's rows that stay as they are now, whatever the reason. */
  readonly staying: ReadonlySet<string>;
  /** Who was on the block list at this look. Only to notice who has come off it since. */
  readonly wereBlocked: ReadonlySet<string>;
}
interface Prepared {
  readonly whole: Whole;
  readonly check: UndoCheck;
  readonly batches: readonly Batch[];
}

const rowsIn = (batches: Prepared["batches"]) =>
  batches.reduce((sum, batch) => sum + batch.rows.length, 0);

/** A row in the state it has now. Null: somebody deleted it. */
interface Left {
  readonly row: UndoRow;
  readonly now: RowImage | null;
  readonly reason: LeftReason;
}
const takesAway = (item: Planned) => item.takes || item.step === "swap";
const statesOf = ({ row, now }: Pick<Left, "row" | "now">) =>
  [now, row.before].filter((image) => image !== null);

function gaveMore({ row, now }: Pick<Left, "row" | "now">, nowMs: number) {
  if (row.before === null) return false;
  const was = gives(row.table, row.before, nowMs);
  if (was.until === NEVER) return false;
  const is = now === null ? null : gives(row.table, now, nowMs);
  return is === null || was.until > is.until || was.what !== is.what;
}

/** Reads every row and writes nothing. */
async function prepare(
  db: Reader,
  rows: readonly UndoRow[],
  options: UndoOptions,
  nowMs: number,
): Promise<Prepared> {
  const size = sizes(options);
  const key = suppressionKey();
  const found = await readRows(db, rows);
  const handedOver = await readHandedOver(db);
  const adopted = {
    teams: new Set(handedOver.map((team) => team.organizationId)),
    plans: new Set(handedOver.map((team) => team.sourceId)),
  };
  const items: Planned[] = [];
  const left: Left[] = [];
  let done = 0;
  for (const row of rows) {
    const now = found.get(rowKey(row)) ?? null;
    const state = stateOf(row, now);
    if (state === "done") {
      if (kindOf(row) !== "stays") done++;
      continue;
    }
    const touch = teamsOf([{ row, images: statesOf({ row, now }) }]);
    if (
      touch.organizations.some((id) => adopted.teams.has(id)) ||
      touch.sources.some((id) => adopted.plans.has(id))
    )
      left.push({ row, now, reason: "team_handed_over" });
    else if (state === "changed" || now === null) left.push({ row, now, reason: "changed" });
    else items.push(planned(row, now, nowMs));
  }

  const all = rows.map((row) => ({ row, now: found.get(rowKey(row)) ?? null }));
  const membersOf = await readMembers(
    db,
    all.flatMap((item) => (item.row.table === GRANT ? [statesOf(item)] : [])),
    rows,
  );
  const peopleOf = (item: Pick<Left, "row" | "now">) =>
    peopleIn(item.row.table, statesOf(item), membersOf);

  const lookup = blockListLookup(await readBlockList(db), key, Date.now());
  const namesOf = namesIn(options.ops, all);
  const everybodyIn = (list: readonly InState[]) =>
    new Set(list.flatMap((item) => (item.row.table === USER ? [item.row.id] : peopleOf(item))));
  const isBlocked: IsBlocked = (people) =>
    Promise.all(
      people.map(async ({ emails, railsUserIds }) => {
        const verdicts = await Promise.all(
          emails.flatMap((email) =>
            railsUserIds.map(async (id) =>
              normalizeSuppressionEmail(email) === "" ? "blocked" : lookup(email, id),
            ),
          ),
        );
        return verdicts.includes("blocked");
      }),
    );
  const blockedIds = await blockedAccounts(db, [...everybodyIn(all)], namesOf, isBlocked);
  const isBlockedId = (id: string) => blockedIds.has(id);

  // The rows that stay as they are now. One that stays can be the reason for another: a
  // grant that stays needs the seats of its team, and whoever may have lost something keeps
  // what the import gave them. So this goes round until nothing is added. It only ever
  // adds rows, so it ends.
  const staying = new Set(left.map(({ row }) => rowKey(row)));
  const open = () => items.filter(({ row }) => !staying.has(rowKey(row)));
  const leave = (item: Planned, reason: LeftReason) => {
    staying.add(rowKey(item.row));
    left.push({ row: item.row, now: item.now, reason });
  };
  const seatIds = idsIn(rows, SEAT);
  const grantIds = idsIn(rows, GRANT);
  const holders = (item: InState) => holdersOf(item.row.before, membersOf, seatIds, staying);
  /** Who got in through this grant before the import, whatever happened to their seat since. */
  const heldBefore = ({ row }: Planned) =>
    row.table === GRANT
      ? holdersOf(row.before, membersOf, seatIds, new Set()).map((seat) => seat.userId)
      : [];
  const notRestored: Planned[] = [];
  const withhold = () => {
    const blocked = blockedAmong(open(), blockedIds, holders);
    for (const item of open()) {
      if (blocked.get(rowKey(item.row))?.restored !== "nothing") continue;
      staying.add(rowKey(item.row));
      notRestored.push(item);
    }
  };
  withhold();
  const { free, taken } = await addressesFree(db, open());
  for (const item of open())
    if (item.row.table === USER && taken.has(item.row.id)) leave(item, "address_taken");

  const live = await liveGrants(
    db,
    items.flatMap((item) => teamLeft(item) ?? []),
    nowMs,
    false,
  );
  const isSettled = (id: string) => grantIds.has(id) && !staying.has(rowKey({ table: GRANT, id }));
  const has = (item: Planned) => peopleIn(item.row.table, [item.now], membersOf);
  const had = (item: Planned) =>
    peopleIn(item.row.table, item.row.before === null ? [] : [item.row.before], membersOf);
  const kept: Planned[] = [];
  let before = -1;
  while (before !== staying.size) {
    before = staying.size;
    withhold();
    for (const item of open())
      if (leavesTeamInUse(item, live, isSettled, isBlockedId)) leave(item, "in_use");
    // Whoever may not have back all they had. Nothing stays for the sake of somebody on the
    // block list, but a grant that names them and their team can stay for a colleague.
    const waiting = new Set(
      [
        ...left.filter((item) => gaveMore(item, nowMs)).map(peopleOf),
        ...notRestored.filter((item) => gaveMore(item, nowMs)).map(heldBefore),
        // A row that moved and stays isn't given back to those who had it.
        ...kept.filter((item) => item.step === "swap").map(had),
      ]
        .flat()
        .filter((id) => !isBlockedId(id)),
    );
    for (const item of open()) {
      if (!takesAway(item) || !has(item).some((id) => waiting.has(id))) continue;
      staying.add(rowKey(item.row));
      kept.push(item);
    }
  }

  // Whoever makes room for somebody's address goes before them.
  // And a seat goes after the grants: see `remove` at the top.
  const rank = ({ row }: Planned) => {
    if (row.table === USER && free.includes(row.id)) return free.indexOf(row.id);
    return free.length + Number(row.table === SEAT);
  };
  const isToClose = ({ row, now, step }: Planned) =>
    step === "remove" && row.table === SEAT && isBlockedId(text(now["userId"]) ?? "");
  const toWrite = open().map(
    (item): Planned =>
      isToClose(item) ? Object.assign({}, item, { step: "close" as const }) : item,
  );
  const inStep = (step: UndoStep) =>
    toWrite.filter((item) => item.step === step).toSorted((a, b) => rank(a) - rank(b));
  const groups = swapGroups(inStep("swap"), membersOf);
  const covering = new Map<string, UndoRow[]>();
  // Rows that already give less than before are seen to. All others may get worse meanwhile.
  const seenTo = new Set(
    left.filter((item) => gaveMore(item, nowMs)).map(({ row }) => rowKey(row)),
  );
  for (const item of all.filter(({ row }) => row.before !== null && !seenTo.has(rowKey(row))))
    for (const id of new Set(peopleOf(item)))
      covering.set(id, [...(covering.get(id) ?? []), item.row]);
  const reliedOn = (batch: readonly Planned[]) => {
    const own = new Set(batch.map(({ row }) => row));
    const people = new Set(batch.filter(takesAway).flatMap(peopleOf));
    return [...new Set([...people].flatMap((id) => covering.get(id) ?? []))].filter(
      (row) => !own.has(row),
    );
  };
  const batches = UNDO_STEPS.flatMap((step) =>
    (step === "swap" ? packGroups(groups, size.batch) : chunks(inStep(step), size.batch)).map(
      (batch) => ({ step, rows: batch.map(({ row }) => row), reliesOn: reliedOn(batch) }),
    ),
  );
  const isBlockedItem = (item: Pick<Left, "row" | "now">) =>
    namedIn(item).some((id) => blockedIds.has(id));
  const blockedRows = new Map(blockedAmong(toWrite, blockedIds, holders));
  for (const { row } of notRestored)
    blockedRows.set(rowKey(row), Object.assign(refOf({ row }), { restored: "nothing" } as const));
  /** What gives access again after this undo, or already does. */
  const back = all.filter(({ row }) => row.before !== null && !staying.has(rowKey(row)));
  const importedAt = options.importedAt;
  // The import's grants as they are after this undo, whether they come back or stay.
  const seatsOfBlocked = new Set(
    all
      .filter(({ row }) => row.table === GRANT)
      .map(({ row, now }) => (staying.has(rowKey(row)) ? now : row.before))
      .filter((grant) => grant !== null && gives(GRANT, grant, nowMs).until !== NEVER)
      .flatMap((grant) => holdersOf(grant, membersOf, seatIds, staying))
      .flatMap((seat) => (blockedIds.has(seat.userId) ? [seat.id] : [])),
  );
  const stillIn = back.filter(
    ({ row }) =>
      row.before !== null &&
      textsIn([row.before], "userId").some(isBlockedId) &&
      gives(row.table, row.before, nowMs).until !== NEVER &&
      !(row.table === SEAT && seatsOfBlocked.has(row.id)),
  );
  return {
    whole: { all: rows, nowMs, namesOf, staying, wereBlocked: blockedIds },
    check: {
      rows: rows.length,
      done,
      open: {
        close: inStep("close").length,
        give: inStep("give").length,
        swap: inStep("swap").length,
        rest: inStep("rest").length,
        remove: inStep("remove").length,
      },
      left: left
        .map((item) =>
          Object.assign(refOf(item), {
            reason: item.reason,
            gaveMore: gaveMore(item, nowMs),
            blocked: isBlockedItem(item),
          }),
        )
        .toSorted((a, b) => Number(b.gaveMore) - Number(a.gaveMore)),
      kept: kept.map((item) => Object.assign(refOf(item), { blocked: isBlockedItem(item) })),
      people: {
        all: everybodyIn(all).size,
        leftAlone: everybodyIn([...left, ...kept]).size,
      },
      blockedPeople: [...blockedIds],
      blocked: [...blockedRows.values()],
      blockedSeats: [...seatsOfBlocked].map((id) => ({ table: SEAT, id })),
      blockedStillIn: stillIn.map(refOf),
      endedSince: back
        .filter(({ row }) => {
          if (importedAt === undefined || row.table !== GRANT) return false;
          const end = row.before?.["deletedAt"] === null ? timeOf(row.before["expiresAt"]) : null;
          return end !== null && end > importedAt && end <= nowMs;
        })
        .map(refOf),
      stay: rows.flatMap((row) =>
        kindOf(row) === "stays" && found.has(rowKey(row)) ? [refOf({ row })] : [],
      ),
      refused: groups
        .filter((group) => group.length > size.group)
        .flat()
        .map((item) => Object.assign(refOf(item), { reason: "group_too_large" as const })),
      largestGroup: Math.max(0, ...groups.map((group) => group.length)),
    },
    batches,
  };
}

/** The teams and Rails plans these rows are in, now and before the import. */
function teamsOf(
  items: readonly { readonly row: UndoRow; readonly images: readonly RowImage[] }[],
) {
  const images = items.flatMap((item) => (item.row.table === USER ? [] : item.images));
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
  // The date is proof for the address they signed in with. Another address gets its own back.
  const keep =
    signedInSince(row, now) && row.before["email"] === now["email"] ? "emailVerified" : null;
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
  { rows, reliesOn }: Batch,
  columns: Columns,
  { all, nowMs, namesOf, staying, wereBlocked }: Whole,
) {
  const key = suppressionKey();
  return db.transaction(async (tx) => {
    const unlocked = await readRows(tx, rows);
    const withNow = (found: ReadonlyMap<string, RowImage>) =>
      rows.flatMap((row) => {
        const now = found.get(rowKey(row));
        return now === undefined ? [] : [{ row, images: imagesOf({ row, now }) }];
      });
    const checked = teamsOf(withNow(unlocked));
    await serial(checked.sources, (sourceId) => assertSourceNotAdopted(tx, sourceId));
    const locked = await readRows(tx, [...rows, ...reliesOn], true);
    const touched = teamsOf(withNow(locked));
    if (touched.sources.some((id) => !checked.sources.includes(id)))
      throw new UndoRowChangedError("a grant moved to another plan while the undo ran");
    await serial(touched.organizations, (id) => assertOrganizationNotAdopted(tx, id));

    // Put back before, and gone again: then the people of this batch may need what it takes.
    for (const row of reliesOn) {
      const now = locked.get(rowKey(row)) ?? null;
      if (stateOf(row, now) === "changed" && gaveMore({ row, now }, nowMs))
        throw new UndoRowChangedError(`${row.table}/${row.id} changed while the undo ran`);
    }
    const open: Planned[] = [];
    for (const row of rows) {
      const now = locked.get(rowKey(row)) ?? null;
      const state = stateOf(row, now);
      if (state === "changed")
        throw new UndoRowChangedError(`${row.table}/${row.id} changed while the undo ran`);
      if (state === "open" && now !== null) open.push(planned(row, now, nowMs));
    }
    const membersOf = await readMembers(
      tx,
      open.flatMap((item) => (item.row.table === GRANT ? [statesOf(item)] : [])),
      all,
    );
    const live = await liveGrants(
      tx,
      open.flatMap((item) => teamLeft(item) ?? []),
      nowMs,
      true,
    );
    // Somebody may have changed a row since the last look at everything. It stays, too.
    const members = new Set([...membersOf.values()].flat().map(({ id }) => id));
    const grantsThere = new Set([...live.values()].flat());
    const seatRows = all.filter(({ table, id }) => table === SEAT && members.has(id));
    const grantRows = all.filter(({ table, id }) => table === GRANT && grantsThere.has(id));
    const found = new Map([
      ...(await readRows(tx, seatRows)),
      ...(await readRows(tx, grantRows, true)),
    ]);
    const changed = [...seatRows, ...grantRows].filter(
      (row) => stateOf(row, found.get(rowKey(row)) ?? null) === "changed",
    );
    const stayingNow = new Set([...staying, ...changed.map(rowKey)]);
    const seatIds = idsIn(all, SEAT);
    const grantIds = idsIn(all, GRANT);
    const holders = (item: InState) => holdersOf(item.row.before, membersOf, seatIds, stayingNow);
    const losing = open
      .filter(takesAway)
      .flatMap((item) => peopleIn(item.row.table, [item.now], membersOf))
      .filter((id) => wereBlocked.has(id));
    // Only who is on the block list now: somebody can have come off it since the last look.
    const blockedIds = await blockedAccounts(
      tx,
      [
        ...open.flatMap((item) => [...namedIn(item), ...holders(item).map((seat) => seat.userId)]),
        ...losing,
      ],
      namesOf,
      (people) => peopleBlocked(tx, people, key),
    );
    // That look kept nothing for the sake of somebody blocked. Now it may have to.
    if (losing.some((id) => !blockedIds.has(id)))
      throw new UndoRowChangedError("somebody came off the block list while the undo ran");
    const blocked = blockedAmong(open, blockedIds, holders);
    // The start check had nobody on the block list here. Others may depend on their rows.
    if ([...blocked.values()].some(({ restored }) => restored === "nothing"))
      throw new UndoRowChangedError("somebody came onto the block list while the undo ran");
    const isSettled = (id: string) =>
      grantIds.has(id) && !stayingNow.has(rowKey({ table: GRANT, id }));
    const isBlockedId = (id: string) => blockedIds.has(id);
    if (open.some((item) => leavesTeamInUse(item, live, isSettled, isBlockedId)))
      throw new UndoRowChangedError("a team got a grant of its own while the undo ran");
    await serial(open, (item) => writeRow(tx, item, columns));
    const written = await readRows(
      tx,
      open.map(({ row }) => row),
    );
    for (const { row } of open)
      if (stateOf(row, written.get(rowKey(row)) ?? null) !== "done")
        throw new Error(`${row.table}/${row.id} did not come back as it was; nothing written`);
    return { written: open.length, blocked: [...blocked.values()] };
  });
}

export interface UndoOptions {
  /** The plan's own, for whom the import wrote. The rows alone forget that once they are back. */
  readonly ops: readonly DeltaOp[];
  readonly batchSize?: number;
  readonly maxGroup?: number;
  /** When the import read the database, in ms: which old ends have passed since. */
  readonly importedAt?: number;
  /** Stop after this many committed batches; the same call goes on from there. */
  readonly maxBatches?: number;
  readonly now?: () => number;
  /** What the check at the start found, before anything is written. */
  readonly onStart?: (check: UndoCheck) => void;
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
  options: UndoOptions,
): Promise<UndoCheck> {
  return (await prepare(db, rows, options, (options.now ?? Date.now)())).check;
}

export interface UndoResult {
  readonly start: UndoCheck;
  readonly progress: UndoProgress;
  /** The same check once more, after the last batch. Null when it stopped before that. */
  readonly end: UndoCheck | null;
}

/** What another look at the database settles: something moved, or an address was taken. */
function isMoved(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (
    error instanceof UndoRowChangedError ||
    error instanceof HandedOverConflictError ||
    Reflect.get(error, "errno") === 1062 ||
    isMoved(Reflect.get(error, "cause"))
  );
}

/**
 * Puts the rows back. When something moves while it runs, that batch writes nothing, and it
 * looks at everything again and goes on with what is left then.
 */
export async function undoImport(
  db: EggheadDatabase,
  rows: readonly UndoRow[],
  options: UndoOptions,
): Promise<UndoResult> {
  const nowMs = (options.now ?? Date.now)();
  const first = await prepare(db, rows, options, nowMs);
  const { check: start } = first;
  options.onStart?.(start);
  let progress: UndoProgress = {
    batches: [],
    written: 0,
    left: rowsIn(first.batches),
    blocked: start.blocked,
  };
  if (start.refused.length > 0) return { start, progress, end: null };

  const columns = await writableColumns(db, rows);
  await options.onProgress?.(progress);

  /** The batches of one look at the database. Whether something moved under it. */
  const run = async (whole: Whole, batches: Prepared["batches"]) => {
    const blocked = new Map(progress.blocked.map((row) => [rowKey(row), row]));
    await serial(batches, async (batch) => {
      const from = performance.now();
      const result = await writeBatch(db, batch, columns, whole);
      for (const row of result.blocked) blocked.set(rowKey(row), row);
      progress = {
        batches: [
          ...progress.batches,
          {
            batch: progress.batches.length + 1,
            step: batch.step,
            rows: batch.rows.length,
            ms: Math.round(performance.now() - from),
          },
        ],
        written: progress.written + result.written,
        left: progress.left - batch.rows.length,
        blocked: [...blocked.values()],
      };
      await options.onProgress?.(progress);
    });
  };
  const goOn = async (
    { whole, check, batches }: Prepared,
    restarts: number,
  ): Promise<UndoResult> => {
    if (check.refused.length > 0)
      throw new UndoStoppedError("too many rows would have to change at once now");
    const written = progress.batches.length;
    const todo = batches.slice(0, (options.maxBatches ?? Number.POSITIVE_INFINITY) - written);
    const moved = await run(whole, todo).then(
      () => null,
      (error: unknown) => {
        if (isMoved(error)) return error;
        throw error;
      },
    );
    if (moved === null && todo.length < batches.length) return { start, progress, end: null };
    const next = await prepare(db, rows, options, nowMs);
    // Also when the last look finds something new, such as somebody just blocked.
    if (moved === null && next.batches.length === 0) return { start, progress, end: next.check };
    const inARow = progress.batches.length > written ? 1 : restarts + 1;
    if (inARow > UNDO_MAX_RESTARTS)
      throw new UndoStoppedError(
        `something moved ${inARow} times in a row before a batch could be written`,
        { cause: moved },
      );
    // What stays now isn't put back, whatever an earlier look said. What isn't put back comes
    // from this look alone: somebody can be off the list again.
    const stillBack = progress.blocked.filter(
      (row) => row.restored === "less" && !next.whole.staying.has(rowKey(row)),
    );
    const blocked = new Map([...stillBack, ...next.check.blocked].map((row) => [rowKey(row), row]));
    progress = { ...progress, left: rowsIn(next.batches), blocked: [...blocked.values()] };
    return goOn(next, inARow);
  };
  return goOn(first, 0);
}
