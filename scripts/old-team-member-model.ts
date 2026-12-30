// Adding one person to a team the old site bills, or taking one out, and when that is
// refused. No I/O here: old-team-member.ts reads the facts and acts on them.
import { isDeepStrictEqual } from "node:util";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { bridgeHash, canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import { oldTeamMarkSchema, type OldTeamMark } from "../apps/web/src/access/old-team-mark";

/** Every reason this script stops. Codes only: safe to print and to log. */
export type OldTeamRefusal =
  /** The request, plan or receipt isn't the approved one, or isn't usable. */
  | "INPUT_INVALID"
  | "PLAN_MISMATCH"
  | "PLAN_EXPIRED"
  /** The team. */
  | "TEAM_NOT_FOUND"
  | "TEAM_MOVED_OVER"
  | "TEAM_RECORDS_DISAGREE"
  | "NOT_A_RUNNING_TEAM"
  | "NOT_THE_OWNER"
  | "TEAM_FULL"
  /** The person. */
  | "ALREADY_ON_TEAM"
  | "NOT_ON_TEAM"
  | "IS_THE_OWNER"
  | "PERSON_BLOCKED"
  | "PERSON_UNAVAILABLE"
  | "PERSON_UNCLEAR"
  | "INDEX_UNAVAILABLE"
  /** Stripe, which this script only reads. */
  | "STRIPE_UNCLEAR"
  | "STRIPE_FAILED"
  /** Since the change an undo takes back. */
  | "CHANGED_SINCE"
  /** The change was undone, or an undo has begun. */
  | "ALREADY_UNDONE"
  /** The database didn't say whether it committed. The same command finds out. */
  | "COMMIT_UNKNOWN"
  | "TRY_AGAIN";

/** Paid for by Stripe today, and taken before this change. */
export type Seats = { readonly paid: number; readonly taken: number };

export class OldTeamRefused extends Error {
  readonly codes: readonly OldTeamRefusal[];
  readonly seats: Seats | null;
  constructor(codes: readonly OldTeamRefusal[], seats: Seats | null = null) {
    super(`old_team_member_refused: ${codes.join(",")}`);
    this.name = "OldTeamRefused";
    this.codes = codes;
    this.seats = seats;
  }
}
/** Why a team is full that had room when somebody last looked. */
export const TEAM_FULL_NOTE =
  "Every seat the team pays for is taken. The old site may have given away a seat in the meantime.";
export const whyFull = (codes: readonly string[], seats: Seats | null) =>
  codes.includes("TEAM_FULL") && seats ? { seats, note: TEAM_FULL_NOTE } : {};
export function refuse(...codes: OldTeamRefusal[]): never {
  throw new OldTeamRefused(codes);
}

const id = z.string().min(1).max(191);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const address = z.string().trim().pipe(z.email().max(255));

export const oldTeamRequestSchema = z.strictObject({
  version: z.literal(1),
  action: z.enum(["add", "remove"]),
  /** The team's plan in Stripe. */
  stripeSubscriptionId: z.string().regex(/^sub_[A-Za-z0-9_]{1,180}$/),
  /** Whoever runs the team. It has to be the address of their account today. */
  ownerEmail: address,
  /** Whoever is added or taken out, likewise. */
  email: address,
  /** The desk's case reference; never an address, name or provider id. */
  supportReference: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  reviewer: z.string().trim().min(1).max(120),
});
export type OldTeamRequest = z.infer<typeof oldTeamRequestSchema>;

/** The seat flag and the mark of the membership row, which an undo puts back. */
const seatState = z.strictObject({ onTeam: z.boolean(), mark: oldTeamMarkSchema.nullable() });

export const PLAN_FORMAT = "egghead-old-team-member/v1";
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
  action: z.enum(["add", "remove"]),
  /** Addresses in clear: this file is private, and someone has to read them. */
  team: z.strictObject({
    organizationId: id,
    railsPlanId: id,
    stripeSubscriptionId: id,
    ownerUserId: id,
    ownerEmail: z.string(),
  }),
  person: z.strictObject({
    userId: id,
    email: z.string(),
    /** They have no account here yet. The apply makes one with this id. */
    createsAccount: z.boolean(),
    /** Who they are on the old site. A new account gets this number. Null: nobody there. */
    railsUserId: z.string().nullable(),
  }),
  membershipId: id,
  /** They were never on this team, so there is no row to change. */
  createsMembership: z.boolean(),
  /** Paid for by Stripe today, and taken before this change. */
  seats: z.strictObject({ paid: z.number().int(), taken: z.number().int() }),
  before: seatState,
  /** Grants of their own from this team: closed with the seat, or opened again by an undo. */
  grants: z.array(id),
  /** What else gives them access, by its source. It stays as it is. */
  alsoHas: z.array(z.string()),
});
export type OldTeamPlan = z.infer<typeof planSchema>;
export const requestSha256 = (request: OldTeamRequest) => bridgeHash(canonicalBridge(request));
export const planText = (plan: OldTeamPlan) => `${canonicalBridge(plan)}\n`;
export const planSha256 = (plan: OldTeamPlan) => bridgeHash(planText(plan));

