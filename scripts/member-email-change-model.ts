// What an operator-made email change is, and when it is refused. No I/O here:
// member-email-change-read.ts reads the facts, member-email-change.ts acts.
import { z } from "zod";
import { bridgeHash, canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import { signInEmailRefusal } from "../packages/core/src/email-identity";
import { isErasureSentinelUser } from "../packages/core/src/erasure-sentinel";
import { normalizeSuppressionEmail } from "../packages/core/src/erasure-suppression";

/** Every reason this script stops. Codes only: safe to print and to log. */
export type RefusalCode =
  /** The request, plan or receipt isn't the approved one, or isn't usable. */
  | "INPUT_INVALID"
  | "PLAN_MISMATCH"
  | "PLAN_EXPIRED"
  | "LINKED_ACCOUNTS_UNCONFIRMED"
  | "WRONG_DATABASE"
  | "KEY_MISMATCH"
  | "MARKETING_LIST_UNAVAILABLE"
  | "APPROVAL_REQUIRED"
  | "NEW_ADDRESS_UNUSABLE"
  | "SAME_ADDRESS"
  /** The account. */
  | "ACCOUNT_NOT_FOUND"
  | "ACCOUNT_EMAIL_MISMATCH"
  | "ACCOUNT_BANNED"
  | "ACCOUNT_ERASED"
  | "ACCOUNT_IS_STAFF"
  | "OLD_ADDRESS_HELD_BY_ANOTHER_ACCOUNT"
  /** The new address. */
  | "NEW_ADDRESS_TAKEN"
  | "NEW_ADDRESS_RESERVED"
  | "NEW_ADDRESS_WAS_ANOTHER_MEMBERS"
  | "ADDRESS_SUPPRESSED"
  | "CHECKOUT_IN_PROGRESS"
  /** Rails owns part of this member's identity or billing. */
  | "RAILS_INDEX_UNAVAILABLE"
  | "CHANGE_RAILS_FIRST"
  | "RAILS_IDENTITY_CONFLICT"
  | "RAILS_BILLING_NOT_MOVED"
  /** Stripe. */
  | "STRIPE_READ_INCOMPLETE"
  | "STRIPE_CUSTOMER_UNCLEAR"
  | "STRIPE_CUSTOMER_UNMAPPED"
  | "STRIPE_EMAIL_UNEXPECTED"
  | "BILLING_NOT_THIS_MEMBERS"
  | "STRIPE_FAILED"
  /** The recorded change. */
  | "ANOTHER_CHANGE_UNFINISHED"
  | "CHANGE_NOT_RECORDED"
  | "CHANGE_ALREADY_UNDONE"
  /** The old address was opened to somebody else. That has no undo. */
  | "CHANGE_RELEASED"
  | "CHANGED_SINCE"
  /** With another code: the account has moved, and the change isn't finished.
   * Its absence proves nothing: read the change's row. */
  | "CHANGE_PENDING"
  | "TRY_AGAIN";

export class EmailChangeRefused extends Error {
  readonly codes: readonly RefusalCode[];
  constructor(codes: readonly RefusalCode[]) {
    super(`member_email_change_refused: ${codes.join(",")}`);
    this.name = "EmailChangeRefused";
    this.codes = codes;
  }
}
export function refuseChange(...codes: RefusalCode[]): never {
  throw new EmailChangeRefused(codes);
}

const hmac = z.string().regex(/^[a-f0-9]{64}$/);
export const requestSchema = z.strictObject({
  version: z.literal(1),
  userId: z.string().min(1).max(255),
  oldEmail: z.string().min(3).max(255),
  newEmail: z.string().min(3).max(255),
  /** The desk's case reference; never an address, name or provider id. */
  supportReference: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  reviewer: z.string().trim().min(1).max(120),
});
export type ChangeRequest = z.infer<typeof requestSchema>;

/** One direction of a change. An undo is the same move with the ends swapped. */
export type Move = {
  readonly userId: string;
  readonly from: string;
  readonly to: string;
  readonly fromHmac: string;
  readonly toHmac: string;
  /** Keys the linked-account hashes. Stored nowhere, unlike the two above. */
  readonly accountKey: string;
  readonly undo: boolean;
};

/** The addresses exactly as they are stored: refuses anything sign-in would. */
export function requestedAddresses(request: ChangeRequest) {
  const oldEmail = normalizeSuppressionEmail(request.oldEmail);
  const newEmail = normalizeSuppressionEmail(request.newEmail);
  if (
    signInEmailRefusal(request.newEmail) !== null ||
    signInEmailRefusal(request.oldEmail) !== null ||
    !z.email().safeParse(newEmail).success
  )
    refuseChange("NEW_ADDRESS_UNUSABLE");
  if (oldEmail === newEmail) refuseChange("SAME_ADDRESS");
  return { oldEmail, newEmail };
}

const linkedAccount = z.strictObject({
  provider: z.string(),
  /** A keyed hash of the provider's account id, so the operator can tell two apart. */
  ref: hmac,
});
const customer = z.strictObject({
  id: z.string(),
  /** `change` is CourseBuilder's; `leave` is read, judged and never written. */
  action: z.enum(["change", "leave"]),
  at: z.enum(["from", "to", "other", "deleted"]),
});
export type CustomerFact = z.infer<typeof customer>;

export const recordStates = z.enum([
  "stripe_pending",
  "done",
  "undo_pending",
  "undone",
  "released",
]);
export type RecordState = z.infer<typeof recordStates>;

/** What the database says. `userEmail` places the account's address. */
export type DatabaseFacts = {
  readonly user: {
    readonly email: "from" | "to" | "other";
    readonly role: string;
    readonly banned: boolean;
    readonly erased: boolean;
    readonly staff: boolean;
    readonly railsUserId: string | null;
  } | null;
  readonly record: RecordState | null;
  readonly otherChangeUnfinished: boolean;
  readonly toHeldByAnother: boolean;
  readonly fromHeldByAnother: boolean;
  readonly toWasAnothers: boolean;
  readonly suppressed: boolean;
  readonly toReserved: boolean;
  readonly checkoutOpen: boolean;
  /** `account`: the index is sealed and has nobody else at either address. */
  readonly rails: "none" | "moved" | "first" | "conflict" | "unavailable" | "account";
  /** The identity index is sealed: no load will ever move an address in it again. */
  readonly sealed: boolean;
  /** Other Rails accounts the index has at either address, and how many of them have
   * an account here. */
  readonly otherRailsAccounts: { readonly found: number; readonly here: number };
  readonly accounts: readonly z.infer<typeof linkedAccount>[];
  readonly mappedCustomers: readonly string[];
  readonly counts: {
    readonly sessions: number;
    readonly links: number;
    readonly feedTokens: number;
  };
};
export type StripeFacts = {
  readonly refusals: readonly RefusalCode[];
  readonly customers: readonly CustomerFact[];
};

export const PLAN_FORMAT = "egghead-member-email-change/v1";
/** An approval is for the facts someone just read, so it doesn't keep. */
export const PLAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const planSchema = z.strictObject({
  format: z.literal(PLAN_FORMAT),
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  /** The whole request, so its case and reviewer are part of what is approved. */
  requestSha256: hmac,
  undo: z.boolean(),
  userId: z.string(),
  fromHmac: hmac,
  toHmac: hmac,
  target: hmac,
  live: z.boolean(),
  /** Judged with the identity index sealed. Left out when it wasn't: a receipt from
   * before keeps its hash. */
  sealed: z.literal(true).optional(),
  /** The Rails import already moved the account; the rest still has to follow. */
  accountAlreadyMoved: z.boolean(),
  railsUserId: z.string().nullable(),
  accounts: z.array(linkedAccount),
  mappedCustomers: z.array(z.string()),
  customers: z.array(customer),
});
export type ChangePlan = z.infer<typeof planSchema>;
export const requestSha256 = (request: ChangeRequest) => bridgeHash(canonicalBridge(request));
export const planText = (plan: ChangePlan) => `${canonicalBridge(plan)}\n`;

export function parsePlanText(text: string, expected: string | undefined): ChangePlan {
  if (!expected || bridgeHash(text) !== expected) return refuseChange("PLAN_MISMATCH");
  return planSchema.parse(JSON.parse(text));
}

/** Written before anything changes. With it, an undo can put everything back. */
export const receiptSchema = z
  .strictObject({
    format: z.literal("egghead-member-email-change-receipt/v1"),
    planSha256: hmac,
    request: requestSchema,
    plan: planSchema,
  })
  // An undo trusts this plan to say what the member had, so it must be intact.
  .refine(
    ({ planSha256, request, plan }) =>
      planSha256 === bridgeHash(planText(plan)) &&
      !plan.undo &&
      plan.requestSha256 === requestSha256(request),
  );
export type ChangeReceipt = z.infer<typeof receiptSchema>;

/**
 * Judge one move against fresh facts. Every refusal is returned, so support
 * sees the whole list at once. `receipt` is the original change, for an undo:
 * it runs only while nothing else about the member changed since.
 */
export function judgeMove(
  move: Move,
  database: DatabaseFacts,
  stripe: StripeFacts,
  receipt: ChangeReceipt | null,
): RefusalCode[] {
  const { user } = database;
  if (!user) return ["ACCOUNT_NOT_FOUND"];
  const railsMovedAccount = !move.undo && user.email === "to" && database.rails === "moved";
  const codes: [boolean, RefusalCode][] = [
    [user.email !== "from" && !railsMovedAccount, "ACCOUNT_EMAIL_MISMATCH"],
    [user.banned, "ACCOUNT_BANNED"],
    [
      user.erased || isErasureSentinelUser(move.from) || isErasureSentinelUser(move.to),
      "ACCOUNT_ERASED",
    ],
    [user.staff || (user.role !== "user" && !user.banned), "ACCOUNT_IS_STAFF"],
    [database.fromHeldByAnother, "OLD_ADDRESS_HELD_BY_ANOTHER_ACCOUNT"],
    [database.toHeldByAnother, "NEW_ADDRESS_TAKEN"],
    [database.toReserved, "NEW_ADDRESS_RESERVED"],
    [database.toWasAnothers, "NEW_ADDRESS_WAS_ANOTHER_MEMBERS"],
    [database.suppressed, "ADDRESS_SUPPRESSED"],
    [database.checkoutOpen, "CHECKOUT_IN_PROGRESS"],
    [database.rails === "unavailable", "RAILS_INDEX_UNAVAILABLE"],
    [database.rails === "first", "CHANGE_RAILS_FIRST"],
    [database.rails === "conflict", "RAILS_IDENTITY_CONFLICT"],
    // A run of the change itself may still be writing to Stripe, and could put
    // the new address back after an undo.
    [
      database.otherChangeUnfinished || (move.undo && database.record === "stripe_pending"),
      "ANOTHER_CHANGE_UNFINISHED",
    ],
    [move.undo && database.record === null, "CHANGE_NOT_RECORDED"],
    [move.undo && database.record === "undone", "CHANGE_ALREADY_UNDONE"],
    [move.undo && database.record === "released", "CHANGE_RELEASED"],
    [receipt !== null && changedSince(receipt, database), "CHANGED_SINCE"],
  ];
  return [
    ...new Set([
      ...codes.filter(([refused]) => refused).map(([, code]) => code),
      ...stripe.refusals,
    ]),
  ];
}

/** Something other than the address changed since the original run. */
function changedSince(receipt: ChangeReceipt, database: DatabaseFacts) {
  const then = receipt.plan;
  return (
    canonicalBridge([then.railsUserId, then.accounts, then.mappedCustomers]) !==
    canonicalBridge([
      database.user?.railsUserId ?? null,
      database.accounts,
      database.mappedCustomers,
    ])
  );
}

export function draftPlan(
  input: Pick<ChangePlan, "id" | "createdAt" | "requestSha256" | "target" | "live">,
  move: Move,
  database: DatabaseFacts,
  stripe: StripeFacts,
): ChangePlan {
  return {
    format: PLAN_FORMAT,
    ...input,
    ...(database.sealed ? { sealed: true as const } : {}),
    undo: move.undo,
    userId: move.userId,
    fromHmac: move.fromHmac,
    toHmac: move.toHmac,
    accountAlreadyMoved: database.user?.email === "to",
    railsUserId: database.user?.railsUserId ?? null,
    accounts: [...database.accounts],
    mappedCustomers: [...database.mappedCustomers],
    customers: [...stripe.customers],
  };
}
