// The facts an email change is judged on: the database, the Rails identity
// index and Stripe. Reads only, except endOldAccess.
import { createHmac } from "node:crypto";
import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { isEggheadSubscription } from "@egghead/core/egghead-tenant";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { finalOwner, ownerAt, readOwnerMarker } from "@egghead/core/owner-timeline";
import type { Connection } from "mysql2/promise";
import { z } from "zod";
import { FORMER_ADDRESS_STATES } from "../apps/web/src/db/member-email-changes";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import {
  CHECKOUT_RESERVATION_FIELD,
  readCheckoutReservation,
} from "../apps/web/src/subscriptions/checkout-reservation";
import { customersReached } from "../apps/web/src/subscriptions/pilot";
import { personalOrgId } from "../apps/web/src/subscriptions/team-attempt-store";
import { renewalRecipient } from "../apps/web/src/subscriptions/renewal/recipient";
import {
  isSignupLinkRowFor,
  signupCheckoutIdentifier,
} from "../apps/web/src/signup/native-signup-identifiers";
import { mysqlSignupRouteReaders, readIndex } from "../apps/web/src/signup/signup-route";
import {
  recordStates,
  refuseChange,
  type CustomerFact,
  type DatabaseFacts,
  type Move,
  type RefusalCode,
  type StripeFacts,
} from "./member-email-change-model";

export type StripeClient = StripePaymentAdapter["stripe"];

export async function select<Row>(
  db: Connection,
  row: z.ZodType<Row>,
  sql: string,
  values: string[],
) {
  const [rows] = await db.query(sql, values);
  return z.array(row).parse(rows);
}
const json = z.preprocess(
  (value) => (typeof value === "string" ? JSON.parse(value) : (value ?? {})),
  z.record(z.string(), z.unknown()),
);
const anyRow = z.object({ present: z.literal(1) });
const flagged = (value: unknown) =>
  value === true || value === "true" || value === 1 || value === "1";

const placed = (stored: string | null, move: Move) => {
  const email = stored === null ? null : normalizeSuppressionEmail(stored);
  return email === move.from ? "from" : email === move.to ? "to" : "other";
};

type IndexAnswer = Extract<Awaited<ReturnType<typeof readIndex>>, { kind: "hits" }>;

/** Which of the member's addresses Rails has, by the newest full index load. */
function railsPlace(from: IndexAnswer, to: IndexAnswer, railsUserId: string | null) {
  const only = (index: typeof from) =>
    railsUserId !== null &&
    index.hits.length > 0 &&
    index.hits.every((hit) => hit.railsUserId === railsUserId);
  if (from.hits.length === 0 && to.hits.length === 0)
    return railsUserId === null ? "none" : "conflict";
  if (from.hits.length === 0 && only(to)) return "moved";
  if (to.hits.length === 0 && only(from)) return "first";
  return "conflict";
}

/**
 * What the identity index says about this move. Sealed, it stays as it was on the day
 * of its last load, so it can't say whether Rails has the new address yet. The account's
 * own link says who the member is, and only another Rails account at one of the
 * addresses is in the way.
 */
async function readRails(
  db: Connection,
  move: Move,
  railsUserId: string | null,
): Promise<Pick<DatabaseFacts, "rails" | "sealed" | "otherRailsAccounts">> {
  const readers = mysqlSignupRouteReaders(db);
  const now = Date.now();
  const from = await readIndex(readers, move.from, now);
  const to = await readIndex(readers, move.to, now);
  if (from.kind === "unavailable" || to.kind === "unavailable")
    return { rails: "unavailable", sealed: false, otherRailsAccounts: { found: 0, here: 0 } };
  const others = [
    ...new Set(
      [...from.hits, ...to.hits]
        .map((hit) => String(hit.railsUserId))
        .filter((id) => id !== railsUserId),
    ),
  ];
  const here = others.length
    ? await select(
        db,
        z.object({ id: z.string() }),
        `SELECT id FROM egghead_User WHERE legacyRailsUserId IN (${others.map(() => "?").join(", ")})`,
        others,
      )
    : [];
  const sealed = from.sealed && to.sealed;
  return {
    rails:
      sealed && railsUserId !== null
        ? others.length
          ? "conflict"
          : "account"
        : railsPlace(from, to, railsUserId),
    sealed,
    otherRailsAccounts: { found: others.length, here: here.length },
  };
}

/** Links that could still sign someone in through the old address or as this
 * member. An emailed team invite carries no address here; the former-address
 * check in signup routing refuses it instead.
 */
