#!/usr/bin/env node
// Give a team bought or moved over here a new administrator, or undo that.
// Dry run unless `--apply`. Steps and refusals: docs/runbooks/team-administrator-change.md.
//
// Order of an apply, so a stop anywhere can be finished by running it again:
//   1. The private receipt, before anything changes.
//   2. One database transaction: lock the plan row, judge everything again, and
//      move every record that names the administrator. From here the old one is
//      out, and any Stripe event keeps the new one: the writer finds the row by
//      plan and customer, and takes the administrator from the row.
//   3. Stripe, each value read back: the customer's address, so the old
//      administrator can buy a plan of their own again, and their id where one
//      is, so the new one can open billing.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { finalOwner, ownerAt, readOwnerMarker } from "@egghead/core/owner-timeline";
import type { Connection } from "mysql2/promise";
import { z } from "zod";
import { bridgeHash, canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import {
  CURRENT_SUBSCRIPTION_STATUSES,
  EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
} from "../apps/web/src/subscriptions/access";
import { IMPORTED_GRANT_SOURCE } from "../apps/web/src/subscriptions/grants/policy";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { subscriptionStateSchema } from "../apps/web/src/subscriptions/lifecycle";
import { customersReached } from "../apps/web/src/subscriptions/pilot";
import { renewalRecipient } from "../apps/web/src/subscriptions/renewal/recipient";
import { handoverState, isTeamSubscription } from "../apps/web/src/subscriptions/team-contracts";
import { readPaidPrivate, writeBridgePrivate } from "./access-bridge-private";
import { connectFromEnvironment, type ChangeDeps } from "./member-email-change";
import { EmailChangeRefused } from "./member-email-change-model";
import { liveBilling } from "./member-email-change-read";
import {
  AdministratorChangeRefused,
  administratorReceiptSchema,
  administratorRequestSchema,
  draftPlan,
  fitsPlan,
  judgeTeam,
  moveOf,
  parsePlanText,
  PLAN_MAX_AGE_MS,
  planText,
  refuse,
  requestSha256,
  teamPlace,
  type AdministratorPlan,
  type AdministratorReceipt,
  type AdministratorRefusal,
  type AdministratorRequest,
  type Move,
  type StripeFacts,
  type TeamFacts,
} from "./team-administrator-change-model";

const HELP =
  "usage: team:administrator-change (--request <file> | --undo <receipt>) --plan <file> --database <name> --branch <name> [--apply --expect-plan <sha256> --receipt <file>]";
export const APPROVAL = "EGGHEAD_TEAM_ADMINISTRATOR_CHANGE_APPROVED";

async function select<Row>(
  db: Connection,
  row: z.ZodType<Row>,
  sql: string,
  values: readonly string[],
) {
  const [rows] = await db.query(sql, [...values]);
  return z.array(row).parse(rows);
}
const json = z.preprocess(
  (value) => (typeof value === "string" ? JSON.parse(value) : (value ?? {})),
  z.record(z.string(), z.unknown()),
);
const text = (value: unknown) => (typeof value === "string" ? value : null);
const banned = (role: string, fields: Record<string, unknown>) =>
  role === "banned" || fields["isBanned"] === true || fields["isBanned"] === "true";

/** They pay for something else, here or on the old site. One billing button
 * can't serve both. The team being changed doesn't count. */
async function paysForAnother(db: Connection, userId: string, subscriptionId: string) {
  const present = z.object({ present: z.literal(1) });
  const statuses = CURRENT_SUBSCRIPTION_STATUSES.map(() => "?").join(", ");
  // The customer's collation differs from the other two tables': see status.ts.
  const here = await select(
    db,
    present,
    `SELECT 1 AS present FROM egghead_MerchantCustomer mc
     JOIN egghead_MerchantSubscription ms
       ON ms.merchantCustomerId = mc.id COLLATE utf8mb4_unicode_ci
       AND ms.merchantCustomerId = CAST(mc.id AS BINARY)
     JOIN egghead_Subscription s ON s.merchantSubscriptionId = ms.id
     WHERE mc.userId = ? AND s.id <> ? AND s.status IN (${statuses}) LIMIT 1`,
    [userId, subscriptionId, ...CURRENT_SUBSCRIPTION_STATUSES],
  );
  const live = `g.sourceType = ? AND g.entitlementType = ? AND g.deletedAt IS NULL
       AND g.organizationMembershipId IS NULL`;
  const imported = [IMPORTED_GRANT_SOURCE, EGGHEAD_SUBSCRIPTION_ENTITLEMENT];
  const there = await select(
    db,
    present,
    `(SELECT 1 AS present FROM egghead_Entitlement g WHERE g.userId = ? AND ${live} LIMIT 1)
     UNION
     (SELECT 1 AS present FROM egghead_OrganizationMembership m
     JOIN egghead_Entitlement g ON g.organizationId = m.organizationId
     WHERE m.userId = ? AND JSON_EXTRACT(m.fields, '$.hasAccountOwnerRole') = TRUE
       AND ${live} LIMIT 1)`,
    [userId, ...imported, userId, ...imported],
  );
  return here.length > 0 || there.length > 0;
}

/** Everything that names the team's administrator, or decides who may be it.
 * `lock` takes the plan row first, as the billing writer does. */
async function readTeam(
  deps: ChangeDeps,
  subscriptionId: string,
  move: Move,
  lock = false,
): Promise<TeamFacts> {
  const { db } = deps;
  const forUpdate = lock ? " FOR UPDATE" : "";
  const [row] = await select(
    db,
    z.object({
      id: z.string(),
      organizationId: z.string().nullable(),
      merchantSubscriptionId: z.string(),
      status: z.string(),
      fields: json,
      fieldsType: z.string().nullable(),
    }),
    `SELECT id, organizationId, merchantSubscriptionId, status, fields, JSON_TYPE(fields) AS fieldsType
     FROM egghead_Subscription WHERE id = ?${forUpdate}`,
    [subscriptionId],
  );
  if (row?.id !== subscriptionId) return null;
  const [merchant] = await select(
    db,
    z.object({ identifier: z.string().nullable(), merchantCustomerId: z.string().nullable() }),
    "SELECT identifier, merchantCustomerId FROM egghead_MerchantSubscription WHERE id = ?",
    [row.merchantSubscriptionId],
  );
  const plans = await select(
    db,
    z.object({ id: z.string() }),
    "SELECT id FROM egghead_Subscription WHERE merchantSubscriptionId = ? LIMIT 2",
    [row.merchantSubscriptionId],
  );
  const [customer] = await select(
    db,
    z.object({ id: z.string(), userId: z.string(), identifier: z.string() }),
    `SELECT id, userId, identifier FROM egghead_MerchantCustomer WHERE id = ?${forUpdate}`,
    [merchant?.merchantCustomerId ?? ""],
  );
  const members = await select(
    db,
    z.object({ userId: z.string(), fields: json }),
    `SELECT userId, fields FROM egghead_OrganizationMembership WHERE organizationId = ?${forUpdate}`,
    [row.organizationId ?? ""],
  );
  const users = await select(
    db,
    z.object({ id: z.string(), email: z.string(), role: z.string(), fields: json }),
    `SELECT id, email, role, fields FROM egghead_User WHERE id IN (?, ?)${forUpdate}`,
    [move.from, move.to],
  );
  const next = users.find((user) => user.id === move.to);
  const usable =
    next !== undefined &&
    !banned(next.role, next.fields) &&
    !isErasureSentinelUser(next) &&
    z.email().safeParse(next.email).success;
  const erasing = usable
    ? await select(
        db,
        z.object({ present: z.literal(1) }),
        `SELECT 1 AS present FROM egghead_ErasureSuppression WHERE hmac = ?${lock ? " FOR SHARE" : ""}`,
        [await deps.hash(next.email)],
      )
    : [];
  const { fields } = row;
  const state = subscriptionStateSchema.safeParse(fields["membershipState"]);
  const handover = handoverState(fields);
  return {
    owners: [
      text(fields["ownerId"]),
      state.success ? state.data.ownerId : null,
      customer?.userId ?? null,
    ],
    state: state.success ? state.data : null,
    team: isTeamSubscription(fields),
    onRails:
      handover === "released" ||
      fields["ownerId"] === undefined ||
      fields["source"] === IMPORTED_GRANT_SOURCE,
    linked:
      row.fieldsType === "OBJECT" &&
      handover !== "malformed" &&
      plans.length === 1 &&
      Boolean(row.organizationId && merchant?.identifier) &&
      customer !== undefined &&
      customer.id === merchant?.merchantCustomerId,
    rowStatus: row.status,
    organizationId: row.organizationId ?? "",
    customerRowId: customer?.id ?? "",
    stripeCustomerId: customer?.identifier ?? "",
    stripeSubscriptionId: merchant?.identifier ?? "",
    members: members.map((member) => ({
      userId: member.userId,
      owner: member.fields["hasAccountOwnerRole"] === true,
    })),
    newEmail: usable && erasing.length === 0 ? next.email : null,
    oldEmail: users.find((user) => user.id === move.from)?.email ?? null,
    newHasPlan: await paysForAnother(db, move.to, subscriptionId),
  };
}

const unread = (...refusals: AdministratorRefusal[]): StripeFacts => ({
  refusals,
  customer: null,
  subscription: null,
});

/** The team's Stripe customer and plan, and anything else on the new
 * administrator's address that still bills. */
async function readStripe(
  deps: ChangeDeps,
  move: Move,
  team: NonNullable<TeamFacts>,
): Promise<StripeFacts> {
  const { stripe, live } = deps;
  const { stripeCustomerId, stripeSubscriptionId, newEmail } = team;
  const customer = await stripe.customers.retrieve(stripeCustomerId);
  if (customer.deleted || customer.id !== stripeCustomerId || customer.livemode !== live)
    return unread("STRIPE_CUSTOMER_UNCLEAR");
  const marker = readOwnerMarker(customer.metadata);
  if (
    marker.source !== "explicit" ||
    marker.mirrorMismatch ||
    ownerAt(marker.timeline, Math.floor(Date.now() / 1000)) !== "cb" ||
    finalOwner(marker.timeline) !== "cb"
  )
    return unread("RAILS_OWNS_BILLING");
  const page = await stripe.subscriptions.list({
    customer: stripeCustomerId,
    status: "all",
    limit: 100,
  });
  const reached = newEmail === null ? new Set<string>() : await customersReached(stripe, newEmail);
  if (page.has_more || !reached) return unread("STRIPE_READ_INCOMPLETE");
  const plan = page.data.find((row) => row.id === stripeSubscriptionId);
  const userId = customer.metadata["userId"] || null;
  const planUserId = plan?.metadata["userId"] || null;
  const known = new Set([null, move.from, move.to]);
  if (
    !customer.email ||
    !plan ||
    !known.has(userId) ||
    !known.has(planUserId) ||
    (userId === null) !== (planUserId === null)
  )
    return unread("STRIPE_CUSTOMER_UNCLEAR");
  // The new administrator would see its invoices. An attempt whose first payment
  // never went through has none, but where ids move, billing needs every plan's.
  const others = page.data.filter(
    (row) =>
      row.id !== stripeSubscriptionId && (userId !== null || row.status !== "incomplete_expired"),
  );
  const billing = await mapInOrder(
    [...reached].filter((id) => id !== stripeCustomerId).toSorted(),
    (id) => liveBilling(stripe, id),
  );
  return {
    refusals: [
      ...(CURRENT_SUBSCRIPTION_STATUSES.includes(plan.status)
        ? []
        : (["NOT_A_RUNNING_TEAM"] as const)),
      ...(others.length ? (["OTHER_PLAN_ON_CUSTOMER"] as const) : []),
      ...(billing.includes(null) ? (["STRIPE_READ_INCOMPLETE"] as const) : []),
      ...(billing.some((plans) => plans?.length)
        ? (["NEW_ADMINISTRATOR_HAS_A_PLAN"] as const)
        : []),
    ],
    customer: { email: customer.email, userId },
    subscription: { userId: planUserId },
  };
}

/** Read everything and judge it. Writes nothing. */
async function assess(
  deps: ChangeDeps,
  request: AdministratorRequest,
  receipt: AdministratorReceipt | null,
) {
  const { db } = deps;
  const move = moveOf(request, receipt !== null);
  await db.query("SET TRANSACTION READ ONLY");
  await db.beginTransaction();
  let team: TeamFacts;
  try {
    team = await readTeam(deps, request.subscriptionId, move);
  } finally {
    await db.rollback();
  }
  const fromDatabase = judgeTeam(team, move, receipt, Date.now());
  // Outside the transaction: Stripe can be slow, and a long one gets killed.
  const stripe = team?.linked && !team.onRails ? await readStripe(deps, move, team) : unread();
  const refusals = [...new Set([...fromDatabase, ...stripe.refusals])];
  if (receipt && team && stripe.customer && !fitsPlan(receipt.plan, team, stripe))
    refusals.push("CHANGED_SINCE");
  return { move, team, stripe, refusals };
}

const draft = (
  deps: ChangeDeps,
  request: AdministratorRequest,
  receipt: AdministratorReceipt | null,
  { move, team, stripe }: Awaited<ReturnType<typeof assess>>,
  createdAt: string,
) =>
  draftPlan(
    { createdAt, requestSha256: requestSha256(request), target: deps.target, live: deps.live },
    move,
    team ?? refuse("TEAM_NOT_FOUND"),
    stripe,
    receipt,
  );

const errno = (error: unknown) => z.object({ errno: z.number() }).safeParse(error).data?.errno;

/** Everything in our database, or none of it. */
async function moveTeam(
  deps: ChangeDeps,
  plan: AdministratorPlan,
  request: AdministratorRequest,
  receipt: AdministratorReceipt | null,
  stripe: StripeFacts,
) {
  const { db } = deps;
  const move = moveOf(request, receipt !== null);
  try {
    await db.beginTransaction();
    const team = await readTeam(deps, request.subscriptionId, move, true);
    const refusals = judgeTeam(team, move, receipt, Date.now());
    if (refusals.length || !team) throw new AdministratorChangeRefused(refusals);
    if (teamPlace(team, move) !== "before") refuse("TRY_AGAIN");
    const facts = { move, team, stripe, refusals };
    if (planText(draft(deps, request, receipt, facts, plan.createdAt)) !== planText(plan))
      refuse("PLAN_MISMATCH");
    await db.query(
      "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.ownerId', ?, '$.membershipState.ownerId', ?) WHERE id = ?",
      [move.to, move.to, request.subscriptionId],
    );
    await db.query("UPDATE egghead_MerchantCustomer SET userId = ? WHERE id = ?", [
      move.to,
      team.customerRowId,
    ]);
    if (plan.movesOwnerFlag)
      await db.query(
        `UPDATE egghead_OrganizationMembership
         SET fields = JSON_SET(COALESCE(fields, JSON_OBJECT()), '$.hasAccountOwnerRole', CAST(IF(userId = ?, 'true', 'false') AS JSON))
         WHERE organizationId = ? AND userId IN (?, ?)`,
        [move.to, team.organizationId, move.from, move.to],
      );
    const after = await readTeam(deps, request.subscriptionId, move, true);
    if (!after || teamPlace(after, move) !== "after") refuse("TEAM_RECORDS_DISAGREE");
    await db.commit();
  } catch (error) {
    await db.rollback();
    // A deadlock or a lock wait: nothing was written.
    if (errno(error) === 1213 || errno(error) === 1205) refuse("TRY_AGAIN");
    throw error;
  }
}

/** Set and read back what the plan moves in Stripe. Safe to repeat. */
async function moveStripe(
  deps: ChangeDeps,
  plan: AdministratorPlan,
  request: AdministratorRequest,
  receipt: AdministratorReceipt | null,
) {
  const { stripe } = deps;
  /** This change still stands, and nobody else has touched Stripe since. */
  const standing = async () => {
    const now = await assess(deps, request, receipt);
    if (!now.team || teamPlace(now.team, now.move) !== "after") return refuse("CHANGED_SINCE");
    // Banned, or an erasure has begun: write their address nowhere.
    if (now.team.newEmail === null)
      return refuse("NEW_ADMINISTRATOR_UNAVAILABLE", "CHANGE_PENDING");
    if (!now.stripe.customer) return refuse(...now.stripe.refusals, "CHANGE_PENDING");
    if (!fitsPlan(plan, now.team, now.stripe)) return refuse("CHANGED_SINCE", "CHANGE_PENDING");
    return now.stripe;
  };
  const wrote: string[] = [];
  const before = await standing();
  const { customer, subscription } = plan;
  if (
    before.customer?.email !== customer.email.after ||
    before.customer?.userId !== customer.userId.after
  ) {
    await stripe.customers.update(customer.id, {
      ...(customer.email.after ? { email: customer.email.after } : {}),
      ...(customer.userId.after ? { metadata: { userId: customer.userId.after } } : {}),
    });
    wrote.push("customer");
  }
  const next = await standing();
  if (next.subscription?.userId !== subscription.userId.after && subscription.userId.after) {
    await stripe.subscriptions.update(subscription.id, {
      metadata: { userId: subscription.userId.after },
    });
    wrote.push("plan");
  }
  const done = await standing();
  if (
    done.customer?.email !== customer.email.after ||
    done.customer?.userId !== customer.userId.after ||
    done.subscription?.userId !== subscription.userId.after
  )
    refuse("STRIPE_FAILED", "CHANGE_PENDING");
  return wrote;
}

/** Apply one approved plan, or finish one that stopped partway. */
async function applyChange(
  deps: ChangeDeps,
  input: {
    readonly plan: AdministratorPlan;
    readonly request: AdministratorRequest;
    readonly receipt: AdministratorReceipt | null;
    /** Saves the receipt. Called before the first write. */
    readonly saveReceipt: () => Promise<void>;
  },
) {
  const { plan, request, receipt } = input;
  const facts = await assess(deps, request, receipt);
  const { move, team, stripe } = facts;
  if (
    plan.undo !== move.undo ||
    plan.fromUserId !== move.from ||
    plan.toUserId !== move.to ||
    plan.target !== deps.target ||
    plan.live !== deps.live ||
    plan.requestSha256 !== requestSha256(request)
  )
    refuse("PLAN_MISMATCH");
  if (!team) return refuse("TEAM_NOT_FOUND");
  const resumed = teamPlace(team, move) === "after";
  if (!resumed) {
    if (facts.refusals.length) refuse(...facts.refusals);
    // Only the first write: a change that stopped partway must still finish.
    if (!(Date.now() - Date.parse(plan.createdAt) <= PLAN_MAX_AGE_MS)) refuse("PLAN_EXPIRED");
    await input.saveReceipt();
    await moveTeam(deps, plan, request, receipt, stripe);
  }
  let stripeChanged: string[];
  try {
    stripeChanged = await moveStripe(deps, plan, request, receipt);
  } catch (error) {
    if (error instanceof AdministratorChangeRefused) throw error;
    // The team has moved, and Stripe didn't answer.
    return refuse("STRIPE_FAILED", "CHANGE_PENDING");
  }
  // The rule that decides who gets the notices, and part of who opens billing.
  const recipient = await renewalRecipient(deps.db, plan.subscription.id, plan.customer.id);
  if (recipient?.userId !== move.to) refuse("TEAM_RECORDS_DISAGREE", "CHANGE_PENDING");
  return { state: plan.undo ? "undone" : "done", resumed, stripeChanged };
}

const moves = ({ before, after }: { before: string | null; after: string | null }) =>
  before !== after;

/** Yes or no only: the plan file has the ids and both addresses. */
function report(plan: AdministratorPlan | null, refusals: readonly AdministratorRefusal[]) {
  if (!plan) return { mode: "dry-run", refusals, planSha256: null };
  return {
    mode: "dry-run",
    undo: plan.undo,
    refusals,
    planSha256: bridgeHash(planText(plan)),
    oldKeepsSeat: plan.oldKeepsSeat,
    movesOwnerFlag: plan.movesOwnerFlag,
    stripeAddressMoves: moves(plan.customer.email),
    stripeIdMoves: moves(plan.customer.userId),
  };
}

const required = (value: string | undefined) => value || refuse("INPUT_INVALID");
/** A missing, open or malformed custody file: say so, never what it holds. */
const usable = <T>(work: Promise<T>) => work.catch(() => refuse("INPUT_INVALID"));
const load = <T>(path: string, schema: z.ZodType<T>) =>
  usable(readPaidPrivate(path).then((content) => schema.parse(JSON.parse(content))));

export async function runTeamAdministratorChange(
  argv: string[],
  connect: (options: { database: string; branch: string; apply: boolean }) => Promise<ChangeDeps>,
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
      database: { type: "string" },
      branch: { type: "string" },
      apply: { type: "boolean", default: false },
    },
  });
  if (Boolean(values.request) === Boolean(values.undo)) refuse("INPUT_INVALID");
  const planPath = required(values.plan);
  const receipt = values.undo ? await load(values.undo, administratorReceiptSchema) : null;
  const request =
    receipt?.request ?? (await load(required(values.request), administratorRequestSchema));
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
    if (!plan) {
      const facts = await assess(deps, request, receipt);
      if (facts.refusals.length) return report(null, facts.refusals);
      const drafted = draft(deps, request, receipt, facts, new Date().toISOString());
      await usable(writeBridgePrivate(planPath, planText(drafted)));
      return report(drafted, []);
    }
    const saveReceipt = async () => {
      if (!receiptPath) return;
      const content = `${canonicalBridge({
        format: "egghead-team-administrator-change-receipt/v1",
        planSha256: bridgeHash(planText(plan)),
        request,
        plan,
      } satisfies AdministratorReceipt)}\n`;
      // A rerun finds the receipt the stopped run already saved.
      const saved = await readPaidPrivate(receiptPath).catch(() => null);
      if (saved === null) await usable(writeBridgePrivate(receiptPath, content));
      else if (saved !== content) refuse("INPUT_INVALID");
    };
    return {
      mode: "apply",
      ...(await applyChange(deps, { plan, request, receipt, saveReceipt })),
    };
  } finally {
    await deps.db.end();
  }
}

/** Run it and print the outcome. Returns the exit code. */
export async function printTeamAdministratorChange(
  ...input: Parameters<typeof runTeamAdministratorChange>
): Promise<0 | 1> {
  try {
    const result = await runTeamAdministratorChange(...input);
    console.log(JSON.stringify(result));
    return "refusals" in result && result.refusals.length ? 1 : 0;
  } catch (error) {
    // Codes only: a driver or Stripe message can quote an address.
    const known =
      error instanceof AdministratorChangeRefused || error instanceof EmailChangeRefused;
    const codes: readonly string[] = known ? error.codes : ["UNEXPECTED_FAILURE"];
    console.error(JSON.stringify({ event: "team_administrator_change_refused", codes }));
    if (codes.includes("INPUT_INVALID")) console.error(HELP);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await printTeamAdministratorChange(process.argv.slice(2), (options) =>
    connectFromEnvironment({ ...options, approval: APPROVAL }),
  );
