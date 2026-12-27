#!/usr/bin/env node
// Close one held order after its refund, so the buyer's address isn't stuck.
// Dry run unless `--apply`. Steps and codes: docs/runbooks/close-refunded-order.md.
//
// It never cancels, refunds or writes anything in Stripe. An apply reads the
// record, then all of Stripe again, and only then locks the record and closes
// it, if every fact is still the one a second person approved.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import mysql, { type Connection, type ResultSetHeader } from "mysql2/promise";
import { z } from "zod";
import { bridgeHash } from "../apps/web/src/access/access-bridge-model";
import {
  assertCommerceWritesAllowed,
  assertDatabaseUrlForRuntime,
  getDatabaseUrl,
  mysqlConnectionOptionsFromUrl,
} from "../apps/web/src/db/local-docker";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import { signupCheckoutIdentifier } from "../apps/web/src/signup/native-signup-identifiers";
import { isAsciiEmail } from "../apps/web/src/signup/stored-email";
import { CHECKOUT_RESERVATION_FIELD } from "../apps/web/src/subscriptions/checkout-reservation";
import { personalOrgId } from "../apps/web/src/subscriptions/team-attempt-store";
import { readPaidPrivate, writeBridgePrivate } from "./access-bridge-private";
import {
  closeAction,
  CloseRefused,
  draftClose,
  judgeClose,
  PLAN_MAX_AGE_MS,
  parsePlanText,
  planText,
  refuseClose,
  requestSchema,
  returnedOf,
  sortPayments,
  staffCode,
  whenPaid,
  type ClosePlan,
  type CloseRequest,
  type HeldRecord,
} from "./close-refunded-order-model";
import {
  readBilling,
  readBuyAgain,
  readPayments,
  readRecord,
  type StripeClient,
} from "./close-refunded-order-read";
import { sourceFingerprint } from "./erasure-cb-evidence";

const HELP =
  "usage: signup:close-refunded --request <file> --plan <file> --database <name> --branch <name> [--apply --expect-plan <sha256> --approved-by <code> --deliveries-settled]";

export type CloseDeps = {
  readonly db: Connection;
  readonly stripe: StripeClient;
  /** The database this run is connected to, keyed; never its credentials. */
  readonly target: string;
  readonly live: boolean;
  readonly hash: (email: string) => Promise<string>;
};

/** An intent only ever starts from a printable-ASCII address. */
function addressOf(request: CloseRequest) {
  const email = normalizeSuppressionEmail(request.email);
  if (!isAsciiEmail(request.email.trim()) || !z.email().safeParse(email).success)
    refuseClose("INPUT_INVALID");
  return email;
}

/** The record first, then Stripe, so an attempt that starts in between shows. */
async function readOrder(deps: CloseDeps, request: CloseRequest, createdAt: string) {
  const email = addressOf(request);
  const identityHmac = await deps.hash(email);
  const record = await readRecord(deps.db, identityHmac);
  if (!record) return refuseClose("RECORD_NOT_FOUND");
  // Before the first read, so the oldest fact is never older than this says.
  const readAt = new Date(Date.now());
  const facts = await readBilling(deps.stripe, deps.db, email, record);
  const payments = await readPayments(deps.stripe, record, facts);
  const refusals = judgeClose(record, facts, payments, Math.floor(readAt.getTime() / 1000));
  const sorted = sortPayments(record, facts);
  const owed = sorted.owed.map((invoice) => ({
    id: invoice.id,
    amount: invoice.amountPaid,
    currency: invoice.currency,
    paidAt: whenPaid(invoice),
    returned: returnedOf(payments.find((payment) => payment.invoice === invoice.id)),
  }));
  const read = { refusals, record, readAt, email, owed, setAside: sorted.setAside };
  if (refusals.length) return { ...read, plan: null };
  const { target, live } = deps;
  const { supportReference, preparedBy } = request;
  const plan = draftClose(
    { createdAt, target, live, identityHmac, supportReference, preparedBy },
    record,
    facts,
    payments,
  );
  return { ...read, plan };
}

const proof = (plan: ClosePlan) =>
  plan.refunds.map(({ id, amount, currency }) => ({ id, amount, currency }));

