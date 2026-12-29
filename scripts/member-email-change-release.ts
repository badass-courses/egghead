// Open a former address again, once Support has confirmed who has it now.
// Part of member-email-change.ts: docs/runbooks/member-email-change.md.
//
// It only changes the state of recorded changes. The member who left keeps
// their account and address, and nobody gets access to anything of theirs.
import { signInEmailRefusal } from "@egghead/core/email-identity";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { bridgeHash, canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import { mysqlSignupRouteReaders, readIndex } from "../apps/web/src/signup/signup-route";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { customersReached } from "../apps/web/src/subscriptions/pilot";
import type { ChangeDeps } from "./member-email-change";
import { PLAN_MAX_AGE_MS, refuseChange, type RefusalCode } from "./member-email-change-model";
import { releaseMarketing } from "./member-email-change-marketing";
import { liveBilling, select } from "./member-email-change-read";

const hmac = z.string().regex(/^[a-f0-9]{64}$/);
export const releaseRequestSchema = z.strictObject({
  version: z.literal(1),
  /** The address a member was moved off, and somebody else has now. */
  releaseEmail: z.string().min(3).max(255),
  /** The desk's case reference; never an address, name or provider id. */
  supportReference: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  reviewer: z.string().trim().min(1).max(120),
});
type ReleaseRequest = z.infer<typeof releaseRequestSchema>;

const releasePlanSchema = z.strictObject({
  format: z.literal("egghead-member-email-release/v1"),
  createdAt: z.iso.datetime(),
  /** The whole request, so its case and reviewer are part of what is approved. */
  requestSha256: hmac,
  addressHmac: hmac,
  marketing: hmac.optional(),
  target: hmac,
  live: z.boolean(),
  /** Judged with the identity index sealed. Left out when it wasn't. */
  sealed: z.literal(true).optional(),
  /** The recorded changes this address is released from. */
  changes: z.array(z.uuid()).min(1),
  /** Stripe customers at the address, as somebody looked at them. */
  customersAtAddress: z.int().nonnegative(),
});
export type ReleasePlan = z.infer<typeof releasePlanSchema>;
export const releasePlanText = (plan: ReleasePlan) => `${canonicalBridge(plan)}\n`;

export function parseReleasePlan(text: string, expected: string | undefined): ReleasePlan {
  if (!expected || bridgeHash(text) !== expected) return refuseChange("PLAN_MISMATCH");
  const plan = releasePlanSchema.safeParse(JSON.parse(text));
  return plan.success ? plan.data : refuseChange("PLAN_MISMATCH");
}

/** The address exactly as sign-in stores it: refuses anything sign-in would. */
function releasedAddress(request: ReleaseRequest) {
  const email = normalizeSuppressionEmail(request.releaseEmail);
  if (signInEmailRefusal(request.releaseEmail) !== null || !z.email().safeParse(email).success)
    refuseChange("NEW_ADDRESS_UNUSABLE");
  return email;
}

/**
 * What our database and the Rails index say about the address. `lock` takes the
 * row locks in the order a change takes them: sign-up, account, block list,
 * recorded change. Locking the missing rows keeps a sign-up, an erasure and an
 * undo out until the commit.
 */
async function readAddress(deps: ChangeDeps, email: string, addressHmac: string, lock: boolean) {
  const { db } = deps;
  const forUpdate = lock ? " FOR UPDATE" : "";
  const row = z.object({ id: z.string() });
  // A finished sign-up counts too: until retention deletes its row, the next
  // one from this address is told to sign in to the account of the last.
  const intents = await select(
    db,
    z.object({ expired: z.number() }),
    `SELECT (state = 'started' AND expiresAt <= UTC_TIMESTAMP(3)) AS expired FROM egghead_NativeSignupIntent WHERE identityHmac = ?${forUpdate}`,
    [addressHmac],
  );
  // The column folds case and accents, so a look-alike counts as taken.
  const holders = await select(db, row, `SELECT id FROM egghead_User WHERE email = ?${forUpdate}`, [
    email,
  ]);
  const listed = await select(
    db,
    z.object({ hmac: z.string() }),
    `SELECT hmac FROM egghead_ErasureSuppression WHERE hmac = ?${lock ? " FOR SHARE" : ""}`,
    [addressHmac],
  );
  const changes = await select(
    db,
    z.object({ id: z.string(), state: z.string() }),
    `SELECT id, state FROM egghead_MemberEmailChange WHERE oldHmac = ? ORDER BY id${forUpdate}`,
    [addressHmac],
  );
  const index = await readIndex(mysqlSignupRouteReaders(db), email, Date.now());
  const hits = index.kind === "hits" ? index.hits : [];
  const sealed = index.kind === "hits" && index.sealed;
  // Sealed, the index keeps the members who left here for good. After the release their
  // rows don't count any more; anybody else's still would.
  const leaving =
    sealed && hits.length
      ? await select(
          db,
          z.object({ railsUserId: z.string() }),
          "SELECT CAST(u.legacyRailsUserId AS CHAR) AS railsUserId FROM egghead_MemberEmailChange AS c INNER JOIN egghead_User AS u ON u.id = c.userId WHERE c.oldHmac = ? AND c.state = 'done' AND u.legacyRailsUserId IS NOT NULL",
          [addressHmac],
        )
      : [];
  const inState = (state: string) =>
    changes.filter((change) => change.state === state).map((change) => change.id);
  return {
    done: inState("done"),
    released: inState("released"),
    unfinished: inState("stripe_pending").length > 0,
    signupOpen: intents.some((intent) => intent.expired === 0),
    taken: holders.length > 0,
    suppressed: listed.length > 0,
    indexUnavailable: index.kind === "unavailable",
    // Rails still has it on someone. A sign-up here would be tied to that
    // person's Rails account, whoever they are.
    railsFirst: !sealed && hits.length > 0,
    sealed,
    othersInIndex:
      sealed &&
      hits.some((hit) => !leaving.some((member) => member.railsUserId === hit.railsUserId)),
  };
}
type AddressFacts = Awaited<ReturnType<typeof readAddress>>;

/** Customers that still have the address. One that belongs to an account, or
 * still bills, isn't the new person's: a person has to look first.
 */
async function readCustomers(deps: ChangeDeps, email: string) {
  const { db, stripe } = deps;
  const reached = await customersReached(stripe, email);
  if (!reached) return { count: 0, refusals: ["STRIPE_READ_INCOMPLETE"] as const };
  const read = await mapInOrder([...reached].toSorted(), async (id) => {
    const customer = await stripe.customers.retrieve(id);
    // Stripe search lags, so a customer can come back at an address it left.
    if (customer.deleted || normalizeSuppressionEmail(customer.email ?? "") !== email) return [];
    const mapped = await select(
      db,
      z.object({ userId: z.string() }),
      "SELECT userId FROM egghead_MerchantCustomer WHERE identifier = ?",
      [id],
    );
    const billing = await liveBilling(stripe, id);
    return [mapped.length > 0 || Boolean(customer.metadata["userId"]) || billing?.length !== 0];
  });
  const found = read.flat();
  return {
    count: found.length,
    refusals: found.some(Boolean) ? (["STRIPE_CUSTOMER_UNCLEAR"] as const) : [],
  };
}

function judgeRelease(facts: AddressFacts, stripe: readonly RefusalCode[]): RefusalCode[] {
  const codes: [boolean, RefusalCode][] = [
    [facts.unfinished, "ANOTHER_CHANGE_UNFINISHED"],
    [!facts.unfinished && !facts.done.length && facts.released.length > 0, "CHANGE_RELEASED"],
    [!facts.unfinished && !facts.done.length && !facts.released.length, "CHANGE_NOT_RECORDED"],
    [facts.suppressed, "ADDRESS_SUPPRESSED"],
    [facts.taken, "NEW_ADDRESS_TAKEN"],
    [facts.signupOpen, "CHECKOUT_IN_PROGRESS"],
    [facts.indexUnavailable, "RAILS_INDEX_UNAVAILABLE"],
    [facts.railsFirst, "CHANGE_RAILS_FIRST"],
    [facts.othersInIndex, "RAILS_IDENTITY_CONFLICT"],
  ];
  return [...codes.filter(([refused]) => refused).map(([, code]) => code), ...stripe];
}

/** Read everything and judge it. Writes nothing. */
export async function planRelease(deps: ChangeDeps, request: ReleaseRequest) {
  const email = releasedAddress(request);
  const addressHmac = await deps.hash(email);
  await deps.db.query("SET TRANSACTION READ ONLY");
  await deps.db.beginTransaction();
  let facts: AddressFacts;
  let marketing;
  try {
    facts = await readAddress(deps, email, addressHmac, false);
    marketing = await releaseMarketing(deps.db, email, addressHmac);
  } finally {
    await deps.db.rollback();
  }
  const customers = await readCustomers(deps, email);
  const refusals = judgeRelease(facts, customers.refusals);
  const plan: ReleasePlan = {
    format: "egghead-member-email-release/v1",
    createdAt: new Date(Date.now()).toISOString(),
    requestSha256: bridgeHash(canonicalBridge(request)),
    addressHmac,
    target: deps.target,
    live: deps.live,
    ...(facts.sealed ? { sealed: true as const } : {}),
    changes: facts.done,
    ...(marketing && { marketing: marketing.digest }),
    customersAtAddress: customers.count,
  };
  return {
    plan,
    refusals,
    /** Counts and hashes only: no address, name or provider id. */
    report: {
      mode: "dry-run",
      release: true,
      sealed: facts.sealed,
      refusals,
      planSha256: refusals.length ? null : bridgeHash(releasePlanText(plan)),
      changes: facts.done.length,
      ...(marketing && { marketingKept: marketing.kept }),
      customersAtAddress: customers.count,
    },
  };
}

const errno = (error: unknown) => z.object({ errno: z.number() }).safeParse(error).data?.errno;
const sameIds = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((id) => right.includes(id));

/** Apply one approved release. One transaction, so there is nothing to resume:
 * run it again after any stop, and it does the whole thing or says it's done.
 */
export async function applyRelease(
  deps: ChangeDeps,
  input: { readonly plan: ReleasePlan; readonly request: ReleaseRequest },
) {
  const { db } = deps;
  const { plan, request } = input;
  const email = releasedAddress(request);
  const addressHmac = await deps.hash(email);
  if (
    plan.target !== deps.target ||
    plan.live !== deps.live ||
    plan.requestSha256 !== bridgeHash(canonicalBridge(request)) ||
    plan.addressHmac !== addressHmac
  )
    refuseChange("PLAN_MISMATCH");
  const summary = { mode: "apply", release: true, state: "released", changes: plan.changes.length };
  // Stripe is read before the lock, so no row is held while it answers.
  const customers = await readCustomers(deps, email);
  try {
    await db.beginTransaction();
    const facts = await readAddress(deps, email, addressHmac, true);
    const released = plan.changes.every((id) => facts.released.includes(id));
    // Another member's change that stopped at Stripe keeps the address closed.
    if (released && !facts.unfinished && !facts.done.length) {
      await db.rollback();
      return { ...summary, alreadyDone: true };
    }
    if (!(Date.now() - Date.parse(plan.createdAt) <= PLAN_MAX_AGE_MS)) refuseChange("PLAN_EXPIRED");
    const refusals = judgeRelease(facts, customers.refusals);
    if (refusals.length) refuseChange(...refusals);
    if (
      !sameIds(facts.done, plan.changes) ||
      customers.count !== plan.customersAtAddress ||
      facts.sealed !== (plan.sealed ?? false)
    )
      refuseChange("PLAN_MISMATCH");
    const marketing = await releaseMarketing(db, email, addressHmac, plan.marketing);
    if (marketing?.digest !== plan.marketing) refuseChange("PLAN_MISMATCH");
    await db.query(
      "UPDATE egghead_MemberEmailChange SET state = 'released' WHERE oldHmac = ? AND state = 'done'",
      [addressHmac],
    );
    await db.commit();
  } catch (error) {
    await db.rollback();
    // A deadlock or a lock wait.
    if (errno(error) === 1213 || errno(error) === 1205) refuseChange("TRY_AGAIN");
    throw error;
  }
  const after = await readAddress(deps, email, addressHmac, false);
  if (!plan.changes.every((id) => after.released.includes(id))) refuseChange("CHANGED_SINCE");
  return summary;
}
