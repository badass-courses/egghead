#!/usr/bin/env node
// Change one member's email on the new site, or undo a change this script made.
// `--release` opens a former address again: member-email-change-release.ts.
// Dry run unless `--apply`. Steps and refusal codes: docs/runbooks/member-email-change.md.
//
// Order of an apply, so a stop anywhere can be finished by running it again:
//   1. The private receipt, before anything changes.
//   2. One database transaction: lock, judge everything again, move the account,
//      end its sessions and unused links, record the change as pending.
//   3. The member's CourseBuilder Stripe customers, each read back.
//   4. End sessions and links once more, then mark the change done.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import mysql, { type Connection } from "mysql2/promise";
import { z } from "zod";
import { bridgeHash, canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import {
  assertCommerceWritesAllowed,
  assertDatabaseUrlForRuntime,
  getDatabaseUrl,
  mysqlConnectionOptionsFromUrl,
} from "../apps/web/src/db/local-docker";
import { copyAddressRefusals } from "../apps/web/src/marketing/copy";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { readPaidPrivate, writeBridgePrivate } from "./access-bridge-private";
import { sourceFingerprint } from "./erasure-cb-evidence";
import { checkMarketingList, refuseMarketing } from "./member-email-change-marketing";
import {
  draftPlan,
  EmailChangeRefused,
  judgeMove,
  PLAN_MAX_AGE_MS,
  parsePlanText,
  planText,
  receiptSchema,
  refuseChange,
  requestedAddresses,
  requestSchema,
  requestSha256,
  type ChangePlan,
  type ChangeReceipt,
  type ChangeRequest,
  type DatabaseFacts,
  type Move,
  type StripeFacts,
} from "./member-email-change-model";
import {
  customerAt,
  endOldAccess,
  isMembersCustomer,
  judgeCustomer,
  readDatabase,
  readRecord,
  readStripe,
  readSuppressed,
  type StripeClient,
} from "./member-email-change-read";
import {
  applyRelease,
  parseReleasePlan,
  planRelease,
  releasePlanText,
  releaseRequestSchema,
} from "./member-email-change-release";

const HELP =
  "usage: member:email-change (--request <file> | --undo <receipt> | --release <file>) --plan <file> --database <name> --branch <name> [--apply --expect-plan <sha256> --confirm-linked-accounts <n> --receipt <file>]";

export type ChangeDeps = {
  readonly db: Connection;
  readonly stripe: StripeClient;
  /** The database this run is connected to, keyed; never its credentials. */
  readonly target: string;
  readonly live: boolean;
  readonly hash: (email: string) => Promise<string>;
};

async function moveFor(deps: ChangeDeps, request: ChangeRequest, undo: boolean): Promise<Move> {
  const { oldEmail, newEmail } = requestedAddresses(request);
  const [from, to] = undo ? [newEmail, oldEmail] : [oldEmail, newEmail];
  return {
    userId: request.userId,
    from,
    to,
    fromHmac: await deps.hash(from),
    toHmac: await deps.hash(to),
    accountKey: await deps.hash("linked-account-ref"),
    undo,
  };
}

/** Read everything and judge it. Writes nothing. */
export async function planChange(
  deps: ChangeDeps,
  input: { readonly request: ChangeRequest; readonly receipt: ChangeReceipt | null; id?: string },
) {
  const { db, stripe, target, live } = deps;
  const move = await moveFor(deps, input.request, input.receipt !== null);
  const id = input.id ?? input.receipt?.plan.id ?? randomUUID();
  await db.query("SET TRANSACTION READ ONLY");
  await db.beginTransaction();
  let database: DatabaseFacts;
  try {
    await checkMarketingList(db);
    database = await readDatabase(db, id, move);
  } finally {
    await db.rollback();
  }
  // Outside the transaction: Stripe can be slow, and a long one gets killed.
  const customers = await readStripe(stripe, db, move, { mapped: database.mappedCustomers, live });
  return {
    move,
    database,
    customers,
    refusals: judgeMove(move, database, customers, input.receipt),
    plan: draftPlan(
      {
        id,
        createdAt: new Date(Date.now()).toISOString(),
        requestSha256: requestSha256(input.request),
        target,
        live,
      },
      move,
      database,
      customers,
    ),
  };
}

const errno = (error: unknown) => z.object({ errno: z.number() }).safeParse(error).data?.errno;

/** Everything in our database, or none of it. */
async function moveAccount(
  deps: ChangeDeps,
  plan: ChangePlan,
  move: Move,
  customers: StripeFacts,
  receipt: ChangeReceipt | null,
) {
  const { db, target, live } = deps;
  let recording = false;
  try {
    await db.beginTransaction();
    const database = await readDatabase(db, plan.id, move, true);
    // Another run of this same plan got here first. Running again finishes it.
    if (database.record === (move.undo ? "undo_pending" : "stripe_pending"))
      refuseChange("TRY_AGAIN");
    const refusals = judgeMove(move, database, customers, receipt);
    if (refusals.length) refuseChange(...refusals);
    const { id, createdAt, requestSha256: approved } = plan;
    const now = draftPlan(
      { id, createdAt, requestSha256: approved, target, live },
      move,
      database,
      customers,
    );
    if (planText(now) !== planText(plan)) refuseChange("PLAN_MISMATCH");
    await copyAddressRefusals(drizzle(db), move.userId, move.from).catch(refuseMarketing);
    // Unverified until the member signs in through the new address.
    await db.query("UPDATE egghead_User SET email = ?, emailVerified = NULL WHERE id = ?", [
      move.to,
      move.userId,
    ]);
    const ended = await endOldAccess(db, move);
    recording = true;
    if (move.undo) {
      const [marked] = await db.query(
        "UPDATE egghead_MemberEmailChange SET state = 'undo_pending' WHERE id = ? AND state = 'done'",
        [plan.id],
      );
      // `readDatabase` holds this row, so it can't have changed. If it ever could,
      // the address may be somebody else's by now.
      if (z.object({ affectedRows: z.number() }).parse(marked).affectedRows !== 1)
        refuseChange("CHANGED_SINCE");
      // The move back gets its own row, for its time. The erasure pass needs it.
      await db.query(
        "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state, createdAt) VALUES (?, ?, ?, ?, 'moved_back', UTC_TIMESTAMP(3))",
        [randomUUID(), move.userId, move.fromHmac, move.toHmac],
      );
    } else
      await db.query(
        "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state, createdAt) VALUES (?, ?, ?, ?, 'stripe_pending', UTC_TIMESTAMP(3))",
        [plan.id, move.userId, move.fromHmac, move.toHmac],
      );
    await db.commit();
    return ended;
  } catch (error) {
    await db.rollback();
    // A duplicate record means another run of this plan got there first, so
    // running again finishes it. A duplicate email means the address went.
    if (errno(error) === 1062) refuseChange(recording ? "TRY_AGAIN" : "PLAN_MISMATCH");
    // A deadlock or a lock wait.
    if (errno(error) === 1213 || errno(error) === 1205) refuseChange("TRY_AGAIN");
    throw error;
  }
}

/** Set and read back every customer this plan changes. Safe to repeat. A
 * resume can come much later, so each customer is proved again just before its
 * write: still this member's, this change still waiting on Stripe, and no
 * erasure begun for either address.
 */
async function moveCustomers(
  deps: ChangeDeps,
  plan: ChangePlan,
  move: Move,
  pending: "stripe_pending" | "undo_pending",
) {
  const { db, stripe, live } = deps;
  return mapInOrder(
    plan.customers.filter((customer) => customer.action === "change"),
    async ({ id }) => {
      const judged = await judgeCustomer(stripe, db, move, { id, mapped: true, live });
      if (!judged || "refusal" in judged)
        return refuseChange(judged?.refusal ?? "STRIPE_CUSTOMER_UNCLEAR", "CHANGE_PENDING");
      // Deleted in Stripe since: there is no address left to change.
      if (judged.fact.at === "deleted") return false;
      if (judged.fact.action !== "change" || !(await isMembersCustomer(db, id, move)))
        return refuseChange("STRIPE_CUSTOMER_UNCLEAR", "CHANGE_PENDING");
      if (judged.fact.at === "to") return false;
      if ((await readRecord(db, plan.id, move)) !== pending) return refuseChange("CHANGED_SINCE");
      if (await readSuppressed(db, move))
        return refuseChange("ADDRESS_SUPPRESSED", "CHANGE_PENDING");
      await stripe.customers.update(id, { email: move.to });
      const after = await stripe.customers.retrieve(id);
      if (after.deleted || customerAt(after.email, move) !== "to")
        refuseChange("STRIPE_FAILED", "CHANGE_PENDING");
      // Another run finished while this write was on its way. If that is all,
      // Stripe is right. If it was undone too, Stripe now has the wrong address.
      // Stop here, and running this again says which.
      if ((await readRecord(db, plan.id, move)) !== pending) refuseChange("CHANGED_SINCE");
      return true;
    },
  );
}

/** Apply one approved plan, or finish one that stopped partway. */
export async function applyChange(
  deps: ChangeDeps,
  input: {
    readonly plan: ChangePlan;
    readonly request: ChangeRequest;
    readonly receipt: ChangeReceipt | null;
    /** Saves the receipt. Called before the first write. */
    readonly saveReceipt: () => Promise<void>;
  },
) {
  const { db, stripe } = deps;
  const { plan, receipt } = input;
  const undo = receipt !== null;
  const move = await moveFor(deps, input.request, undo);
  if (
    plan.undo !== undo ||
    plan.target !== deps.target ||
    plan.live !== deps.live ||
    plan.requestSha256 !== requestSha256(input.request) ||
    plan.userId !== move.userId ||
    plan.fromHmac !== move.fromHmac ||
    plan.toHmac !== move.toHmac ||
    (receipt && plan.id !== receipt.plan.id)
  )
    refuseChange("PLAN_MISMATCH");
  const [pending, settled] = undo
    ? (["undo_pending", "undone"] as const)
    : (["stripe_pending", "done"] as const);
  const state = await readRecord(db, plan.id, move);
  const summary = { undo, id: plan.id };
  // A released change is a finished one: only its old address is open again.
  if (state === settled || (!undo && state === "released")) {
    // Finished, but a later change can have moved the member on. Then a slow
    // write from this one may have reached Stripe last, so don't call it done.
    if ((await readDatabase(db, plan.id, move)).user?.email !== "to") refuseChange("CHANGED_SINCE");
    return { ...summary, state, alreadyDone: true };
  }
  if (!undo && (state === "undo_pending" || state === "undone"))
    refuseChange("CHANGE_ALREADY_UNDONE");
  let ended = { links: 0, sessions: 0 };
  if (state !== pending) {
    // Only the first write: a change that stopped partway must still finish.
    if (!(Date.now() - Date.parse(plan.createdAt) <= PLAN_MAX_AGE_MS)) refuseChange("PLAN_EXPIRED");
    // Pending changes already copied refusals in the account transaction.
    await checkMarketingList(db);
    // Stripe is read before the lock, so no row is held while it answers. The
    // transaction then compares everything with the approved plan.
    const { mappedCustomers } = await readDatabase(db, plan.id, move);
    const customers = await readStripe(stripe, db, move, {
      mapped: mappedCustomers,
      live: deps.live,
    });
    await input.saveReceipt();
    ended = await moveAccount(deps, plan, move, customers, receipt);
  }
  // Nothing else may have moved the account since the first step.
  const standing = await readDatabase(db, plan.id, move);
  if (standing.user?.email !== "to" || standing.record !== pending) refuseChange("CHANGED_SINCE");
  // An erasure that has begun: the pass deletes the account, so write no more.
  if (standing.suppressed) refuseChange("ADDRESS_SUPPRESSED", "CHANGE_PENDING");
  let changed: boolean[];
  try {
    changed = await moveCustomers(deps, plan, move, pending);
  } catch (error) {
    if (error instanceof EmailChangeRefused) throw error;
    // The account has moved and the record says Stripe is pending.
    return refuseChange("STRIPE_FAILED", "CHANGE_PENDING");
  }
  // The last write can have crossed an erasure that began meanwhile.
  if (await readSuppressed(db, move)) refuseChange("ADDRESS_SUPPRESSED", "CHANGE_PENDING");
  // A link clicked while the change was being saved can have opened a session.
  const swept = await endOldAccess(db, move);
  await db.query("UPDATE egghead_MemberEmailChange SET state = ? WHERE id = ? AND state = ?", [
    settled,
    plan.id,
    pending,
  ]);
  if ((await readRecord(db, plan.id, move)) !== settled) refuseChange("CHANGED_SINCE");
  return {
    ...summary,
    state: settled,
    resumed: state === pending,
    customersChanged: changed.filter(Boolean).length,
    sessionsEnded: ended.sessions + swept.sessions,
    linksRemoved: ended.links + swept.links,
  };
}

/** Counts and hashes only: no address, name, token or provider id. */
function report(result: Awaited<ReturnType<typeof planChange>>) {
  const { plan, database, refusals } = result;
  return {
    mode: "dry-run",
    undo: plan.undo,
    refusals,
    planSha256: refusals.length ? null : bridgeHash(planText(plan)),
    accountAlreadyMoved: plan.accountAlreadyMoved,
    onRails: plan.railsUserId !== null,
    sealed: database.sealed,
    otherRailsAccounts: database.otherRailsAccounts.found,
    otherRailsAccountsHere: database.otherRailsAccounts.here,
    linkedAccounts: plan.accounts.map(({ provider, ref }) => ({ provider, ref: ref.slice(0, 12) })),
    customersToChange: plan.customers.filter((row) => row.action === "change").length,
    customersLeft: plan.customers.filter((row) => row.action === "leave").length,
    ...database.counts,
  };
}

const required = (value: string | undefined) => value || refuseChange("INPUT_INVALID");
/** A missing, open or malformed custody file: say so, never what it holds. */
const usable = <T>(work: Promise<T>) => work.catch(() => refuseChange("INPUT_INVALID"));
const load = <T>(path: string, schema: z.ZodType<T>) =>
  usable(readPaidPrivate(path).then((text) => schema.parse(JSON.parse(text))));

export async function runMemberEmailChange(
  argv: string[],
  connect: (options: { database: string; branch: string; apply: boolean }) => Promise<ChangeDeps>,
) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      request: { type: "string" },
      undo: { type: "string" },
      release: { type: "string" },
      plan: { type: "string" },
      receipt: { type: "string" },
      "expect-plan": { type: "string" },
      "confirm-linked-accounts": { type: "string", default: "0" },
      database: { type: "string" },
      branch: { type: "string" },
      apply: { type: "boolean", default: false },
    },
  });
  if ([values.request, values.undo, values.release].filter(Boolean).length !== 1)
    refuseChange("INPUT_INVALID");
  const planPath = required(values.plan);
  const connected = () =>
    connect({
      database: required(values.database),
      branch: required(values.branch),
      apply: values.apply,
    });
  if (values.release) {
    const releasing = await load(values.release, releaseRequestSchema);
    const approved = values.apply
      ? parseReleasePlan(await usable(readPaidPrivate(planPath)), values["expect-plan"])
      : null;
    const releaseDeps = await connected();
    try {
      if (approved) return await applyRelease(releaseDeps, { plan: approved, request: releasing });
      const drafted = await planRelease(releaseDeps, releasing);
      if (!drafted.refusals.length)
        await usable(writeBridgePrivate(planPath, releasePlanText(drafted.plan)));
      return drafted.report;
    } finally {
      await releaseDeps.db.end();
    }
  }
  const receipt = values.undo ? await load(values.undo, receiptSchema) : null;
  const request = receipt?.request ?? (await load(required(values.request), requestSchema));
  const plan = values.apply
    ? parsePlanText(await usable(readPaidPrivate(planPath)), values["expect-plan"])
    : null;
  if (plan && values["confirm-linked-accounts"] !== String(plan.accounts.length))
    refuseChange("LINKED_ACCOUNTS_UNCONFIRMED");
  const receiptPath = plan && !receipt ? required(values.receipt) : null;
  const deps = await connected();
  try {
    if (!plan) {
      const drafted = await planChange(deps, { request, receipt });
      if (!drafted.refusals.length)
        await usable(writeBridgePrivate(planPath, planText(drafted.plan)));
      return report(drafted);
    }
    const saveReceipt = async () => {
      if (!receiptPath) return;
      const text = `${canonicalBridge({
        format: "egghead-member-email-change-receipt/v1",
        planSha256: bridgeHash(planText(plan)),
        request,
        plan,
      } satisfies ChangeReceipt)}\n`;
      // A rerun finds the receipt the stopped run already saved.
      const saved = await readPaidPrivate(receiptPath).catch(() => null);
      if (saved === null) await usable(writeBridgePrivate(receiptPath, text));
      else if (saved !== text) refuseChange("INPUT_INVALID");
    };
    return {
      mode: "apply",
      ...(await applyChange(deps, { plan, request, receipt, saveReceipt })),
    };
  } finally {
    await deps.db.end();
  }
}

