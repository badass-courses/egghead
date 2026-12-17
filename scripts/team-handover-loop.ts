// Team seats S5 runner: the loop that moves ONE Stripe customer to CourseBuilder
// (s5-runner-scoping.svx §2, as amended by s5-runner-step5-amendment.txt).
//
// It drives the pure ownership machine (`ownership/machine.ts`) through ports, so
// every Stripe, Rails, database and clock touch is injected and a fake Stripe can
// test it. The order for one customer:
//   1. gather fresh facts, preview adoption (no writes), HANDOVER_REQUESTED;
//   2. hold the marker write until `deadline − SEND_MARGIN_SECONDS`, then run L1:
//      fresh facts, the machine's guards at the pending `flipAt`, a second preview.
//      Fail → ABORT_REQUESTED while the record is still pending (nothing landed;
//      a harmless generation fence; access unchanged). Pass → send the write;
//   3. a write whose outcome is unknown is never assumed not landed: the live
//      marker is read back (landed → MARKER_OBSERVED; absent → the machine retries
//      before the deadline; unreadable → stop, no adoption, alert);
//   4. at `flipAt`, adopt with the live ownership read, then read back;
//   5. adoption held after the marker landed → alert, HANDBACK_REQUESTED at once
//      (waiting out the machine's event-settle guard, which our own marker write
//      trips), and stop for the desk.
//
// The run record (the machine record plus the loop's step) is saved durably before
// every effect, so a crashed run resumes from it and never repeats a write it
// already made: a resumed `write-sending` step reads the live marker first.
import { open, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  createOwnershipRecord,
  transition,
  transitionRejections,
  type MarkerWriteFailure,
  type OwnershipEffect,
  type OwnershipEvent,
  type OwnershipPolicy,
  type OwnershipRecord,
  type TransitionFacts,
} from "../apps/web/src/subscriptions/ownership/machine";
import {
  ownerAt,
  ownerMarkerIdempotencyKey,
  ownerMarkerMetadata,
  sameTimeline,
  type OwnerMarker,
  type OwnerTimeline,
} from "../apps/web/src/subscriptions/ownership/marker";

/** L1 runs, and the write goes, this long before the write deadline. */
export const SEND_MARGIN_SECONDS = 2 * 60;
/** Waiting out `recent_stripe_activity` for a handback: give up after this many tries. */
const HANDBACK_SETTLE_TRIES = 3;
export const RUN_RECORD_FORMAT = "egghead-handover-run/v1";

// ---------------------------------------------------------------------------
// Ports

/** What a preview or adoption reports; the handover store's results fit this. */
export type PreviewResult =
  | { readonly status: "would-adopt" }
  | { readonly status: "held"; readonly holds: readonly string[] }
  | { readonly status: "already-adopted" | "not-mapped" };
export type AdoptOutcome =
  | { readonly status: "adopted" | "already-adopted"; readonly subscriptionId: string }
  | { readonly status: "held"; readonly holds: readonly string[] }
  | { readonly status: "not-owner" | "not-mapped" };

export type Gathered<A> =
  | { readonly ok: true; readonly transition: TransitionFacts; readonly adoption: A }
  | { readonly ok: false; readonly missing: string };

export type LiveMarker = { readonly marker: OwnerMarker; readonly landedAt: number };

export type WriteResponse =
  | ({ readonly status: "ok" } & LiveMarker)
  | { readonly status: "failed"; readonly failure: MarkerWriteFailure; readonly error: string };

export type WriteEffect = Extract<OwnershipEffect, { type: "write_marker" }>;

export type RunnerPorts<A> = {
  /** CourseBuilder's clock, epoch seconds. */
  readonly now: () => number;
  readonly sleepUntil: (at: number) => Promise<void>;
  /** Every fact for this customer, read fresh (§1). A fact it can't read is `ok: false`. */
  readonly gather: () => Promise<Gathered<A>>;
  /** Retrieve the live customer: its marker and Stripe's response time. Throws when unreadable. */
  readonly readLive: () => Promise<LiveMarker>;
  /** Send one marker write with its idempotency key. A throw is an unknown outcome. */
  readonly writeMarker: (effect: WriteEffect) => Promise<WriteResponse>;
  readonly preview: (adoption: A) => Promise<PreviewResult>;
  readonly adopt: (
    adoption: A,
    readOwnership: () => Promise<{ owner: "rails" | "cb"; stripeCustomerId: string }>,
  ) => Promise<AdoptOutcome>;
  /** The separate read-back after adoption (§2 step 7). Mismatch names, never values. */
  readonly readBack: () => Promise<readonly string[]>;
  readonly load: () => Promise<RunRecord | null>;
  /** Durable before it resolves (fsync). Runs before every effect. */
  readonly save: (run: RunRecord) => Promise<void>;
  /** Value-free: codes and opaque ids only. */
  readonly alert: (code: string, detail: Record<string, string | number>) => void;
};

