#!/usr/bin/env node
// Give one person access, end it, or change its last day. Or do that for one company team
// that pays by hand. Or undo it. Dry run unless `--apply`. Steps and refusals:
// docs/runbooks/member-access.md.
//
// For what nothing else keeps up to date: a refunded course, a company team's renewal,
// somebody Support owes access. It never touches a row that Stripe's messages keep, and it
// changes one person or one team per run. It writes only our database, in one transaction.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Connection } from "mysql2/promise";
import { z } from "zod";
import { canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { isLockConflict } from "../apps/web/src/subscriptions/store";
import { readPaidPrivate, writeBridgePrivate } from "./access-bridge-private";
import {
  AccessRefused,
  accessReceiptSchema,
  accessRequestSchema,
  draftPlan,
  GIVEN,
  isOver,
  parsePlanText,
  PLAN_MAX_AGE_MS,
  planSha256,
  planText,
  RECEIPT_FORMAT,
  refuse,
  requestSha256,
  rowsAre,
  teamOfSeat,
  type AccessPlan,
  type AccessReceipt,
  type AccessRequest,
  type AccessRow,
  type ChangeRequest,
  type Facts,
  type Person,
} from "./member-access-model";
import { connectWithoutStripe, type ChangeDeps } from "./member-email-change";
import { EmailChangeRefused } from "./member-email-change-model";
import { cannotSignIn, isBlocked, json, select, usersBy } from "./old-team-member";
import { sameAddress } from "./old-team-member-model";

const HELP =
  "usage: member:access (--request <file> | --undo <receipt>) --plan <file> --database <name> --branch <name> [--apply --expect-plan <sha256> [--confirm <person hash or team number>] --receipt <file>]";
export const APPROVAL = "EGGHEAD_MEMBER_ACCESS_APPROVED";
type Deps = Omit<ChangeDeps, "stripe">;

// --- The database -------------------------------------------------------------

const databaseRow = z
  .object({
    id: z.string(),
    entitlementType: z.string(),
    userId: z.string().nullable(),
    sourceType: z.string(),
    sourceId: z.string(),
    metadata: json,
    ends: z.coerce.number().nullable(),
    closed: z.coerce.number(),
  })
  .transform(
    ({ metadata, ends, closed, ...row }): AccessRow => ({
      ...row,
      state: {
        expiresAt: ends === null ? null : new Date(ends).toISOString(),
        closed: closed === 1,
        metadata,
      },
    }),
  );
/** As a number, so no time zone of a connection can move a date. */
const readRows = (db: Connection, where: string, values: readonly string[], lock: boolean) =>
  select(
    db,
    databaseRow,
    `SELECT id, entitlementType, userId, sourceType, sourceId, metadata,
       ROUND(UNIX_TIMESTAMP(expiresAt) * 1000) AS ends, (deletedAt IS NOT NULL) AS closed
     FROM egghead_Entitlement WHERE ${where} ORDER BY id${lock ? " FOR UPDATE" : ""}`,
    values,
  );
const byIds = (db: Connection, plan: AccessPlan, lock: boolean) =>
  readRows(
    db,
    `id IN (${plan.changes.map(() => "?").join(", ")})`,
    plan.changes.map(({ row }) => row.id),
    lock,
  );
/** The import's rows of a company team, and those of people who joined it by hand. */
const teamRows = async (db: Connection, team: string, lock: boolean) => [
  ...(await readRows(
    db,
    "sourceType = 'rails_managed_subscription' AND sourceId LIKE ?",
    [`${team}:%`],
    lock,
  )),
  ...(await readRows(
    db,
    "sourceType = ? AND sourceId LIKE ?",
    [GIVEN, `company\\_team:${team}:%`],
    lock,
  )),
];

type Who = { readonly userId: string } | { readonly email: string };
async function readUser(db: Connection, who: Who, lock: boolean) {
  const found =
    "userId" in who
      ? await usersBy(db, "id", who.userId, lock)
      : await usersBy(db, "email", who.email, lock);
  // The column folds case and accents, so another address can match.
  const user = found.find((one) =>
    "userId" in who ? one.id === who.userId : sameAddress(one.email, who.email),
  );
  return user ?? refuse("PERSON_NOT_FOUND");
}

const personOf = async (
  db: Connection,
  user: Awaited<ReturnType<typeof readUser>>,
): Promise<Person> => ({
  userId: user.id,
  email: user.email,
  unavailable: cannotSignIn(user),
  blocked: await isBlocked(db, user.email),
});

/** What a seat on another team opens for them. */
const readSeats = (db: Connection, userId: string) =>
  select(
    db,
    z
      .object({ source: z.string(), ends: z.coerce.number().nullable() })
      .transform(({ source, ends }) => ({
        source,
        expiresAt: ends === null ? null : new Date(ends).toISOString(),
      })),
    `SELECT g.sourceType AS source, ROUND(UNIX_TIMESTAMP(g.expiresAt) * 1000) AS ends
     FROM egghead_OrganizationMembership m
     JOIN egghead_Entitlement g ON g.organizationId = m.organizationId
     WHERE m.userId = ? AND NOT (g.userId <=> m.userId) AND g.deletedAt IS NULL
       AND (g.expiresAt IS NULL OR g.expiresAt > CURRENT_TIMESTAMP(3))
       AND JSON_UNQUOTE(JSON_EXTRACT(m.fields, '$.hasAccountMemberRole')) = 'true'
     ORDER BY g.sourceType, ends`,
    [userId],
  );

/** A course people can open today, by its number on the old site. */
const courseExists = async (db: Connection, course: string) =>
  (
    await select(
      db,
      z.object({ id: z.string() }),
      `SELECT id FROM egghead_ContentResource
       WHERE type = 'course' AND deletedAt IS NULL
         AND JSON_UNQUOTE(JSON_EXTRACT(fields, '$.state')) = 'published'
         AND JSON_UNQUOTE(JSON_EXTRACT(fields, '$.legacyRailsPlaylistId')) = ?`,
      [course],
    )
  ).length > 0;

/** Everything a change is judged on, from one moment.
 *
 * With `lock`, the reads that lock come first. A plain read shows the database as it was at
 * the transaction's first plain read, so none may come before the last lock. */
async function readFacts(
  db: Connection,
  request: AccessRequest,
  receipt: AccessReceipt | null,
  lock: boolean,
): Promise<Facts> {
  if (!("email" in request)) {
    const rows = await teamRows(db, request.companyTeam, lock);
    if (rows.length === 0) return refuse("TEAM_NOT_FOUND");
    // Everybody whose access changes. An undo is about the rows its change closed.
    const ours = new Set(receipt?.plan.changes.map((one) => one.row.id));
    const theirs = rows.filter((row) => (receipt ? ours.has(row.id) : !row.state.closed));
    const ids = [...new Set(theirs.flatMap((row) => row.userId ?? []))];
    const people = await mapInOrder(
      ids.toSorted((a, b) => a.localeCompare(b)),
      async (userId): Promise<Person> => {
        const [user] = await usersBy(db, "id", userId, false);
        return user ? personOf(db, user) : { userId, email: "", unavailable: true, blocked: false };
      },
    );
    return { people, rows, team: [], seats: [], courseExists: false };
  }
  // An undo goes by the account: the address may have changed since.
  const [before] = receipt?.plan.people ?? [];
  const user = await readUser(db, before ?? { email: request.email }, lock);
  const rows = await readRows(db, "userId = ?", [user.id], lock);
  const number = request.action === "look" ? null : teamOfSeat(request);
  const team = number === null ? [] : await teamRows(db, number, lock);
  // Every lock is taken. From here on, plain reads.
  return {
    people: [await personOf(db, user)],
    rows,
    team,
    seats: await readSeats(db, user.id),
    courseExists:
      request.action === "give" &&
      request.opens === "course" &&
      (await courseExists(db, request.course)),
  };
}

// --- Writes -------------------------------------------------------------------

async function writeRows(db: Connection, plan: AccessPlan) {
  await mapInOrder(plan.changes, async ({ row, before, after }) => {
    const ends = after.expiresAt === null ? null : Date.parse(after.expiresAt);
    const metadata = JSON.stringify(after.metadata);
    if (before === null)
      await db.query(
        `INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, metadata, expiresAt)
         VALUES (?, ?, ?, ?, ?, CAST(? AS JSON), FROM_UNIXTIME(? / 1000))`,
        [row.id, row.entitlementType, row.userId, row.sourceType, row.sourceId, metadata, ends],
      );
    else
      await db.query(
        `UPDATE egghead_Entitlement
         SET expiresAt = FROM_UNIXTIME(? / 1000), metadata = CAST(? AS JSON),
           deletedAt = IF(?, COALESCE(deletedAt, CURRENT_TIMESTAMP(3)), NULL),
           updatedAt = CURRENT_TIMESTAMP(3)
         WHERE id = ?`,
        [ends, metadata, after.closed, row.id],
      );
  });
}

/** Everything, or none of it. */
async function change(
  deps: Deps,
  plan: AccessPlan,
  request: ChangeRequest,
  receipt: AccessReceipt | null,
) {
  const { db } = deps;
  let written = false;
  await db.beginTransaction();
  try {
    const facts = await readFacts(db, request, receipt, true);
    const { createdAt, changeId } = plan;
    const again = draftPlan(
      { createdAt, changeId, target: deps.target, live: deps.live },
      request,
      receipt,
      facts,
    );
    // Also a row the plan makes: an undone gift is still there, closed, and isn't made again.
    if (planText(again) !== planText(plan) || !rowsAre(plan, "before", await byIds(db, plan, true)))
      refuse("PLAN_MISMATCH");
    // The dry run may be from yesterday, and this may have waited for a lock.
    if (isOver(plan, Date.now())) refuse("DATE_UNUSABLE");
    await writeRows(db, plan);
    if (!rowsAre(plan, "after", await byIds(db, plan, true))) refuse("RECORDS_DISAGREE");
    written = true;
    await db.commit();
  } catch (error) {
    if (written) refuse("COMMIT_UNKNOWN");
    // It fails when the connection is gone. Nothing was written then either.
    await db.rollback().catch(() => undefined);
    // A deadlock or a lock wait: nothing was written.
    if (isLockConflict(error)) refuse("TRY_AGAIN");
    throw error;
  }
}

/** Apply one approved plan. Run again after it finished, it changes nothing. */
async function applyChange(
  deps: Deps,
  input: {
    readonly plan: AccessPlan;
    readonly request: ChangeRequest;
    readonly receipt: AccessReceipt | null;
    readonly confirm: string | undefined;
    /** Called before the first write. */
    readonly saveReceipt: () => Promise<void>;
  },
) {
  const { plan, request, receipt } = input;
  if (
    plan.undoes !== (receipt?.plan.changeId ?? null) ||
    plan.target !== deps.target ||
    plan.live !== deps.live ||
    plan.requestSha256 !== requestSha256(request)
  )
    refuse("PLAN_MISMATCH");
  if (plan.takesAway && input.confirm !== plan.confirm) refuse("CONFIRMATION_MISSING");
  const state = receipt ? "undone" : "done";
  if (rowsAre(plan, "after", await byIds(deps.db, plan, false))) {
    await input.saveReceipt();
    return { state, already: true };
  }
  if (!(Date.now() - Date.parse(plan.createdAt) <= PLAN_MAX_AGE_MS)) refuse("PLAN_EXPIRED");
  await input.saveReceipt();
  await change(deps, plan, request, receipt);
  return { state, already: false };
}

// --- The command --------------------------------------------------------------

/** No address, name or Stripe id: the plan file has those. */
const report = (plan: AccessPlan) => ({
  mode: "dry-run",
  action: plan.action,
  undo: plan.undoes !== null,
  planSha256: planSha256(plan),
  takesAway: plan.takesAway,
  confirm: plan.confirm,
  people: plan.people.length,
  leftOut: plan.leftOut.length,
  rows: plan.changes.map(({ row, before, after }) => ({
    source: row.sourceType,
    from: before === null ? "none" : before.closed ? "closed" : (before.expiresAt ?? "no end"),
    to: after.closed ? "closed" : (after.expiresAt ?? "no end"),
  })),
  alsoHas: plan.alsoHas,
});

const required = (value: string | undefined) => value || refuse("INPUT_INVALID");
/** A missing, open or malformed custody file: say so, never what it holds. */
const usable = <T>(work: Promise<T>) => work.catch(() => refuse("INPUT_INVALID"));
const load = <T>(path: string, parser: z.ZodType<T>) =>
  usable(readPaidPrivate(path).then((content) => parser.parse(JSON.parse(content))));

export async function runMemberAccess(
  argv: string[],
  connect: (options: { database: string; branch: string; apply: boolean }) => Promise<Deps>,
) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      request: { type: "string" },
      undo: { type: "string" },
      plan: { type: "string" },
      receipt: { type: "string" },
      "expect-plan": { type: "string" },
      confirm: { type: "string" },
      database: { type: "string" },
      branch: { type: "string" },
      apply: { type: "boolean", default: false },
    },
  });
  if (Boolean(values.request) === Boolean(values.undo)) refuse("INPUT_INVALID");
  const planPath = required(values.plan);
  const receipt = values.undo ? await load(values.undo, accessReceiptSchema) : null;
  const request = receipt?.request ?? (await load(required(values.request), accessRequestSchema));
  if (values.apply && request.action === "look") refuse("INPUT_INVALID");
  const plan = values.apply
    ? parsePlanText(await usable(readPaidPrivate(planPath)), values["expect-plan"])
    : null;
  const receiptPath = plan && !receipt ? required(values.receipt) : null;
  const deps = await connect({
    database: required(values.database),
    branch: required(values.branch),
    apply: values.apply,
  });
  try {
    if (!plan || request.action === "look") {
      const { db, target, live } = deps;
      await db.query("SET TRANSACTION READ ONLY");
      await db.beginTransaction();
      const facts = await readFacts(db, request, receipt, false).finally(() => db.rollback());
      if (request.action === "look") {
        const { people, rows, seats } = facts;
        await usable(
          writeBridgePrivate(planPath, `${JSON.stringify({ people, rows, seats }, null, 2)}\n`),
        );
        return { mode: "look", people: people.length, rows: rows.length, seats: seats.length };
      }
      const draft = { createdAt: new Date().toISOString(), changeId: randomUUID(), target, live };
      const drafted = draftPlan(draft, request, receipt, facts);
      await usable(writeBridgePrivate(planPath, planText(drafted)));
      return report(drafted);
    }
    const saveReceipt = async () => {
      if (receiptPath === null) return;
      const content = `${canonicalBridge({
        format: RECEIPT_FORMAT,
        planSha256: planSha256(plan),
        request,
        plan,
      } satisfies AccessReceipt)}\n`;
      // A rerun finds the receipt the stopped run already saved.
      const saved = await readPaidPrivate(receiptPath).catch(() => null);
      if (saved === null) await usable(writeBridgePrivate(receiptPath, content));
      else if (saved !== content) refuse("INPUT_INVALID");
    };
    const { confirm } = values;
    return {
      mode: "apply",
      ...(await applyChange(deps, { plan, request, receipt, confirm, saveReceipt })),
    };
  } finally {
    // It fails when the connection is gone, and must not hide what happened.
    await deps.db.end().catch(() => undefined);
  }
}

/** Run it and print the outcome. Returns the exit code. */
export async function printMemberAccess(
  ...input: Parameters<typeof runMemberAccess>
): Promise<0 | 1> {
  try {
    console.log(JSON.stringify(await runMemberAccess(...input)));
    return 0;
  } catch (error) {
    // Codes only: a driver's message can quote an address.
    const codes: readonly string[] =
      error instanceof AccessRefused
        ? [error.code]
        : error instanceof EmailChangeRefused
          ? error.codes
          : ["UNEXPECTED_FAILURE"];
    const keptBy = error instanceof AccessRefused ? error.keptBy : null;
    console.error(
      JSON.stringify({ event: "member_access_refused", codes, ...(keptBy ? { keptBy } : {}) }),
    );
    if (codes.includes("INPUT_INVALID")) console.error(HELP);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await printMemberAccess(process.argv.slice(2), (options) =>
    connectWithoutStripe({ ...options, approval: APPROVAL }),
  );