/** Under the wrong key every address looks unsuppressed. The erasure pass
 * recorded the right key's fingerprint; anything else refuses.
 */
export async function assertSuppressionKey(db: Connection, key: string) {
  const [rows] = await db.query(
    "SELECT suppressionKeyFingerprint AS fingerprint FROM egghead_LegacyIdentityIndexLock WHERE id = 1",
  );
  const [row] = z.array(z.object({ fingerprint: z.string().nullable() })).parse(rows);
  if (row?.fingerprint !== (await suppressionKeyFingerprint(key))) refuseChange("KEY_MISMATCH");
}

type ConnectOptions = {
  database: string;
  branch: string;
  apply: boolean;
  /** The switch an operator sets for this script's applies. */
  approval?: string;
};
/** The operator's own database login, from the environment. */
function databaseFromEnvironment(options: ConnectOptions) {
  const url = getDatabaseUrl();
  const safety = options.apply
    ? assertCommerceWritesAllowed(url)
    : assertDatabaseUrlForRuntime(url);
  if (safety.database !== options.database) refuseChange("WRONG_DATABASE");
  if (
    options.apply &&
    (process.env[options.approval ?? "EGGHEAD_MEMBER_EMAIL_CHANGE_APPROVED"] !== "true" ||
      (process.env["EGGHEAD_DB_READ_ONLY"] ?? "").trim() !== "")
  )
    refuseChange("APPROVAL_REQUIRED");
  const key = required(process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);
  const live = safety.runtime === "production";
  const connect = async () => {
    const db = await mysql.createConnection(mysqlConnectionOptionsFromUrl(url));
    try {
      await assertSuppressionKey(db, key);
    } catch (error) {
      await db.end();
      throw error;
    }
    return {
      db,
      target: sourceFingerprint(url, key, options.branch),
      live,
      hash: (email: string) => suppressionHmac(email, key),
    };
  };
  return { live, connect };
}
/** For a script that has no business with Stripe. */
export const connectWithoutStripe = (
  options: ConnectOptions,
): Promise<Omit<ChangeDeps, "stripe">> => databaseFromEnvironment(options).connect();