/** Read everything and judge it. Writes nothing. */
export async function planClose(deps: CloseDeps, request: CloseRequest) {
  const read = await readOrder(deps, request, new Date(Date.now()).toISOString());
  return { ...read, buyAgain: await readBuyAgain(deps.stripe, deps.db, read.email) };
}

const auditRows = z.array(z.object({ resolvedAt: z.string() }));
/** What the audit row names: a team order's own attempt, or an individual's order. */
const auditId = (record: HeldRecord) => record.attemptId ?? record.intentId;
/** When this order was already closed, or null. A run can stop after the commit
 * and before it prints. Only the audit row proves it: a record can also be gone
 * because the daily job or an erasure removed it. */
async function alreadyClosed(db: Connection, plan: ClosePlan) {
  const [rows] = await db.query(
    "SELECT DATE_FORMAT(resolvedAt, '%Y-%m-%dT%H:%i:%s.%fZ') AS resolvedAt FROM egghead_PaymentResolution WHERE attemptId = ? AND outcome = 'refunded_and_cancelled' LIMIT 1",
    [auditId(plan.record)],
  );
  const [row] = auditRows.parse(rows);
  if (!row) return null;
  // Written by hand, or by a close that was never finished.
  const now = await readRecord(db, plan.identityHmac);
  if (now && auditId(now) === auditId(plan.record) && closeAction(now.state) !== null)
    return refuseClose("STILL_HELD");
  return { closedAt: new Date(row.resolvedAt).toISOString() };
}

const organizations = z.array(z.object({ fields: z.unknown() }));
const reservationOf = z.object({
  [CHECKOUT_RESERVATION_FIELD]: z.object({ paymentVersion: z.literal(1), token: z.string() }),
});
/** Clear a signed-in buyer's reservation, only if it is this order's. */
async function clearReservation(db: Connection, record: HeldRecord, userId: string) {
  const id = personalOrgId(userId);
  const [rows] = await db.query("SELECT fields FROM egghead_Organization WHERE id = ? FOR UPDATE", [
    id,
  ]);
  const held = reservationOf.safeParse(organizations.parse(rows)[0]?.fields).data;
  if (held?.[CHECKOUT_RESERVATION_FIELD].token !== record.attemptId)
    refuseClose("RESERVATION_CHANGED");
  await db.query("UPDATE egghead_Organization SET fields = JSON_REMOVE(fields, ?) WHERE id = ?", [
    `$.${CHECKOUT_RESERVATION_FIELD}`,
    id,
  ]);
}

/** How old Stripe's answers can be when the close is saved. */
const READ_MAX_AGE_MS = 60 * 1000;
/** A connection that won't close tidily never changes what the run reports. */
const quietly = (work: Promise<unknown>) => work.catch(() => {});
const errno = (error: unknown) => z.object({ errno: z.number() }).safeParse(error).data?.errno;

/** Everything, or none of it. */
async function closeRecord(
  db: Connection,
  plan: ClosePlan,
  approval: { readonly approvedBy: string; readonly at: Date; readonly readAt: Date },
) {
  const { identityHmac, record } = plan;
  const at = approval.at.toISOString().replace("T", " ").replace("Z", "");
  try {
    await db.beginTransaction();
    // A click, a delivery or the daily job can have moved it since the read.
    const now = await readRecord(db, identityHmac, true);
    if (JSON.stringify(now) !== JSON.stringify({ ...now, ...record })) refuseClose("PLAN_MISMATCH");
    await db.query(
      "INSERT INTO egghead_PaymentResolution (id, attemptId, outcome, reviewer, reason, resolvedAt) VALUES (?, ?, 'refunded_and_cancelled', ?, ?, ?)",
      [randomUUID(), auditId(record), approval.approvedBy, plan.supportReference, at],
    );
    let changed: ResultSetHeader;
    if (plan.action === "delete") {
      [changed] = await db.query<ResultSetHeader>(
        "DELETE FROM egghead_NativeSignupIntent WHERE identityHmac = ? AND intentId = ?",
        [identityHmac, record.intentId],
      );
      await db.query("DELETE FROM egghead_VerificationToken WHERE identifier = ?", [
        signupCheckoutIdentifier(identityHmac),
      ]);
    } else {
      if (record.userId !== null) await clearReservation(db, record, record.userId);
      [changed] = await db.query<ResultSetHeader>(
        "UPDATE egghead_NativeSignupIntent SET state = 'pay_expired', email = NULL, expiresAt = ?, updatedAt = ? WHERE identityHmac = ? AND intentId = ?",
        [at, at, identityHmac, record.intentId],
      );
    }
    if (changed.affectedRows !== 1) refuseClose("PLAN_MISMATCH");
    // Any wait for a lock is over by now. A dispute could have arrived meanwhile.
    if (Date.now() - approval.readAt.getTime() > READ_MAX_AGE_MS) refuseClose("TRY_AGAIN");
    await db.commit();
  } catch (error) {
    await quietly(db.rollback());
    // A deadlock or a lock wait.
    if (errno(error) === 1213 || errno(error) === 1205) refuseClose("TRY_AGAIN");
    throw error;
  }
}

