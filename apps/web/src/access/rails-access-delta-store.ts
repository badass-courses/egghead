// CourseBuilder reads and writes for the Rails access delta, through the app's
// Drizzle database (`db/adapter.ts`). Every write is an idempotent upsert or a
// guarded update keyed by the projection's deterministic ids, so re-running a
// batch after a crash is safe.

import { and, asc, eq, getTableName, gt, inArray, isNull, or, sql } from "drizzle-orm";

import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { erasureSuppression } from "../db/erasure-suppression";
import type { getEggheadDatabase } from "../db/adapter";
import { FORMER_ADDRESS_STATES, memberEmailChanges } from "../db/member-email-changes";
import { isMissingTableError } from "../db/missing-table";
import {
  entitlements,
  merchantSubscription,
  organization,
  organizationMemberships,
  subscription,
  users,
} from "../db/schema";
import { storedLiftOpensFor } from "./account-lift";
import {
  BLOCK_LIST_NOT_CHECKED,
  blockListKeyMark,
  blockListLookup,
  findBlocked,
  isActiveEntry,
  isEmptiedAccount,
  isEmptiedAddress,
  type BlockedPeople,
  type BlockListRow,
} from "./blocked-people";
import { adoptedTeam, type HandedOverTeam } from "./handed-over";
import {
  accountsOf,
  DELTA_OWNED_SOURCE_TYPES,
  normalizeEmail,
  opPerson,
  opRow,
  PLAN_END,
  SUBSCRIPTION_SOURCE_TYPE,
  projectionIds,
  revokedStamp,
  type CbEntitlement,
  type CbMembership,
  type CbSnapshot,
  type CbUser,
  type DeltaOp,
  type JsonRecord,
  type RailsAccessExport,
} from "./rails-access-delta";
import type { ApplyCursor } from "./rails-access-delta-plan";
import {
  captureUndo,
  checkUndoBaseline,
  stampUndo,
  undoForOps,
  type UndoRow,
} from "./rails-access-delta-rollback";

export type EggheadDatabase = ReturnType<typeof getEggheadDatabase>;
export type Reader = Pick<EggheadDatabase, "select" | "execute">;
type Writer = Pick<EggheadDatabase, "insert" | "update" | "select" | "execute">;

const OWNED = [...DELTA_OWNED_SOURCE_TYPES];

export interface SnapshotReadOptions {
  /** Rows per keyset page. PlanetScale caps a query at 100k rows. */
  readonly pageSize: number;
  /** Ids or emails per lookup query. */
  readonly chunkSize: number;
  /** Lookup queries in flight at once. */
  readonly concurrency: number;
  /**
   * Read everything in one `REPEATABLE READ, READ ONLY` transaction, so live
   * writes cannot mix states. Queries then share one connection, and the whole
   * read must finish inside the host's transaction time limit. Off, each query
   * reads committed state; the apply-time fresh-plan check and post-apply
   * verification catch anything that moved.
   */
  readonly consistent: boolean;
}

export const DEFAULT_READ_OPTIONS: SnapshotReadOptions = {
  pageSize: 5000,
  chunkSize: 1000,
  concurrency: 4,
  consistent: true,
};

/** The plans with a `GrantSubscriptionMap` row. Fails closed: "none" would let Rails' dates win. */
export function mappedPlanIds(rows: unknown): string[] {
  if (!Array.isArray(rows)) throw new Error("GrantSubscriptionMap did not return rows");
  return rows.map((row: unknown) => {
    const sourceId = textOrNull(asRecord(row)["sourceId"]);
    if (sourceId === null) throw new Error("GrantSubscriptionMap has a row without a sourceId");
    return sourceId;
  });
}

export class UserCreateCollisionError extends Error {
  override readonly name = "UserCreateCollisionError";
}

/** A link or email update found the user changed since the plan; the batch rolls back. */
export class UserWriteConflictError extends Error {
  override readonly name = "UserWriteConflictError";
}

/** An op reached a team CourseBuilder adopted after the plan (R5); the batch rolls back. */
export class HandedOverConflictError extends Error {
  override readonly name = "HandedOverConflictError";
}

/** The grant writer moved a plan's end after the plan was read; the batch rolls back. */
export class PlanEndMovedError extends Error {
  override readonly name = "PlanEndMovedError";
}

function chunks<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

/** Map with at most `limit` promises in flight; results keep input order. */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    const index = next++;
    const item = items[index];
    if (item === undefined) return;
    results[index] = await run(item);
    return worker();
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

function asRecord(value: unknown): JsonRecord {
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return {};
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value));
}

function isoOrNull(value: Date | null) {
  return value ? value.toISOString() : null;
}

function dateOrNull(value: string | null) {
  return value ? new Date(value) : null;
}

function textOrNull(value: unknown) {
  return typeof value === "string" ? value : null;
}

/** Keyset pages, one query at a time. */
async function readPages<T extends { id: string }>(
  pageSize: number,
  readPage: (afterId: string) => Promise<T[]>,
  afterId = "",
  collected: T[] = [],
): Promise<T[]> {
  const page = await readPage(afterId);
  for (const row of page) collected.push(row);
  const last = page.at(-1);
  return !last || page.length < pageSize
    ? collected
    : readPages(pageSize, readPage, last.id, collected);
}

interface FoundUser {
  readonly id: string;
  readonly email: string;
  readonly legacyRailsUserId: string | null;
  readonly probeEmail: string | null;
}

/**
 * Users whose email equals one of `emails` under the column's own collation,
 * paired with the export email that matched (`probeEmail`).
 */
async function usersByEmail(reader: Reader, emails: readonly string[]): Promise<FoundUser[]> {
  const probe = sql.join(
    emails.map((email) => sql`SELECT ${email} AS email`),
    sql` UNION ALL `,
  );
  const result = await reader.execute(sql`
    SELECT ${users.id} AS id, ${users.email} AS email,
           ${users.legacyRailsUserId} AS legacyRailsUserId, probe.email AS probeEmail
    FROM ${users} JOIN (${probe}) AS probe ON ${users.email} = probe.email
  `);
  const [rows] = result;
  if (!Array.isArray(rows)) return [];
  const list: unknown[] = rows;
  return list.flatMap((row) => {
    const record = asRecord(row);
    const id = textOrNull(record["id"]);
    const email = textOrNull(record["email"]);
    return id && email
      ? [
          {
            id,
            email,
            legacyRailsUserId: textOrNull(record["legacyRailsUserId"]),
            probeEmail: textOrNull(record["probeEmail"]),
          },
        ]
      : [];
  });
}

const SQL_NAME = /^[A-Za-z0-9_]+$/;