// ---------------------------------------------------------------------------
// The run record

export type RunStep =
  | "started"
  | "requested"
  | "write-sending"
  | "committed"
  | "adopting"
  | "handing-back"
  | "handback-sending"
  | "done";

export type RunOutcome =
  | { readonly kind: "adopted"; readonly subscriptionId: string }
  | {
      readonly kind: "readback-mismatch";
      readonly subscriptionId: string;
      readonly mismatches: readonly string[];
    }
  | {
      readonly kind: "held-before-marker";
      readonly stage: "gather" | "preview" | "request";
      readonly reasons: readonly string[];
    }
  | { readonly kind: "aborted-before-write"; readonly reasons: readonly string[] }
  | { readonly kind: "write-not-landed"; readonly reasons: readonly string[] }
  | {
      readonly kind: "handed-back";
      readonly holds: readonly string[];
      /** The window CourseBuilder owned events with no row: replay `no-local-subscription` in it. */
      readonly window: { readonly from: number; readonly to: number };
    }
  | {
      readonly kind: "needs-operator";
      readonly reason: string;
      readonly reasons: readonly string[];
    };

export type RunRecord = {
  readonly format: typeof RUN_RECORD_FORMAT;
  readonly customerId: string;
  readonly batchId: string;
  readonly step: RunStep;
  readonly ownership: OwnershipRecord;
  /** The handover's flipAt, kept once the pending flip commits. */
  readonly flipAt: number | null;
  /** Adoption's holds after the marker landed, for the handback outcome. */
  readonly holds: readonly string[];
  readonly handbackTries: number;
  readonly outcome: RunOutcome | null;
};

const timelineSchema = z.array(z.object({ owner: z.enum(["rails", "cb"]), since: z.number() }));
const pendingSchema = z.object({
  generation: z.number(),
  timeline: timelineSchema,
  flipAt: z.number(),
  deadline: z.number(),
  batchId: z.string(),
  attempts: z.number(),
  keyNonce: z.number(),
  requestedAt: z.number(),
});
const baseSchema = {
  customerId: z.string(),
  generation: z.number(),
  timeline: timelineSchema,
  issuedGeneration: z.number(),
  fence: z
    .object({
      generation: z.number(),
      timeline: timelineSchema,
      attempts: z.number(),
      keyNonce: z.number(),
      notAfter: z.number().nullable(),
      required: z.boolean(),
    })
    .nullable(),
  lastObservedAt: z.number().nullable(),
  lastUnrecognizedAlertAt: z.number().nullable(),
  updatedAt: z.number(),
};
const ownershipRecordSchema: z.ZodType<OwnershipRecord> = z.discriminatedUnion("state", [
  z.object({ ...baseSchema, state: z.literal("rails_owned") }),
  z.object({ ...baseSchema, state: z.literal("cb_owned") }),
  z.object({ ...baseSchema, state: z.literal("handover_pending"), pending: pendingSchema }),
  z.object({ ...baseSchema, state: z.literal("handback_pending"), pending: pendingSchema }),
  z.object({
    ...baseSchema,
    state: z.literal("conflict"),
    conflict: z.object({
      reason: z.enum([
        "fenced_write_landed",
        "external_write",
        "marker_unrecognized",
        "fence_write_failed",
        "landed_before_cancel",
      ]),
      observed: z.object({ generation: z.number(), timeline: timelineSchema }).nullable(),
      detectedAt: z.number(),
    }),
  }),
]);
const reasons = z.array(z.string());
const outcomeSchema: z.ZodType<RunOutcome> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("adopted"), subscriptionId: z.string() }),
  z.object({
    kind: z.literal("readback-mismatch"),
    subscriptionId: z.string(),
    mismatches: reasons,
  }),
  z.object({
    kind: z.literal("held-before-marker"),
    stage: z.enum(["gather", "preview", "request"]),
    reasons,
  }),
  z.object({ kind: z.literal("aborted-before-write"), reasons }),
  z.object({ kind: z.literal("write-not-landed"), reasons }),
  z.object({
    kind: z.literal("handed-back"),
    holds: reasons,
    window: z.object({ from: z.number(), to: z.number() }),
  }),
  z.object({ kind: z.literal("needs-operator"), reason: z.string(), reasons }),
]);
const runRecordSchema: z.ZodType<RunRecord> = z
  .object({
    format: z.literal(RUN_RECORD_FORMAT),
    customerId: z.string().regex(/^cus_[A-Za-z0-9_]+$/),
    batchId: z.string().min(1),
    step: z.enum([
      "started",
      "requested",
      "write-sending",
      "committed",
      "adopting",
      "handing-back",
      "handback-sending",
      "done",
    ]),
    ownership: ownershipRecordSchema,
    flipAt: z.number().nullable(),
    holds: reasons,
    handbackTries: z.number().int().nonnegative(),
    outcome: outcomeSchema.nullable(),
  })
  .strict();

