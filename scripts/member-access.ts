#!/usr/bin/env node
// Give one person access, end it, or change its last day. Or do that for one company team
// that pays by hand, or end it for everybody on an old plan that is over at Stripe. Or undo it.
// Dry run unless `--apply`. Steps and refusals: docs/runbooks/member-access.md.
//
// For what nothing else keeps up to date: a refunded course, a company team's renewal,
// somebody Support owes access. It never touches a row that Stripe's messages keep, and it
// changes one person, one team or one plan per run. It writes only our database, in one
// transaction. Stripe is only read, and only for a plan that is to end.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Connection } from "mysql2/promise";
import { z } from "zod";
import { canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import { entitlementGrantsAccess, normalizeRequestCountry } from "../apps/web/src/access/evaluate";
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
  OLD_PLAN,
  parsePlanText,
  ranOut,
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
  type EndedPlan,
  type Facts,
  type Person,
} from "./member-access-model";
import {
  connectFromEnvironment,
  connectWithoutStripe,
  type ChangeDeps,
} from "./member-email-change";
import { EmailChangeRefused } from "./member-email-change-model";
import { cannotSignIn, hasNoSignIn, isBlocked, json, select, usersBy } from "./old-team-member";
import { sameAddress } from "./old-team-member-model";

const HELP =
  "usage: member:access (--request <file> | --undo <receipt>) --plan <file> --database <name> --branch <name> [--apply --expect-plan <sha256> [--confirm <person hash, or team or plan number>] --receipt <file>]";
export const APPROVAL = "EGGHEAD_MEMBER_ACCESS_APPROVED";
/** Stripe is there only when a plan is to end. */
type Deps = Omit<ChangeDeps, "stripe"> & { readonly stripe?: ChangeDeps["stripe"] };

// --- Stripe -------------------------------------------------------------------

/** One plan at most: the table has each number once. */
const mapped = (db: Connection, plan: string) =>
  select(
    db,
    z.object({ id: z.string() }),
    "SELECT stripeSubscriptionId AS id FROM GrantSubscriptionMap WHERE sourceId = ?",
    [plan],
  );

/** Somebody could look at Stripe and see nothing. Anything else may be over in a minute. */
const failed = (error: unknown) =>
  refuse(
    z.object({ code: z.literal("resource_missing") }).safeParse(error).success
      ? "STRIPE_UNCLEAR"
      : "STRIPE_FAILED",
  );
const isOverAtStripe = (plan: { status: string; ended_at: number | null }) =>
  plan.status === "incomplete_expired" ||
  (plan.status === "canceled" &&
    typeof plan.ended_at === "number" &&
    plan.ended_at * 1000 <= Date.now());

const OWNS = "JSON_UNQUOTE(JSON_EXTRACT(m.fields, '$.hasAccountOwnerRole')) = 'true'";
/** Who owns the team of this plan, also if its rows are closed already. */
const ownersOf = (db: Connection, plan: string) =>
  select(
    db,
    z.object({ userId: z.string() }),
    `SELECT DISTINCT m.userId FROM egghead_Entitlement g
     JOIN egghead_OrganizationMembership m ON m.organizationId = g.organizationId
     WHERE g.sourceType = ? AND g.sourceId = ? AND ${OWNS} ORDER BY m.userId`,
    [OLD_PLAN, plan],
  );

/** The Stripe customers we know of everybody with a row or a seat on this plan, and of the
 * team's owner. Somebody may have bought again under another customer than the plan's. */
async function customersOf(db: Connection, plan: string) {
  const seated = await select(
    db,
    z.object({ userId: z.string() }),
    `SELECT userId FROM egghead_Entitlement
     WHERE sourceType = ? AND sourceId = ? AND deletedAt IS NULL AND userId IS NOT NULL
     UNION
     SELECT m.userId FROM egghead_Entitlement g
     JOIN egghead_OrganizationMembership m ON m.organizationId = g.organizationId
     WHERE g.sourceType = ? AND g.sourceId = ? AND g.deletedAt IS NULL
       AND JSON_UNQUOTE(JSON_EXTRACT(m.fields, '$.hasAccountMemberRole')) = 'true'`,
    [OLD_PLAN, plan, OLD_PLAN, plan],
  );
  const people = [...seated, ...(await ownersOf(db, plan))];
  if (people.length === 0) return [];
  const customers = await select(
    db,
    z.object({ id: z.string() }),
    `SELECT identifier AS id FROM egghead_MerchantCustomer
     WHERE userId IN (${marks(people)}) ORDER BY identifier`,
    people.map(({ userId }) => userId),
  );
  return customers.map((customer) => customer.id);
}