/** The same login, and the operator's Stripe key. */
export async function connectFromEnvironment(options: ConnectOptions): Promise<ChangeDeps> {
  const { live, connect } = databaseFromEnvironment(options);
  const token = required(process.env["STRIPE_SECRET_TOKEN"]);
  // A live key only ever meets the production database, and the reverse.
  if (/^(?:sk|rk)_live_/.test(token) !== live) refuseChange("WRONG_DATABASE");
  const { stripe } = new StripePaymentAdapter({
    stripeToken: token,
    stripeWebhookSecret: "unused",
  });
  return { ...(await connect()), stripe };
}

/** Run it and print the outcome. Returns the exit code. */
export async function printMemberEmailChange(
  ...input: Parameters<typeof runMemberEmailChange>
): Promise<0 | 1> {
  try {
    const result = await runMemberEmailChange(...input);
    console.log(JSON.stringify(result));
    return "refusals" in result && result.refusals.length ? 1 : 0;
  } catch (error) {
    // Codes only: a driver or Stripe message can quote an address.
    const codes = error instanceof EmailChangeRefused ? error.codes : ["UNEXPECTED_FAILURE"];
    console.error(JSON.stringify({ event: "member_email_change_refused", codes }));
    if (codes.includes("INPUT_INVALID")) console.error(HELP);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await printMemberEmailChange(process.argv.slice(2), connectFromEnvironment);