/** Apply one approved plan. */
export async function applyClose(
  deps: CloseDeps,
  input: { readonly plan: ClosePlan; readonly request: CloseRequest; readonly approvedBy: string },
) {
  const { db } = deps;
  const { plan, request, approvedBy } = input;
  const email = addressOf(request);
  if (
    plan.target !== deps.target ||
    plan.live !== deps.live ||
    plan.identityHmac !== (await deps.hash(email)) ||
    plan.supportReference !== request.supportReference ||
    plan.preparedBy !== request.preparedBy
  )
    refuseClose("PLAN_MISMATCH");
  const earlier = await alreadyClosed(db, plan);
  if (earlier)
    return {
      state: "closed",
      alreadyClosed: true,
      ...earlier,
      // From the approved plan. Stripe isn't asked again, and one can fail later.
      refundsAsApproved: proof(plan),
      buyAgain: await readBuyAgain(deps.stripe, db, email, plan.identityHmac),
    };
  if (!(Date.now() - Date.parse(plan.createdAt) <= PLAN_MAX_AGE_MS)) refuseClose("PLAN_EXPIRED");
  const current = await readOrder(deps, request, plan.createdAt);
  if (!current.plan) return refuseClose(...current.refusals);
  if (planText(current.plan) !== planText(plan)) refuseClose("PLAN_MISMATCH");
  const at = new Date(Date.now());
  await closeRecord(db, plan, { approvedBy, at, readAt: current.readAt });
  return {
    state: "closed",
    alreadyClosed: false,
    refunds: proof(plan),
    stripeReadAt: current.readAt.toISOString(),
    closedAt: at.toISOString(),
    buyAgain: await readBuyAgain(deps.stripe, db, email, plan.identityHmac),
  };
}

/** Codes, counts, amounts, and invoice and refund ids: no address, name, customer or token. */
function report({
  refusals,
  record,
  plan,
  readAt,
  owed,
  setAside,
  buyAgain,
}: Awaited<ReturnType<typeof planClose>>) {
  return {
    mode: "dry-run",
    refusals,
    planSha256: plan ? bridgeHash(planText(plan)) : null,
    state: record.state,
    stripeReadAt: readAt.toISOString(),
    owed,
    setAside,
    ...(plan
      ? {
          action: plan.action,
          sessions: plan.sessions.length,
          subscriptionsEnded: plan.subscriptions.length,
          refunds: proof(plan),
        }
      : {}),
    buyAgain,
  };
}

const required = (value: string | undefined) => value || refuseClose("INPUT_INVALID");
/** A missing, open or malformed private file: say so, never what it holds. */
const usable = <T>(work: Promise<T>) => work.catch(() => refuseClose("INPUT_INVALID"));

function readFlags(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      strict: true,
      options: {
        request: { type: "string" },
        plan: { type: "string" },
        "expect-plan": { type: "string" },
        "approved-by": { type: "string" },
        "deliveries-settled": { type: "boolean", default: false },
        database: { type: "string" },
        branch: { type: "string" },
        apply: { type: "boolean", default: false },
      },
    }).values;
  } catch {
    return refuseClose("INPUT_INVALID");
  }
}