/** Parse a saved run record. A record that doesn't decode stops the run: never guess. */
export function parseRunRecord(text: string): RunRecord {
  return runRecordSchema.parse(JSON.parse(text));
}

/**
 * The run record as one file per customer in the run's private `--out` folder.
 * Saved by write-to-temp, fsync, rename, fsync of the folder: a crash leaves the
 * old record or the new one, never a torn one.
 */
export function fileRunStore(
  dir: string,
  customerId: string,
): Pick<RunnerPorts<unknown>, "load" | "save"> {
  const file = path.join(dir, `handover-run-${customerId}.json`);
  return {
    load: async () => {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return null;
        throw error;
      }
      const run = parseRunRecord(text);
      if (run.customerId !== customerId) throw new Error("The run record is another customer's");
      return run;
    },
    save: async (run) => {
      const temp = `${file}.tmp`;
      const handle = await open(temp, "w", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(run)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, file);
      const folder = await open(dir, "r");
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The loop

/** A thrown write is an unknown outcome, read back like a timeout. */
const noResponse = (): WriteResponse => ({
  status: "failed",
  failure: "timeout",
  error: "no response",
});
const previewFailed = (): PreviewResult => ({ status: "held", holds: ["preview-failed"] });
const readBackFailed = (): readonly string[] => ["readback-failed"];
const isWrite = (effect: OwnershipEffect): effect is WriteEffect => effect.type === "write_marker";

type Ctx<A> = {
  readonly ports: RunnerPorts<A>;
  readonly policy: OwnershipPolicy;
};

function pendingOf(record: OwnershipRecord) {
  return record.state === "handover_pending" || record.state === "handback_pending"
    ? record.pending
    : null;
}

/** The pending flip's write, rebuilt from the saved record so a resumed run sends the same request. */
function pendingWrite(record: OwnershipRecord): WriteEffect | null {
  const pending = pendingOf(record);
  if (pending === null) return null;
  return {
    type: "write_marker",
    customerId: record.customerId,
    generation: pending.generation,
    timeline: pending.timeline,
    metadata: ownerMarkerMetadata(pending.timeline, pending.generation),
    idempotencyKey: ownerMarkerIdempotencyKey(
      record.customerId,
      pending.generation,
      pending.keyNonce,
    ),
    notAfter: pending.deadline,
  };
}

function holdsTimeline(live: OwnerMarker, generation: number, timeline: OwnerTimeline) {
  return (
    live.source === "explicit" &&
    live.generation === generation &&
    sameTimeline(live.timeline, timeline)
  );
}

async function readLiveOrNull<A>(ctx: Ctx<A>): Promise<LiveMarker | null> {
  try {
    return await ctx.ports.readLive();
  } catch {
    return null;
  }
}

async function gatherOrMissing<A>(ctx: Ctx<A>): Promise<Gathered<A>> {
  try {
    return await ctx.ports.gather();
  } catch {
    return { ok: false, missing: "facts-unreadable" };
  }
}

/** Save, then raise the machine's alerts. Every effect runs after this returns. */
async function apply<A>(ctx: Ctx<A>, run: RunRecord, event: OwnershipEvent, step?: RunStep) {
  const result = transition(run.ownership, event, ctx.policy);
  // A rejected event changes nothing, so the step stays where a resume can trust it.
  const moved = result.outcome === "rejected" ? run.step : (step ?? run.step);
  const next: RunRecord = { ...run, ownership: result.record, step: moved };
  await ctx.ports.save(next);
  for (const effect of result.effects)
    if (effect.type === "alert")
      ctx.ports.alert(`ownership-${effect.code}`, { customerId: run.customerId });
  return { run: next, result };
}

async function finish<A>(ctx: Ctx<A>, run: RunRecord, outcome: RunOutcome): Promise<RunOutcome> {
  await ctx.ports.save({ ...run, step: "done", outcome });
  return outcome;
}

async function needsOperator<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  reason: string,
  why: readonly string[] = [],
): Promise<RunOutcome> {
  ctx.ports.alert("handover-runner-stopped", { customerId: run.customerId, reason });
  return finish(ctx, run, { kind: "needs-operator", reason, reasons: why });
}

/** Send a fence write the machine asked for, once per attempt, until it lands or is dropped. */
async function sendFences<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  effects: readonly OwnershipEffect[],
): Promise<RunRecord> {
  const write = effects.find(isWrite);
  if (!write) return run;
  if (write.notAfter !== null && ctx.ports.now() >= write.notAfter) {
    const dropped = await apply(ctx, run, {
      type: "WRITE_DROPPED",
      generation: write.generation,
      at: ctx.ports.now(),
    });
    return dropped.run;
  }
  const response = await ctx.ports.writeMarker(write).catch(noResponse);
  if (response.status === "ok") {
    const seen = await apply(ctx, run, {
      type: "MARKER_OBSERVED",
      source: "live_read",
      marker: response.marker,
      at: ctx.ports.now(),
      landedAt: response.landedAt,
    });
    return seen.run;
  }
  const failed = await apply(ctx, run, {
    type: "MARKER_WRITE_FAILED",
    generation: write.generation,
    failure: response.failure,
    at: ctx.ports.now(),
    error: response.failure,
    facts: null,
  });
  return sendFences(ctx, failed.run, failed.result.effects);
}