async function liveLinks(db: Connection, move: Move) {
  const checkout = signupCheckoutIdentifier(move.fromHmac);
  const rows = await select(
    db,
    z.object({ identifier: z.string(), token: z.string() }),
    "SELECT identifier, token FROM egghead_VerificationToken WHERE identifier IN (?, ?) OR token = ?",
    [move.from, checkout, move.userId],
  );
  return rows.filter(
    (row) =>
      normalizeSuppressionEmail(row.identifier) === move.from ||
      row.identifier === checkout ||
      isSignupLinkRowFor(row, move.userId) ||
      (row.identifier.startsWith("login-only-user:") && row.token === move.userId),
  );
}

/** End every session and unused link. Runs in the change and again after it,
 * for a link clicked while the change was being saved.
 */
export async function endOldAccess(db: Connection, move: Move) {
  const links = await liveLinks(db, move);
  await mapInOrder(links, (link) =>
    db.query("DELETE FROM egghead_VerificationToken WHERE identifier = ? AND token = ?", [
      link.identifier,
      link.token,
    ]),
  );
  const [sessions] = await db.query("DELETE FROM egghead_Session WHERE userId = ?", [move.userId]);
  return {
    links: links.length,
    sessions: z.object({ affectedRows: z.number() }).parse(sessions).affectedRows,
  };
}

/** The recorded change, if this id has one. It must be this member's. */
export async function readRecord(db: Connection, id: string, move: Move, lock = false) {
  const [row] = await select(
    db,
    z.object({
      userId: z.string(),
      oldHmac: z.string(),
      newHmac: z.string(),
      state: recordStates,
    }),
    `SELECT userId, oldHmac, newHmac, state FROM egghead_MemberEmailChange WHERE id = ?${lock ? " FOR UPDATE" : ""}`,
    [id],
  );
  if (!row) return null;
  const [oldHmac, newHmac] = move.undo
    ? [move.toHmac, move.fromHmac]
    : [move.fromHmac, move.toHmac];
  if (row.userId !== move.userId || row.oldHmac !== oldHmac || row.newHmac !== newHmac)
    refuseChange("PLAN_MISMATCH");
  return row.state;
}

/** An erasure has begun for either address. */
export async function readSuppressed(db: Connection, move: Move, lock = "") {
  const rows = await select(
    db,
    anyRow,
    `SELECT 1 AS present FROM egghead_ErasureSuppression WHERE hmac IN (?, ?) LIMIT 1${lock}`,
    [move.fromHmac, move.toHmac],
  );
  return rows.length > 0;
}

/** Settled sign-ups; a `started` one also ends when its link expires. */
const SETTLED_INTENTS = "'fulfilled', 'pay_fulfilled', 'pay_expired'";

/**
 * `lock` takes the row locks checkout and fulfilment take, in their order:
 * intent, user, organization. Locking the missing rows for the new address
 * also stops a sign-up from claiming it before the commit.
 */