export function parsePlanText(text: string, expected: string | undefined): OldTeamPlan {
  if (!expected || bridgeHash(text) !== expected) return refuse("PLAN_MISMATCH");
  return planSchema.safeParse(JSON.parse(text)).data ?? refuse("PLAN_MISMATCH");
}

/** Written before anything changes. With it, an undo can put everything back. */
export const RECEIPT_FORMAT = "egghead-old-team-member-receipt/v1";
/** For whoever reads the receipt or the output, and would look at the old site next. */
export const OLD_SITE_NOTE =
  "The old site doesn't know about this change and shows the team without it. Look here, not there.";
export const oldTeamReceiptSchema = z
  .strictObject({
    format: z.literal(RECEIPT_FORMAT),
    note: z.literal(OLD_SITE_NOTE),
    planSha256: hash,
    request: oldTeamRequestSchema,
    plan: planSchema,
  })
  .refine(
    (receipt) =>
      receipt.planSha256 === planSha256(receipt.plan) &&
      !receipt.plan.undo &&
      receipt.plan.requestSha256 === requestSha256(receipt.request),
  );
export type OldTeamReceipt = z.infer<typeof oldTeamReceiptSchema>;

/** Whether somebody has the seat afterwards. An undo does the opposite of its change. */
export const givesSeat = (action: OldTeamRequest["action"], undo: boolean) =>
  (action === "add") !== undo;

export const sameAddress = (a: string, b: string) =>
  normalizeSuppressionEmail(a) === normalizeSuppressionEmail(b);

export type TeamFacts = {
  readonly organizationId: string;
  readonly railsPlanId: string;
  /** One owner, and every record names the same one. */
  readonly owner: { readonly userId: string; readonly email: string } | null;
  /** The team's own grant hasn't ended. A seat without it opens nothing. */
  readonly grantOpen: boolean;
  /** Memberships with a seat, whoever has them. */
  readonly taken: number;
};

export type SeatFacts = {
  readonly membershipId: string;
  readonly onTeam: boolean;
  readonly isOwner: boolean;
  readonly mark: OldTeamMark | null;
};

export type PersonFacts = {
  readonly userId: string;
  readonly createsAccount: boolean;
  readonly railsUserId: string | null;
  /** Banned, erased, or with an address nobody can sign in with. */
  readonly unavailable: boolean;
  readonly blocked: boolean;
  /** Null when they were never on this team. */
  readonly seat: SeatFacts | null;
  /** Of this team, and in the state this change finds them in. */
  readonly grants: readonly string[];
  readonly alsoHas: readonly string[];
  /** Something of this team gives them access now. */
  readonly reached: boolean;
};

export type StripeFacts = { readonly running: boolean; readonly paid: number };