/** Far more than any invoice has. It only keeps this from reading on for ever. */
const MOST_LINES = 10_000;
/** The end of the last period that was paid for, or null. Refuses if that is still to come.
 * Stripe lists the newest first, so one page reaches every period that could still run. */
async function paidAndOver(stripe: ChangeDeps["stripe"], plan: string) {
  const paid = await stripe.invoices
    .list({ subscription: plan, status: "paid", limit: 100 })
    .catch(failed);
  const lines = await mapInOrder(paid.data, async (invoice) => {
    if (!invoice.lines.has_more) return invoice.lines.data;
    const all = await stripe.invoices
      .listLineItems(invoice.id, { limit: 100 })
      .autoPagingToArray({ limit: MOST_LINES })
      .catch(failed);
    return all.length < MOST_LINES ? all : refuse("STRIPE_UNCLEAR");
  });
  const ends = lines
    .flat()
    // Not by the invoice's total: credit from an earlier plan can have paid for a whole year.
    // A trial or a free period is a line over nothing.
    .filter(
      ({ amount, discount_amounts: off }) =>
        (off ?? []).reduce((left, discount) => left - discount.amount, amount) > 0,
    )
    .map((line) => line.period.end * 1000);
  if (ends.length === 0) return null;
  const last = new Date(Math.max(...ends)).toISOString();
  return Date.parse(last) > Date.now()
    ? refuse("PAID_FOR_LONGER", { paidTo: last.slice(0, 10) })
    : last;
}

/** The plan's id at Stripe with its word that the plan is over, or a refusal. Null if the
 * request isn't about that. An undo puts back what was there, whatever Stripe says. */
async function askStripe(deps: Deps, request: AccessRequest, receipt: AccessReceipt | null) {
  if (receipt || request.action !== "end" || !("oldPlan" in request)) return null;
  const { stripe } = deps;
  const [plan] = await mapped(deps.db, request.oldPlan);
  // The old site made up ids for gifts and invoices by hand. Stripe doesn't know those.
  if (!stripe || !plan || !/^sub_[A-Za-z0-9]+$/.test(plan.id)) return refuse("STRIPE_UNCLEAR");
  const found = await stripe.subscriptions.retrieve(plan.id).catch(failed);
  if (found.id !== plan.id || found.livemode !== deps.live) return refuse("STRIPE_UNCLEAR");
  const { status, ended_at: endedAt } = found;
  if (status !== "canceled" && status !== "incomplete_expired") return refuse("PLAN_STILL_RUNS");
  if (!isOverAtStripe(found)) return refuse("STRIPE_UNCLEAR");
  const paidTo = await paidAndOver(stripe, plan.id);
  // They may have bought again, and the old site never noted which plan their access is for.
  // So any plan counts, also one we don't recognize, and so does what was paid for it.
  const customer = typeof found.customer === "string" ? found.customer : found.customer.id;
  const known = await customersOf(deps.db, request.oldPlan);
  await mapInOrder([...new Set([customer, ...known])], async (one) => {
    const plans = await stripe.subscriptions
      .list({ customer: one, status: "all", limit: 100 })
      .catch(failed);
    if (!plans.data.every(isOverAtStripe)) refuse("ANOTHER_PLAN_RUNS");
    if (plans.has_more) refuse("STRIPE_UNCLEAR");
    const more = plans.data.filter((other) => other.id !== plan.id);
    await mapInOrder(more, (other) => paidAndOver(stripe, other.id));
  });
  const ended: EndedPlan = {
    status,
    endedAt: typeof endedAt === "number" ? new Date(endedAt * 1000).toISOString() : null,
    paidTo,
  };
  return { id: plan.id, ended };
}
type Asked = Awaited<ReturnType<typeof askStripe>>;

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

