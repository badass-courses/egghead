// Team seats S5 runner: which customer moves next (s5-runner-scoping.svx §3,
// s5-scoping §8). The pick is code, not a hand choice: eligibility comes from
// the same fresh facts the run uses, the order is fixed, and `--canary 0`,
// `--canary 1` and `--next` take the first eligible customer only.
//
// The gates read the runner's own receipts (`team-handover-receipts.ts`):
// - canary 1 waits on canary 0's planned handback and its second handover;
// - `--next` waits on canary 1's confirmed renewal.
// A refusal names the receipt that is missing.
import type {
  CanaryRole,
  HandedBackPlannedReceipt,
  HandoverReceipt,
  RenewalConfirmedReceipt,
  RunReceipt,
} from "./team-handover-receipts";

const DAY = 24 * 60 * 60;
/** Canary 1 renews 7 to 30 days out, so it is watched through one renewal soon. */
export const CANARY_1_RENEWAL_WINDOW = { from: 7 * DAY, to: 30 * DAY } as const;

/** One customer's eligibility facts, gathered fresh. Ids, flags and counts only. */
export type CanaryFacts = {
  readonly customerId: string;
  readonly subscriptionId: string;
  /** The machine's refusals at a would-be handover now, with no `acceptAccessChange`. */
  readonly guards: readonly string[];
  /** The adoption preview's holds. */
  readonly holds: readonly string[];
  /** Everybody on the team: Rails' `account_member` holders, with what an operator changed here. */
  readonly people: number;
  /** Of those, how many an operator added here, and how many Rails still lists that aren't on it. */
  readonly addedHere: number;
  readonly takenOffHere: number;
  /** How many the old site lists who have no account here: most likely deleted here since. */
  readonly withoutAccount: number;
  /** Seats Stripe bills; null when it doesn't say. */
  readonly seats: number | null;
  /** Nobody is on it, or exactly 1 and that is the owner. */
  readonly ownerOnly: boolean;
  /** The owner has a seat (canary 1's scope). */
  readonly ownerIsMember: boolean;
  /** Every Rails member, the owner included, maps to a CourseBuilder user. */
  readonly membersMapped: boolean;
  readonly hasDiscount: boolean;
  readonly scheduleAttached: boolean;
  readonly billingInFlight: boolean;
  readonly interval: "month" | "year" | "other";
  /** The price is in the default portal configuration's list. */
  readonly priceInPortal: boolean;
  readonly lastInvoicePaid: boolean;
  /** Stripe `current_period_end`, epoch seconds. */
  readonly renewsAt: number | null;
  /** The customer's Rails-enabled team subscriptions. The marker is customer-wide: one only. */
  readonly railsTeams: number;
  /** The reviewed map's rows for this customer: one only. */
  readonly mapRows: number;
};

export type CanaryAsk =
  | { readonly kind: "canary"; readonly index: 0 | 1 }
  | { readonly kind: "next" };

export const roleOf = (ask: CanaryAsk): CanaryRole =>
  ask.kind === "next" ? "next" : ask.index === 0 ? "canary-0" : "canary-1";

/** A plan with one seat is one person's: nothing of it needs a team page here. */
export const FEWEST_SEATS = 2;

/** The old site's list has somebody without an account here. */
export const WITHOUT_ACCOUNT = "listed-without-account-here";

/** The owner has a seat, and one more person does. */
const ownerAndOne = (facts: CanaryFacts) =>
  facts.people === 2 && facts.ownerIsMember && facts.membersMapped;

/**
 * Canary 0 is a team with only its owner on it. If the reviewed list has none, it may be a
 * team of two. One that can't go right now still counts: it's waited for, or taken off the
 * list. So does one that nobody could read, or whose seats Stripe doesn't say.
 */
const mayBeTwo = (ask: CanaryAsk, listed: readonly CanaryFacts[], allRead: boolean) =>
  ask.kind === "canary" &&
  ask.index === 0 &&
  allRead &&
  !listed.some((facts) => facts.ownerOnly && (facts.seats === null || facts.seats >= FEWEST_SEATS));