export async function readDatabase(
  db: Connection,
  id: string,
  move: Move,
  lock = false,
): Promise<DatabaseFacts> {
  const forUpdate = lock ? " FOR UPDATE" : "";
  const openIntent = `state NOT IN (${SETTLED_INTENTS}) AND NOT (state = 'started' AND expiresAt <= UTC_TIMESTAMP(3))`;
  const intentRow = z.object({ identityHmac: z.string(), open: z.number() });
  const byAddress = await select(
    db,
    intentRow,
    `SELECT identityHmac, (${openIntent}) AS open FROM egghead_NativeSignupIntent WHERE identityHmac IN (?, ?)${forUpdate}`,
    [move.fromHmac, move.toHmac],
  );
  const byUser = await select(
    db,
    intentRow,
    `SELECT identityHmac, (${openIntent}) AS open FROM egghead_NativeSignupIntent WHERE userId = ?${forUpdate}`,
    [move.userId],
  );
  const [user] = await select(
    db,
    z.object({
      id: z.string(),
      email: z.string(),
      role: z.string(),
      fields: json,
      legacyRailsUserId: z.string().nullable(),
    }),
    `SELECT id, email, role, fields, legacyRailsUserId FROM egghead_User WHERE id = ?${forUpdate}`,
    [move.userId],
  );
  // The column folds case and accents, so a look-alike counts as taken.
  const holders = await select(
    db,
    z.object({ id: z.string(), email: z.string() }),
    `SELECT id, email FROM egghead_User WHERE email IN (?, ?)${forUpdate}`,
    [move.from, move.to],
  );
  const another = holders.filter((holder) => holder.id !== move.userId);
  // A signed-in checkout is reserved on the personal organization. Its name has
  // no index, so find it by membership and lock by primary key only.
  const seats = await select(
    db,
    z.object({ organizationId: z.string() }),
    "SELECT organizationId FROM egghead_OrganizationMembership WHERE userId = ? AND organizationId IS NOT NULL",
    [move.userId],
  );
  const organizations = await mapInOrder(
    [...new Set([personalOrgId(move.userId), ...seats.map((seat) => seat.organizationId)])],
    async (organizationId) => {
      const row = z.object({ name: z.string().nullable(), fields: json });
      const read = "SELECT name, fields FROM egghead_Organization WHERE id = ?";
      const [found] = await select(db, row, read, [organizationId]);
      if (found?.name !== `egghead-personal:${move.userId}`) return [];
      return lock ? select(db, row, `${read} FOR UPDATE`, [organizationId]) : [found];
    },
  ).then((found) => found.flat());
  const nowSeconds = Math.floor(Date.now() / 1000);
  const reservationOpen = organizations.some((row) => {
    const reservation = readCheckoutReservation(row.fields[CHECKOUT_RESERVATION_FIELD]);
    return (
      reservation !== null &&
      (reservation.sessionExpiresAt ?? reservation.pendingUntil) > nowSeconds
    );
  });
  const staffRoles = await select(
    db,
    z.object({ name: z.string() }),
    "SELECT r.name AS name FROM egghead_UserRole ur JOIN egghead_Role r ON r.id = ur.roleId WHERE ur.userId = ? AND ur.active = 1 AND ur.deletedAt IS NULL",
    [move.userId],
  );
  // Shared locks: an erasure or another member's change that lands first is
  // seen, and one that comes later waits for this commit.
  const forShare = lock ? " FOR SHARE" : "";
  const suppressed = await readSuppressed(db, move, forShare);
  const record = await readRecord(db, id, move, lock);
  const unfinished = await select(
    db,
    anyRow,
    `SELECT 1 AS present FROM egghead_MemberEmailChange WHERE userId = ? AND id <> ? AND state IN ('stripe_pending', 'undo_pending') LIMIT 1${forShare}`,
    [move.userId, id],
  );
  const anothers = await select(
    db,
    anyRow,
    `SELECT 1 AS present FROM egghead_MemberEmailChange WHERE oldHmac = ? AND userId <> ? AND state IN (${FORMER_ADDRESS_STATES.map(() => "?").join(", ")}) LIMIT 1${forShare}`,
    [move.toHmac, move.userId, ...FORMER_ADDRESS_STATES],
  );
  const accounts = await select(
    db,
    z.object({ provider: z.string(), providerAccountId: z.string() }),
    "SELECT provider, providerAccountId FROM egghead_Account WHERE userId = ? ORDER BY provider, providerAccountId",
    [move.userId],
  );
  const customers = await select(
    db,
    z.object({ identifier: z.string() }),
    "SELECT identifier FROM egghead_MerchantCustomer WHERE userId = ? ORDER BY identifier",
    [move.userId],
  );
  const counted = z.object({ n: z.number() });
  const count = async (sql: string) => (await select(db, counted, sql, [move.userId]))[0]?.n ?? 0;
  const open = [...byAddress, ...byUser].filter((intent) => intent.open === 1);
  return {
    user: user
      ? {
          email: placed(user.email, move),
          role: user.role,
          banned: user.role === "banned" || flagged(user.fields["isBanned"]),
          erased: isErasureSentinelUser(user),
          staff: staffRoles.some((role) => role.name.toLowerCase() !== "user"),
          railsUserId: user.legacyRailsUserId,
        }
      : null,
    record,
    otherChangeUnfinished: unfinished.length > 0,
    toHeldByAnother: another.some((holder) => placed(holder.email, move) !== "from"),
    fromHeldByAnother: another.some((holder) => placed(holder.email, move) === "from"),
    toWasAnothers: anothers.length > 0,
    suppressed,
    toReserved: open.some((intent) => intent.identityHmac === move.toHmac),
    checkoutOpen: reservationOpen || open.some((intent) => intent.identityHmac !== move.toHmac),
    ...(await readRails(db, move, user?.legacyRailsUserId ?? null)),
    accounts: accounts.map((account) => ({
      provider: account.provider,
      // Keyed: provider ids are short numbers, so a plain hash could be reversed.
      ref: createHmac("sha256", move.accountKey).update(account.providerAccountId).digest("hex"),
    })),
    mappedCustomers: customers.map((row) => row.identifier),
    counts: {
      sessions: await count("SELECT COUNT(*) AS n FROM egghead_Session WHERE userId = ?"),
      links: (await liveLinks(db, move)).length,
      feedTokens: await count(
        "SELECT COUNT(*) AS n FROM egghead_LegacyFeedToken WHERE userId = ? AND revokedAt IS NULL",
      ),
    },
  };
}