/** An old plan's own row, and one for everybody with a seat on it. */
const planRows = (db: Connection, plan: string, lock: boolean) =>
  readRows(db, "sourceType = ? AND sourceId = ?", [OLD_PLAN, plan], lock);
const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");
/** Who has access by a seat through one of these rows. By the access rule that isn't only the
 * plan's shared row: somebody's own row names the team, too, and opens for all of it. */
const seatedOn = async (db: Connection, rows: readonly string[]) =>
  rows.length === 0
    ? []
    : select(
        db,
        z.object({ rowId: z.string(), userId: z.string() }),
        `SELECT DISTINCT g.id AS rowId, m.userId AS userId FROM egghead_Entitlement g
         JOIN egghead_OrganizationMembership m ON m.organizationId = g.organizationId
         WHERE g.id IN (${marks(rows)})
           AND JSON_UNQUOTE(JSON_EXTRACT(m.fields, '$.hasAccountMemberRole')) = 'true'
         ORDER BY rowId, userId`,
        rows,
      );
/** Every open row that gives one of these people something, by the rule the lessons use. */
async function openFor(db: Connection, people: readonly string[]) {
  if (people.length === 0) return [];
  const columns = `g.sourceType AS source, g.entitlementType AS type,
    ROUND(UNIX_TIMESTAMP(g.expiresAt) * 1000) AS ends,
    JSON_UNQUOTE(JSON_EXTRACT(g.metadata, '$.sellableId')) AS sellableId,
    JSON_UNQUOTE(JSON_EXTRACT(g.metadata, '$.sellableType')) AS sellableType,
    JSON_UNQUOTE(JSON_EXTRACT(g.metadata, '$.restrictedToCountry')) AS restrictedToCountry`;
  const rows = await select(
    db,
    z.object({
      rowId: z.string(),
      userId: z.string(),
      source: z.string(),
      type: z.string(),
      ends: z.coerce.number().nullable(),
      sellableId: z.string().nullable(),
      sellableType: z.string().nullable(),
      restrictedToCountry: z.string().nullable(),
    }),
    `SELECT g.id AS rowId, g.userId AS userId, ${columns}
     FROM egghead_Entitlement g WHERE g.userId IN (${marks(people)}) AND g.deletedAt IS NULL
     UNION
     SELECT g.id, m.userId, ${columns}
     FROM egghead_OrganizationMembership m
     JOIN egghead_Entitlement g ON g.organizationId = m.organizationId
     WHERE m.userId IN (${marks(people)}) AND g.deletedAt IS NULL
       AND JSON_UNQUOTE(JSON_EXTRACT(m.fields, '$.hasAccountMemberRole')) = 'true'`,
    [...people, ...people],
  );
  return rows.flatMap(({ ends, restrictedToCountry, ...row }) => {
    const { rowId, userId, source, type } = row;
    // For a course: does it open at least that one, and for whoever asks?
    const opens = (country: string | null) =>
      entitlementGrantsAccess(
        { ...row, entitlementType: type, restrictedToCountry: country },
        { legacyRailsPlaylistId: row.sellableId },
      );
    if (!opens(null)) return [];
    const expiresAt = ends === null ? null : new Date(ends).toISOString();
    const country = opens(restrictedToCountry)
      ? null
      : normalizeRequestCountry(restrictedToCountry);
    return [{ rowId, userId, source, type, expiresAt, ...(country ? { country } : {}) }];
  });
}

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
  noSignIn: hasNoSignIn(user),
  blocked: await isBlocked(db, user.email),
});
/** Their account can be gone while a row or a seat is still there. */
async function personById(db: Connection, userId: string): Promise<Person> {
  const [user] = await usersBy(db, "id", userId, false);
  return user
    ? personOf(db, user)
    : { userId, email: "", unavailable: true, noSignIn: true, blocked: false };
}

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
  asked: Asked,
  lock: boolean,
): Promise<Facts> {
  const ended = asked?.ended ?? null;
  if (!("email" in request)) {
    const plan = "oldPlan" in request ? request.oldPlan : null;
    const rows =
      "oldPlan" in request
        ? await planRows(db, request.oldPlan, lock)
        : await teamRows(db, request.companyTeam, lock);
    if (rows.length === 0) return refuse(plan === null ? "TEAM_NOT_FOUND" : "NOTHING_OPEN");
    // Everybody whose access changes. An undo is about the rows its change closed.
    const ours = new Set(receipt?.plan.changes.map((one) => one.row.id));
    const theirs = rows.filter((row) => (receipt ? ours.has(row.id) : !row.state.closed));
    const seated = await seatedOn(
      db,
      theirs.map((row) => row.id),
    );
    const ids = [...new Set([...theirs, ...seated].flatMap((row) => row.userId ?? []))];
    // Stripe was asked about the plan that this number meant then.
    if (asked && plan !== null) {
      const [now] = await mapped(db, plan);
      if (now?.id !== asked.id) return refuse("PLAN_MISMATCH");
    }
    const people = await mapInOrder(
      ids.toSorted((a, b) => a.localeCompare(b)),
      (userId) => personById(db, userId),
    );
    const opened = plan === null ? [] : await openFor(db, ids);
    return { people, rows, ended, seated, opened, team: [], seats: [], courseExists: false };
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
    ended,
    seated: await seatedOn(
      db,
      rows.map((row) => row.id),
    ),
    opened: [],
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
  // Before the transaction: Stripe can be slow, and a long one gets killed.
  const asked = await askStripe(deps, request, receipt);
  let written = false;
  await db.beginTransaction();
  try {
    const facts = await readFacts(db, request, receipt, asked, true);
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
  // The rows change all the same. There may still be people with seats.
  ...(plan.people.length === 0 ? { nobodyListed: true } : {}),
  leftOut: plan.leftOut.length,
  ...(plan.noAccess ? { noAccess: plan.noAccess.length } : {}),
  rows: plan.changes.map((one) => {
    const { row, before, after } = one;
    return {
      source: row.sourceType,
      from: before === null ? "none" : before.closed ? "closed" : (before.expiresAt ?? "no end"),
      to: after.closed ? "closed" : (after.expiresAt ?? "no end"),
      ...(ranOut(plan, one) ? { ranOut: true } : {}),
    };
  }),
  alsoHas: plan.alsoHas,
});

const required = (value: string | undefined) => value || refuse("INPUT_INVALID");
/** A missing, open or malformed custody file: say so, never what it holds. */
const usable = <T>(work: Promise<T>) => work.catch(() => refuse("INPUT_INVALID"));
const load = <T>(path: string, parser: z.ZodType<T>) =>
  usable(readPaidPrivate(path).then((content) => parser.parse(JSON.parse(content))));

export async function runMemberAccess(
  argv: string[],
  connect: (options: {
    database: string;
    branch: string;
    apply: boolean;
    /** A plan is to end, so Stripe has to be asked. */
    stripe: boolean;
  }) => Promise<Deps>,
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
    stripe: !receipt && request.action === "end" && "oldPlan" in request,
  });
  try {
    if (!plan || request.action === "look") {
      const { db, target, live } = deps;
      const asked = await askStripe(deps, request, receipt);
      await db.query("SET TRANSACTION READ ONLY");
      await db.beginTransaction();
      const read = async () => ({
        facts: await readFacts(db, request, receipt, asked, false),
        // They often have no seat, and then no plan file names them.
        owners:
          request.action === "look" && "oldPlan" in request
            ? await mapInOrder(await ownersOf(db, request.oldPlan), ({ userId }) =>
                personById(db, userId),
              )
            : undefined,
      });
      const { facts, owners } = await read().finally(() => db.rollback());
      if (request.action === "look") {
        const { people, rows, seats } = facts;
        const list = { people, owners, rows, seats };
        await usable(writeBridgePrivate(planPath, `${JSON.stringify(list, null, 2)}\n`));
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
    const detail = error instanceof AccessRefused ? error.detail : {};
    console.error(JSON.stringify({ event: "member_access_refused", codes, ...detail }));
    if (codes.includes("INPUT_INVALID")) console.error(HELP);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await printMemberAccess(process.argv.slice(2), ({ stripe, ...options }) =>
    (stripe ? connectFromEnvironment : connectWithoutStripe)({ ...options, approval: APPROVAL }),
  );