/** Why a customer is not eligible for an ask; empty means eligible. */
export function ineligibleReasons(
  ask: CanaryAsk,
  facts: CanaryFacts,
  now: number,
  twoAllowed = false,
): string[] {
  const reasons = [...facts.guards, ...facts.holds];
  // One marker routes all of a customer's events: a second team would flip with no row.
  if (facts.railsTeams !== 1) reasons.push("not-one-rails-team");
  if (facts.mapRows !== 1) reasons.push("not-one-map-row");
  if (facts.seats === null || facts.seats < FEWEST_SEATS) reasons.push("fewer-than-two-seats");
  if (facts.withoutAccount > 0) reasons.push(WITHOUT_ACCOUNT);
  if (ask.kind === "next") return reasons;
  if (ask.index === 0) {
    if (!facts.ownerOnly && !(twoAllowed && ownerAndOne(facts)))
      reasons.push(twoAllowed ? "not-owner-only-or-two" : "not-owner-only");
    if (facts.hasDiscount) reasons.push("has-discount");
    if (facts.scheduleAttached) reasons.push("schedule-attached");
    if (facts.billingInFlight) reasons.push("billing-in-flight");
    return reasons;
  }
  if (facts.people < 2 || facts.people > 3) reasons.push("not-2-or-3-members");
  // 2 or 3 members, the owner included (item 10).
  if (!facts.ownerIsMember) reasons.push("owner-not-member");
  if (!facts.membersMapped) reasons.push("members-unmapped");
  if (!facts.priceInPortal) reasons.push("price-not-in-portal");
  if (!facts.lastInvoicePaid) reasons.push("last-invoice-unpaid");
  const until = facts.renewsAt === null ? null : facts.renewsAt - now;
  if (until === null || until < CANARY_1_RENEWAL_WINDOW.from || until > CANARY_1_RENEWAL_WINDOW.to)
    reasons.push("renewal-not-7-to-30-days");
  return reasons;
}

/**
 * Canary 0 prefers monthly, then the lowest subscription id; the others take the
 * lowest id. "Lowest" is code-unit order on the id string: fixed and repeatable.
 */
function order(ask: CanaryAsk) {
  return (a: CanaryFacts, b: CanaryFacts) => {
    if (ask.kind === "canary" && ask.index === 0) {
      const monthly = Number(b.interval === "month") - Number(a.interval === "month");
      if (monthly !== 0) return monthly;
    }
    if (a.subscriptionId === b.subscriptionId) return 0;
    return a.subscriptionId < b.subscriptionId ? -1 : 1;
  };
}

export type Ranked = {
  readonly eligible: readonly CanaryFacts[];
  readonly ineligible: readonly {
    readonly customerId: string;
    readonly reasons: readonly string[];
  }[];
  /**
   * Customers left out: a receipt says something moved for them, or a stop that
   * moved nothing is still waiting on the desk (PR 189 M3).
   */
  readonly alreadyRun: readonly string[];
  /** Nobody on the list is alone on their team, so canary 0 may be a team of two. */
  readonly twoAllowed: boolean;
};

/** Run outcomes that moved nothing: the marker never flipped and nothing was written (r3 G3). */
export const NOTHING_MOVED_KINDS = [
  "held-before-marker",
  "aborted-before-write",
  "write-not-landed",
] as const;
const movedNothingKind = (kind: string) => NOTHING_MOVED_KINDS.some((known) => known === kind);

/**
 * Customers the list leaves out (PR 189 M3): any receipt whose outcome moved
 * something keeps a customer out for good, and a nothing-moved receipt keeps it
 * out until a desk-cleared receipt names that batch. A team held once (recent
 * Stripe activity, say) comes back once the desk has cleared every such stop.
 */
