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
// Output and alerts are value-free: ids, codes, counts and times.
import { parseArgs } from "node:util";
import {
  createOwnershipRecord,
  transitionRejections,
  type OwnershipPolicy,
} from "../apps/web/src/subscriptions/ownership/machine";
import type { ReconcileOwnership } from "../apps/web/src/subscriptions/store";
import {
  pick,
  roleOf,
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
  runHandover,
  type AdoptOutcome,
  type PreviewResult,
  type RunOutcome,
  type RunLock,
  type RunnerPorts,
  type WriteEffect,
  type WriteResponse,
} from "./team-handover-loop";
import type { Preconditions } from "./team-handover-preconditions";
import { buildRunReceipt, loadReceipts, recordReceipt } from "./team-handover-receipts";

export const EXIT = { moved: 0, notMoved: 1, refused: 2, usage: 64 } as const;

// ---------------------------------------------------------------------------
// Arguments

export type RunnerArgs = {
  readonly ask: CanaryAsk;
  readonly listOnly: boolean;
  readonly batchId: string;
  readonly out: string;
  readonly state: string;
  readonly accessDeltaReceipt: string | undefined;
  readonly alertDrainProven: string | undefined;
  /** Which app answers egghead.io access checks, stated by the operator. */
  readonly accessReadSide: "cb" | "rails";
};

const USAGE =
  "usage: team:handover (--canary 0|--canary 1|--next) --batch <id> --out <dir> --access-read-side cb|rails --access-delta-receipt <path> --alert-drain-proven <path> [--state <dir>] [--list]";

export function parseRunnerArgs(argv: readonly string[]): RunnerArgs | { readonly error: string } {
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
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    return { error: USAGE };
  }
  const asks = [values.canary !== undefined, values.next === true].filter(Boolean).length;
  if (asks !== 1) return { error: `exactly one of --canary 0, --canary 1 or --next\n${USAGE}` };
  let ask: CanaryAsk;
  if (values.next === true) ask = { kind: "next" };
  else if (values.canary === "0") ask = { kind: "canary", index: 0 };
  else if (values.canary === "1") ask = { kind: "canary", index: 1 };
  else return { error: `--canary takes 0 or 1\n${USAGE}` };
  const batchId = values.batch;
  if (!batchId || !/^[A-Za-z0-9_.-]{1,80}$/.test(batchId))
    return { error: `--batch needs an id of letters, digits, . _ -\n${USAGE}` };
  if (!values.out) return { error: `--out needs a private folder\n${USAGE}` };
  const side = values["access-read-side"];
  if (side !== "cb" && side !== "rails") return { error: `--access-read-side cb|rails\n${USAGE}` };
  return {
    ask,
    listOnly: values.list === true,
    batchId,
    out: values.out,
    state: values.state ?? `${values.out}/state`,
    accessDeltaReceipt: values["access-delta-receipt"],
    alertDrainProven: values["alert-drain-proven"],
    accessReadSide: side,
  };
}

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
    }
  | { readonly status: "already-adopted"; readonly subscriptionId: string }
  | { readonly status: "held"; readonly holds: readonly string[] }
  | { readonly status: "not-mapped" };

type StoreInput = Omit<AdoptionInput, "railsSourceId" | "stripeCustomerId">;

export type RunnerStore = {
  previewHandover(input: StoreInput & { readonly stripeCustomerId: string }): Promise<StorePreview>;
  adoptHandedOver(
    input: StoreInput & { readonly readOwnership: () => Promise<ReconcileOwnership> },
  ): Promise<AdoptOutcome>;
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
  readonly candidates: () => Promise<{
    readonly candidates: readonly Candidate[];
    readonly unreadable: number;
  }>;
  readonly facts: FactsPorts;
  readonly writeMarker: (effect: WriteEffect) => Promise<WriteResponse>;
  readonly store: RunnerStore;
  readonly readBack: (stripeSubscriptionId: string) => Promise<readonly string[]>;
  readonly runStore: (customerId: string) => Pick<RunnerPorts<AdoptionInput>, "load" | "save">;
  /** The customer's run lock (ruling J); null when another run holds it, or a crash left it. */
  readonly lock: (customerId: string) => Promise<RunLock | null>;
  readonly alert: (code: string, detail: Record<string, string | number>) => void;
  readonly print: (line: string) => void;
};