/** Judge everything at once, so Support sees every reason. */
export function judge(
  input: {
    readonly request: OldTeamRequest;
    readonly receipt: OldTeamReceipt | null;
    readonly stripe: StripeFacts;
  },
  team: TeamFacts,
  person: PersonFacts,
): OldTeamRefusal[] {
  const { request, receipt, stripe } = input;
  const gives = givesSeat(request.action, receipt !== null);
  const onTeam = person.seat?.onTeam === true;
  const { owner } = team;
  // A grant of their own from this team without a seat. An add and its undo would leave
  // them with less than they had, and "not on the team" would be wrong.
  const halfOn = person.reached && !onTeam;
  const codes: [boolean, OldTeamRefusal][] = [
    [owner === null || halfOn, "TEAM_RECORDS_DISAGREE"],
    // An undo goes by the ids it has: the owner may have a new address by now.
    [
      owner !== null &&
        (receipt
          ? owner.userId !== receipt.plan.team.ownerUserId
          : !sameAddress(owner.email, request.ownerEmail)),
      receipt ? "CHANGED_SINCE" : "NOT_THE_OWNER",
    ],
    [receipt !== null && person.seat?.mark?.planSha256 !== receipt.planSha256, "CHANGED_SINCE"],
    [gives && (!stripe.running || !team.grantOpen), "NOT_A_RUNNING_TEAM"],
    [gives && !onTeam && team.taken >= stripe.paid, "TEAM_FULL"],
    [gives && onTeam, "ALREADY_ON_TEAM"],
    [gives && person.blocked, "PERSON_BLOCKED"],
    [gives && person.unavailable, "PERSON_UNAVAILABLE"],
    [!gives && !onTeam && !halfOn, "NOT_ON_TEAM"],
    // Their billing and the team's mail hang on it, whether they use a seat or not. An undo
    // only takes back the seat this script gave them.
    [
      !gives &&
        receipt === null &&
        (person.seat?.isOwner === true || owner?.userId === person.userId),
      "IS_THE_OWNER",
    ],
  ];
  return [...new Set(codes.filter(([refused]) => refused).map(([, code]) => code))];
}

export function draftPlan(
  input: Pick<OldTeamPlan, "createdAt" | "target" | "live">,
  request: OldTeamRequest,
  receipt: OldTeamReceipt | null,
  facts: {
    readonly team: TeamFacts;
    readonly person: PersonFacts & { readonly email: string };
    readonly stripe: StripeFacts;
    readonly newMembershipId: string;
  },
): OldTeamPlan {
  const { team, person, stripe } = facts;
  const owner = team.owner ?? refuse("TEAM_RECORDS_DISAGREE");
  return {
    format: PLAN_FORMAT,
    ...input,
    requestSha256: requestSha256(request),
    undo: receipt !== null,
    action: request.action,
    team: {
      organizationId: team.organizationId,
      railsPlanId: team.railsPlanId,
      stripeSubscriptionId: request.stripeSubscriptionId,
      ownerUserId: owner.userId,
      ownerEmail: owner.email,
    },
    person: {
      userId: person.userId,
      email: person.email,
      createsAccount: person.createsAccount,
      railsUserId: person.railsUserId,
    },
    membershipId: person.seat?.membershipId ?? facts.newMembershipId,
    createsMembership: person.seat === null,
    seats: { paid: stripe.paid, taken: team.taken },
    before: { onTeam: person.seat?.onTeam === true, mark: person.seat?.mark ?? null },
    grants: [...person.grants],
    alsoHas: [...person.alsoHas],
  };
}

/** The row is where this plan puts it, by this plan. */
export function isDone(
  plan: OldTeamPlan,
  receipt: OldTeamReceipt | null,
  seat: SeatFacts | null,
): boolean {
  if (seat === null || seat.membershipId !== plan.membershipId) return false;
  if (receipt === null)
    return (
      seat.onTeam === givesSeat(plan.action, false) && seat.mark?.planSha256 === planSha256(plan)
    );
  const { before } = receipt.plan;
  return seat.onTeam === before.onTeam && isDeepStrictEqual(seat.mark, before.mark);
}