/** Charset and collation of `egghead_User.email`, as the unique key compares it. */
async function emailColumnCollation(reader: Reader) {
  const [rows] = await reader.execute(sql`
    SELECT CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${getTableName(users)} AND COLUMN_NAME = 'email'
  `);
  const list: unknown[] = Array.isArray(rows) ? rows : [];
  const record = asRecord(list[0]);
  const charset = textOrNull(record["charset"]);
  const collation = textOrNull(record["collation"]);
  if (!charset || !collation || !SQL_NAME.test(charset) || !SQL_NAME.test(collation)) {
    throw new Error("could not read the egghead_User.email collation from information_schema");
  }
  return { charset, collation };
}

/**
 * Each email's weight under the email column's collation (`WEIGHT_STRING`).
 * Equal weights mean the unique key treats the emails as one, so the delta can
 * pair Rails users with each other the way MySQL will (`ß` and `ss`, for one).
 */
async function emailWeights(
  reader: Reader,
  emails: readonly string[],
  column: { charset: string; collation: string },
) {
  const probe = sql.join(
    emails.map((email) => sql`SELECT ${email} AS email`),
    sql` UNION ALL `,
  );
  const weight = sql.raw(
    `HEX(WEIGHT_STRING(CONVERT(probe.email USING ${column.charset}) COLLATE ${column.collation}))`,
  );
  const [rows] = await reader.execute(
    sql`SELECT probe.email AS email, ${weight} AS weight FROM (${probe}) AS probe`,
  );
  const list: unknown[] = Array.isArray(rows) ? rows : [];
  return list.flatMap((row) => {
    const record = asRecord(row);
    const email = textOrNull(record["email"]);
    const value = textOrNull(record["weight"]);
    return email !== null && value !== null ? [{ email, weight: value }] : [];
  });
}

/**
 * Users whose Rails email in this export is an address a recorded change moved
 * them off. Until the table's reviewed DDL is applied there are none.
 */
async function readMovedOffExportEmail(
  reader: Reader,
  railsExport: RailsAccessExport,
  matched: readonly { id: string; legacyRailsUserId: string | null }[],
) {
  const changes = await reader
    .select({ userId: memberEmailChanges.userId, oldHmac: memberEmailChanges.oldHmac })
    .from(memberEmailChanges)
    .where(inArray(memberEmailChanges.state, [...FORMER_ADDRESS_STATES]))
    .catch((error: unknown) => {
      if (isMissingTableError(error)) return [];
      throw error;
    });
  if (changes.length === 0) return [];
  const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  if (!key) throw new Error("Erasure suppression key missing; recorded email changes unreadable");
  const moved = new Set(changes.map((change) => `${change.userId} ${change.oldHmac}`));
  const changedUsers = new Set(changes.map((change) => change.userId));
  const railsEmail = new Map(railsExport.users.map((user) => [user.railsUserId, user.email]));
  const checked = await Promise.all(
    matched
      .filter((user) => changedUsers.has(user.id))
      .map(async (user) => {
        const email = normalizeEmail(railsEmail.get(user.legacyRailsUserId ?? "") ?? "");
        if (!email) return [];
        return moved.has(`${user.id} ${await suppressionHmac(email, key)}`) ? [user.id] : [];
      }),
  );
  return checked.flat().toSorted();
}

export const SUPPRESSION_KEY = "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY";
const blockListColumns = {
  hmac: erasureSuppression.hmac,
  liftedAt: erasureSuppression.liftedAt,
  railsReturnedAt: erasureSuppression.railsReturnedAt,
  railsReturnedUserId: erasureSuppression.railsReturnedUserId,
  reErasedAt: erasureSuppression.reErasedAt,
};
function blockListRow(row: {
  hmac: string;
  liftedAt: Date | null;
  railsReturnedAt: Date | null;
  railsReturnedUserId: string | null;
  reErasedAt: Date | null;
}): BlockListRow {
  return {
    hmac: row.hmac,
    liftedAt: isoOrNull(row.liftedAt),
    railsReturnedAt: isoOrNull(row.railsReturnedAt),
    railsReturnedUserId: row.railsReturnedUserId,
    reErasedAt: isoOrNull(row.reErasedAt),
  };
}
/** Every row, lifted or not. */
export async function readBlockList(reader: Reader) {
  const rows = await reader.select(blockListColumns).from(erasureSuppression);
  return rows.map(blockListRow);
}

type Matched = Pick<CbSnapshot, "users" | "exportEmailKeys">;

/** Who in the export is on the block list, by their address in Rails or on an account here. */
async function readBlocked(
  reader: Reader,
  railsExport: RailsAccessExport,
  matched: Matched,
): Promise<BlockedPeople> {
  const key = process.env[SUPPRESSION_KEY];
  if (!key) return BLOCK_LIST_NOT_CHECKED;
  const rows = await readBlockList(reader);
  const ids = new Set(railsExport.users.map((user) => user.railsUserId));
  const accounts = accountsOf(railsExport, matched, ids);
  const emailOf = new Map(matched.users.map((user) => [user.id, user.email]));
  const found = await findBlocked(
    railsExport.users.map((user) => ({
      railsUserId: user.railsUserId,
      emails: [
        user.email,
        ...[...(accounts.get(user.railsUserId) ?? [])].map((id) => emailOf.get(id) ?? null),
      ],
    })),
    blockListLookup(rows, key, Date.now()),
  );
  return {
    ...found,
    activeEntries: rows.filter(isActiveEntry).length,
    keyMark: await blockListKeyMark(key),
  };
}

interface Person {
  readonly userId: string | null;
  readonly railsUserId: string | null;
}
type Account = NonNullable<Awaited<ReturnType<typeof readUser>>>;

function railsIdIn(fields: unknown, name: string) {
  const value =
    typeof fields === "object" && fields !== null ? Reflect.get(fields, name) : undefined;
  return typeof value === "string" ? value : null;
}

/** Who has the grants and seats these ops change now, by op key. A team's own grant has nobody. */
async function readRowOwners(
  db: Reader,
  ops: readonly DeltaOp[],
  options: SnapshotReadOptions,
): Promise<ReadonlyMap<string, Person>> {
  const idsIn = (table: "entitlement" | "membership") => [
    ...new Set(
      ops.flatMap((op) => {
        const row = opRow(op);
        return row?.table === table ? [row.id] : [];
      }),
    ),
  ];
  const grants = await lookupIn(options, idsIn("entitlement"), (ids) =>
    db
      .select({ id: entitlements.id, userId: entitlements.userId, metadata: entitlements.metadata })
      .from(entitlements)
      .where(inArray(entitlements.id, ids)),
  );
  const seats = await lookupIn(options, idsIn("membership"), (ids) =>
    db
      .select({
        id: organizationMemberships.id,
        userId: organizationMemberships.userId,
        fields: organizationMemberships.fields,
      })
      .from(organizationMemberships)
      .where(inArray(organizationMemberships.id, ids)),
  );
  const owners = new Map<string, Person>([
    ...grants.map(
      ({ id, userId, metadata }) =>
        [`entitlement ${id}`, { userId, railsUserId: railsIdIn(metadata, "railsUserId") }] as const,
    ),
    ...seats.map(
      ({ id, userId, fields }) =>
        [
          `membership ${id}`,
          { userId, railsUserId: railsIdIn(fields, "legacyRailsUserId") },
        ] as const,
    ),
  ]);
  return new Map(
    ops.flatMap((op) => {
      const row = opRow(op);
      const owner = row === null ? undefined : owners.get(`${row.table} ${row.id}`);
      return owner === undefined ? [] : [[op.key, owner] as const];
    }),
  );
}