// ---------------------------------------------------------------------------
// Eligibility

const storeInput = (adoption: AdoptionInput): StoreInput => ({
  stripeSubscriptionId: adoption.stripeSubscriptionId,
  productId: adoption.productId,
  railsHolders: adoption.railsHolders,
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
): Promise<Judged> {
  const gathered = await gatherCustomer(deps.facts, candidate);
  if (!gathered.ok || !gathered.canary)
    return {
      unreadable: {
        customerId: candidate.customerId,
        reason: gathered.ok ? "facts-unreadable" : gathered.missing,
      },
    };
  const at = deps.now();
  const { holds } = await previewFor(deps, gathered.adoption);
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
  const [first, ...rest] = candidates;
  if (!first) return done;
  return judgeAll(deps, policy, rest, [...done, await judge(deps, policy, first)]);
}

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
  deps.print(`eligible ${ranked.eligible.length}`);
  for (const [index, facts] of ranked.eligible.entries())
    deps.print(`  ${index + 1}. customer=${facts.customerId} subscription=${facts.subscriptionId}`);
  deps.print(`ineligible ${ranked.ineligible.length}`);
  for (const { customerId, reasons } of ranked.ineligible)
    deps.print(`  customer=${customerId} reasons=${reasons.join(",")}`);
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
async function move(
  deps: RunnerDeps,
  args: RunnerArgs,
  policy: OwnershipPolicy,
  facts: CanaryFacts,
  candidate: Candidate,
) {
  const lock = await deps.lock(candidate.customerId);
  if (lock === null) {
    deps.print(`locked customer=${candidate.customerId}`);
    return refuse(deps, ["customer-locked"]);
  }
  try {
    return await moveLocked(deps, args, policy, facts, candidate);
  } finally {
    await lock.release();
  }
}

async function moveLocked(
  deps: RunnerDeps,
  args: RunnerArgs,
  policy: OwnershipPolicy,
  facts: CanaryFacts,
  candidate: Candidate,
) {
  const runStore = deps.runStore(candidate.customerId);
  const before = await runStore.load();
  const startedAt = deps.now();
  const seen: {
    organizationId: string | null;
    counts: { grantsWritten: number; grantsClosed: number; membershipsCleared: number } | null;
    adoptedAt: number | null;
    readBack: { ok: boolean; mismatches: readonly string[] } | null;
  } = { organizationId: null, counts: null, adoptedAt: null, readBack: null };

  const ports: RunnerPorts<AdoptionInput> = {
    now: deps.now,
    sleepUntil: deps.sleepUntil,
    gather: async () => {
      const gathered = await gatherCustomer(deps.facts, candidate);
      return gathered.ok
        ? { ok: true, transition: gathered.transition, adoption: gathered.adoption }
        : { ok: false, missing: gathered.missing };
    },
    readLive: () => deps.facts.stripe.readLive(candidate.customerId),
    writeMarker: deps.writeMarker,
    preview: async (adoption): Promise<PreviewResult> => {
      const { result, holds } = await previewFor(deps, adoption);
      if (result?.status === "would-adopt") {
        seen.organizationId = result.organizationId;
        seen.counts = {
          grantsWritten: result.grantsWritten,
          grantsClosed: result.grantsClosed,
          membershipsCleared: result.membershipsCleared,
        };
      }
      return holds.length === 0 ? { status: "would-adopt" } : { status: "held", holds };
    },
    adopt: async (adoption, readOwnership) => {
      const result = await deps.store.adoptHandedOver({ ...storeInput(adoption), readOwnership });
      if (result.status === "adopted" || result.status === "already-adopted")
        seen.adoptedAt = deps.now();
      return result;
    },
    readBack: async () => {
      const mismatches = await deps.readBack(candidate.stripeSubscriptionId);
      seen.readBack = { ok: mismatches.length === 0, mismatches };
      return mismatches;
    },
    load: runStore.load,
    save: runStore.save,
    alert: deps.alert,
  };
  const outcome: RunOutcome = await runHandover(ports, {
    customerId: candidate.customerId,
    batchId: args.batchId,
    policy,
  });
  const after = await runStore.load();
  const finishedAt = deps.now();
  const receipt = buildRunReceipt({
    role: roleOf(args.ask),
    customerId: candidate.customerId,
    subscriptionId: candidate.stripeSubscriptionId,
    batchId: args.batchId,
    writtenAt: finishedAt,
    organizationId: seen.organizationId,
    railsSourceId: candidate.railsSourceId,
    before: before && { state: before.ownership.state, generation: before.ownership.generation },
    after: after
      ? { state: after.ownership.state, generation: after.ownership.generation }
      : { state: "rails_owned", generation: 0 },
    generation: after?.ownership.generation ?? 0,
    guards: [...facts.guards],
    holds: [...facts.holds],
    adoption: seen.counts,
    readBack: seen.readBack && { ok: seen.readBack.ok, mismatches: [...seen.readBack.mismatches] },
    startedAt,
    flipAt: after?.flipAt ?? null,
    adoptedAt:
      outcome.kind === "adopted" || outcome.kind === "readback-mismatch" ? seen.adoptedAt : null,
    finishedAt,
    outcome,
  });
  const deskCase = await recordReceipt(args.out, receipt);
  deps.print(
    `moved customer=${candidate.customerId} subscription=${candidate.stripeSubscriptionId} outcome=${outcome.kind}`,
  );
  if (deskCase)
    deps.print(`desk case customer=${deskCase.customerId} reasons=${deskCase.reasons.join(",")}`);
  return outcome.kind === "adopted" ? EXIT.moved : EXIT.notMoved;
}

// ---------------------------------------------------------------------------
// The run

export async function runRunner(args: RunnerArgs, deps: RunnerDeps): Promise<number> {
  const policy = deps.policy(args.accessReadSide);
  if (!args.listOnly) {
    const preconditions = await deps.preconditions(args);
    if (!preconditions.ok) {
      deps.print(`refused ${preconditions.refusals.join(",")}`);
      return EXIT.refused;
    }
    const writes = deps.writesAllowed();
    const off = [
      ...(writes.membership ? [] : ["membership-writes-off"]),
      ...(writes.team ? [] : ["team-writes-off"]),
    ];
    if (off.length > 0) return refuse(deps, off);
    // The desk sees every over-capacity team before another one moves.
    try {
      const swept = await deps.sweep();
      deps.print(`over-capacity ${swept.overCapacity.length}`);
    } catch {
      return refuse(deps, ["over-capacity-sweep-failed"]);
    }
  }
  const receipts = await loadReceipts(args.out);
  const { candidates, unreadable: unreadableCount } = await deps.candidates();
  const judged = await judgeAll(deps, policy, candidates);
  const readable = judged.flatMap((entry) => ("facts" in entry ? [entry.facts] : []));
  const unreadable = judged.flatMap((entry) => ("unreadable" in entry ? [entry.unreadable] : []));
  const picked = pick(args.ask, readable, receipts, deps.now());
  printRanked(deps, picked.ranked, unreadable, unreadableCount);
  if (!picked.ok) return args.listOnly ? EXIT.notMoved : refuse(deps, [picked.refusal]);
  deps.print(
    `picked customer=${picked.facts.customerId} subscription=${picked.facts.subscriptionId}`,
  );
  if (args.listOnly) return EXIT.moved;
  const candidate = candidates.find((entry) => entry.customerId === picked.facts.customerId);
  if (!candidate) return refuse(deps, ["picked-unknown"]);
  return move(deps, args, policy, picked.facts, candidate);
}
