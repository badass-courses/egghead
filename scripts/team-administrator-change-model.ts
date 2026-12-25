// What a change of team administrator is, and when it is refused. No I/O here:
// team-administrator-change.ts reads the facts and acts on them.
import { z } from "zod";
import { bridgeHash, canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import {
  subscriptionGrantsAccess,
  type SubscriptionState,
} from "../apps/web/src/subscriptions/lifecycle";

/** Every reason this script stops. Codes only: safe to print and to log. */
export type AdministratorRefusal =
  /** The request, plan or receipt isn't the approved one, or isn't usable. */
  | "INPUT_INVALID"
  | "PLAN_MISMATCH"
  | "PLAN_EXPIRED"
  /** The team. */
  | "TEAM_NOT_FOUND"
  | "NOT_A_RUNNING_TEAM"
  | "RAILS_OWNS_BILLING"
  | "TEAM_RECORDS_DISAGREE"
  | "NOT_THE_ADMINISTRATOR"
  /** The new administrator. */
  | "NEW_ADMINISTRATOR_NOT_ON_TEAM"
  | "NEW_ADMINISTRATOR_LEAVING"
  | "NEW_ADMINISTRATOR_UNAVAILABLE"
  | "NEW_ADMINISTRATOR_HAS_A_PLAN"
  /** Stripe. */
  | "STRIPE_READ_INCOMPLETE"
  | "STRIPE_CUSTOMER_UNCLEAR"
  | "OTHER_PLAN_ON_CUSTOMER"
  | "STRIPE_FAILED"
  /** Since the plan, or since the change an undo takes back. */
  | "CHANGED_SINCE"
  /** With another code: the team has its new administrator, and Stripe isn't
   * finished. Running the same command again finishes it. */
  | "CHANGE_PENDING"
  | "TRY_AGAIN";

export class AdministratorChangeRefused extends Error {
  readonly codes: readonly AdministratorRefusal[];
  constructor(codes: readonly AdministratorRefusal[]) {
    super(`team_administrator_change_refused: ${codes.join(",")}`);
    this.name = "AdministratorChangeRefused";
    this.codes = codes;
  }
}
export function refuse(...codes: AdministratorRefusal[]): never {
  throw new AdministratorChangeRefused(codes);
}

const id = z.string().min(1).max(191);
export const administratorRequestSchema = z
  .strictObject({
    version: z.literal(1),
    /** Our own id of the team's plan, never Stripe's. */
    subscriptionId: id,
    fromUserId: id,
    toUserId: id,
    /** The desk's case reference; never an address, name or provider id. */
    supportReference: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    reviewer: z.string().trim().min(1).max(120),
  })
  .refine((request) => request.fromUserId !== request.toUserId);
export type AdministratorRequest = z.infer<typeof administratorRequestSchema>;

/** A value in Stripe, before and after. The same twice: it is left alone. */
const moved = z.strictObject({ before: z.string().nullable(), after: z.string().nullable() });
type Moved = z.infer<typeof moved>;
const hash = z.string().regex(/^[a-f0-9]{64}$/);

export const PLAN_FORMAT = "egghead-team-administrator-change/v1";
/** An approval is for the facts someone just read, so it doesn't keep. */
export const PLAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const planSchema = z.strictObject({
  format: z.literal(PLAN_FORMAT),
  createdAt: z.iso.datetime(),
  /** The whole request, so its case and reviewer are part of what is approved. */
  requestSha256: hash,
  undo: z.boolean(),
  target: hash,
  live: z.boolean(),
  fromUserId: id,
  toUserId: id,
  organizationId: id,
  customerRowId: id,
  /** The old administrator stays on the team as an ordinary member. */
  oldKeepsSeat: z.boolean(),
  /** Only a team moved over from Rails has the owner flag on its members. */
  movesOwnerFlag: z.boolean(),
  /** Addresses in clear: this file is private, and someone has to read them. */
  customer: z.strictObject({ id, email: moved, userId: moved }),
  subscription: z.strictObject({ id, userId: moved }),
});
export type AdministratorPlan = z.infer<typeof planSchema>;
export const requestSha256 = (request: AdministratorRequest) =>
  bridgeHash(canonicalBridge(request));
export const planText = (plan: AdministratorPlan) => `${canonicalBridge(plan)}\n`;

export function parsePlanText(text: string, expected: string | undefined): AdministratorPlan {
  if (!expected || bridgeHash(text) !== expected) return refuse("PLAN_MISMATCH");
  return planSchema.parse(JSON.parse(text));
}

/** Written before anything changes. With it, an undo can put everything back. */
export const administratorReceiptSchema = z
  .strictObject({
    format: z.literal("egghead-team-administrator-change-receipt/v1"),
    planSha256: hash,
    request: administratorRequestSchema,
    plan: planSchema,
  })
  .refine(
    ({ planSha256, request, plan }) =>
      planSha256 === bridgeHash(planText(plan)) &&
      !plan.undo &&
      plan.requestSha256 === requestSha256(request),
  );
export type AdministratorReceipt = z.infer<typeof administratorReceiptSchema>;

/** One direction. An undo is the same move with the two people swapped. */
export type Move = { readonly from: string; readonly to: string; readonly undo: boolean };
export const moveOf = (request: AdministratorRequest, undo: boolean): Move =>
  undo
    ? { from: request.toUserId, to: request.fromUserId, undo }
    : { from: request.fromUserId, to: request.toUserId, undo };

export type TeamMember = { readonly userId: string; readonly owner: boolean };
/** What the database says about the team. Null when there is no such plan. */
export type TeamFacts = {
  /** Who runs the team, in each place that says so. */
  readonly owners: readonly (string | null)[];
  readonly state: SubscriptionState | null;
  readonly team: boolean;
  readonly onRails: boolean;
  /** One plan row, one Stripe plan and one customer, all named by each other. */
  readonly linked: boolean;
  readonly rowStatus: string;
  readonly organizationId: string;
  readonly customerRowId: string;
  readonly stripeCustomerId: string;
  readonly stripeSubscriptionId: string;
  /** The organization's members, as its rows have them. */
  readonly members: readonly TeamMember[];
  /** Null when the account is gone, banned, erased or has no usable address. */
  readonly newEmail: string | null;
  readonly oldEmail: string | null;
  readonly newHasPlan: boolean;
} | null;

/** `before`: the old administrator everywhere. `after`: the new one everywhere. */
export function teamPlace(facts: NonNullable<TeamFacts>, move: Move) {
  const named = new Set([
    ...facts.owners,
    ...facts.members.filter((member) => member.owner).map((member) => member.userId),
  ]);
  if (named.size !== 1) return "disagree";
  if (named.has(move.from)) return "before";
  return named.has(move.to) ? "after" : "someone_else";
}

/** Judge the database's side. Every refusal is returned, so Support sees them all. */
export function judgeTeam(
  facts: TeamFacts,
  move: Move,
  receipt: AdministratorReceipt | null,
  now: number,
): AdministratorRefusal[] {
  if (!facts) return ["TEAM_NOT_FOUND"];
  if (facts.onRails) return ["RAILS_OWNS_BILLING"];
  const { state } = facts;
  if (!facts.linked || !state) return ["TEAM_RECORDS_DISAGREE"];
  const place = teamPlace(facts, move);
  const seat = state.assignments.find((assignment) => assignment.userId === move.to);
  const { reduction } = state;
  // The undo of a change whose old administrator never had a seat.
  const neverHadSeat = receipt !== null && !receipt.plan.oldKeepsSeat;
  const onTeam = facts.members.filter((member) => member.userId === move.to).length;
  const codes: [boolean, AdministratorRefusal][] = [
    [
      !facts.team || facts.rowStatus !== state.status || !subscriptionGrantsAccess(state, now),
      "NOT_A_RUNNING_TEAM",
    ],
    [place === "disagree", "TEAM_RECORDS_DISAGREE"],
    [place === "someone_else", receipt ? "CHANGED_SINCE" : "NOT_THE_ADMINISTRATOR"],
    [(!seat && !neverHadSeat) || onTeam !== 1, "NEW_ADMINISTRATOR_NOT_ON_TEAM"],
    [
      seat !== undefined &&
        reduction !== null &&
        !reduction.retainedUserIds.includes(move.to) &&
        seat.assignedAt <= reduction.savedAt,
      "NEW_ADMINISTRATOR_LEAVING",
    ],
    [facts.newEmail === null, "NEW_ADMINISTRATOR_UNAVAILABLE"],
    [facts.newHasPlan, "NEW_ADMINISTRATOR_HAS_A_PLAN"],
  ];
  return codes.filter(([refused]) => refused).map(([, code]) => code);
}

/** What Stripe has now. Null: it couldn't be read whole, or isn't clear. */
export type StripeFacts = {
  readonly refusals: readonly AdministratorRefusal[];
  readonly customer: { readonly email: string; readonly userId: string | null } | null;
  readonly subscription: { readonly userId: string | null } | null;
};

const sameAddress = (a: string | null, b: string | null) =>
  a !== null && b !== null && a.trim().toLowerCase() === b.trim().toLowerCase();

/** The address and the id move only where they are the old administrator's. A
 * billing address of its own stays, and nobody gets an id who had none. */
export function draftPlan(
  input: Pick<AdministratorPlan, "createdAt" | "requestSha256" | "target" | "live">,
  move: Move,
  team: NonNullable<TeamFacts>,
  stripe: StripeFacts,
  receipt: AdministratorReceipt | null,
): AdministratorPlan {
  const { customer, subscription } = stripe;
  if (!customer || !subscription) return refuse("STRIPE_CUSTOMER_UNCLEAR");
  const tag = (now: string | null): Moved => ({
    before: now,
    after: now === move.from ? move.to : now,
  });
  const email: Moved = receipt
    ? { before: customer.email, after: receipt.plan.customer.email.before }
    : {
        before: customer.email,
        after: sameAddress(customer.email, team.oldEmail) ? team.newEmail : customer.email,
      };
  return {
    format: PLAN_FORMAT,
    ...input,
    undo: move.undo,
    fromUserId: move.from,
    toUserId: move.to,
    organizationId: team.organizationId,
    customerRowId: team.customerRowId,
    oldKeepsSeat: Boolean(
      team.state?.assignments.some((assignment) => assignment.userId === move.from),
    ),
    movesOwnerFlag: team.members.some((member) => member.owner),
    customer: { id: team.stripeCustomerId, email, userId: tag(customer.userId) },
    subscription: { id: team.stripeSubscriptionId, userId: tag(subscription.userId) },
  };
}

const within = (value: string | null | undefined, { before, after }: Moved) =>
  value !== undefined && (value === before || value === after);

/** The facts still fit the approved plan: the same team, and every value is
 * where the plan found it or where the plan puts it. */
export function fitsPlan(
  plan: Pick<AdministratorPlan, "organizationId" | "customerRowId" | "customer" | "subscription">,
  team: NonNullable<TeamFacts>,
  stripe: StripeFacts,
) {
  return (
    plan.organizationId === team.organizationId &&
    plan.customerRowId === team.customerRowId &&
    plan.customer.id === team.stripeCustomerId &&
    plan.subscription.id === team.stripeSubscriptionId &&
    within(stripe.customer?.email, plan.customer.email) &&
    within(stripe.customer?.userId, plan.customer.userId) &&
    within(stripe.subscription?.userId, plan.subscription.userId)
  );
}