/** Where a pending flip settled after its write path. */
async function afterWrite<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  effects: readonly OwnershipEffect[],
  why: string,
) {
  const settled = await sendFences(ctx, run, effects);
  const { ownership } = settled;
  if (ownership.state === "conflict")
    return needsOperator(ctx, settled, "ownership-conflict", [ownership.conflict.reason]);
  if (ownership.state === "handover_pending" || ownership.state === "handback_pending")
    return needsOperator(ctx, settled, "flip-unsettled");
  if (settled.step === "handback-sending") {
    if (ownership.state !== "rails_owned")
      return needsOperator(ctx, settled, "handback-not-landed", [why]);
    const pendingFlipAt = ownership.timeline.at(-1)?.since ?? ctx.ports.now();
    return finish(ctx, settled, {
      kind: "handed-back",
      holds: settled.holds,
      window: { from: settled.flipAt ?? pendingFlipAt, to: pendingFlipAt },
    });
  }
  if (ownership.state === "cb_owned") return adoptAtFlip(ctx, { ...settled, step: "committed" });
  return finish(ctx, settled, { kind: "write-not-landed", reasons: [why] });
}

/**
 * Send the pending flip's write, or decide what an earlier send did. A response
 * of unknown outcome is read back, never assumed not landed (amendment rule 1).
 */