export function leftOut(receipts: readonly HandoverReceipt[]): ReadonlySet<string> {
  /**
   * The desk cleared this batch as it finished: its outcome, its generation where
   * known, and what kind of stop it was (r1 Sol B2: a desk-stop clear never
   * settles a failed receipt, or the reverse).
   */
  const cleared = (
    what: "desk-stop" | "receipt-failed",
    customerId: string,
    batchId: string,
    kind: string,
    generation: number | null,
  ) =>
    receipts.some(
      (receipt) =>
        receipt.kind === "desk-cleared" &&
        receipt.cleared === what &&
        receipt.customerId === customerId &&
        receipt.clearedBatchId === batchId &&
        receipt.clearedOutcome === kind &&
        (generation === null || receipt.clearedGeneration === generation),
    );
  const out = new Set<string>();
  for (const receipt of receipts) {
    if (receipt.kind === "desk-cleared") continue;
    const settled =
      receipt.kind === "run"
        ? movedNothingKind(receipt.outcome.kind) &&
          cleared(
            "desk-stop",
            receipt.customerId,
            receipt.batchId,
            receipt.outcome.kind,
            receipt.generation,
          )
        : receipt.kind === "receipt-failed" &&
          movedNothingKind(receipt.outcome) &&
          cleared("receipt-failed", receipt.customerId, receipt.batchId, receipt.outcome, null);
    if (!settled) out.add(receipt.customerId);
  }
  return out;
}

/** The ordered list the runner prints, without the customers `leftOut` names. */
export function rankCandidates(
  ask: CanaryAsk,
  candidates: readonly CanaryFacts[],
  receipts: readonly HandoverReceipt[],
  now: number,
  /** Every team on the list was in the map and read: only then can it say what isn't on it. */
  allRead: boolean,
): Ranked {
  const seen = leftOut(receipts);
  const fresh = candidates.filter((facts) => !seen.has(facts.customerId));
  const twoAllowed = mayBeTwo(ask, candidates, allRead);
  const judged = fresh.map((facts) => ({
    facts,
    reasons: ineligibleReasons(ask, facts, now, twoAllowed),
  }));
  return {
    eligible: judged
      .filter(({ reasons }) => reasons.length === 0)
      .map(({ facts }) => facts)
      .toSorted(order(ask)),
    ineligible: judged
      .filter(({ reasons }) => reasons.length > 0)
      .map(({ facts, reasons }) => ({ customerId: facts.customerId, reasons })),
    alreadyRun: candidates.filter((facts) => seen.has(facts.customerId)).map((f) => f.customerId),
    twoAllowed,
  };
}

// ---------------------------------------------------------------------------
// The gates

export type GateRefusal =
  | "canary-0-complete"
  | "canary-0-handback-missing"
  | "canary-0-second-handover-missing"
  | "canary-0-adoption-missing"
  | "canary-1-already-adopted"
  | "canary-1-adoption-missing"
  | "canary-1-renewal-missing";

export type Gate =
  /** `pinned` is the one customer the ask must move; null means pick by rule. */
  | { readonly ok: true; readonly pinned: string | null }
  | { readonly ok: false; readonly refusal: GateRefusal };

const isRun = (receipt: HandoverReceipt): receipt is RunReceipt => receipt.kind === "run";
const adoptedRuns = (receipts: readonly HandoverReceipt[], role: CanaryRole) =>
  receipts.filter(isRun).filter((r) => r.role === role && r.outcome.kind === "adopted");

/** A planned handback counts only when every read-back fact is true. */
const provenHandback = (receipt: HandoverReceipt): receipt is HandedBackPlannedReceipt =>
  receipt.kind === "handed-back-planned" &&
  receipt.rowReleased &&
  receipt.importedGrantsReopened &&
  receipt.memberFlagsRestored;

type Canary0 =
  | { readonly stage: "unpicked" }
  | { readonly stage: "adopted" | "handed-back"; readonly customerId: string }
  | { readonly stage: "proven"; readonly customerId: string };

/** Canary 0: adopted, then a proven planned handback, then adopted again, in that order. */
function canary0(receipts: readonly HandoverReceipt[]): Canary0 {
  const [first] = adoptedRuns(receipts, "canary-0");
  if (!first) return { stage: "unpicked" };
  const { customerId } = first;
  const handback = receipts.find(
    (receipt): receipt is HandedBackPlannedReceipt =>
      receipt.customerId === customerId &&
      provenHandback(receipt) &&
      receipt.subscriptionId === first.subscriptionId &&
      receipt.writtenAt >= first.finishedAt &&
      receipt.generation > first.generation,
  );
  if (!handback) return { stage: "adopted", customerId };
  const second = adoptedRuns(receipts, "canary-0").find(
    (receipt) =>
      receipt.customerId === customerId &&
      receipt.subscriptionId === first.subscriptionId &&
      receipt.writtenAt >= handback.writtenAt &&
      receipt.generation > handback.generation,
  );
  return second ? { stage: "proven", customerId } : { stage: "handed-back", customerId };
}

