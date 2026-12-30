// Team seats S5 runner: one run, composed (s5-runner-scoping.svx §2–§5).
//
// Every outside touch is a dependency, so a fake Stripe, Rails and store can
// drive a whole run. `team-handover-run.ts` wires the real ones; it alone
// reaches the handover store. A run:
//   1. preconditions (R5 self-test and receipt, alert drain) and the write
//      gates; any failure refuses the run, naming every code;
//   2. the over-capacity sweep, so the desk sees it before another team moves;
//   3. eligibility for every candidate from one fresh gather each, then the
//      gates over the receipts, then the ordered list, printed;
//   4. with `--list`, stop there, having written nothing;
//   5. otherwise move the first eligible customer only (the loop), then write
//      its receipt and, when it didn't move cleanly, its desk case.
// Desk commands name one customer instead, with no canary order:
// - `--handback <cus>`: the planned handback of a team this runner adopted
//   (canary 0's proof), after the same preconditions and write gates; it writes
//   a `handed-back-planned` receipt with the release's read-back facts;
// - `--desk-clear <cus>`: writes only a local receipt, so no preconditions.
// Output and alerts are value-free: ids, codes, counts and times.
//
// One canonical root (chunk 3 r1 item 1), from HANDOVER_RUNNER_ROOT, never argv,
// holds the receipts, and its `state/` folder the run records and locks. `--out`
// and `--state` may only repeat it. Every command but `--list` holds the runner's
// lock for the whole run, and the canary gate refuses while any run is
// unfinished or a finished run has no receipt (item 2).
import { createHash } from "node:crypto";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  createOwnershipRecord,
  transitionRejections,
  type OwnershipPolicy,
} from "../apps/web/src/subscriptions/ownership/machine";
import type { ReconcileOwnership } from "../apps/web/src/subscriptions/store";
import { getStripeSubscriptionCurrentPeriodEnd } from "../apps/web/src/subscriptions/stripe";
import { finalOwner } from "@egghead/core/owner-timeline";
import {
  NOTHING_MOVED_KINDS,
  pick,
  roleOf,
  WITHOUT_ACCOUNT,
  type CanaryAsk,
  type CanaryFacts,
  type Ranked,
} from "./team-handover-canary";
import {
  gatherCustomer,
  type AdoptionInput,
  type Candidate,
  type FactsPorts,
} from "./team-handover-facts";
import {
  handbackAsked,
  isDeskStop,
  runHandover,
  runPlannedHandback,
  type BeforeHandback,
  type PeopleSinceMove,
  type PreviewResult,
  type RunOutcome,
  type ReleaseFacts,
  type ReleaseOutcome,
  type RunLock,
  type RunRecord,
  type RunnerPorts,
  type WriteEffect,
  type WriteResponse,
  movedNothing,
  RootCorruptError,
  type Gathered,
  type RunHistoryEntry,
  type RestorationSet,
} from "./team-handover-loop";
import type { Preconditions } from "./team-handover-preconditions";
import { cbOwnsSince, judgeRenewal, type RenewalJudgement } from "./team-handover-renewal";
import {
  buildDeskClearedReceipt,
  buildHandedBackPlannedReceipt,
  buildReceiptFailedReceipt,
  buildRenewalConfirmedReceipt,
  buildRunReceipt,
  clearedByDesk,
  loadReceipts,
  provenance,
  receiptInputProblems,
  recordReceipt,
  type CanaryRole,
  type RecordedCase,
  type HandoverReceipt,
  type RunReceipt,
  outcomeReasons,
  DESK_NAMES,
  ReceiptExistsError,
} from "./team-handover-receipts";

export const EXIT = { moved: 0, notMoved: 1, refused: 2, usage: 64 } as const;

// ---------------------------------------------------------------------------
// Arguments

/** A desk command on one named customer, outside the canary order. */
export type DeskAsk =
  | {
      readonly kind: "desk-clear";
      readonly customerId: string;
      /** The desk or agent clearing it: a name, never a person's details. */
      readonly clearedBy: (typeof DESK_NAMES)[number];
    }
  | {
      readonly kind: "handback";
      readonly customerId: string;
      /** Who has come and gone here since the move, as the operator names them; default: nobody. */
      readonly people?: NamedPeople | undefined;
    }
  /** Chunk 4c: confirm an adopted team's first renewal; read-only. */
  | { readonly kind: "confirm-renewal"; readonly customerId: string };
export type NamedPeople = { readonly added: number; readonly takenOff: number };
export type RunnerAsk = CanaryAsk | DeskAsk;

export type RunnerArgs = {
  readonly ask: RunnerAsk;
  readonly listOnly: boolean;
  readonly batchId: string;
  readonly out: string;
  readonly state: string;
  readonly accessDeltaReceipt: string | undefined;
  readonly alertDrainProven: string | undefined;
  /** Which app answers egghead.io access checks, stated by the operator. */
  readonly accessReadSide: "cb" | "rails";
  /** The file that names the teams a canary or `--next` may pick; undefined for the others. */
  readonly teams: string | undefined;
  /** The sha256 of that file as it was reviewed; only `--list` goes without. */
  readonly teamsSha256: string | undefined;
};

const USAGE =
  "usage: HANDOVER_RUNNER_ROOT=<dir> team:handover ((--canary 0|--canary 1|--next) --teams <path> (--teams-sha256 <reviewed>|--list)|--handback <cus> [--people-added <n> --people-taken-off <n>]|--confirm-renewal <cus>|--desk-clear <cus> --cleared-by <desk>) --batch <id> --access-read-side cb|rails --access-delta-receipt <path> --alert-drain-proven <path> [--out <root>] [--state <root>/state]";
const CUSTOMER_ID = /^cus_[A-Za-z0-9_]+$/;

const SHA256 = /^[0-9a-f]{64}$/;

/** Both numbers, or neither. Null when it's anything else. */
function namedPeople(added: string | undefined, takenOff: string | undefined) {
  if (added === undefined && takenOff === undefined) return undefined;
  if (![added, takenOff].every((value) => value !== undefined && /^\d{1,3}$/.test(value)))
    return null;
  return { added: Number(added), takenOff: Number(takenOff) };
}

/**
 * The canonical folders from the root (HANDOVER_RUNNER_ROOT). `--out` and
 * `--state` may only name them again: another folder would mean another lock
 * and another canary history.
 */
function canonicalFolders(
  root: string | undefined,
  out: string | undefined,
  state: string | undefined,
): { readonly out: string; readonly state: string } | { readonly error: string } {
  if (!root || !path.isAbsolute(root))
    return { error: `HANDOVER_RUNNER_ROOT needs the runner's absolute root folder\n${USAGE}` };
  const canonical = { out: path.resolve(root), state: path.resolve(root, "state") };
  if (out !== undefined && path.resolve(out) !== canonical.out)
    return { error: `--out is not the runner's root (HANDOVER_RUNNER_ROOT)\n${USAGE}` };
  if (state !== undefined && path.resolve(state) !== canonical.state)
    return { error: `--state is not the root's state folder\n${USAGE}` };
  return canonical;
}

export function parseRunnerArgs(
  argv: readonly string[],
  root: string | undefined,
): RunnerArgs | { readonly error: string } {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        canary: { type: "string" },
        next: { type: "boolean" },
        list: { type: "boolean" },
        batch: { type: "string" },
        out: { type: "string" },
        state: { type: "string" },
        "access-delta-receipt": { type: "string" },
        "alert-drain-proven": { type: "string" },
        "access-read-side": { type: "string" },
        "desk-clear": { type: "string" },
        handback: { type: "string" },
        "confirm-renewal": { type: "string" },
        "cleared-by": { type: "string" },
        teams: { type: "string" },
        "teams-sha256": { type: "string" },
        "people-added": { type: "string" },
        "people-taken-off": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    return { error: USAGE };
  }
  const clear = values["desk-clear"];
  const { handback } = values;
  const renewal = values["confirm-renewal"];
  const asks = [
    values.canary !== undefined,
    values.next === true,
    clear !== undefined,
    handback !== undefined,
    renewal !== undefined,
  ].filter(Boolean).length;
  if (asks !== 1)
    return {
      error: `exactly one of --canary 0, --canary 1, --next, --handback, --confirm-renewal or --desk-clear\n${USAGE}`,
    };
  const clearedBy = values["cleared-by"];
  if ((clear === undefined) !== (clearedBy === undefined))
    return { error: `--desk-clear and --cleared-by go together\n${USAGE}` };
  const people = namedPeople(values["people-added"], values["people-taken-off"]);
  if (people === null || (people !== undefined && handback === undefined))
    return {
      error: `--people-added and --people-taken-off go together, as numbers, with --handback\n${USAGE}`,
    };
  let ask: RunnerAsk;
  if (clear !== undefined) {
    if (!CUSTOMER_ID.test(clear))
      return { error: `--desk-clear takes a Stripe customer id\n${USAGE}` };
    const desk = DESK_NAMES.find((name) => name === clearedBy);
    if (desk === undefined)
      return { error: `--cleared-by takes a desk name: ${DESK_NAMES.join(", ")}\n${USAGE}` };
    if (values.list === true) return { error: `--list goes with --canary or --next\n${USAGE}` };
    ask = { kind: "desk-clear", customerId: clear, clearedBy: desk };
  } else if (handback !== undefined) {
    if (!CUSTOMER_ID.test(handback))
      return { error: `--handback takes a Stripe customer id\n${USAGE}` };
    if (values.list === true) return { error: `--list goes with --canary or --next\n${USAGE}` };
    ask = { kind: "handback", customerId: handback, people };
  } else if (renewal !== undefined) {
    if (!CUSTOMER_ID.test(renewal))
      return { error: `--confirm-renewal takes a Stripe customer id\n${USAGE}` };
    if (values.list === true) return { error: `--list goes with --canary or --next\n${USAGE}` };
    ask = { kind: "confirm-renewal", customerId: renewal };
  } else if (values.next === true) ask = { kind: "next" };
  else if (values.canary === "0") ask = { kind: "canary", index: 0 };
  else if (values.canary === "1") ask = { kind: "canary", index: 1 };
  else return { error: `--canary takes 0 or 1\n${USAGE}` };
  const picks = ask.kind === "canary" || ask.kind === "next";
  if (picks !== Boolean(values.teams))
    return { error: `--teams goes with --canary and --next, and they need it\n${USAGE}` };
  const reviewed = values["teams-sha256"];
  if (reviewed === undefined ? picks && values.list !== true : !picks || !SHA256.test(reviewed))
    return {
      error: `--teams-sha256 is the reviewed list's, as --list prints it: --canary and --next need it\n${USAGE}`,
    };
  const batchId = values.batch;
  // The code rule (item 5): a batch id rides in reasons and receipts as a code.
  if (!batchId || !/^[a-z0-9_:-]{1,80}$/.test(batchId))
    return { error: `--batch needs an id of a-z 0-9 _ : -\n${USAGE}` };
  const folders = canonicalFolders(root, values.out, values.state);
  if ("error" in folders) return folders;
  const side = values["access-read-side"];
  if (side !== "cb" && side !== "rails") return { error: `--access-read-side cb|rails\n${USAGE}` };
  return {
    ask,
    listOnly: values.list === true,
    batchId,
    out: folders.out,
    state: folders.state,
    accessDeltaReceipt: values["access-delta-receipt"],
    alertDrainProven: values["alert-drain-proven"],
    accessReadSide: side,
    teams: values.teams,
    teamsSha256: reviewed,
  };
}