/** Everybody an op is about: whom it writes for, and who has the row it changes. */
function peopleOf(op: DeltaOp, owner: Person | undefined): readonly Person[] {
  const written = opPerson(op);
  return owner === undefined || owner.userId === null || owner.userId === written.userId
    ? [written]
    : [written, owner];
}

/** `blocked`: somebody on the block list. `account`: it is gone, was emptied or has no address. */
type OpProblem = "blocked" | "account";

/** Ops that only close a row, and so give nobody anything. */
const CLOSING_KINDS: ReadonlySet<DeltaOp["kind"]> = new Set([
  "membership_revoke",
  "entitlement_revoke",
  "entitlement_expire",
]);

/** The one rule for the dry run, the check before the first write, and each batch. */
async function opProblem(
  op: DeltaOp,
  owner: Person | undefined,
  accounts: ReadonlyMap<string, Account>,
  isBlocked: (email: string, railsUserId: string | null) => Promise<boolean>,
): Promise<OpProblem | null> {
  const [written, ...others] = peopleOf(op, owner);
  const account = accounts.get(written?.userId ?? "");
  // An erasure deletes the account. Only the op that makes one may find none.
  if (written?.userId != null && account === undefined && op.kind !== "user_create")
    return "account";
  // What is left of a deleted account may be closed, and nothing else.
  if (!CLOSING_KINDS.has(op.kind) && others.some(({ userId }) => !accounts.has(userId ?? "")))
    return "account";
  const theirs = others.flatMap(({ userId, railsUserId }) => {
    const found = accounts.get(userId ?? "");
    return found === undefined
      ? []
      : [{ account: found, railsUserId: railsUserId ?? found.legacyRailsUserId }];
  });
  const touched = [
    ...(account === undefined ? [] : [account]),
    ...theirs.map((one) => one.account),
  ];
  const writes =
    op.kind === "user_create"
      ? [op.user.email]
      : op.kind === "user_email_update"
        ? [op.email, op.previousEmail]
        : [];
  const addresses = [...writes, ...touched.map(({ email }) => email)];
  if (
    touched.some(isEmptiedAccount) ||
    // No address to look up is never permission.
    addresses.some((email) => isEmptiedAddress(email) || normalizeSuppressionEmail(email) === "")
  )
    return "account";
  const own = new Set([...writes, ...(account === undefined ? [] : [account.email])]);
  const verdicts = await Promise.all([
    ...[...own].map((email) => isBlocked(email, written?.railsUserId ?? null)),
    ...theirs.map((one) => isBlocked(one.account.email, one.railsUserId)),
  ]);
  return verdicts.includes(true) ? "blocked" : null;
}

/** What the block list has against a plan that holds these people. */
export interface BlockListRefusals {
  /** Rails ids on the list whom the plan doesn't hold. */
  readonly railsUserIds: readonly string[];
  /** Ops for somebody held, or for an address on the list. */
  readonly opKeys: readonly string[];
  /** Ops for an account that is gone, was emptied by an erasure, or has no address. */
  readonly accountOpKeys: readonly string[];
}

/** Read-only, and by the same rules as the check in each batch. Null without the key. */
export async function blockListRefusals(
  db: EggheadDatabase,
  railsExport: RailsAccessExport,
  ops: readonly DeltaOp[],
  held: ReadonlySet<string>,
  options: SnapshotReadOptions = DEFAULT_READ_OPTIONS,
): Promise<BlockListRefusals | null> {
  const key = process.env[SUPPRESSION_KEY];
  if (!key) return null;
  const { matched } = await readMatchedUsers(db, railsExport, options);
  const blocked = await readBlocked(db, railsExport, matched);
  const owners = await readRowOwners(db, ops, options);
  const peopleIn = (op: DeltaOp) => peopleOf(op, owners.get(op.key));
  const wanted = new Set(ops.flatMap((op) => peopleIn(op).flatMap(({ userId }) => userId ?? [])));
  const rows = await lookupIn(options, [...wanted], (ids) =>
    db
      .select({ id: users.id, email: users.email, legacyRailsUserId: users.legacyRailsUserId })
      .from(users)
      .where(inArray(users.id, ids)),
  );
  // An account the plan makes has the address it makes it with.
  const accounts = new Map<string, Account>([
    ...ops.flatMap((op) =>
      op.kind === "user_create"
        ? [
            [
              op.user.id,
              { id: op.user.id, email: op.user.email, legacyRailsUserId: op.railsUserId },
            ] as const,
          ]
        : [],
    ),
    ...rows.map((row) => [row.id, row] as const),
  ]);
  const lookup = blockListLookup(await readBlockList(db), key, Date.now());
  const isHeld = (op: DeltaOp) =>
    peopleIn(op).some(({ userId, railsUserId }) =>
      [railsUserId, accounts.get(userId ?? "")?.legacyRailsUserId ?? null].some(
        (id) => id !== null && held.has(id),
      ),
    );
  const problems = await Promise.all(
    ops.map(async (op) =>
      isHeld(op)
        ? "blocked"
        : opProblem(
            op,
            owners.get(op.key),
            accounts,
            async (email, railsUserId) => (await lookup(email, railsUserId)) === "blocked",
          ),
    ),
  );
  const keysWith = (problem: OpProblem) =>
    ops.filter((_, index) => problems[index] === problem).map((op) => op.key);
  return {
    railsUserIds: blocked.railsUserIds.filter((id) => !held.has(id)),
    opKeys: keysWith("blocked"),
    accountOpKeys: keysWith("account"),
  };
}

/**
 * Before the first write: nobody is on the block list whom the plan doesn't hold by
 * name, and no op is for anybody on it. The plan was reviewed with that list, so
 * somebody erased since then stops the run instead of being left out quietly.
 */
export async function assertBlockedAreHeld(
  db: EggheadDatabase,
  railsExport: RailsAccessExport,
  ops: readonly DeltaOp[],
  held: ReadonlySet<string>,
  options: SnapshotReadOptions = DEFAULT_READ_OPTIONS,
) {
  const found = await blockListRefusals(db, railsExport, ops, held, options);
  if (found === null) {
    throw new Error("Erasure suppression key missing; access import refused before writes");
  }
  if (found.railsUserIds.length + found.opKeys.length + found.accountOpKeys.length === 0) return;
  throw new Error(
    `Erasure suppression matched: ${found.railsUserIds.length} people in the export are on the block list and the plan doesn't hold them, ` +
      `${found.opKeys.length} ops are for somebody on it, and ${found.accountOpKeys.length} ops are for an account that is gone, was emptied or has no address; access import refused before writes. ` +
      "Dry-run into a NEW --out folder, review it and --apply that plan",
  );
}