/**
 * Canary 1's renewal: same customer and generation as its adopted run, a period
 * starting after adoption (Piston, 3n4twg4agslw2).
 */
function canary1Renewed(receipts: readonly HandoverReceipt[]) {
  const [adopted] = adoptedRuns(receipts, "canary-1");
  if (!adopted) return { adopted: null, renewal: null } as const;
  const { adoptedAt } = adopted;
  const renewal = receipts.find(
    (receipt): receipt is RenewalConfirmedReceipt =>
      receipt.kind === "renewal-confirmed" &&
      receipt.customerId === adopted.customerId &&
      receipt.subscriptionId === adopted.subscriptionId &&
      receipt.generation === adopted.generation &&
      receipt.adoptingBatchId === adopted.batchId &&
      adoptedAt !== null &&
      receipt.invoicePeriodStart > adoptedAt,
  );
  return { adopted, renewal: renewal ?? null } as const;
}

/** May this ask run, given the receipts so far? */
export function canaryGate(ask: CanaryAsk, receipts: readonly HandoverReceipt[]): Gate {
  const zero = canary0(receipts);
  if (ask.kind === "canary" && ask.index === 0) {
    if (zero.stage === "unpicked") return { ok: true, pinned: null };
    if (zero.stage === "adopted") return { ok: false, refusal: "canary-0-handback-missing" };
    if (zero.stage === "handed-back") return { ok: true, pinned: zero.customerId };
    return { ok: false, refusal: "canary-0-complete" };
  }
  if (zero.stage !== "proven")
    return {
      ok: false,
      refusal:
        zero.stage === "unpicked"
          ? "canary-0-adoption-missing"
          : zero.stage === "adopted"
            ? "canary-0-handback-missing"
            : "canary-0-second-handover-missing",
    };
  const one = canary1Renewed(receipts);
  if (ask.kind === "canary")
    return one.adopted
      ? { ok: false, refusal: "canary-1-already-adopted" }
      : { ok: true, pinned: null };
  if (!one.adopted) return { ok: false, refusal: "canary-1-adoption-missing" };
  if (!one.renewal) return { ok: false, refusal: "canary-1-renewal-missing" };
  return { ok: true, pinned: null };
}

/** The one customer this run moves: the pinned canary, or the first eligible. */
export function pick(
  ask: CanaryAsk,
  candidates: readonly CanaryFacts[],
  receipts: readonly HandoverReceipt[],
  now: number,
  allRead: boolean,
):
  | { readonly ok: true; readonly facts: CanaryFacts; readonly ranked: Ranked | null }
  | {
      readonly ok: false;
      readonly refusal: GateRefusal | "none-eligible" | "pinned-not-eligible";
      readonly ranked: Ranked | null;
    } {
  const gate = canaryGate(ask, receipts);
  if (!gate.ok) return { ok: false, refusal: gate.refusal, ranked: null };
  if (gate.pinned !== null) {
    // Canary 0's second handover: the same customer, still clearing every guard and hold.
    const facts = candidates.find((candidate) => candidate.customerId === gate.pinned);
    // It was picked by rule the first time, so a team of two is right whatever the list says now.
    if (!facts || ineligibleReasons(ask, facts, now, true).length > 0)
      return { ok: false, refusal: "pinned-not-eligible", ranked: null };
    return { ok: true, facts, ranked: null };
  }
  const ranked = rankCandidates(ask, candidates, receipts, now, allRead);
  const [first] = ranked.eligible;
  return first
    ? { ok: true, facts: first, ranked }
    : { ok: false, refusal: "none-eligible", ranked };
}