// ---------------------------------------------------------------------------
// The teams it may pick

const teamListSchema = z.strictObject({
  version: z.literal(1),
  /** Stripe subscription ids, each reviewed by a person. */
  teams: z
    .array(z.string().regex(/^sub_[A-Za-z0-9_]+$/))
    .min(1)
    .max(200)
    .refine((ids) => new Set(ids).size === ids.length),
});
export type TeamList = { readonly ids: readonly string[]; readonly sha256: string };

/** Null for a file nobody can read as exactly that. */
export function parseTeamList(text: string): TeamList | null {
  try {
    const { teams } = teamListSchema.parse(JSON.parse(text));
    return { ids: teams, sha256: sha256(text) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The half hour of the renewal notices

const inChicago = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  hour: "numeric",
  minute: "numeric",
  hourCycle: "h23",
});

/**
 * The renewal notices go out at 00:10 in Chicago. While they do, each plan's owner
 * is read once, so nobody's owner may change from 00:00 to 00:30.
 */
export function duringNotices(at: number): boolean {
  const parts = new Map(
    inChicago.formatToParts(at * 1000).map((part) => [part.type, part.value] as const),
  );
  return Number(parts.get("hour")) === 0 && Number(parts.get("minute")) < 30;
}
const NOTICES = "renewal-notices-now";
/**
 * How far ahead of the notices each step stays, in leads (`flipLeadSeconds`). A flip takes
 * effect one lead after it's asked for. If a move then can't be finished here, the tool gives
 * the team back: that waits for Stripe to settle and takes one more. So a move leaves room
 * for its own return before it sends the marker, and a lead on top for its wait before that.
 */
const LEADS = { startMove: 3, sendMove: 2, startHandback: 2, askHandback: 1 } as const;
/** Now, or within this many leads from now. */
const meetsNotices = (deps: Pick<RunnerDeps, "now">, policy: OwnershipPolicy, leads: number) =>
  Array.from({ length: leads + 1 }, (_, lead) => deps.now() + lead * policy.flipLeadSeconds).some(
    duringNotices,
  );

// ---------------------------------------------------------------------------
// Dependencies

/** What `previewHandover` answers (the handover store's AdoptPreview). */
export type StorePreview =
  | {
      readonly status: "would-adopt";
      readonly railsSourceId: string;
      readonly organizationId: string;
      readonly grantsWritten: number;
      readonly grantsClosed: number;
      readonly membershipsCleared: number;
      /** On the team here and not on Rails' list, and the other way round. */
      readonly addedHere: number;
      readonly takenOffHere: number;
    }
  | { readonly status: "already-adopted"; readonly subscriptionId: string }
  | { readonly status: "held"; readonly holds: readonly string[] }
  | { readonly status: "not-mapped" };

type StoreInput = Omit<AdoptionInput, "railsSourceId" | "stripeCustomerId">;

/** What `adoptHandedOver` answers (the handover store's AdoptResult). */
export type StoreAdopt =
  | {
      readonly status: "adopted";
      readonly subscriptionId: string;
      readonly counts: {
        readonly grantsWritten: number;
        readonly grantsClosed: number;
        readonly membershipsCleared: number;
      };
      /** The store's stamp from the adopting transaction, ms (r4 B1). */
      readonly adoptedAt: number;
    }
  | {
      readonly status: "already-adopted";
      readonly subscriptionId: string;
      readonly adoptedAt: number;
    }
  | { readonly status: "held"; readonly holds: readonly string[] }
  | { readonly status: "not-owner" | "not-mapped" };

/** What `releaseHandedOver` answers (the handover store's ReleaseResult). */
export type StoreRelease =
  | {
      readonly status: "released";
      readonly subscriptionId: string;
      readonly addedInCourseBuilder: number;
      readonly removedInCourseBuilder: number;
    }
  | { readonly status: "held"; readonly holds: readonly string[] }
  | { readonly status: "already-released" | "not-adopted" | "not-owner" };

export type RunnerStore = {
  previewHandover(input: StoreInput & { readonly stripeCustomerId: string }): Promise<StorePreview>;
  adoptHandedOver(
    input: StoreInput & { readonly readOwnership: () => Promise<ReconcileOwnership> },
  ): Promise<StoreAdopt>;
  releaseHandedOver(input: {
    readonly stripeSubscriptionId: string;
    /** Stripe's current period end, read fresh. */
    readonly currentPeriodEnd: number | null;
    readonly readOwnership: () => Promise<ReconcileOwnership>;
  }): Promise<StoreRelease>;
};

export type RunnerDeps = {
  /** CourseBuilder's clock, epoch seconds. */
  readonly now: () => number;
  readonly sleepUntil: (at: number) => Promise<void>;
  /** Built with the operator's `--access-read-side`. */
  readonly policy: (accessReadSide: "cb" | "rails") => OwnershipPolicy;
  readonly writesAllowed: () => { readonly membership: boolean; readonly team: boolean };
  readonly preconditions: (args: RunnerArgs) => Promise<Preconditions>;
  readonly sweep: () => Promise<{ readonly overCapacity: readonly string[] }>;
  /** The map's rows for these Stripe subscriptions, and no others. */
  readonly candidates: (stripeSubscriptionIds: readonly string[]) => Promise<{
    readonly candidates: readonly Candidate[];
    readonly unreadable: number;
    /** Asked for, and not in the map. */
    readonly unmapped: readonly string[];
  }>;
  /** The team list's text (`--teams`). */
  readonly teamList: (path: string) => Promise<string>;
  readonly facts: FactsPorts;
  readonly writeMarker: (effect: WriteEffect) => Promise<WriteResponse>;
  readonly store: RunnerStore;
  readonly readBack: (stripeSubscriptionId: string) => Promise<readonly string[]>;
  /** The separate read-back after a planned handback's release, against the set read before it. */
  readonly readBackRelease: (
    stripeSubscriptionId: string,
    expected: RestorationSet | null,
  ) => Promise<ReleaseFacts>;
  /** Who has come and gone here since the team's move; null when nobody can say. */
  readonly peopleSinceMove: (stripeSubscriptionId: string) => Promise<PeopleSinceMove | null>;
  /** What a release must restore, read before it (chunk 3 r2 item 13); null unless adopted. */
  readonly restorationSet: (stripeSubscriptionId: string) => Promise<RestorationSet | null>;
  /** Map rows naming any of these Stripe subscriptions (chunk 3 r2 item 10). */
  readonly mapRowsFor: (stripeSubscriptionIds: readonly string[]) => Promise<number>;
  /** Chunk 4c's reads, both read-only. */
  readonly renewal: {
    /** Stripe's paid invoices for a subscription created since a time, raw. */
    readonly paidInvoicesSince: (
      stripeSubscriptionId: string,
      since: number,
    ) => Promise<readonly unknown[]>;
    /** The adopted row's current period end; null unless it reads. */
    readonly rowPeriodEnd: (stripeSubscriptionId: string) => Promise<number | null>;
  };
  readonly runStore: (customerId: string) => Pick<RunnerPorts<AdoptionInput>, "load" | "save">;
  /** The customer's run lock (ruling J); null when another run holds it, or a crash left it. */
  readonly lock: (customerId: string) => Promise<RunLock | null>;
  /** The runner's lock over the root (item 2); null when another run holds it. */
  readonly runnerLock: () => Promise<RunLock | null>;
  /** Every customer's run record, for the gate's liveness check. */
  readonly runRecords: () => Promise<readonly RunRecord[]>;
  /**
   * The reader check (item 16): the pinned sha256 of the reader account's
   * CURRENT_USER(), from HANDOVER_READER_USER_SHA256, or "local" for a local
   * Docker rehearsal, where one root account backs both pools.
   */
  readonly readerCheck: "local" | { readonly pin: string | undefined };
  /** CURRENT_USER() of the read-back connection and of the handover writer. */
  readonly connectionUsers: () => Promise<{ readonly reader: string; readonly writer: string }>;
  readonly alert: (code: string, detail: Record<string, string | number>) => void;
  readonly print: (line: string) => void;
};

// ---------------------------------------------------------------------------
// Eligibility

const storeInput = (adoption: AdoptionInput): StoreInput => ({
  stripeSubscriptionId: adoption.stripeSubscriptionId,
  productId: adoption.productId,
  railsHolders: adoption.railsHolders,
  railsHolderIds: adoption.railsHolderIds,
  billingInFlight: adoption.billingInFlight,
  scheduleActive: adoption.scheduleActive,
  snapshot: adoption.snapshot,
});

function previewHolds(preview: StorePreview, adoption: AdoptionInput): readonly string[] {
  if (preview.status === "would-adopt")
    // The Rails row read is the one adoption will close (the map's source).
    return preview.railsSourceId === adoption.railsSourceId ? [] : ["rails-source-mismatch"];
  if (preview.status !== "held") return [preview.status];
  // Anything but would-adopt holds, `held` with no reasons included (ruling E).
  return preview.holds.length > 0 ? preview.holds : ["held"];
}

async function previewFor(deps: RunnerDeps, adoption: AdoptionInput) {
  try {
    const result = await deps.store.previewHandover({
      ...storeInput(adoption),
      stripeCustomerId: adoption.stripeCustomerId,
    });
    return { result, holds: previewHolds(result, adoption) };
  } catch {
    return { result: null, holds: ["preview-failed"] };
  }
}

/** A candidate whose facts can't be read: never ranked, its one reason printed. */
type Unreadable = { readonly customerId: string; readonly reason: string };
type Judged = { readonly facts: CanaryFacts } | { readonly unreadable: Unreadable };

/** One candidate's eligibility facts: one gather, one preview, the machine's guards. */
async function judge(
  deps: RunnerDeps,
  policy: OwnershipPolicy,
  candidate: Candidate,
  mapRows: number,
): Promise<Judged> {
  const gathered = await gatherCustomer(deps.facts, candidate);
  if (!gathered.ok || !gathered.canary)
    return {
      unreadable: {
        customerId: candidate.customerId,
        reason: gathered.ok ? "facts-unreadable" : gathered.missing,
      },
    };
  // Counted from the customer's side too, so an unreadable row elsewhere can't hide one (item 10).
  const own = await deps
    .mapRowsFor(gathered.transition.subscriptions.map((entry) => entry.subscriptionId))
    .catch(() => null);
  if (own === null)
    return { unreadable: { customerId: candidate.customerId, reason: "map-rows-unreadable" } };
  const at = deps.now();
  const { result, holds } = await previewFor(deps, gathered.adoption);
  const changed = result?.status === "would-adopt" ? result : { addedHere: 0, takenOffHere: 0 };
  const { record } = createOwnershipRecord({
    customerId: candidate.customerId,
    marker: gathered.transition.liveMarker,
    at,
  });
  const guards = transitionRejections({
    direction: "handover",
    facts: gathered.transition,
    record,
    policy,
    at,
    flipAt: at + policy.flipLeadSeconds,
  });
  return {
    facts: {
      ...gathered.canary,
      guards,
      holds,
      membersMapped: !holds.includes("roster_unmapped"),
      mapRows: Math.max(mapRows, own),
      addedHere: changed.addedHere,
      takenOffHere: changed.takenOffHere,
    },
  };
}

/** Judge every candidate, one at a time: gentle on Stripe, and the order is fixed. */
async function judgeAll(
  deps: RunnerDeps,
  policy: OwnershipPolicy,
  candidates: readonly Candidate[],
  done: readonly Judged[] = [],
): Promise<readonly Judged[]> {
  const first = candidates[done.length];
  if (!first) return done;
  const rows = candidates.filter((entry) => entry.customerId === first.customerId).length;
  return judgeAll(deps, policy, candidates, [...done, await judge(deps, policy, first, rows)]);
}

/** For whoever compares it with Rails: people an operator added or took off here. */
const changedHere = ({ addedHere, takenOffHere }: CanaryFacts) =>
  addedHere + takenOffHere === 0
    ? ""
    : ` people=changed-here added=${addedHere} taken-off=${takenOffHere}`;

function printRanked(
  deps: RunnerDeps,
  ranked: Ranked | null,
  unreadable: readonly Unreadable[],
  unlisted: number,
) {
  if (unreadable.length > 0) deps.print(`unreadable ${unreadable.length}`);
  for (const { customerId, reason } of unreadable)
    deps.print(`  customer=${customerId} reason=${reason}`);
  if (unlisted > 0) deps.print(`candidates unreadable ${unlisted}`);
  if (!ranked) return;
  if (ranked.twoAllowed)
    deps.print("no team on the list has only its owner: a team of two may go first");
  deps.print(`eligible ${ranked.eligible.length}`);
  for (const [index, facts] of ranked.eligible.entries())
    deps.print(
      `  ${index + 1}. customer=${facts.customerId} subscription=${facts.subscriptionId}${changedHere(facts)}`,
    );
  deps.print(`ineligible ${ranked.ineligible.length}`);
  for (const { customerId, reasons } of ranked.ineligible)
    deps.print(`  customer=${customerId} reasons=${reasons.join(",")}`);
  if (ranked.ineligible.some(({ reasons }) => reasons.includes(WITHOUT_ACCOUNT)))
    deps.print(
      `${WITHOUT_ACCOUNT}: the old site lists somebody on that team who has no account here, most likely deleted here since. The team is held until their deletion is done in the old site's database, too. See docs/runbooks/team-handover.md`,
    );
  if (ranked.alreadyRun.length > 0) deps.print(`already run ${ranked.alreadyRun.length}`);
}

function refuse(deps: RunnerDeps, reasons: readonly string[]) {
  deps.alert("handover-runner-refused", { reasons: reasons.join(",") });
  deps.print(`refused ${reasons.join(",")}`);
  return EXIT.refused;
}

// ---------------------------------------------------------------------------
// One customer

/** One customer under its lock, held from the first read of its record to the receipt. */
async function move(deps: RunnerDeps, args: RunnerArgs, ask: CanaryAsk, picked: Picked) {
  return withLock(deps, picked.candidate.customerId, () => moveLocked(deps, args, ask, picked));
}

/** Run `then` under the customer's lock; a held lock refuses, and is never taken over. */
async function withLock(deps: RunnerDeps, customerId: string, then: () => Promise<number>) {
  const lock = await deps.lock(customerId);
  if (lock === null) {
    deps.print(`locked customer=${customerId}`);
    return refuse(deps, ["customer-locked"]);
  }
  try {
    return await then();
  } finally {
    await lock.release();
  }
}

/** The customer a run moves: its eligibility facts and candidate row, under one policy. */
type Picked = {
  readonly policy: OwnershipPolicy;
  /** The machine's refusals and the preview's holds when the customer was judged. */
  readonly guards: readonly string[];
  readonly holds: readonly string[];
  readonly candidate: Candidate;
  readonly receipts: readonly HandoverReceipt[];
  /** A resumed --next that carried on without re-judging the renewal (r3 B1). */
  readonly renewalJudgedAtStart?: boolean;
};

type ReceiptIds = {
  readonly role: CanaryRole;
  readonly customerId: string;
  readonly subscriptionId: string;
  readonly batchId: string;
  readonly writtenAt: number;
};

/**
 * Write a run's receipt. One that won't build still leaves a fallback receipt
 * and a desk case, alerted (item 5): never nothing after real effects.
 */
async function writeReceipt(
  deps: RunnerDeps,
  args: RunnerArgs,
  ids: ReceiptIds,
  outcome: RunOutcome["kind"] | "renewal-confirmed",
  build: () => HandoverReceipt,
): Promise<RecordedCase | null> {
  const receipt = built(build);
  const recorded =
    receipt === null
      ? null
      : await recordReceipt(args.out, receipt).then(
          (deskCase) => ({ deskCase }),
          () => null,
        );
  if (recorded !== null) return recorded.deskCase;
  return writeFallback(deps, args, ids, outcome);
}

/** The receipt wouldn't build or record (chunk 3 r2 item 1): the fallback, under its own name. */
function writeFallback(
  deps: RunnerDeps,
  args: RunnerArgs,
  ids: ReceiptIds,
  outcome: RunOutcome["kind"] | "renewal-confirmed",
): Promise<RecordedCase | null> {
  deps.alert("handover-receipt-failed", { customerId: ids.customerId, batchId: ids.batchId });
  return recordReceipt(args.out, buildReceiptFailedReceipt({ ...ids, outcome })).catch(() => {
    deps.alert("handover-receipt-fallback-failed", {
      customerId: ids.customerId,
      batchId: ids.batchId,
    });
    deps.print(`receipt fallback failed customer=${ids.customerId} batch=${ids.batchId}`);
    return null;
  });
}

/** A desk case this write opened, or one already on file: reported either way (r3 G2). */
function printCase(deps: RunnerDeps, recorded: RecordedCase | null) {
  if (recorded === null) return;
  const { deskCase, written } = recorded;
  if (written) {
    deps.print(`desk case customer=${deskCase.customerId} reasons=${deskCase.reasons.join(",")}`);
    return;
  }
  deps.alert("handover-desk-case-on-file", {
    customerId: deskCase.customerId,
    batchId: deskCase.batchId,
  });
  deps.print(
    `desk case on file customer=${deskCase.customerId} batch=${deskCase.batchId} reasons=${deskCase.reasons.join(",")}`,
  );
}

/** The adoptedAt an adoption's history entry saved, for its receipt (r3 B2). */
function savedAdoptedAt(record: RunRecord | null, batchId: string, kind: RunOutcome["kind"]) {
  if (kind !== "adopted" && kind !== "readback-mismatch") return null;
  const entry = record?.history.findLast(
    (finished) => finished.batchId === batchId && finished.outcome === kind,
  );
  return entry?.adoptedAt ?? null;
}

/** Whether this batch's entry says the renewal was judged at its start only (final r1). */
function savedJudgedAtStart(record: RunRecord | null, batchId: string): boolean {
  return (
    record?.history.findLast((finished) => finished.batchId === batchId)?.renewalJudgedAtStart ===
    true
  );
}

/** When the adoption a receipt stands for committed, from the record's own entry (r3 B2). */
function adoptionAt(record: RunRecord | null, adopted: RunReceipt): number | null {
  const entry = record?.history.findLast(
    (finished) =>
      finished.batchId === adopted.batchId &&
      finished.generation === adopted.generation &&
      finished.outcome === "adopted" &&
      finished.role === adopted.role,
  );
  return entry?.adoptedAt ?? null;
}

function built(build: () => HandoverReceipt): HandoverReceipt | null {
  try {
    return build();
  } catch {
    return null;
  }
}

/**
 * Has any run, receipt or desk clear in this root used `batchId` (chunk 3 r2
 * item 1)? A batch id names one run, once: reused, its receipts would collide.
 * Every receipt counts here, proven or not: refusing is the safe side.
 */
function batchUsed(
  batchId: string,
  records: readonly RunRecord[],
  receipts: readonly HandoverReceipt[],
) {
  return (
    records.some(
      (run) => run.batchId === batchId || run.history.some((entry) => entry.batchId === batchId),
    ) ||
    receipts.some((receipt) =>
      receipt.kind === "desk-cleared"
        ? receipt.clearedBatchId === batchId
        : receipt.batchId === batchId ||
          (receipt.kind === "renewal-confirmed" && receipt.adoptingBatchId === batchId),
    )
  );
}

/**
 * The loop stopped before moving or saving anything (chunk 3 r2 item 15): a
 * refusal, with no run receipt. The loop has alerted it already.
 */
function refusedByLoop(deps: RunnerDeps, outcome: RunOutcome) {
  const reasons = outcomeReasons(outcome);
  deps.print(`refused ${reasons.join(",")}`);
  return EXIT.refused;
}

function refuseUsed(deps: RunnerDeps, batchId: string) {
  deps.print(`batch used batch=${batchId}`);
  return refuse(deps, ["batch-already-used"]);
}

/** This batch's own runs that aren't settled: unfinished, or finished with no receipt. */
function ownRuns(
  batchId: string,
  records: readonly RunRecord[],
  receipts: readonly HandoverReceipt[],
) {
  return records.filter(
    (run) => run.batchId === batchId && (run.step !== "done" || !receipted(run, receipts)),
  );
}

/** Before anything moves: the receipt's ids must be ones it can hold (item 5). */
function badReceiptInputs(deps: RunnerDeps, args: RunnerArgs, candidate: Candidate) {
  const problems = receiptInputProblems({
    customerId: candidate.customerId,
    subscriptionId: candidate.stripeSubscriptionId,
    batchId: args.batchId,
    railsSourceId: candidate.railsSourceId,
  });
  return problems.length > 0 ? refuse(deps, problems) : null;
}

/** A finished batch is never run, or receipted, again (item 8). */
function batchAlreadyRun(deps: RunnerDeps, args: RunnerArgs, before: RunRecord | null) {
  if (before === null || before.batchId !== args.batchId || before.step !== "done") return null;
  deps.print(
    `batch done customer=${before.customerId} batch=${before.batchId} outcome=${before.outcome?.kind ?? "none"}`,
  );
  return refuse(deps, ["batch-already-run"]);
}

/** What the loop saw on its way, for the receipt. */
type Seen = {
  /** The facts this run's last gather read: L1's preview checks the team's shape on them. */
  gathered: TeamFacts | null;
  organizationId: string | null;
  counts: { grantsWritten: number; grantsClosed: number; membershipsCleared: number } | null;
  readBack: { ok: boolean; mismatches: readonly string[] } | null;
};
const nothingSeen = (): Seen => ({
  gathered: null,
  organizationId: null,
  counts: null,
  readBack: null,
});

type TeamFacts = Extract<Gathered<AdoptionInput>, { ok: true }>["transition"];

/**
 * One map row and one Rails team for the customer, read now (chunk 3 r2 item
 * 10): map rows counted from the customer's own Stripe subscriptions, so an
 * unreadable row elsewhere can't hide one.
 */
async function oneTeam(deps: RunnerDeps, facts: TeamFacts | null): Promise<readonly string[]> {
  if (facts === null) return ["facts-unreadable"];
  const rows = await deps
    .mapRowsFor(facts.subscriptions.map((entry) => entry.subscriptionId))
    .catch(() => null);
  const railsTeams = facts.subscriptions.filter((entry) => entry.railsEnabled).length;
  return [
    ...(rows === null ? ["map-rows-unreadable"] : rows === 1 ? [] : ["not-one-map-row"]),
    ...(railsTeams === 1 ? [] : ["not-one-rails-team"]),
  ];
}

/**
 * What a planned handback needs before it asks anything at Stripe: time before the notices,
 * and the operator's word on everybody who came or went here since the move. The old site
 * knows of none of them, so the handback undoes it. Without their exact numbers it stays.
 */
async function beforeHandback(
  deps: RunnerDeps,
  policy: OwnershipPolicy,
  candidate: Candidate,
  named: NamedPeople,
  leads: number,
): Promise<BeforeHandback> {
  const people = await deps.peopleSinceMove(candidate.stripeSubscriptionId).catch(() => null);
  const asNamed =
    people !== null && people.added === named.added && people.takenOff === named.takenOff;
  if (people !== null && !asNamed)
    deps.print(
      `people changed here since the move customer=${candidate.customerId} added=${people.added} taken-off=${people.takenOff}: a handback undoes both. See docs/runbooks/team-handover.md`,
    );
  const late = meetsNotices(deps, policy, leads) ? [NOTICES] : [];
  if (people === null) return { ok: false, holds: [...late, "people-since-move-unreadable"] };
  if (!asNamed) return { ok: false, holds: [...late, "people-changed-since-move"] };
  return late.length > 0 ? { ok: false, holds: late } : { ok: true, people };
}
const NOBODY: NamedPeople = { added: 0, takenOff: 0 };

/** The loop's ports for one customer, over the runner's dependencies. */
function portsFor(
  deps: RunnerDeps,
  policy: OwnershipPolicy,
  candidate: Candidate,
  runStore: Pick<RunnerPorts<AdoptionInput>, "load" | "save">,
  seen: Seen,
  named: NamedPeople = NOBODY,
): RunnerPorts<AdoptionInput> {
  return {
    now: deps.now,
    sleepUntil: deps.sleepUntil,
    gather: async () => {
      const gathered = await gatherCustomer(deps.facts, candidate);
      seen.gathered = gathered.ok ? gathered.transition : null;
      return gathered.ok
        ? { ok: true, transition: gathered.transition, adoption: gathered.adoption }
        : { ok: false, missing: gathered.missing };
    },
    readLive: () => deps.facts.stripe.readLive(candidate.customerId),
    writeMarker: deps.writeMarker,
    // Handover only: the request and every L1 before a send. One team per
    // customer, re-checked each time (chunk 3 r2 item 10).
    preview: async (adoption): Promise<PreviewResult> => {
      const [previewed, shape] = await Promise.all([
        previewFor(deps, adoption),
        oneTeam(deps, seen.gathered),
      ]);
      const { result } = previewed;
      if (result?.status === "would-adopt") seen.organizationId = result.organizationId;
      // This also runs before each send, hours after the start if it had to wait.
      const holds = [
        ...previewed.holds,
        ...shape,
        ...(meetsNotices(deps, policy, LEADS.sendMove) ? [NOTICES] : []),
      ];
      return holds.length === 0 ? { status: "would-adopt" } : { status: "held", holds };
    },
    adopt: async (adoption, readOwnership) => {
      const result = await deps.store.adoptHandedOver({ ...storeInput(adoption), readOwnership });
      // What adoption wrote (item 18); a resume that finds it already adopted knows none.
      if (result.status === "adopted") seen.counts = { ...result.counts };
      // The store's own stamp, in the loop's seconds (r4 B1).
      return result.status === "adopted" || result.status === "already-adopted"
        ? {
            status: result.status,
            subscriptionId: result.subscriptionId,
            adoptedAt: Math.floor(result.adoptedAt / 1000),
          }
        : result;
    },
    readBack: async () => {
      const mismatches = await deps.readBack(candidate.stripeSubscriptionId);
      seen.readBack = { ok: mismatches.length === 0, mismatches };
      return mismatches;
    },
    release: async (readOwnership): Promise<ReleaseOutcome> => {
      // The store needs Stripe's period end read now, never the stored one.
      const gathered = await gatherCustomer(deps.facts, candidate);
      if (!gathered.ok) return { status: "held", holds: [gathered.missing] };
      const team = gathered.transition.subscriptions.find(
        (entry) => entry.subscriptionId === candidate.stripeSubscriptionId,
      );
      const result = await deps.store.releaseHandedOver({
        stripeSubscriptionId: candidate.stripeSubscriptionId,
        currentPeriodEnd: team?.paidThroughAt ?? null,
        readOwnership,
      });
      return result.status === "held"
        ? { status: "held", holds: [...result.holds] }
        : { status: result.status };
    },
    beforeHandback: () => beforeHandback(deps, policy, candidate, named, LEADS.askHandback),
    peopleSinceMove: () => deps.peopleSinceMove(candidate.stripeSubscriptionId),
    // The loop reads the set before the release and saves it on the record (r4 B2).
    restorationSet: () => deps.restorationSet(candidate.stripeSubscriptionId),
    readBackRelease: (expected) => deps.readBackRelease(candidate.stripeSubscriptionId, expected),
    load: runStore.load,
    save: runStore.save,
    alert: deps.alert,
  };
}

async function moveLocked(deps: RunnerDeps, args: RunnerArgs, ask: CanaryAsk, picked: Picked) {
  const { policy, candidate, receipts } = picked;
  const bad = badReceiptInputs(deps, args, candidate);
  if (bad !== null) return bad;
  const runStore = deps.runStore(candidate.customerId);
  const before = await runStore.load();
  const done = batchAlreadyRun(deps, args, before);
  if (done !== null) return done;
  const startedAt = deps.now();
  const seen = nothingSeen();
  const outcome: RunOutcome = await runHandover(portsFor(deps, policy, candidate, runStore, seen), {
    customerId: candidate.customerId,
    subscriptionId: candidate.stripeSubscriptionId,
    batchId: args.batchId,
    role: roleOf(ask),
    accessReadSide: args.accessReadSide,
    policy,
    // Canary 0's second handover reruns a customer: a desk stop needs the desk's clear.
    deskCleared: before !== null && deskClearedFor(receipts, before),
    renewalJudgedAtStart: picked.renewalJudgedAtStart === true,
    teamsSha256: args.teamsSha256,
  });
  if (movedNothing(outcome)) return refusedByLoop(deps, outcome);
  const after = await runStore.load();
  const finishedAt = deps.now();
  const ids: ReceiptIds = {
    role: roleOf(ask),
    customerId: candidate.customerId,
    subscriptionId: candidate.stripeSubscriptionId,
    batchId: args.batchId,
    writtenAt: finishedAt,
  };
  const deskCase = await writeReceipt(deps, args, ids, outcome.kind, () =>
    buildRunReceipt({
      ...ids,
      accessReadSide: args.accessReadSide,
      // The list this batch was picked from: a resume reads none (its command may name another).
      teamsSha256: after?.teamsSha256 ?? null,
      organizationId: seen.organizationId,
      railsSourceId: candidate.railsSourceId,
      before: before && { state: before.ownership.state, generation: before.ownership.generation },
      // No record: null, never a state nobody read (item 9).
      after: after && { state: after.ownership.state, generation: after.ownership.generation },
      generation: after?.ownership.generation ?? 0,
      guards: [...picked.guards],
      holds: [...picked.holds],
      adoption: seen.counts,
      readBack: seen.readBack && {
        ok: seen.readBack.ok,
        mismatches: [...seen.readBack.mismatches],
      },
      startedAt,
      flipAt: after?.flipAt ?? null,
      // The record's adoption entry is the source (r3 B2), never the clock here.
      adoptedAt: savedAdoptedAt(after, args.batchId, outcome.kind),
      finishedAt,
      outcome,
      // From the batch's entry, as a rebuild reads it (final r1).
      renewalJudgedAtStart: savedJudgedAtStart(after, args.batchId),
    }),
  );
  deps.print(
    `moved customer=${candidate.customerId} subscription=${candidate.stripeSubscriptionId} outcome=${outcome.kind}`,
  );
  printCase(deps, deskCase);
  return outcome.kind === "adopted" ? EXIT.moved : EXIT.notMoved;
}

// ---------------------------------------------------------------------------
// Desk commands

type HandbackAsk = Extract<DeskAsk, { kind: "handback" }>;

/**
 * The planned handback of a team this runner adopted. It takes the adopting
 * run's role, so canary 0's proof is on canary 0's record.
 */
async function plannedHandback(
  deps: RunnerDeps,
  args: RunnerArgs,
  ask: HandbackAsk,
  policy: OwnershipPolicy,
) {
  const { receipts, records, all } = await provenReceipts(deps, args);
  const adopted = receipts.findLast(
    (receipt): receipt is RunReceipt =>
      receipt.kind === "run" &&
      receipt.customerId === ask.customerId &&
      receipt.outcome.kind === "adopted",
  );
  if (!adopted) return refuse(deps, ["not-adopted-by-runner"]);
  const own = ownRuns(args.batchId, records, receipts);
  // A crashed handback resumes, or gets its fallback, like a run (chunk 3 r2 item 6).
  if (own.length > 0) {
    const [run, ...others] = own;
    if (!run || others.length > 0 || run.customerId !== ask.customerId)
      return refuse(deps, ["batch-on-many-customers"]);
    if (run.purpose !== "planned-handback") return refuse(deps, ["batch-purpose-mismatch"]);
    if (run.role !== adopted.role) return refuse(deps, ["batch-role-mismatch"]);
    if (run.step === "done") return receiptFallback(deps, args, run, receipts);
  } else if (batchUsed(args.batchId, records, all)) return refuseUsed(deps, args.batchId);
  const { candidates } = await deps.candidates([adopted.subscriptionId]);
  const candidate = candidates.find(
    (entry) =>
      entry.customerId === ask.customerId && entry.stripeSubscriptionId === adopted.subscriptionId,
  );
  if (!candidate) return refuse(deps, ["customer-not-candidate"]);
  await alertManyRows(deps, candidate);
  return withLock(deps, ask.customerId, () =>
    plannedLocked(deps, args, {
      policy,
      candidate,
      receipts,
      role: adopted.role,
      named: ask.people ?? NOBODY,
    }),
  );
}

/**
 * A handback is the safe direction, so a customer with more than one map row
 * still goes back, but the desk hears of it (chunk 3 r2 item 10).
 */
async function alertManyRows(deps: RunnerDeps, candidate: Candidate) {
  const rows = await deps.facts.stripe
    .subscriptions(candidate.customerId)
    .then((raw) =>
      deps.mapRowsFor(raw.flatMap((entry) => subscriptionIdOf.safeParse(entry).data?.id ?? [])),
    )
    .catch(() => null);
  if (rows === 1) return;
  deps.alert("handover-handback-not-one-map-row", {
    customerId: candidate.customerId,
    rows: rows ?? "unreadable",
  });
  deps.print(`handback map rows customer=${candidate.customerId} rows=${rows ?? "unreadable"}`);
}

/** Released, and nobody came or went after the marker was out. */
const cleanlyReleased = (outcome: RunOutcome) =>
  outcome.kind === "released" && outcome.people.check === "as-asked";

async function plannedLocked(
  deps: RunnerDeps,
  args: RunnerArgs,
  input: {
    readonly policy: OwnershipPolicy;
    readonly candidate: Candidate;
    readonly receipts: readonly HandoverReceipt[];
    readonly role: CanaryRole;
    readonly named: NamedPeople;
  },
) {
  const { candidate, role, named, policy } = input;
  const bad = badReceiptInputs(deps, args, candidate);
  if (bad !== null) return bad;
  const runStore = deps.runStore(candidate.customerId);
  const before = await runStore.load();
  const done = batchAlreadyRun(deps, args, before);
  if (done !== null) return done;
  // A new one, or one cut off before it asked Stripe for anything, can still wait.
  if (before === null || before.batchId !== args.batchId || !handbackAsked(before)) {
    const early = await beforeHandback(deps, policy, candidate, named, LEADS.startHandback);
    if (!early.ok) return refuse(deps, early.holds);
  }
  const startedAt = deps.now();
  const outcome = await runPlannedHandback(
    portsFor(deps, policy, candidate, runStore, nothingSeen(), named),
    {
      customerId: candidate.customerId,
      subscriptionId: candidate.stripeSubscriptionId,
      batchId: args.batchId,
      role,
      accessReadSide: args.accessReadSide,
      policy,
      deskCleared: before !== null && deskClearedFor(input.receipts, before),
    },
  );
  if (movedNothing(outcome)) return refusedByLoop(deps, outcome);
  const after = await runStore.load();
  const finishedAt = deps.now();
  const ids: ReceiptIds = {
    role,
    customerId: candidate.customerId,
    subscriptionId: candidate.stripeSubscriptionId,
    batchId: args.batchId,
    writtenAt: finishedAt,
  };
  // Anything short of a proven release is on a run receipt, which opens its desk
  // case, written first (chunk 3 r2 item 7): a crash before the planned receipt
  // still leaves the desk its case. So is one whose people changed on the way.
  const deskCase = cleanlyReleased(outcome)
    ? null
    : await writeReceipt(deps, args, ids, outcome.kind, () =>
        buildRunReceipt({
          ...ids,
          accessReadSide: args.accessReadSide,
          teamsSha256: null,
          organizationId: null,
          railsSourceId: candidate.railsSourceId,
          before: before && {
            state: before.ownership.state,
            generation: before.ownership.generation,
          },
          after: after && {
            state: after.ownership.state,
            generation: after.ownership.generation,
          },
          generation: after?.ownership.generation ?? 0,
          guards: [],
          holds: [],
          adoption: null,
          readBack: null,
          startedAt,
          flipAt:
            outcome.kind === "released" || outcome.kind === "release-mismatch"
              ? outcome.flipAt
              : null,
          adoptedAt: null,
          finishedAt,
          outcome,
        }),
      );
  if (outcome.kind === "released" || outcome.kind === "release-mismatch")
    await writeReceipt(deps, args, ids, outcome.kind, () =>
      buildHandedBackPlannedReceipt({ ...ids, outcome }),
    );
  deps.print(
    `handed back customer=${candidate.customerId} subscription=${candidate.stripeSubscriptionId} outcome=${outcome.kind}`,
  );
  printCase(deps, deskCase);
  return outcome.kind === "released" ? EXIT.moved : EXIT.notMoved;
}

/**
 * Clear one customer's desk stop (Piston, 3n4u2x2uh7j5m), or a stop that moved
 * nothing (PR 189 M3): only when its last run ended in one, under its lock, with a value-free receipt naming the stopped
 * batch, who cleared it and when. The next run of that customer may then start.
 */
function deskClear(
  deps: RunnerDeps,
  args: RunnerArgs,
  ask: Extract<DeskAsk, { kind: "desk-clear" }>,
) {
  return withLock(deps, ask.customerId, async () => {
    const saved = await deps.runStore(ask.customerId).load();
    const done = saved === null ? null : finishedAs(saved);
    if (saved === null || done === null || saved.outcome === null)
      return refuse(deps, ["nothing-to-clear"]);
    // Only proven receipts say it's cleared, for this generation and outcome (item 5).
    const { receipts, records } = await provenReceipts(deps, args);
    // A batch whose receipt failed: the desk settles it here (item 14).
    const failed = fallbackOnly(saved, receipts);
    // A nothing-moved stop (a hold before the marker, say) keeps its customer off the
    // list until cleared (PR 189 M3), so the desk clears it like any stop (r1 Opus residual 2).
    // A failed receipt's clear settles it alone (r1 Sol B2), so only a run receipt on file asks this.
    const { kind } = saved.outcome;
    const stop =
      isDeskStop(saved.outcome) || (!failed && NOTHING_MOVED_KINDS.some((known) => known === kind));
    // One kind of clear never stands for the other (r3 G1): the receipt first, then the stop.
    if (failed && !clearedByDesk(receipts, done, "receipt-failed")) {
      // A team that moved is never forgotten (r3 G3): its own receipt is rebuilt, or the batch waits.
      if (movedSomething(saved.outcome))
        return rebuildReceipts(deps, args, saved, receipts, records);
      return writeDeskClear(deps, args, ask, saved, done, "receipt-failed");
    }
    if (stop && !clearedByDesk(receipts, done, "desk-stop"))
      return writeDeskClear(deps, args, ask, saved, done, "desk-stop");
    if (!failed && !stop) return refuse(deps, ["nothing-to-clear"]);
    deps.print(`already cleared customer=${ask.customerId} batch=${saved.batchId}`);
    return EXIT.moved;
  });
}

async function writeDeskClear(
  deps: RunnerDeps,
  args: RunnerArgs,
  ask: Extract<DeskAsk, { kind: "desk-clear" }>,
  saved: RunRecord,
  done: NonNullable<ReturnType<typeof finishedAs>>,
  cleared: "desk-stop" | "receipt-failed",
) {
  const recorded = await recordReceipt(
    args.out,
    buildDeskClearedReceipt({
      customerId: ask.customerId,
      clearedBatchId: saved.batchId,
      clearedGeneration: done.generation,
      clearedOutcome: done.outcome,
      cleared,
      clearedBy: ask.clearedBy,
      writtenAt: deps.now(),
    }),
  ).then(
    () => true,
    (error: unknown) => {
      if (error instanceof ReceiptExistsError) return false;
      throw error;
    },
  );
  // One that no record proves holds its file name: the desk's to remove.
  if (!recorded) return refuse(deps, ["desk-cleared-receipt-on-file"]);
  deps.print(
    `desk-cleared customer=${ask.customerId} batch=${saved.batchId} outcome=${done.outcome} cleared=${cleared}`,
  );
  return EXIT.moved;
}

/** Only outcomes that moved nothing settle on a plain receipt-failed clear (r3 G3). */
function movedSomething(outcome: RunOutcome) {
  return !movedNothing(outcome) && !NOTHING_MOVED_KINDS.some((kind) => kind === outcome.kind);
}

/**
 * Rebuild a moved batch's own receipts from its run record and a fresh live
 * read-back (r3 G3), each proven by the same history entry before it is
 * written. Only those receipts settle the batch; when the read-back can't be
 * made, or doesn't hold, nothing is written and the batch stays blocked.
 */
async function rebuildReceipts(
  deps: RunnerDeps,
  args: RunnerArgs,
  run: RunRecord,
  receipts: readonly HandoverReceipt[],
  records: readonly RunRecord[],
) {
  const entry = run.history.findLast((finished) => finished.batchId === run.batchId);
  const { outcome } = run;
  if (!entry || outcome === null) return refuse(deps, ["nothing-to-clear"]);
  const fresh = await freshReadBack(deps, run, entry, outcome).catch(
    (): FreshReadBack => ({ blocked: ["rebuild-readback-unreadable"] }),
  );
  if ("blocked" in fresh) {
    deps.print(`receipt not rebuilt customer=${run.customerId} reasons=${fresh.blocked.join(",")}`);
    return refuse(deps, ["receipt-rebuild-blocked", ...fresh.blocked]);
  }
  const now = deps.now();
  const ids: ReceiptIds = {
    role: run.role,
    customerId: run.customerId,
    subscriptionId: run.subscriptionId,
    batchId: run.batchId,
    writtenAt: now,
  };
  const has = (kind: HandoverReceipt["kind"]) =>
    receipts.some(
      (receipt) =>
        receipt.kind === kind &&
        receipt.customerId === run.customerId &&
        "batchId" in receipt &&
        receipt.batchId === run.batchId,
    );
  const planned = run.purpose === "planned-handback";
  const wanted = [
    ...(!has("run") && !(planned && cleanlyReleased(outcome)) ? ["run" as const] : []),
    ...(planned &&
    !has("handed-back-planned") &&
    (outcome.kind === "released" || outcome.kind === "release-mismatch")
      ? ["handed-back-planned" as const]
      : []),
  ];
  const rebuilt = wanted.flatMap((kind) => {
    const receipt = built(() =>
      kind === "handed-back-planned" &&
      (outcome.kind === "released" || outcome.kind === "release-mismatch")
        ? buildHandedBackPlannedReceipt({ ...ids, outcome })
        : buildRunReceipt({
            ...ids,
            accessReadSide: run.accessReadSide,
            teamsSha256: run.teamsSha256 ?? null,
            organizationId: null,
            railsSourceId: null,
            before: null,
            after: { state: run.ownership.state, generation: run.ownership.generation },
            generation: entry.generation,
            guards: [],
            holds: [],
            adoption: null,
            readBack: fresh.readBack && {
              ok: fresh.readBack.ok,
              mismatches: [...fresh.readBack.mismatches],
            },
            startedAt: now,
            flipAt: run.flipAt,
            adoptedAt: fresh.adoptedAt,
            finishedAt: now,
            outcome,
            renewalJudgedAtStart: entry.renewalJudgedAtStart === true,
          }),
    );
    return receipt === null ? [] : [receipt];
  });
  // Proven by the same history entry, and settling the batch, before anything is written.
  const { unproven } = provenance(rebuilt, records);
  if (
    rebuilt.length !== wanted.length ||
    unproven.length > 0 ||
    !receiptedOnly(run, [...receipts, ...rebuilt])
  )
    return refuse(deps, ["receipt-rebuild-blocked", "rebuild-unproven"]);
  const written = await writeAll(args.out, rebuilt);
  if (written.some((result) => result === "on-file"))
    return refuse(deps, ["receipt-rebuild-blocked", "rebuild-receipt-on-file"]);
  for (const result of written) if (result !== "on-file") printCase(deps, result);
  deps.print(
    `receipt rebuilt customer=${run.customerId} batch=${run.batchId} outcome=${outcome.kind}`,
  );
  return EXIT.moved;
}

/** Write receipts in order (a run receipt, with its desk case, before a planned one). */
async function writeAll(
  out: string,
  rebuilt: readonly HandoverReceipt[],
): Promise<readonly (RecordedCase | null | "on-file")[]> {
  const [first, ...rest] = rebuilt;
  if (!first) return [];
  const result = await recordReceipt(out, first).catch((error: unknown) => {
    if (error instanceof ReceiptExistsError) return "on-file" as const;
    throw error;
  });
  if (result === "on-file") return [result];
  return [result, ...(await writeAll(out, rest))];
}

type FreshReadBack =
  | { readonly blocked: readonly string[] }
  | {
      readonly readBack: { readonly ok: boolean; readonly mismatches: readonly string[] } | null;
      readonly adoptedAt: number | null;
    };

/**
 * Read the batch's effect back now. An adoption reads the team back (it must
 * pass for `adopted`) and takes adoptedAt from its entry; a handback reads the
 * live marker back at Rails, and a release reads its row, grants and member
 * flags back against the set it saved before releasing (r4 B2). Anything else
 * reads the live marker, so the rebuilt receipt is never written blind.
 */
async function freshReadBack(
  deps: RunnerDeps,
  run: RunRecord,
  entry: RunHistoryEntry,
  outcome: RunOutcome,
): Promise<FreshReadBack> {
  if (outcome.kind === "adopted" || outcome.kind === "readback-mismatch") {
    if (entry.adoptedAt === undefined) return { blocked: ["adoption-time-missing"] };
    const mismatches = await deps.readBack(run.subscriptionId);
    if (outcome.kind === "adopted" && mismatches.length > 0)
      return { blocked: ["rebuild-readback-mismatch"] };
    return {
      readBack: { ok: mismatches.length === 0, mismatches },
      adoptedAt: entry.adoptedAt,
    };
  }
  const live = await deps.facts.stripe.readLive(run.customerId);
  if (live.landedAt === null) return { blocked: ["rebuild-readback-unreadable"] };
  const back =
    outcome.kind === "handed-back" ||
    outcome.kind === "released" ||
    outcome.kind === "release-mismatch";
  // The handback's marker is live at its generation, Rails last: its flip may still be ahead.
  if (
    back &&
    (live.marker.source !== "explicit" ||
      live.marker.generation !== entry.generation ||
      finalOwner(live.marker.timeline) !== "rails")
  )
    return { blocked: ["rebuild-marker-not-rails"] };
  if (outcome.kind === "released" || outcome.kind === "release-mismatch") {
    // Against the set this batch saved before its release, as the live read-back was (r4 B2).
    if (run.restore === undefined) return { blocked: ["rebuild-restore-set-missing"] };
    const facts = await deps.readBackRelease(run.subscriptionId, run.restore);
    if (!facts.rowReleased) return { blocked: ["rebuild-row-not-released"] };
    if (outcome.kind === "released" && !(facts.importedGrantsReopened && facts.memberFlagsRestored))
      return { blocked: ["rebuild-readback-mismatch"] };
  }
  return { readBack: null, adoptedAt: null };
}

// ---------------------------------------------------------------------------
// Renewal confirmation (chunk 4c)

const subscriptionIdOf = z.object({ id: z.string() }).passthrough();

/**
 * Confirm the first renewal of a team this runner adopted. Read-only: it
 * writes only its `renewal-confirmed` receipt, bound to the adopting batch, and
 * only on a pass. Short of one it prints the reasons and moves nothing: waiting
 * for a renewal is normal, so it raises no alert.
 */
async function confirmRenewal(
  deps: RunnerDeps,
  args: RunnerArgs,
  ask: Extract<DeskAsk, { kind: "confirm-renewal" }>,
) {
  const { receipts, records, all } = await provenReceipts(deps, args);
  const adopted = receipts.findLast(
    (receipt): receipt is RunReceipt =>
      receipt.kind === "run" &&
      receipt.customerId === ask.customerId &&
      receipt.outcome.kind === "adopted",
  );
  if (!adopted) return refuse(deps, ["not-adopted-by-runner"]);
  return withLock(deps, ask.customerId, () =>
    confirmLocked(deps, args, adopted, {
      confirmed: receipts.some(
        (receipt) =>
          receipt.kind === "renewal-confirmed" &&
          receipt.customerId === ask.customerId &&
          receipt.adoptingBatchId === adopted.batchId,
      ),
      used: batchUsed(args.batchId, records, all),
    }),
  );
}

/**
 * Nothing has moved the customer since adoption: the adopting batch, still CB-owned. A
 * handback that stopped before it asked Stripe for anything moved nothing.
 */
function stillAdopted(record: RunRecord | null, adopted: RunReceipt): record is RunRecord {
  const moved = record?.history.findLast(
    ({ outcome }) =>
      outcome !== "renewal-confirmed" && !NOTHING_MOVED_KINDS.some((kind) => kind === outcome),
  );
  return (
    record !== null &&
    record.step === "done" &&
    moved?.batchId === adopted.batchId &&
    record.ownership.state === "cb_owned" &&
    record.ownership.generation === adopted.generation
  );
}

async function confirmLocked(
  deps: RunnerDeps,
  args: RunnerArgs,
  adopted: RunReceipt,
  seen: { readonly confirmed: boolean; readonly used: boolean },
) {
  const { customerId } = adopted;
  const store = deps.runStore(customerId);
  const record = await store.load();
  if (!stillAdopted(record, adopted)) return refuse(deps, ["not-cb-owned-since-adoption"]);
  const adoptedAt = adoptionAt(record, adopted);
  if (adoptedAt === null) return refuse(deps, ["adoption-time-missing"]);
  // This batch's own confirmation, saved before its receipt (r3 B4).
  const own = record.history.findLast((entry) => entry.batchId === args.batchId);
  if (seen.confirmed || own !== undefined) {
    // Nothing on file is trusted without the live marker (r3 B3).
    const live = await cbOwnsNow(deps, adopted);
    if (live.length > 0) {
      deps.print(`not cb owned customer=${customerId} reasons=${live.join(",")}`);
      return refuse(deps, ["not-cb-owned-since-adoption"]);
    }
  }
  // Only after the ownership check, so a confirm after a handback refuses (4c r1 B4).
  if (seen.confirmed) {
    deps.print(`renewal already confirmed customer=${customerId} batch=${adopted.batchId}`);
    return EXIT.moved;
  }
  if (own !== undefined) {
    const judgedThen = confirmedEntry(own, adopted);
    if (judgedThen === null) return refuseUsed(deps, args.batchId);
    deps.print(`resume confirm customer=${customerId} batch=${args.batchId}`);
    return writeConfirmed(deps, args, adopted, judgedThen);
  }
  if (seen.used) return refuseUsed(deps, args.batchId);
  const judged = await readRenewal(deps, adopted, adoptedAt).catch(
    (): RenewalJudgement => ({ ok: false, reasons: ["renewal-facts-unreadable"] }),
  );
  if (!judged.ok) {
    deps.print(`renewal not confirmed customer=${customerId} reasons=${judged.reasons.join(",")}`);
    return EXIT.notMoved;
  }
  // The record holds the renewal too, so its receipt proves only with it (chunk 3 r2 item 3).
  await store.save({
    ...record,
    history: [
      ...record.history,
      {
        batchId: args.batchId,
        generation: adopted.generation,
        outcome: "renewal-confirmed",
        role: adopted.role,
        purpose: "confirm-renewal",
        invoiceId: judged.invoiceId,
        renewal: {
          invoicePeriodStart: judged.invoicePeriodStart,
          rowPeriodEnd: judged.rowPeriodEnd,
          stripePeriodEnd: judged.stripePeriodEnd,
        },
      },
    ],
  });
  return writeConfirmed(deps, args, adopted, judged);
}

type Confirmed = {
  readonly invoiceId: string;
  readonly invoicePeriodStart: number;
  readonly rowPeriodEnd: number;
  readonly stripePeriodEnd: number;
};

/** A saved confirmation of this adoption, as its entry recorded it; null if it isn't one. */
function confirmedEntry(entry: RunHistoryEntry, adopted: RunReceipt): Confirmed | null {
  if (
    entry.purpose !== "confirm-renewal" ||
    entry.outcome !== "renewal-confirmed" ||
    entry.generation !== adopted.generation ||
    entry.role !== adopted.role ||
    entry.invoiceId === undefined ||
    entry.renewal === undefined
  )
    return null;
  return { invoiceId: entry.invoiceId, ...entry.renewal };
}

/** The confirmation's receipt, or its fallback and desk case when it won't record (r3 B4). */
async function writeConfirmed(
  deps: RunnerDeps,
  args: RunnerArgs,
  adopted: RunReceipt,
  judged: Confirmed,
) {
  const ids: ReceiptIds = {
    role: adopted.role,
    customerId: adopted.customerId,
    subscriptionId: adopted.subscriptionId,
    batchId: args.batchId,
    writtenAt: deps.now(),
  };
  const receipt = built(() =>
    buildRenewalConfirmedReceipt({
      ...ids,
      adoptingBatchId: adopted.batchId,
      generation: adopted.generation,
      invoiceId: judged.invoiceId,
      invoicePeriodStart: judged.invoicePeriodStart,
      rowPeriodEnd: judged.rowPeriodEnd,
      stripeCurrentPeriodEnd: judged.stripePeriodEnd,
    }),
  );
  const recorded =
    receipt !== null &&
    (await recordReceipt(args.out, receipt).then(
      () => true,
      () => false,
    ));
  if (recorded) {
    deps.print(`renewal confirmed customer=${adopted.customerId} invoice=${judged.invoiceId}`);
    return EXIT.moved;
  }
  printCase(deps, await writeFallback(deps, args, ids, "renewal-confirmed"));
  deps.print(`renewal receipt failed customer=${adopted.customerId} batch=${args.batchId}`);
  return EXIT.notMoved;
}

/** The live marker, read now: CourseBuilder owns it at the adopted generation (r3 B3). */
async function cbOwnsNow(deps: RunnerDeps, adopted: RunReceipt): Promise<readonly string[]> {
  const live = await deps.facts.stripe.readLive(adopted.customerId).catch(() => null);
  if (live === null || live.landedAt === null) return ["marker-unreadable"];
  return cbOwnsSince(live.marker, adopted.generation, live.landedAt);
}

/**
 * `--next` doesn't take the renewal receipt's word (chunk 3 r2 item 3): canary
 * 1's adoption must still stand and its renewal judge pass again, live, before
 * anything moves. Value-free reasons; empty on a pass.
 */
async function liveRenewal(
  deps: RunnerDeps,
  receipts: readonly HandoverReceipt[],
): Promise<readonly string[]> {
  const adopted = receipts.findLast(
    (receipt): receipt is RunReceipt =>
      receipt.kind === "run" && receipt.role === "canary-1" && receipt.outcome.kind === "adopted",
  );
  if (!adopted) return ["canary-1-adoption-missing"];
  const held = await withLockOrNull(deps, adopted.customerId, async () => {
    const record = await deps.runStore(adopted.customerId).load();
    if (!stillAdopted(record, adopted)) return ["not-cb-owned-since-adoption"];
    const adoptedAt = adoptionAt(record, adopted);
    if (adoptedAt === null) return ["adoption-time-missing"];
    const judged = await readRenewal(deps, adopted, adoptedAt).catch(
      (): RenewalJudgement => ({ ok: false, reasons: ["renewal-facts-unreadable"] }),
    );
    return judged.ok ? [] : judged.reasons;
  });
  return held ?? ["customer-locked"];
}

/** Run `then` under the customer's lock, or null when the lock is held. */
async function withLockOrNull<T>(deps: RunnerDeps, customerId: string, then: () => Promise<T>) {
  const lock = await deps.lock(customerId);
  if (lock === null) return null;
  try {
    return await then();
  } finally {
    await lock.release();
  }
}

async function readRenewal(
  deps: RunnerDeps,
  adopted: RunReceipt,
  adoptedAt: number,
): Promise<RenewalJudgement> {
  const { customerId, subscriptionId } = adopted;
  const [invoices, rowPeriodEnd, subscriptions, live] = await Promise.all([
    deps.renewal.paidInvoicesSince(subscriptionId, adoptedAt),
    deps.renewal.rowPeriodEnd(subscriptionId),
    deps.facts.stripe.subscriptions(customerId),
    deps.facts.stripe.readLive(customerId),
  ]);
  if (live.landedAt === null) return { ok: false, reasons: ["stripe-time-missing"] };
  const team = subscriptions.find(
    (raw) => subscriptionIdOf.safeParse(raw).data?.id === subscriptionId,
  );
  return judgeRenewal({
    subscriptionId,
    adoptedAt,
    generation: adopted.generation,
    invoices,
    rowPeriodEnd,
    stripePeriodEnd: team === undefined ? null : getStripeSubscriptionCurrentPeriodEnd(team),
    marker: live.marker,
    markerReadAt: live.landedAt,
  });
}

// ---------------------------------------------------------------------------
// The run

/** How a done run's batch finished: its customer, batch, generation and outcome. */
function finishedAs(run: RunRecord) {
  const entry = run.history.findLast((finished) => finished.batchId === run.batchId);
  if (run.step !== "done" || run.outcome === null || !entry) return null;
  return {
    customerId: run.customerId,
    batchId: run.batchId,
    generation: entry.generation,
    outcome: run.outcome.kind,
  };
}

/** The desk cleared this record's last batch's stop, as it finished: a stop clear only (r3 G1). */
function deskClearedFor(receipts: readonly HandoverReceipt[], run: RunRecord) {
  const done = finishedAs(run);
  return done !== null && clearedByDesk(receipts, done, "desk-stop");
}

/** A done batch whose only receipt is our fallback (item 14). */
function fallbackOnly(run: RunRecord, receipts: readonly HandoverReceipt[]) {
  return (
    receipts.some(
      (receipt) =>
        receipt.kind === "receipt-failed" &&
        receipt.customerId === run.customerId &&
        receipt.batchId === run.batchId &&
        receipt.outcome === run.outcome?.kind,
    ) && !receiptedOnly(run, receipts)
  );
}

/**
 * A finished run's batch has its proven receipts, for its customer, batch and
 * generation (chunk 3 r2 item 1). A planned handback's release has its planned
 * receipt; a release that didn't read back has its run receipt too (item 7).
 */
function receipted(run: RunRecord, receipts: readonly HandoverReceipt[]) {
  // A fallback the desk cleared settles its batch too (chunk 3 r2 item 14).
  const done = finishedAs(run);
  if (
    done !== null &&
    fallbackOnly(run, receipts) &&
    clearedByDesk(receipts, done, "receipt-failed")
  )
    return true;
  return receiptedOnly(run, receipts);
}

/** The batch's own receipts, without the desk. */
function receiptedOnly(run: RunRecord, receipts: readonly HandoverReceipt[]) {
  const entry = run.history.findLast((finished) => finished.batchId === run.batchId);
  if (!entry) return false;
  const has = (kind: "run" | "handed-back-planned") =>
    receipts.some(
      (receipt) =>
        (receipt.kind === "run" || receipt.kind === "handed-back-planned") &&
        receipt.kind === kind &&
        receipt.customerId === run.customerId &&
        receipt.batchId === run.batchId &&
        receipt.generation === entry.generation,
    );
  if (run.purpose === "planned-handback" && entry.outcome === "released")
    return has("handed-back-planned");
  if (run.purpose === "planned-handback" && entry.outcome === "release-mismatch")
    return has("run") && has("handed-back-planned");
  return has("run");
}

/**
 * This batch's own unsettled run, run again with the same `--batch`: an
 * unfinished one resumes on its customer (a crash must not strand it behind the
 * gate), and a finished one with no receipt gets the fallback receipt and a
 * desk case. Anything else about it is the desk's.
 */
async function settleOwnBatch(
  deps: RunnerDeps,
  args: RunnerArgs,
  ask: CanaryAsk,
  policy: OwnershipPolicy,
  own: readonly RunRecord[],
  receipts: readonly HandoverReceipt[],
) {
  const [run, ...others] = own;
  if (!run || others.length > 0) return refuse(deps, ["batch-on-many-customers"]);
  // The batch resumes only as what it was asked to be (chunk 3 r2 item 2): a
  // planned handback only through --handback, a canary step only as itself.
  if (run.purpose !== "handover") return refuse(deps, ["batch-purpose-mismatch"]);
  if (run.role !== roleOf(ask)) return refuse(deps, ["batch-role-mismatch"]);
  if (run.step === "done") return receiptFallback(deps, args, run, receipts);
  // Its own team, whatever the list says by now: a changed list never strands a run.
  const { candidates } = await deps.candidates([run.subscriptionId]);
  const candidate = candidates.find(
    (entry) =>
      entry.customerId === run.customerId && entry.stripeSubscriptionId === run.subscriptionId,
  );
  if (!candidate) return refuse(deps, ["resume-candidate-missing"]);
  deps.print(`resume customer=${run.customerId} batch=${run.batchId} step=${run.step}`);
  // A resumed --next re-judges canary 1's renewal like a fresh one (r3 B1), until
  // its marker may have gone out: then the move is underway and carries on.
  const judgedAtStart = ask.kind === "next" && markerMayBeOut(run);
  if (ask.kind === "next") {
    if (judgedAtStart)
      deps.print(`resume renewal judged at start customer=${run.customerId} batch=${run.batchId}`);
    else {
      const live = await liveRenewal(deps, receipts);
      if (live.length > 0) {
        deps.print(`canary 1 renewal not live reasons=${live.join(",")}`);
        return refuse(deps, ["canary-1-renewal-not-live"]);
      }
    }
  }
  // Judged now for the receipt; a resume never waits on eligibility.
  const rows = candidates.filter((entry) => entry.customerId === run.customerId).length;
  const judged = await judge(deps, policy, candidate, rows);
  const facts = "facts" in judged ? judged.facts : null;
  return move(deps, args, ask, {
    policy,
    guards: facts?.guards ?? ["facts-unreadable"],
    holds: facts?.holds ?? [],
    candidate,
    receipts,
    renewalJudgedAtStart: judgedAtStart,
  });
}

/** Steps a handback is underway in, the loop's own rollback included (PR 189 M5). */
const HANDBACK_STEPS: ReadonlySet<RunRecord["step"]> = new Set([
  "handing-back",
  "handback-sending",
  "releasing",
]);

/**
 * A marker write of this run may have reached Stripe: a send was saved, sent, or
 * left, or a handback is underway. A rollback resets the send flags as its
 * handback starts, so the step is what still says the marker moved (M5).
 */
function markerMayBeOut(run: RunRecord) {
  return (
    run.sendSavedAt !== null ||
    run.writeSent ||
    run.writeLeft ||
    run.pendingLiveRead ||
    HANDBACK_STEPS.has(run.step)
  );
}

/** A done batch with no receipt: one fallback and a desk case; after that, it is the desk's. */
async function receiptFallback(
  deps: RunnerDeps,
  args: RunnerArgs,
  run: RunRecord,
  receipts: readonly HandoverReceipt[],
) {
  if (
    receipts.some(
      (receipt) =>
        receipt.kind === "receipt-failed" &&
        receipt.customerId === run.customerId &&
        receipt.batchId === run.batchId,
    )
  )
    return refuse(deps, ["receipt-fallback-on-file"]);
  const deskCase = await recordReceipt(
    args.out,
    buildReceiptFailedReceipt({
      role: run.role,
      customerId: run.customerId,
      subscriptionId: run.subscriptionId,
      batchId: run.batchId,
      writtenAt: deps.now(),
      outcome: run.outcome?.kind ?? "needs-operator",
    }),
  );
  deps.print(`receipt fallback customer=${run.customerId} batch=${run.batchId}`);
  printCase(deps, deskCase);
  return EXIT.notMoved;
}

/**
 * Why the canary gate can't trust the receipts yet (item 2): a run that is not
 * done, or a done run with no receipt (a crash between its outcome and its
 * receipt). Value-free: codes, with the customers and batches printed.
 */
function unsettledRuns(
  deps: RunnerDeps,
  records: readonly RunRecord[],
  receipts: readonly HandoverReceipt[],
): readonly string[] {
  const unfinished = records.filter((run) => run.step !== "done");
  const unreceipted = records.filter((run) => run.step === "done" && !receipted(run, receipts));
  for (const run of unfinished)
    deps.print(`unfinished customer=${run.customerId} batch=${run.batchId} step=${run.step}`);
  for (const run of unreceipted)
    deps.print(`receipt missing customer=${run.customerId} batch=${run.batchId}`);
  return [
    ...(unfinished.length > 0 ? ["run-record-unfinished"] : []),
    ...(unreceipted.length > 0 ? ["run-receipt-missing"] : []),
  ];
}

/**
 * The receipts the gates may count: those a run record proves (item 3). The rest
 * are printed and alerted, never counted.
 */
async function provenReceipts(deps: RunnerDeps, args: RunnerArgs) {
  const records = await deps.runRecords();
  const all = await loadReceipts(args.out);
  const { proven, unproven } = provenance(all, records);
  for (const receipt of unproven)
    deps.print(`unproven receipt kind=${receipt.kind} customer=${receipt.customerId}`);
  if (unproven.length > 0) deps.alert("handover-receipt-unproven", { count: unproven.length });
  return { receipts: proven, records, all };
}

export async function runRunner(args: RunnerArgs, deps: RunnerDeps): Promise<number> {
  // `--list` writes nothing, so it takes no lock.
  if (args.listOnly) return runChecked(args, deps);
  const lock = await deps.runnerLock();
  if (lock === null) return refuse(deps, ["runner-locked"]);
  try {
    return await runChecked(args, deps);
  } finally {
    await lock.release();
  }
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * Run the CLI's work, then always close what it opened (PR 189 M9): on success,
 * on a refusal and on a throw, so an open pool never keeps the process alive.
 */
export async function closingAfter<T>(
  work: () => Promise<T>,
  close: () => Promise<void>,
): Promise<T> {
  try {
    return await work();
  } finally {
    await close();
  }
}

/**
 * The read-backs run on the reader account, and the writer is another one
 * (item 16, Piston): the read connection's CURRENT_USER() hashes to the pin
 * Lockjaw leases, and the writer's doesn't. Codes only; no hash is printed.
 */
export function readerProblems(
  pin: string | undefined,
  users: { readonly reader: string; readonly writer: string } | null,
): readonly string[] {
  if (pin === undefined || !/^[0-9a-f]{64}$/.test(pin)) return ["reader-pin-missing"];
  if (users === null) return ["connection-user-unreadable"];
  const reader = sha256(users.reader);
  const writer = sha256(users.writer);
  return [
    ...(reader === pin ? [] : ["read-connection-not-reader"]),
    ...(writer === reader || writer === pin ? ["writer-connection-is-reader"] : []),
  ];
}

async function readerChecked(deps: RunnerDeps) {
  if (deps.readerCheck === "local") {
    deps.print("reader check skipped runtime=local");
    return [];
  }
  const users = await deps.connectionUsers().catch(() => null);
  return readerProblems(deps.readerCheck.pin, users);
}

/** A corrupt state folder refuses, named, instead of crashing (chunk 3 r2 item 4). */
async function runChecked(args: RunnerArgs, deps: RunnerDeps) {
  // Before anything is read: every read-back must be the reader's (item 16).
  const reader = await readerChecked(deps);
  if (reader.length > 0) return refuse(deps, reader);
  try {
    return await runLocked(args, deps);
  } catch (error) {
    if (error instanceof RootCorruptError) return refuse(deps, ["root-corrupt"]);
    throw error;
  }
}

async function teamList(deps: RunnerDeps, args: RunnerArgs) {
  if (args.teams === undefined) return null;
  const text = await deps.teamList(args.teams).catch(() => null);
  return text === null ? null : parseTeamList(text);
}

async function runLocked(args: RunnerArgs, deps: RunnerDeps): Promise<number> {
  const { ask } = args;
  if (ask.kind === "desk-clear") return deskClear(deps, args, ask);
  // Read-only: no preconditions, no sweep; only its receipt is written.
  if (ask.kind === "confirm-renewal") return confirmRenewal(deps, args, ask);
  const policy = deps.policy(args.accessReadSide);
  if (!args.listOnly) {
    const preconditions = await deps.preconditions(args);
    // The desk hears every refusal, these included (item 6).
    if (!preconditions.ok) return refuse(deps, preconditions.refusals);
    const writes = deps.writesAllowed();
    const off = [
      ...(writes.membership ? [] : ["membership-writes-off"]),
      ...(writes.team ? [] : ["team-writes-off"]),
    ];
    if (off.length > 0) return refuse(deps, off);
  }
  if (ask.kind === "handback") return plannedHandback(deps, args, ask, policy);
  if (!args.listOnly) {
    // The desk sees every over-capacity team before another one moves.
    try {
      const swept = await deps.sweep();
      deps.print(`over-capacity ${swept.overCapacity.length}`);
    } catch {
      return refuse(deps, ["over-capacity-sweep-failed"]);
    }
  }
  const { receipts, records, all } = await provenReceipts(deps, args);
  const own = ownRuns(args.batchId, records, receipts);
  if (!args.listOnly && own.length > 0)
    return settleOwnBatch(deps, args, ask, policy, own, receipts);
  if (!args.listOnly && batchUsed(args.batchId, records, all))
    return refuseUsed(deps, args.batchId);
  const unsettled = unsettledRuns(deps, records, receipts);
  if (unsettled.length > 0) return args.listOnly ? EXIT.notMoved : refuse(deps, unsettled);
  const list = await teamList(deps, args);
  if (list === null) return refuse(deps, ["teams-unreadable"]);
  deps.print(`teams ${list.ids.length} sha256=${list.sha256}`);
  // Only looking needs no review; a sha256 given there is compared all the same.
  const unreviewed = args.listOnly && args.teamsSha256 === undefined;
  if (!unreviewed && list.sha256 !== args.teamsSha256) return refuse(deps, ["teams-not-reviewed"]);
  if (!args.listOnly && meetsNotices(deps, policy, LEADS.startMove)) return refuse(deps, [NOTICES]);
  const found = await deps.candidates(list.ids);
  const { candidates, unreadable: unreadableCount } = found;
  for (const id of found.unmapped) deps.print(`  not in the map subscription=${id}`);
  const judged = await judgeAll(deps, policy, candidates);
  const readable = judged.flatMap((entry) => ("facts" in entry ? [entry.facts] : []));
  const unreadable = judged.flatMap((entry) => ("unreadable" in entry ? [entry.unreadable] : []));
  const allRead = found.unmapped.length + unreadableCount + unreadable.length === 0;
  const picked = pick(ask, readable, receipts, deps.now(), allRead);
  printRanked(deps, picked.ranked, unreadable, unreadableCount);
  if (!allRead && roleOf(ask) === "canary-0")
    deps.print("not every team on the list was read: a team of two can't go first");
  if (!picked.ok) return args.listOnly ? EXIT.notMoved : refuse(deps, [picked.refusal]);
  deps.print(
    `picked customer=${picked.facts.customerId} subscription=${picked.facts.subscriptionId}`,
  );
  if (args.listOnly) return EXIT.moved;
  if (ask.kind === "next") {
    const live = await liveRenewal(deps, receipts);
    if (live.length > 0) {
      deps.print(`canary 1 renewal not live reasons=${live.join(",")}`);
      return refuse(deps, ["canary-1-renewal-not-live"]);
    }
  }
  // By customer and subscription: the facts are this team's, and no other's.
  const candidate = candidates.find(
    (entry) =>
      entry.customerId === picked.facts.customerId &&
      entry.stripeSubscriptionId === picked.facts.subscriptionId,
  );
  if (!candidate) return refuse(deps, ["picked-unknown"]);
  return move(deps, args, ask, {
    policy,
    guards: picked.facts.guards,
    holds: picked.facts.holds,
    candidate,
    receipts,
  });
}