/** This Stripe customer is mapped to this member, by a read made now. */
export async function isMembersCustomer(db: Connection, id: string, move: Move) {
  const rows = await select(
    db,
    z.object({ userId: z.string() }),
    "SELECT userId FROM egghead_MerchantCustomer WHERE identifier = ?",
    [id],
  );
  return rows.length > 0 && rows.every((row) => row.userId === move.userId);
}

type Judged = { readonly fact: CustomerFact } | { readonly refusal: RefusalCode } | null;

/** Egghead subscriptions that can still bill or grant, or null if unreadable. */
export async function liveBilling(stripe: StripeClient, customer: string) {
  const page = await stripe.subscriptions.list({ customer, status: "all", limit: 100 });
  if (page.has_more || page.data.some((sub) => sub.items.has_more)) return null;
  return page.data.filter(
    (sub) =>
      sub.status !== "incomplete_expired" &&
      !(sub.status === "canceled" && typeof sub.ended_at === "number") &&
      (sub.metadata["site"] === "egghead.io" ||
        sub.metadata["site"] === "egghead" ||
        sub.items.data.some((item) => isEggheadSubscription({ items: { data: [item] } }, {}))),
  );
}

/** The customer's address, as Stripe has it now. */
export const customerAt = (stored: string | null, move: Move) => placed(stored, move);

/**
 * Whose is this customer, and who writes its address? Only a customer this
 * member is mapped to and CourseBuilder owns, now and after every scheduled
 * flip, is ever changed. A Rails customer is Rails's to change: it must
 * already have the new address.
 */
export async function judgeCustomer(
  stripe: StripeClient,
  db: Connection,
  move: Move,
  input: { readonly id: string; readonly mapped: boolean; readonly live: boolean },
): Promise<Judged> {
  const { id, mapped, live } = input;
  const record = await stripe.customers.retrieve(id);
  if (record.deleted) return mapped ? { fact: { id, action: "leave", at: "deleted" } } : null;
  const at = placed(record.email, move);
  if (!mapped && record.metadata["userId"] === move.userId)
    return { refusal: "STRIPE_CUSTOMER_UNMAPPED" };
  // Stripe search lags, so an unmapped customer can come back at an address it left.
  if (!mapped && at === "other") return null;
  if (record.livemode !== live) return { refusal: "STRIPE_CUSTOMER_UNCLEAR" };
  const leave: Judged = { fact: { id, action: "leave", at } };
  if (mapped) {
    const marker = readOwnerMarker(record.metadata);
    const now = ownerAt(marker.timeline, Math.floor(Date.now() / 1000));
    if (
      (record.metadata["userId"] && record.metadata["userId"] !== move.userId) ||
      marker.source === "unrecognized" ||
      marker.mirrorMismatch ||
      now !== finalOwner(marker.timeline)
    )
      return { refusal: "STRIPE_CUSTOMER_UNCLEAR" };
    if (now === "cb")
      return at === "other"
        ? { refusal: "STRIPE_EMAIL_UNEXPECTED" }
        : { fact: { id, action: "change", at } };
  }
  const billing = await liveBilling(stripe, id);
  if (billing === null) return { refusal: "STRIPE_READ_INCOMPLETE" };
  if (billing.length === 0) return leave;
  const owners = await mapInOrder(billing, (sub) => renewalRecipient(db, sub.id, id));
  // Proved by the imported subscription and the Rails id, never by the address.
  if (!owners.every((owner) => owner?.userId === move.userId))
    return { refusal: "BILLING_NOT_THIS_MEMBERS" };
  return at === "from" ? { refusal: "RAILS_BILLING_NOT_MOVED" } : leave;
}

/** Every Stripe customer the member is mapped to, or either address reaches. */
export async function readStripe(
  stripe: StripeClient,
  db: Connection,
  move: Move,
  input: { readonly mapped: readonly string[]; readonly live: boolean },
): Promise<StripeFacts> {
  const from = await customersReached(stripe, move.from);
  const to = await customersReached(stripe, move.to);
  const named = await stripe.customers.search({
    query: `metadata["userId"]:${JSON.stringify(move.userId)}`,
    limit: 25,
  });
  if (!from || !to || named.has_more)
    return { refusals: ["STRIPE_READ_INCOMPLETE"], customers: [] };
  const ids = new Set([...input.mapped, ...from, ...to, ...named.data.map((row) => row.id)]);
  const judged = await mapInOrder([...ids].toSorted(), (id) =>
    judgeCustomer(stripe, db, move, {
      id,
      mapped: input.mapped.includes(id),
      live: input.live,
    }),
  );
  return {
    refusals: judged.flatMap((entry) => (entry && "refusal" in entry ? [entry.refusal] : [])),
    customers: judged.flatMap((entry) => (entry && "fact" in entry ? [entry.fact] : [])),
  };
}