export async function runCloseRefundedOrder(
  argv: string[],
  connect: (options: { database: string; branch: string; apply: boolean }) => Promise<CloseDeps>,
) {
  const values = readFlags(argv);
  const requestPath = required(values.request);
  const planPath = required(values.plan);
  const request = await usable(
    readPaidPrivate(requestPath).then((text) => requestSchema.parse(JSON.parse(text))),
  );
  const plan = values.apply
    ? parsePlanText(await usable(readPaidPrivate(planPath)), values["expect-plan"])
    : null;
  let approvedBy = "";
  if (plan) {
    approvedBy = staffCode.safeParse(values["approved-by"]).data ?? refuseClose("INPUT_INVALID");
    if (approvedBy.toLowerCase() === plan.preparedBy.toLowerCase())
      refuseClose("SECOND_PERSON_REQUIRED");
    // Stripe's lists don't say whether a delivery is still being retried.
    if (!values["deliveries-settled"]) refuseClose("DELIVERIES_UNCONFIRMED");
  }
  const options = {
    database: required(values.database),
    branch: required(values.branch),
    apply: values.apply,
  };
  const deps = await connect(options).catch((error: unknown) => {
    if (error instanceof CloseRefused) throw error;
    // Nothing was read or written yet, so this outcome is never unknown.
    return refuseClose("NOT_CONNECTED");
  });
  try {
    if (plan) return { mode: "apply", ...(await applyClose(deps, { plan, request, approvedBy })) };
    const drafted = await planClose(deps, request);
    if (drafted.plan) await usable(writeBridgePrivate(planPath, planText(drafted.plan)));
    return report(drafted);
  } finally {
    await quietly(deps.db.end());
  }
}

/** Under the wrong key this address has no record. The erasure pass recorded
 * the right key's fingerprint; anything else refuses.
 */
async function assertSuppressionKey(db: Connection, key: string) {
  const [rows] = await db.query(
    "SELECT suppressionKeyFingerprint AS fingerprint FROM egghead_LegacyIdentityIndexLock WHERE id = 1",
  );
  const [row] = z.array(z.object({ fingerprint: z.string().nullable() })).parse(rows);
  if (row?.fingerprint !== (await suppressionKeyFingerprint(key))) refuseClose("KEY_MISMATCH");
}

/** The operator's own database login and Stripe key, both from the environment. */
export async function connectFromEnvironment(options: {
  database: string;
  branch: string;
  apply: boolean;
}): Promise<CloseDeps> {
  const url = getDatabaseUrl();
  const safety = options.apply
    ? assertCommerceWritesAllowed(url)
    : assertDatabaseUrlForRuntime(url);
  if (safety.database !== options.database) refuseClose("WRONG_DATABASE");
  if (
    options.apply &&
    (process.env["EGGHEAD_CLOSE_REFUNDED_ORDER_APPROVED"] !== "true" ||
      (process.env["EGGHEAD_DB_READ_ONLY"] ?? "").trim() !== "")
  )
    refuseClose("APPROVAL_REQUIRED");
  const key = required(process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);
  const token = required(process.env["STRIPE_SECRET_TOKEN"]);
  const live = safety.runtime === "production";
  // A live key only ever meets the production database, and the reverse.
  if (/^(?:sk|rk)_live_/.test(token) !== live) refuseClose("WRONG_DATABASE");
  const { stripe } = new StripePaymentAdapter({
    stripeToken: token,
    stripeWebhookSecret: "unused",
  });
  const db = await mysql.createConnection(mysqlConnectionOptionsFromUrl(url));
  try {
    await assertSuppressionKey(db, key);
  } catch (error) {
    await quietly(db.end());
    throw error;
  }
  return {
    db,
    stripe,
    target: sourceFingerprint(url, key, options.branch),
    live,
    hash: (email) => suppressionHmac(email, key),
  };
}

/** Run it and print the outcome. Returns the exit code. */
export async function printCloseRefundedOrder(
  ...input: Parameters<typeof runCloseRefundedOrder>
): Promise<0 | 1> {
  try {
    const result = await runCloseRefundedOrder(...input);
    console.log(JSON.stringify(result));
    return "refusals" in result && result.refusals.length ? 1 : 0;
  } catch (error) {
    // Codes only: a driver or Stripe message can quote an address.
    const codes = error instanceof CloseRefused ? error.codes : ["UNEXPECTED_FAILURE"];
    console.error(JSON.stringify({ event: "close_refunded_order_refused", codes }));
    if (codes.includes("INPUT_INVALID")) console.error(HELP);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await printCloseRefundedOrder(process.argv.slice(2), connectFromEnvironment);