async function sendPending<A>(ctx: Ctx<A>, run: RunRecord, resumed: boolean): Promise<RunOutcome> {
  const write = pendingWrite(run.ownership);
  if (write === null) return needsOperator(ctx, run, "no-pending-write");
  const live = resumed ? await readBack(ctx, run, write) : null;
  if (live === "unreadable") return needsOperator(ctx, run, "marker-unreadable");
  if (live !== null && live !== "absent") return observed(ctx, run, live);
  if (write.notAfter !== null && ctx.ports.now() >= write.notAfter) {
    const dropped = await apply(ctx, run, {
      type: "WRITE_DROPPED",
      generation: write.generation,
      at: ctx.ports.now(),
    });
    const after = await readLiveOrNull(ctx);
    if (after === null) return needsOperator(ctx, dropped.run, "marker-unreadable");
    return observed(ctx, dropped.run, after, "deadline-passed");
  }
  const sending: RunRecord = {
    ...run,
    step: run.step === "handback-sending" ? run.step : "write-sending",
  };
  await ctx.ports.save(sending);
  const response = await ctx.ports.writeMarker(write).catch(noResponse);
  if (response.status === "ok") return observed(ctx, sending, response);
  const back = await readBack(ctx, sending, write);
  if (back === "unreadable") return needsOperator(ctx, sending, "marker-unreadable");
  if (back !== "absent") return observed(ctx, sending, back);
  // Not landed: the machine decides on fresh facts, with the live marker just read.
  const facts = await gatherOrMissing(ctx);
  if (!facts.ok) return abortPending(ctx, sending, [facts.missing]);
  const current = await readLiveOrNull(ctx);
  if (current === null) return needsOperator(ctx, sending, "marker-unreadable");
  const failed = await apply(ctx, sending, {
    type: "MARKER_WRITE_FAILED",
    generation: write.generation,
    failure: response.failure,
    at: ctx.ports.now(),
    error: response.failure,
    facts: { ...facts.transition, liveMarker: current.marker },
  });
  if (
    pendingOf(failed.run.ownership) !== null &&
    failed.result.effects.some((effect) => effect.type === "write_marker")
  )
    return sendPending(ctx, failed.run, false);
  return afterWrite(ctx, failed.run, failed.result.effects, response.failure);
}

/** The live marker after a write of unknown outcome: this write landed, absent, or unreadable. */
async function readBack<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  write: WriteEffect,
): Promise<LiveMarker | "absent" | "unreadable"> {
  const live = await readLiveOrNull(ctx);
  if (live === null) {
    ctx.ports.alert("handover-marker-unreadable", { customerId: run.customerId });
    return "unreadable";
  }
  return holdsTimeline(live.marker, write.generation, write.timeline) ? live : "absent";
}

async function observed<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  live: LiveMarker,
  why = "observed",
): Promise<RunOutcome> {
  const seen = await apply(ctx, run, {
    type: "MARKER_OBSERVED",
    source: "live_read",
    marker: live.marker,
    at: ctx.ports.now(),
    landedAt: live.landedAt,
  });
  return afterWrite(ctx, seen.run, seen.result.effects, why);
}

/** L1 failed or facts went missing while the flip is still pending: cancel before anything lands. */
async function abortPending<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  why: readonly string[],
): Promise<RunOutcome> {
  const live = await readLiveOrNull(ctx);
  if (live === null) return needsOperator(ctx, run, "marker-unreadable", why);
  const aborted = await apply(ctx, run, {
    type: "ABORT_REQUESTED",
    at: ctx.ports.now(),
    reason: `L1 re-check failed: ${why.join(", ")}`,
    liveMarker: live.marker,
  });
  if (aborted.result.outcome === "rejected")
    return needsOperator(ctx, aborted.run, "abort-rejected", aborted.result.reasons);
  const settled = await sendFences(ctx, aborted.run, aborted.result.effects);
  if (settled.ownership.state === "conflict")
    return needsOperator(ctx, settled, "ownership-conflict", [settled.ownership.conflict.reason]);
  return finish(ctx, settled, { kind: "aborted-before-write", reasons: why });
}

function previewHolds(preview: PreviewResult): readonly string[] {
  if (preview.status === "would-adopt") return [];
  return preview.status === "held" ? preview.holds : [preview.status];
}

/** L1: at deadline − SEND_MARGIN_SECONDS, everything again; only a pass sends the write. */
async function recheckThenSend<A>(ctx: Ctx<A>, run: RunRecord): Promise<RunOutcome> {
  const pending = pendingOf(run.ownership);
  if (pending === null) return needsOperator(ctx, run, "no-pending-write");
  await ctx.ports.sleepUntil(pending.deadline - SEND_MARGIN_SECONDS);
  if (ctx.ports.now() >= pending.deadline) return sendPending(ctx, run, false);
  const facts = await gatherOrMissing(ctx);
  if (!facts.ok) return abortPending(ctx, run, [facts.missing]);
  const guards = transitionRejections({
    direction: "handover",
    facts: facts.transition,
    record: run.ownership,
    policy: ctx.policy,
    at: ctx.ports.now(),
    flipAt: pending.flipAt,
  });
  const preview = await ctx.ports.preview(facts.adoption).catch(previewFailed);
  const failed = [...guards, ...previewHolds(preview)];
  if (failed.length > 0) return abortPending(ctx, run, failed);
  return sendPending(ctx, run, false);
}