function lookupIn<R>(
  options: SnapshotReadOptions,
  values: readonly string[],
  read: (chunk: string[]) => Promise<R[]>,
) {
  return mapLimited(chunks(values, options.chunkSize), options.concurrency, read).then((results) =>
    results.flat(),
  );
}

/** The CourseBuilder accounts the export can name, by Rails id or by address. */
async function readMatchedUsers(
  reader: Reader,
  railsExport: RailsAccessExport,
  options: SnapshotReadOptions,
) {
  const userColumns = {
    id: users.id,
    email: users.email,
    legacyRailsUserId: users.legacyRailsUserId,
  };
  const emails = [
    ...new Set(railsExport.users.map((user) => normalizeEmail(user.email)).filter(Boolean)),
  ];
  const byRailsId = await lookupIn(
    options,
    railsExport.users.map((user) => user.railsUserId),
    (ids) => reader.select(userColumns).from(users).where(inArray(users.legacyRailsUserId, ids)),
  );
  const byEmail = await lookupIn(options, emails, (batch) => usersByEmail(reader, batch));
  const column = await emailColumnCollation(reader);
  const weights = await lookupIn(options, emails, (batch) => emailWeights(reader, batch, column));
  const found = new Map<string, { user: CbUser; matched: Set<string> }>();
  const remember = (row: { id: string; email: string; legacyRailsUserId: string | null }) => {
    const entry = found.get(row.id) ?? {
      user: {
        id: row.id,
        email: row.email,
        legacyRailsUserId: row.legacyRailsUserId,
        matchedExportEmails: [],
      },
      matched: new Set<string>(),
    };
    found.set(row.id, entry);
    return entry;
  };
  for (const row of byRailsId) remember(row);
  for (const row of byEmail) {
    const entry = remember(row);
    if (row.probeEmail) entry.matched.add(row.probeEmail);
  }
  const matched: Matched = {
    // Sorted so the snapshot does not depend on chunk size or query order.
    users: [...found.values()]
      .map(
        ({ user, matched: addresses }): CbUser => ({
          id: user.id,
          email: user.email,
          legacyRailsUserId: user.legacyRailsUserId,
          matchedExportEmails: [...addresses].toSorted(),
        }),
      )
      .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    exportEmailKeys: Object.fromEntries(
      weights
        .map((row): [string, string] => [row.email, row.weight])
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
  return { byRailsId, matched };
}

/**
 * R5: teams CourseBuilder adopted. Every marked row, not only the export's
 * organizations: the revoke loops walk every imported row in the snapshot.
 */
export async function readHandedOver(
  reader: Reader,
  pageSize = DEFAULT_READ_OPTIONS.pageSize,
): Promise<HandedOverTeam[]> {
  const marked = await readPages(pageSize, (afterId) =>
    reader
      .select({
        id: subscription.id,
        organizationId: subscription.organizationId,
        fields: subscription.fields,
      })
      .from(subscription)
      .where(
        and(
          gt(subscription.id, afterId),
          // r2 B2, r3 B1: fields stored as a JSON string hide the key from
          // JSON_EXTRACT, and a text match misses an escaped key. Read every
          // string-typed row, so the parser decides and a bad marker fails closed.
          sql`(JSON_EXTRACT(${subscription.fields}, '$.handover') IS NOT NULL OR JSON_TYPE(${subscription.fields}) = 'STRING')`,
        ),
      )
      .orderBy(asc(subscription.id))
      .limit(pageSize),
  );
  return marked
    .flatMap((row): HandedOverTeam[] => {
      const team = adoptedTeam(row.fields, row.organizationId);
      return team ? [team] : [];
    })
    .toSorted((a, b) =>
      a.organizationId < b.organizationId ? -1 : a.organizationId > b.organizationId ? 1 : 0,
    );
}

async function readAll(
  reader: Reader,
  railsExport: RailsAccessExport,
  options: SnapshotReadOptions,
): Promise<CbSnapshot> {
  const lookup = <R>(values: readonly string[], read: (chunk: string[]) => Promise<R[]>) =>
    lookupIn(options, values, read);
  const wantedOrganizations = [
    ...new Set(
      railsExport.subscriptions
        .map((sub) => sub.railsAccountId)
        .filter((id): id is string => Boolean(id))
        .map((id) => projectionIds.organization(id)),
    ),
  ];

  const { byRailsId, matched } = await readMatchedUsers(reader, railsExport, options);
  const movedOffExportEmail = await readMovedOffExportEmail(reader, railsExport, byRailsId);
  const blocked = await readBlocked(reader, railsExport, matched);
  const entitlementRows = await readPages(options.pageSize, (afterId) =>
    reader
      .select({
        id: entitlements.id,
        entitlementType: entitlements.entitlementType,
        userId: entitlements.userId,
        organizationId: entitlements.organizationId,
        organizationMembershipId: entitlements.organizationMembershipId,
        sourceType: entitlements.sourceType,
        sourceId: entitlements.sourceId,
        metadata: entitlements.metadata,
        expiresAt: entitlements.expiresAt,
        deletedAt: entitlements.deletedAt,
      })
      .from(entitlements)
      .where(
        and(
          gt(entitlements.id, afterId),
          or(isNull(entitlements.deletedAt), inArray(entitlements.sourceType, OWNED)),
        ),
      )
      .orderBy(asc(entitlements.id))
      .limit(options.pageSize),
  );
  const handedOver = await readHandedOver(reader, options.pageSize);
  const [mapRows] = await reader.execute(
    sql`SELECT sourceId FROM GrantSubscriptionMap ORDER BY sourceId`,
  );
  const mappedSourceIds = mappedPlanIds(mapRows);
  const membershipRows = await readPages(options.pageSize, (afterId) =>
    reader
      .select({
        id: organizationMemberships.id,
        organizationId: organizationMemberships.organizationId,
        userId: organizationMemberships.userId,
        role: organizationMemberships.role,
        fields: organizationMemberships.fields,
      })
      .from(organizationMemberships)
      .where(gt(organizationMemberships.id, afterId))
      .orderBy(asc(organizationMemberships.id))
      .limit(options.pageSize),
  );
  const organizationRows = await lookup(wantedOrganizations, (ids) =>
    reader.select({ id: organization.id }).from(organization).where(inArray(organization.id, ids)),
  );

  return {
    ...matched,
    entitlements: entitlementRows.map(
      (row): CbEntitlement => ({
        id: row.id,
        entitlementType: row.entitlementType,
        userId: row.userId,
        organizationId: row.organizationId,
        organizationMembershipId: row.organizationMembershipId,
        sourceType: row.sourceType,
        sourceId: row.sourceId,
        metadata: asRecord(row.metadata),
        expiresAt: isoOrNull(row.expiresAt),
        deletedAt: isoOrNull(row.deletedAt),
      }),
    ),
    memberships: membershipRows.map(
      (row): CbMembership => ({
        id: row.id,
        organizationId: row.organizationId,
        userId: row.userId,
        role: row.role,
        fields: asRecord(row.fields),
      }),
    ),
    organizationIds: organizationRows.map((row) => row.id).toSorted(),
    handedOver,
    mappedSourceIds,
    movedOffExportEmail,
    blocked,
  };
}

/** Read everything the delta and shadow compare need from CourseBuilder. Read-only. */
export function readCbSnapshot(
  db: EggheadDatabase,
  railsExport: RailsAccessExport,
  options: SnapshotReadOptions = DEFAULT_READ_OPTIONS,
): Promise<CbSnapshot> {
  if (!options.consistent) return readAll(db, railsExport, options);
  return db.transaction((transaction) => readAll(transaction, railsExport, options), {
    // REPEATABLE READ fixes the snapshot at the first read, so every query below
    // sees one state. Not `withConsistentSnapshot`: drizzle-orm 0.36 joins it to
    // the access mode without a comma, which MySQL rejects.
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

/** CourseBuilder user ids by email, for `--user <email>` lookups outside the export. Read-only. */
export async function findCbUsersByEmail(db: EggheadDatabase, emails: readonly string[]) {
  const wanted = [...new Set(emails.map(normalizeEmail).filter(Boolean))];
  if (wanted.length === 0) return [];
  return db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(inArray(users.email, wanted));
}

async function createUser(
  writer: Writer,
  op: Extract<DeltaOp, { kind: "user_create" }>,
  now: Date,
) {
  // The email unique key would turn the upsert into a silent no-op and leave
  // entitlements pointing at a user id that does not exist. Check under the
  // column's collation first, and fail the batch loudly instead.
  const holders = await writer
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, op.user.email));
  const other = holders.find((holder) => holder.id !== op.user.id);
  if (other) {
    throw new UserCreateCollisionError(
      `Rails user ${op.railsUserId}: CourseBuilder user ${other.id} already holds this email. ` +
        "Nothing in this batch was written. Dry-run into a NEW --out folder, review it and --apply that plan; this partial apply is safe to leave.",
    );
  }
  await writer
    .insert(users)
    .values({
      id: op.user.id,
      email: op.user.email,
      name: op.user.name,
      role: op.user.role,
      fields: op.user.fields,
      emailVerified: dateOrNull(op.user.emailVerified),
      image: op.user.image,
      createdAt: dateOrNull(op.user.createdAt) ?? now,
    })
    .onDuplicateKeyUpdate({ set: { id: sql`${users.id}` } });
  const created = await writer.select({ id: users.id }).from(users).where(eq(users.id, op.user.id));
  if (created.length === 0) {
    throw new UserCreateCollisionError(
      `Rails user ${op.railsUserId}: user ${op.user.id} was not created; refusing to write grants for it.`,
    );
  }
}

async function readUser(writer: Writer, userId: string, lock = false) {
  const query = writer
    .select({ id: users.id, email: users.email, legacyRailsUserId: users.legacyRailsUserId })
    .from(users)
    .where(eq(users.id, userId));
  const [row] = await (lock ? query.for("share") : query);
  return row;
}

async function linkUser(writer: Writer, op: Extract<DeltaOp, { kind: "user_link" }>) {
  await writer
    .update(users)
    .set({
      fields: sql`JSON_SET(COALESCE(${users.fields}, JSON_OBJECT()), '$.legacyRailsUserId', ${op.railsUserId}, '$.legacyRailsUserLinkedBy', 'rails_access_delta')`,
    })
    .where(and(eq(users.id, op.userId), isNull(users.legacyRailsUserId)));
  // The guard makes a raced link a silent no-op; the grants after it would land
  // on the wrong person. Re-read and fail the batch instead.
  const row = await readUser(writer, op.userId);
  if (row?.legacyRailsUserId !== op.railsUserId) {
    throw new UserWriteConflictError(
      `Rails user ${op.railsUserId}: user ${op.userId} ${row ? `is linked to Rails user ${row.legacyRailsUserId ?? "(none)"}` : "no longer exists"}. ` +
        "Nothing in this batch was written. Dry-run into a NEW --out folder, review it and --apply that plan; this partial apply is safe to leave.",
    );
  }
}

async function updateUserEmail(
  writer: Writer,
  op: Extract<DeltaOp, { kind: "user_email_update" }>,
) {
  const holders = await writer
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, op.email));
  const other = holders.find((holder) => holder.id !== op.userId);
  if (other) {
    throw new UserWriteConflictError(
      `Rails user ${op.railsUserId}: CourseBuilder user ${other.id} already holds the Rails email. ` +
        "Nothing in this batch was written. Dry-run into a NEW --out folder, review it and --apply that plan; this partial apply is safe to leave.",
    );
  }
  await writer
    .update(users)
    .set({ email: op.email })
    .where(
      and(
        eq(users.id, op.userId),
        eq(users.email, op.previousEmail),
        eq(users.legacyRailsUserId, op.railsUserId),
      ),
    );
  const row = await readUser(writer, op.userId);
  if (row?.email !== op.email || row.legacyRailsUserId !== op.railsUserId) {
    throw new UserWriteConflictError(
      `Rails user ${op.railsUserId}: user ${op.userId} changed since the plan; its email was not updated. ` +
        "Nothing in this batch was written. Dry-run into a NEW --out folder, review it and --apply that plan; this partial apply is safe to leave.",
    );
  }
}

export interface ListedPerson {
  readonly emails: readonly string[];
  /** Every Rails account they go by. A lift counts only if it is for all of them. */
  readonly railsUserIds: readonly (string | null)[];
}
/**
 * Whether each of them is on the block list by one of their addresses. One read with a
 * lock: it sees the list as it is now, and an erasure that adds or changes one of these
 * rows waits for this transaction.
 */
export async function peopleBlocked(
  writer: Writer,
  people: readonly ListedPerson[],
  key: string,
): Promise<boolean[]> {
  const emails = [...new Set(people.flatMap((person) => person.emails))].filter(
    (email) => normalizeSuppressionEmail(email) !== "",
  );
  if (emails.length === 0) return people.map(() => true);
  const hmacs = await Promise.all(emails.map((email) => suppressionHmac(email, key)));
  const hmacOf = new Map(emails.map((email, index) => [email, hmacs[index] ?? ""]));
  const rows = await writer
    .select(blockListColumns)
    .from(erasureSuppression)
    .where(inArray(erasureSuppression.hmac, [...new Set(hmacs)].toSorted()))
    .for("share");
  const listed = new Map(rows.map((row) => [row.hmac, blockListRow(row)]));
  return people.map(
    (person) =>
      // No address to look up is never permission.
      person.emails.length === 0 ||
      person.emails.some((email) => {
        if (normalizeSuppressionEmail(email) === "") return true;
        const row = listed.get(hmacOf.get(email) ?? "");
        return (
          row !== undefined &&
          // A lift is for one Rails account, so without one there is none.
          (person.railsUserIds.length === 0 ||
            !person.railsUserIds.every((id) => storedLiftOpensFor(row, id, Date.now())))
        );
      }),
  );
}

/**
 * The last look at the block list, inside the transaction that writes. A lift counts
 * only for the op's own Rails account, and an op without one is refused.
 */
async function assertOpNotSuppressed(writer: Writer, op: DeltaOp, owner: Person | undefined) {
  const key = process.env[SUPPRESSION_KEY];
  // Even organization-only plans must not write when the key is unset.
  if (!key) throw new Error("Erasure suppression key missing; access import refused");
  const accounts = new Map<string, Account>();
  await inOrder(peopleOf(op, owner), async ({ userId }) => {
    if (userId === null) return;
    // With a lock: the account as it is now, not as it was when this transaction began, and
    // no erasure or new address until it ends. The op that makes the account has none to
    // lock, and would only hold up other sign-ups.
    const account = await readUser(writer, userId, op.kind !== "user_create");
    if (account !== undefined) accounts.set(userId, account);
  });
  const problem = await opProblem(op, owner, accounts, async (email, railsUserId) => {
    const hmac = await suppressionHmac(email, key);
    // Always with a lock. A plain read shows the list as it was when this transaction
    // began, and would miss an erasure since. The lock also holds the place of an
    // address that isn't listed: an erasure has to add or change its row before it
    // deletes anything, so it waits for this batch and then finds what it wrote.
    const [row] = await writer
      .select(blockListColumns)
      .from(erasureSuppression)
      .where(eq(erasureSuppression.hmac, hmac))
      .limit(1)
      .for("share");
    return row !== undefined && !storedLiftOpensFor(blockListRow(row), railsUserId, Date.now());
  });
  if (problem === "blocked")
    throw new Error("Erasure suppression matched; access batch rolled back");
  if (problem === "account")
    throw new Error(
      "An account this batch is for is gone, was emptied by an erasure or has no address; access batch rolled back. " +
        "Dry-run into a NEW --out folder, review it and --apply that plan",
    );
}

/** The organizations and Rails sources a batch writes into. */
interface TeamTouch {
  readonly organizations: Set<string>;
  readonly sources: Set<string>;
}

function emptyTouch(): TeamTouch {
  return { organizations: new Set(), sources: new Set() };
}

function touchRow(
  touch: TeamTouch,
  row: {
    readonly organizationId: string | null;
    readonly sourceType?: string;
    readonly sourceId?: string;
  },
) {
  if (row.organizationId !== null) touch.organizations.add(row.organizationId);
  if (row.sourceType === SUBSCRIPTION_SOURCE_TYPE && row.sourceId) touch.sources.add(row.sourceId);
}

/** What an op proposes to write. */
function touchProposed(touch: TeamTouch, op: DeltaOp) {
  switch (op.kind) {
    case "organization_create":
      touch.organizations.add(op.organization.id);
      return;
    case "membership_create":
    case "membership_update":
      touchRow(touch, op.membership);
      return;
    case "entitlement_grant":
    case "entitlement_extend":
    case "entitlement_update":
      touchRow(touch, op.entitlement);
      return;
    default:
      return;
  }
}

function entitlementIdOf(op: DeltaOp) {
  if (op.kind === "entitlement_revoke" || op.kind === "entitlement_expire") return op.entitlementId;
  if (
    op.kind === "entitlement_grant" ||
    op.kind === "entitlement_extend" ||
    op.kind === "entitlement_update"
  )
    return op.entitlement.id;
  return null;
}

function membershipIdOf(op: DeltaOp) {
  if (op.kind === "membership_revoke") return op.membershipId;
  if (op.kind === "membership_create" || op.kind === "membership_update") return op.membership.id;
  return null;
}

/**
 * The rows a batch overwrites, as they stand now. Locked (`lock`), it takes
 * them FOR UPDATE in id order: the batch writes them anyway, and a share lock
 * upgraded later deadlocks behind an adoption already queued for the row.
 */
async function touchExisting(writer: Writer, batch: readonly DeltaOp[], lock: boolean) {
  const touch = emptyTouch();
  const entitlementIds = [...new Set(batch.flatMap((op) => entitlementIdOf(op) ?? []))];
  const membershipIds = [...new Set(batch.flatMap((op) => membershipIdOf(op) ?? []))];
  if (entitlementIds.length > 0) {
    const query = writer
      .select({
        organizationId: entitlements.organizationId,
        sourceType: entitlements.sourceType,
        sourceId: entitlements.sourceId,
      })
      .from(entitlements)
      .where(inArray(entitlements.id, entitlementIds))
      .orderBy(asc(entitlements.id));
    for (const row of await (lock ? query.for("update") : query)) touchRow(touch, row);
  }
  if (membershipIds.length > 0) {
    const query = writer
      .select({ organizationId: organizationMemberships.organizationId })
      .from(organizationMemberships)
      .where(inArray(organizationMemberships.id, membershipIds))
      .orderBy(asc(organizationMemberships.id));
    for (const row of await (lock ? query.for("update") : query)) touchRow(touch, row);
  }
  return touch;
}

function handedOverConflict() {
  return new HandedOverConflictError(
    "An op reached a team CourseBuilder adopted after the plan. " +
      "Nothing in this batch was written. Dry-run into a NEW --out folder, review it and --apply that plan; this partial apply is safe to leave.",
  );
}

function inOrder<T>(items: readonly T[], each: (item: T) => Promise<void>) {
  return items.reduce<Promise<void>>(
    (previous, item) => previous.then(() => each(item)),
    Promise.resolve(),
  );
}

/**
 * R5 r1 B1: the Rails source, wherever the grant sits. S5's adoption locks the
 * source's `GrantSubscriptionMap` row FOR UPDATE before anything else, then its
 * merchant subscription and subscription row. Sharing that same chain here means
 * an adoption in flight finishes first and its marker is seen; once this batch
 * holds the map row (or, for an unmapped source, the gap on its unique key), an
 * adoption waits for the batch and then reads what it wrote.
 */
export async function assertSourceNotAdopted(writer: Reader, sourceId: string) {
  const [mapped] = await writer.execute(
    sql`SELECT stripeSubscriptionId FROM GrantSubscriptionMap WHERE sourceId = ${sourceId} FOR SHARE`,
  );
  const mapRows: unknown[] = Array.isArray(mapped) ? mapped : [];
  const mappedIds = mapRows.flatMap(
    (row) => textOrNull(asRecord(row)["stripeSubscriptionId"]) ?? [],
  );
  if (mappedIds.length === 0) return;
  // The read above is covered by the unique key, so InnoDB locked only that key
  // (enough to stop a new mapping). S5 locks the row by primary key: share that.
  const [byKey] = await writer.execute(
    sql`SELECT stripeSubscriptionId FROM GrantSubscriptionMap WHERE stripeSubscriptionId IN (${sql.join(
      mappedIds.map((id) => sql`${id}`),
      sql`, `,
    )}) FOR SHARE`,
  );
  const keyRows: unknown[] = Array.isArray(byKey) ? byKey : [];
  const stripeIds = keyRows.flatMap(
    (row) => textOrNull(asRecord(row)["stripeSubscriptionId"]) ?? [],
  );
  if (stripeIds.length === 0) return;
  const merchants = await writer
    .select({ id: merchantSubscription.id })
    .from(merchantSubscription)
    .where(inArray(merchantSubscription.identifier, stripeIds))
    .for("share");
  if (merchants.length === 0) return;
  const rows = await writer
    .select({ organizationId: subscription.organizationId, fields: subscription.fields })
    .from(subscription)
    .where(
      inArray(
        subscription.merchantSubscriptionId,
        merchants.map((row) => row.id),
      ),
    )
    .for("share");
  // Any adopted marker on the source's own row stops the batch, even one naming another source.
  if (rows.some((row) => adoptedTeam(row.fields, row.organizationId) !== null))
    throw handedOverConflict();
}

/**
 * The organization: a locking read on `egghead_Subscription.organizationId_idx`
 * (in the 2026-12-10 production schema readback) waits for an adoption in
 * flight and then sees its marker; once held, an adoption's write for the
 * organization waits for this batch.
 */
export async function assertOrganizationNotAdopted(writer: Reader, organizationId: string) {
  const rows = await writer
    .select({ organizationId: subscription.organizationId, fields: subscription.fields })
    .from(subscription)
    .where(eq(subscription.organizationId, organizationId))
    .for("share");
  if (rows.some((row) => adoptedTeam(row.fields, row.organizationId) !== null))
    throw handedOverConflict();
}

/**
 * A new grant on a mapped plan takes its end from the plan's open grants. The batch
 * doesn't write those, so its row checks don't see a renewal that moved them. The
 * writer only reads the map row; what it locks FOR UPDATE is every grant of the
 * plan, so this takes the same rows. Ended grants never hold the latest end while
 * one is open, so all that aren't deleted count.
 */
async function assertPlanEnds(writer: Writer, batch: readonly DeltaOp[]) {
  const ends = new Map<string, Set<number>>();
  for (const op of batch) {
    if (!("entitlement" in op) || !op.reasons.includes(PLAN_END)) continue;
    const { sourceId, expiresAt } = op.entitlement;
    const wanted = ends.get(sourceId) ?? new Set<number>();
    ends.set(sourceId, wanted.add(expiresAt === null ? Number.NaN : Date.parse(expiresAt)));
  }
  await inOrder(
    [...ends].toSorted(([a], [b]) => (a < b ? -1 : 1)),
    async ([sourceId, wanted]) => {
      const rows = await writer
        .select({ expiresAt: entitlements.expiresAt, deletedAt: entitlements.deletedAt })
        .from(entitlements)
        .where(
          and(
            eq(entitlements.sourceType, SUBSCRIPTION_SOURCE_TYPE),
            eq(entitlements.sourceId, sourceId),
          ),
        )
        .orderBy(asc(entitlements.id))
        .for("update");
      const now = Math.max(
        ...rows.flatMap((row) =>
          row.deletedAt === null && row.expiresAt !== null ? [row.expiresAt.getTime()] : [],
        ),
      );
      if ([...wanted].some((end) => end !== now))
        throw new PlanEndMovedError(
          `The grant writer moved the end of plan ${sourceId} after the plan was read. ` +
            "Nothing in this batch was written. Dry-run into a NEW --out folder, review it and --apply that plan; this partial apply is safe to leave.",
        );
    },
  );
}

/**
 * R5: an adoption that committed after the plan was read must stop this batch,
 * before anything in it is written. The batch checks every organization and
 * Rails source it writes into, for the row it proposes and the row it
 * overwrites (r1 B2).
 *
 * Locks follow S5 adoption's order (r2 B3), so the two never wait on each other
 * in a cycle: (1) every Rails source, through the map row; (2) the grants of the
 * plans whose end it gives, then the rows the batch overwrites, FOR UPDATE; (3) every organization's subscription rows,
 * where adoption writes its marker last. A row that the locked read shows on a
 * source the batch did not lock in (1) moved after the plan and stops the batch.
 */
async function assertBatchNotHandedOver(writer: Writer, batch: readonly DeltaOp[]) {
  const checked = await touchExisting(writer, batch, false);
  for (const op of batch) touchProposed(checked, op);
  await inOrder([...checked.sources].toSorted(), (sourceId) =>
    assertSourceNotAdopted(writer, sourceId),
  );
  await assertPlanEnds(writer, batch);
  const locked = await touchExisting(writer, batch, true);
  await inOrder(
    [...new Set([...checked.organizations, ...locked.organizations])].toSorted(),
    (organizationId) => assertOrganizationNotAdopted(writer, organizationId),
  );
  if ([...locked.sources].some((id) => !checked.sources.has(id)))
    throw new HandedOverConflictError(
      "A row this batch writes moved to another team after the plan. " +
        "Nothing in this batch was written. Dry-run into a NEW --out folder, review it and --apply that plan; this partial apply is safe to leave.",
    );
}

async function writeOp(writer: Writer, op: DeltaOp, now: Date, owner: Person | undefined) {
  await assertOpNotSuppressed(writer, op, owner);
  switch (op.kind) {
    case "user_create":
      return createUser(writer, op, now);
    case "user_link":
      return linkUser(writer, op);
    case "user_email_update":
      return updateUserEmail(writer, op);
    case "organization_create":
      await writer
        .insert(organization)
        .values({
          id: op.organization.id,
          name: op.organization.name,
          fields: op.organization.fields,
          createdAt: dateOrNull(op.organization.createdAt) ?? now,
        })
        .onDuplicateKeyUpdate({ set: { id: sql`${organization.id}` } });
      return;
    case "membership_create":
    case "membership_update":
      await writer
        .insert(organizationMemberships)
        .values({
          id: op.membership.id,
          organizationId: op.membership.organizationId,
          userId: op.membership.userId,
          invitedById: op.membership.invitedById,
          role: op.membership.role,
          fields: op.membership.fields,
          createdAt: dateOrNull(op.membership.createdAt) ?? now,
        })
        .onDuplicateKeyUpdate({
          set: {
            organizationId: sql`VALUES(${organizationMemberships.organizationId})`,
            userId: sql`VALUES(${organizationMemberships.userId})`,
            role: sql`VALUES(${organizationMemberships.role})`,
            fields: sql`JSON_REMOVE(JSON_MERGE_PATCH(COALESCE(${organizationMemberships.fields}, JSON_OBJECT()), VALUES(${organizationMemberships.fields})), '$.memberRoleClearedBy')`,
          },
        });
      return;
    case "membership_revoke":
      await writer
        .update(organizationMemberships)
        .set({
          fields: sql`JSON_SET(COALESCE(${organizationMemberships.fields}, JSON_OBJECT()), '$.hasAccountMemberRole', CAST('false' AS JSON), '$.memberRoleClearedBy', 'rails_access_delta')`,
        })
        .where(eq(organizationMemberships.id, op.membershipId));
      return;
    case "entitlement_grant":
    case "entitlement_extend":
    case "entitlement_update": {
      const row = op.entitlement;
      await writer
        .insert(entitlements)
        .values({
          id: row.id,
          entitlementType: row.entitlementType,
          userId: row.userId,
          organizationId: row.organizationId,
          organizationMembershipId: row.organizationMembershipId,
          sourceType: row.sourceType,
          sourceId: row.sourceId,
          metadata: row.metadata,
          expiresAt: dateOrNull(row.expiresAt),
          createdAt: dateOrNull(row.createdAt) ?? now,
          updatedAt: now,
          deletedAt: null,
        })
        .onDuplicateKeyUpdate({
          set: {
            entitlementType: sql`VALUES(${entitlements.entitlementType})`,
            userId: sql`VALUES(${entitlements.userId})`,
            organizationId: sql`VALUES(${entitlements.organizationId})`,
            organizationMembershipId: sql`VALUES(${entitlements.organizationMembershipId})`,
            sourceType: sql`VALUES(${entitlements.sourceType})`,
            sourceId: sql`VALUES(${entitlements.sourceId})`,
            metadata: sql`JSON_REMOVE(JSON_MERGE_PATCH(COALESCE(${entitlements.metadata}, JSON_OBJECT()), VALUES(${entitlements.metadata})), '$.revokedBy', '$.revokedReason')`,
            expiresAt: sql`VALUES(${entitlements.expiresAt})`,
            updatedAt: sql`VALUES(${entitlements.updatedAt})`,
            deletedAt: null,
          },
        });
      return;
    }
    case "entitlement_revoke":
    case "entitlement_expire": {
      const stamp = revokedStamp(op);
      await writer
        .update(entitlements)
        .set({
          deletedAt: now,
          updatedAt: now,
          metadata: sql`JSON_SET(COALESCE(${entitlements.metadata}, JSON_OBJECT()), '$.revokedBy', ${stamp.revokedBy}, '$.revokedReason', ${stamp.revokedReason})`,
        })
        .where(
          and(
            eq(entitlements.id, op.entitlementId),
            isNull(entitlements.deletedAt),
            inArray(entitlements.sourceType, OWNED),
          ),
        );
      return;
    }
  }
}

export interface BatchTiming {
  readonly batch: number;
  readonly ops: number;
  /** Wall time of the batch transaction, commit included. */
  readonly ms: number;
  readonly lastKey: string | null;
}

export interface ApplyOptions {
  readonly batchSize: number;
  readonly undoRows?: readonly UndoRow[];
  /** Called after each committed batch, before the cursor is saved. */
  readonly onBatch?: (timing: BatchTiming) => void;
  /** Stop after this many committed batches (resume later). */
  readonly maxBatches?: number;
  readonly now: () => Date;
  /** Persist the cursor after every committed batch. */
  readonly saveCursor: (cursor: ApplyCursor) => Promise<void>;
}

/** Run one batch's writes in order inside its transaction. */
async function writeInOrder(writer: Writer, batch: readonly DeltaOp[], now: Date) {
  // A plain read will do: the rows are locked and as reviewed by now (checkUndoBaseline),
  // so none has changed hands since. No two ops of a plan write the same one.
  const owners = await readRowOwners(writer, batch, DEFAULT_READ_OPTIONS);
  await inOrder(batch, (op) => writeOp(writer, op, now, owners.get(op.key)));
}

async function applyBatches(
  db: EggheadDatabase,
  batches: readonly (readonly DeltaOp[])[],
  cursor: ApplyCursor,
  options: ApplyOptions,
  done = 0,
): Promise<ApplyCursor> {
  const batch = batches[done];
  if (!batch || (options.maxBatches !== undefined && done >= options.maxBatches)) return cursor;
  const now = options.now();
  const started = performance.now();
  let journal = cursor.undoRows ?? [];
  await db.transaction(async (transaction) => {
    await assertBatchNotHandedOver(transaction, batch);
    const reviewed = options.undoRows
      ? undoForOps(options.undoRows, batch)
      : await captureUndo(transaction, batch);
    const previous = reviewed.map(
      (row) => journal.find((saved) => saved.table === row.table && saved.id === row.id) ?? row,
    );
    await checkUndoBaseline(transaction, previous);
    await writeInOrder(transaction, batch, now);
    const stamped = await stampUndo(transaction, previous);
    journal = [
      ...journal.filter(
        (row) => !stamped.some((next) => next.table === row.table && next.id === row.id),
      ),
      ...stamped,
    ];
    // Write proof before commit. If the process dies in between, the rows are still as
    // they were before this batch: resume writes it again, and the undo has nothing to do.
    await options.saveCursor({ ...cursor, undoRows: journal });
  });
  options.onBatch?.({
    batch: cursor.batches + 1,
    ops: batch.length,
    ms: Math.round(performance.now() - started),
    lastKey: batch.at(-1)?.key ?? null,
  });
  const appliedOps = cursor.appliedOps + batch.length;
  const next: ApplyCursor = {
    ...cursor,
    appliedOps,
    undoRows: journal,
    batches: cursor.batches + 1,
    lastKey: batch.at(-1)?.key ?? cursor.lastKey,
    complete: appliedOps >= cursor.totalOps,
    updatedAt: now.toISOString(),
  };
  await options.saveCursor(next);
  return applyBatches(db, batches, next, options, done + 1);
}

/**
 * Apply ops in key order from the cursor. Each batch commits in one transaction,
 * then the cursor advances. A crash between commit and cursor save replays that
 * batch, which is safe because every write is idempotent.
 */
export async function applyDeltaOps(
  db: EggheadDatabase,
  ops: readonly DeltaOp[],
  cursor: ApplyCursor,
  options: ApplyOptions,
): Promise<ApplyCursor> {
  // Resume goes on after the last key, so a second op with that key would never be written.
  if (new Set(ops.map((op) => op.key)).size !== ops.length)
    throw new Error("two ops of this plan have the same key; refusing to apply. This is a bug");
  const ordered = ops.toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const lastKey = cursor.lastKey;
  const pending = lastKey === null ? ordered : ordered.filter((op) => op.key > lastKey);
  const result = await applyBatches(
    db,
    chunks(pending, Math.max(1, options.batchSize)),
    cursor,
    options,
  );
  if (pending.length > 0 || result.complete) return result;
  const finished = { ...result, complete: true, updatedAt: options.now().toISOString() };
  await options.saveCursor(finished);
  return finished;
}