/** §2 step 6: at flipAt, adopt with the live ownership read on every attempt, then read back. */
async function adoptAtFlip<A>(ctx: Ctx<A>, run: RunRecord): Promise<RunOutcome> {
  const flipAt = run.flipAt ?? ctx.ports.now();
  const adopting: RunRecord = { ...run, step: "adopting", flipAt };
  await ctx.ports.save(adopting);
  await ctx.ports.sleepUntil(flipAt);
  const facts = await gatherOrMissing(ctx);
  if (!facts.ok) return handBack(ctx, { ...adopting, holds: [facts.missing] });
  const readOwnership = async () => {
    const live = await ctx.ports.readLive();
    return {
      owner: ownerAt(live.marker.timeline, ctx.ports.now()),
      stripeCustomerId: run.customerId,
    };
  };
  let adopted: AdoptOutcome;
  try {
    adopted = await ctx.ports.adopt(facts.adoption, readOwnership);
  } catch {
    // One transaction: a throw may still have committed. Stop for the desk; never hand back blind.
    return needsOperator(ctx, adopting, "adoption-error");
  }
  if (adopted.status === "adopted" || adopted.status === "already-adopted") {
    const mismatches = await ctx.ports.readBack().catch(readBackFailed);
    if (mismatches.length === 0)
      return finish(ctx, adopting, { kind: "adopted", subscriptionId: adopted.subscriptionId });
    ctx.ports.alert("handover-readback-mismatch", {
      customerId: run.customerId,
      subscriptionId: adopted.subscriptionId,
      mismatches: mismatches.join(","),
    });
    return finish(ctx, adopting, {
      kind: "readback-mismatch",
      subscriptionId: adopted.subscriptionId,
      mismatches,
    });
  }
  const holds = adopted.status === "held" ? adopted.holds : [adopted.status];
  ctx.ports.alert("handover-adoption-held", { customerId: run.customerId, holds: holds.join(",") });
  return handBack(ctx, { ...adopting, holds });
}

/**
 * A hold after the marker landed: hand the customer straight back (ruling 2). Our
 * own marker write is a Stripe event, so the settle guard can refuse at first;
 * wait it out a few times, then stop for the desk with the reasons.
 */
async function handBack<A>(ctx: Ctx<A>, run: RunRecord): Promise<RunOutcome> {
  const backing: RunRecord = { ...run, step: "handing-back" };
  await ctx.ports.save(backing);
  const facts = await gatherOrMissing(ctx);
  if (!facts.ok) return needsOperator(ctx, backing, "handback-facts-unreadable", [facts.missing]);
  const requested = await apply(
    ctx,
    backing,
    {
      type: "HANDBACK_REQUESTED",
      batchId: run.batchId,
      at: ctx.ports.now(),
      facts: facts.transition,
    },
    "handback-sending",
  );
  if (requested.result.outcome !== "rejected") {
    if (pendingOf(requested.run.ownership) === null)
      return needsOperator(ctx, requested.run, "handback-not-pending");
    return sendPending(ctx, requested.run, false);
  }
  const refused = requested.result.reasons;
  const last = facts.transition.lastStripeEventAt;
  if (
    refused.every((reason) => reason === "recent_stripe_activity") &&
    last !== null &&
    run.handbackTries < HANDBACK_SETTLE_TRIES
  ) {
    await ctx.ports.sleepUntil(last + ctx.policy.eventSettleSeconds);
    return handBack(ctx, { ...backing, handbackTries: run.handbackTries + 1 });
  }
  return needsOperator(
    ctx,
    { ...requested.run, step: "handing-back" },
    "handback-refused",
    refused,
  );
}

/** Steps 2–4 for a customer the machine has settled on Rails: preview, then request. */
async function request<A>(ctx: Ctx<A>, run: RunRecord): Promise<RunOutcome> {
  const facts = await gatherOrMissing(ctx);
  if (!facts.ok)
    return finish(ctx, run, {
      kind: "held-before-marker",
      stage: "gather",
      reasons: [facts.missing],
    });
  const preview = await ctx.ports.preview(facts.adoption).catch(previewFailed);
  const holds = previewHolds(preview);
  if (holds.length > 0)
    return finish(ctx, run, { kind: "held-before-marker", stage: "preview", reasons: holds });
  const requested = await apply(
    ctx,
    run,
    {
      type: "HANDOVER_REQUESTED",
      batchId: run.batchId,
      at: ctx.ports.now(),
      facts: facts.transition,
    },
    "requested",
  );
  if (requested.result.outcome === "rejected")
    return finish(ctx, requested.run, {
      kind: "held-before-marker",
      stage: "request",
      reasons: requested.result.reasons,
    });
  const pending = pendingOf(requested.run.ownership);
  if (pending === null) return needsOperator(ctx, requested.run, "handover-not-pending");
  const withFlip: RunRecord = { ...requested.run, flipAt: pending.flipAt };
  await ctx.ports.save(withFlip);
  // The write is held for L1 (amendment): nothing is sent yet.
  return recheckThenSend(ctx, withFlip);
}

/** Pick up a saved run where it stopped. Every branch reads live state before acting. */
function resume<A>(ctx: Ctx<A>, run: RunRecord): Promise<RunOutcome> {
  const { ownership } = run;
  if (run.step === "done" && run.outcome !== null) return Promise.resolve(run.outcome);
  if (ownership.state === "conflict")
    return needsOperator(ctx, run, "ownership-conflict", [ownership.conflict.reason]);
  switch (run.step) {
    case "started":
      return ownership.state === "rails_owned"
        ? request(ctx, run)
        : needsOperator(ctx, run, "not-rails-owned", [ownership.state]);
    case "requested":
      return recheckThenSend(ctx, run);
    case "write-sending":
    case "handback-sending":
      // A write may have landed before the crash: read it back before anything else.
      return pendingOf(ownership) === null
        ? afterWrite(ctx, run, [], "resumed")
        : sendPending(ctx, run, true);
    case "committed":
    case "adopting":
      return ownership.state === "cb_owned"
        ? adoptAtFlip(ctx, run)
        : needsOperator(ctx, run, "not-cb-owned", [ownership.state]);
    case "handing-back":
      return handBack(ctx, run);
    case "done":
      return needsOperator(ctx, run, "done-without-outcome");
    default:
      return needsOperator(ctx, run, "unknown-step");
  }
}

/**
 * Move one customer to CourseBuilder, or resume the saved run for it. The
 * preconditions (R5, the receipt, the drain proof) are the caller's: this runs
 * only after `checkRunnerPreconditions` passed.
 */
export async function runHandover<A>(
  ports: RunnerPorts<A>,
  input: {
    readonly customerId: string;
    readonly batchId: string;
    readonly policy: OwnershipPolicy;
  },
): Promise<RunOutcome> {
  const ctx: Ctx<A> = { ports, policy: input.policy };
  const saved = await ports.load();
  if (saved !== null) {
    if (saved.customerId !== input.customerId)
      throw new Error("The run record is another customer's");
    return resume(ctx, saved);
  }
  const live = await readLiveOrNull(ctx);
  const blank: Omit<RunRecord, "ownership"> = {
    format: RUN_RECORD_FORMAT,
    customerId: input.customerId,
    batchId: input.batchId,
    step: "started",
    flipAt: null,
    holds: [],
    handbackTries: 0,
    outcome: null,
  };
  if (live === null) {
    ports.alert("handover-marker-unreadable", { customerId: input.customerId });
    return { kind: "needs-operator", reason: "marker-unreadable", reasons: [] };
  }
  const created = createOwnershipRecord({
    customerId: input.customerId,
    marker: live.marker,
    at: ports.now(),
  });
  const run: RunRecord = { ...blank, ownership: created.record };
  await ports.save(run);
  for (const effect of created.effects)
    if (effect.type === "alert")
      ports.alert(`ownership-${effect.code}`, { customerId: input.customerId });
  return resume(ctx, run);
}
