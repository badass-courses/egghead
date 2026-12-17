// Team seats S5 runner: the loop that moves ONE Stripe customer to CourseBuilder
// (s5-runner-scoping.svx §2, as amended by s5-runner-step5-amendment.txt and
// runner-chunk2-r1-owner-check.txt).
//
// It drives the pure ownership machine (`ownership/machine.ts`) through ports, so
// every Stripe, Rails, database and clock touch is injected and a fake Stripe can
// test it. The order for one customer:
//   1. gather fresh facts, preview adoption (no writes), HANDOVER_REQUESTED. The
//      accepted request, its flipAt and its deadline are one save;
//   2. hold the marker write until `deadline − SEND_MARGIN_SECONDS`. Every handover
//      send, first or retry or resumed, is preceded by L1: fresh facts, the
//      machine's guards at the pending flipAt, and a preview. Fail → ABORT_REQUESTED
//      while the flip is still pending;
//   3. every marker write (handover, handback, fence) goes through `deliver`: the
//      deadline is checked again after the record is saved, `key_in_use` and
//      `rate_limited` back off, and an unknown outcome is read back live, never
//      assumed. The read-back is landed, foreign (fed to the machine, which detects
//      the conflict) or absent (the machine retries or settles on fresh facts);
//   4. at flipAt (re-sleeping after an early wake), adopt with the live ownership
//      read, then read back;
//   5. adoption held or facts unreadable after the marker landed → alert, then
//      HANDBACK_REQUESTED, waiting out the settle guard our own write trips. A
//      handback is never aborted: its reads and facts are retried until its
//      deadline, then the run stops for the desk;
//   6. a flip that settles as not landed after a write went out gets one last
//      live read after its deadline plus a grace period.
//
// The record is one file per customer: the machine record survives across runs,
// so issued generations and idempotency keys are never reused. It is saved durably
// before every effect, so a crashed run resumes from it and never repeats a write.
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
} from "../apps/web/src/subscriptions/ownership/marker";

/** L1 runs, and the write goes, this long before the write deadline. */
export const SEND_MARGIN_SECONDS = 2 * 60;
/** Wait before retrying a write Stripe refused as `key_in_use` or `rate_limited`. */
export const WRITE_BACKOFF_SECONDS = 5;
/** Wait between retries of a handback's live read or facts. */
export const HANDBACK_RETRY_SECONDS = 15;
/** After a not-landed flip's deadline, wait this long, then read the marker once more. */
export const LANDING_GRACE_SECONDS = 2 * 60;
/** Waiting out `recent_stripe_activity` for a handback: give up after this many tries. */
const HANDBACK_SETTLE_TRIES = 3;
/** Sleeps that wake early are retried this many times before the run stops. */
const EARLY_WAKE_TRIES = 5;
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

/** The live customer marker and Stripe's time for the read (its response `Date`). */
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
  /** Retrieve the live customer. Throws when unreadable. */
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
  /** The customer's record, across runs. */
  readonly load: () => Promise<RunRecord | null>;
  /** Durable before it resolves (fsync). Runs before every effect. */
  readonly save: (run: RunRecord) => Promise<void>;
  /** Value-free: codes and opaque ids only. */
  readonly alert: (code: string, detail: Record<string, string | number>) => void;
};

// ---------------------------------------------------------------------------
// The record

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
  /** Cancelled with no write sent: nothing reached Stripe but a harmless fence. */
  | { readonly kind: "aborted-before-write"; readonly reasons: readonly string[] }
  /** A write went out and the flip settled back, confirmed by a live read after its deadline. */
  | { readonly kind: "write-not-landed"; readonly reasons: readonly string[] }
  | {
      readonly kind: "handed-back";
      readonly holds: readonly string[];
      /** CourseBuilder owned events with no row in this window: replay `no-local-subscription` in it. */
      readonly window: { readonly from: number; readonly to: number };
      readonly gapSeconds: number;
      /** How many times the settle guard made the handback wait. */
      readonly handbackTries: number;
    }
  | {
      readonly kind: "needs-operator";
      readonly reason: string;
      readonly reasons: readonly string[];
    };

export type RunRecord = {
  readonly format: typeof RUN_RECORD_FORMAT;
  readonly customerId: string;
  /** The run this step and outcome belong to. A new batch starts a new run on the same record. */
  readonly batchId: string;
  readonly step: RunStep;
  readonly ownership: OwnershipRecord;
  /** The handover's flipAt, saved with the accepted request. */
  readonly flipAt: number | null;
  /** The current pending flip's write deadline, saved with the accepted request. */
  readonly deadline: number | null;
  /** A marker write for this run's current flip has been sent. */
  readonly writeSent: boolean;
  /** Why adoption didn't happen after the marker landed, for the handback outcome. */
  readonly holds: readonly string[];
  readonly handbackTries: number;
  readonly outcome: RunOutcome | null;
};

const timelineSchema = z.array(
  z.object({ owner: z.enum(["rails", "cb"]), since: z.number() }).strict(),
);
const pendingSchema = z
  .object({
    generation: z.number(),
    timeline: timelineSchema,
    flipAt: z.number(),
    deadline: z.number(),
    batchId: z.string(),
    attempts: z.number(),
    keyNonce: z.number(),
    requestedAt: z.number(),
  })
  .strict();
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
    .strict()
    .nullable(),
  lastObservedAt: z.number().nullable(),
  lastUnrecognizedAlertAt: z.number().nullable(),
  updatedAt: z.number(),
};
const ownershipRecordSchema: z.ZodType<OwnershipRecord> = z.discriminatedUnion("state", [
  z.object({ ...baseSchema, state: z.literal("rails_owned") }).strict(),
  z.object({ ...baseSchema, state: z.literal("cb_owned") }).strict(),
  z
    .object({ ...baseSchema, state: z.literal("handover_pending"), pending: pendingSchema })
    .strict(),
  z
    .object({ ...baseSchema, state: z.literal("handback_pending"), pending: pendingSchema })
    .strict(),
  z
    .object({
      ...baseSchema,
      state: z.literal("conflict"),
      conflict: z
        .object({
          reason: z.enum([
            "fenced_write_landed",
            "external_write",
            "marker_unrecognized",
            "fence_write_failed",
            "landed_before_cancel",
          ]),
          observed: z
            .object({ generation: z.number(), timeline: timelineSchema })
            .strict()
            .nullable(),
          detectedAt: z.number(),
        })
        .strict(),
    })
    .strict(),
]);
const reasons = z.array(z.string());
const outcomeSchema: z.ZodType<RunOutcome> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("adopted"), subscriptionId: z.string() }).strict(),
  z
    .object({
      kind: z.literal("readback-mismatch"),
      subscriptionId: z.string(),
      mismatches: reasons,
    })
    .strict(),
  z
    .object({
      kind: z.literal("held-before-marker"),
      stage: z.enum(["gather", "preview", "request"]),
      reasons,
    })
    .strict(),
  z.object({ kind: z.literal("aborted-before-write"), reasons }).strict(),
  z.object({ kind: z.literal("write-not-landed"), reasons }).strict(),
  z
    .object({
      kind: z.literal("handed-back"),
      holds: reasons,
      window: z.object({ from: z.number(), to: z.number() }).strict(),
      gapSeconds: z.number(),
      handbackTries: z.number(),
    })
    .strict(),
  z.object({ kind: z.literal("needs-operator"), reason: z.string(), reasons }).strict(),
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
    deadline: z.number().nullable(),
    writeSent: z.boolean(),
    holds: reasons,
    handbackTries: z.number().int().nonnegative(),
    outcome: outcomeSchema.nullable(),
  })
  .strict()
  .refine((run) => run.ownership.customerId === run.customerId, {
    message: "The ownership record is another customer's",
  });

/** Parse a saved record. A record that doesn't decode stops the run: never guess. */
export function parseRunRecord(text: string): RunRecord {
  return runRecordSchema.parse(JSON.parse(text));
}

/**
 * The customer's record as one file in the runner's state folder. Saved by
 * write-to-temp, fsync, rename, fsync of the folder: a crash leaves the old
 * record or the new one, never a torn one.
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
// Helpers

/** A thrown write is an unknown outcome, read back like a timeout. */
const noResponse = (): WriteResponse => ({
  status: "failed",
  failure: "timeout",
  error: "no response",
});
const previewFailed = (): PreviewResult => ({ status: "held", holds: ["preview-failed"] });
const readBackFailed = (): readonly string[] => ["readback-failed"];
const isWrite = (effect: OwnershipEffect): effect is WriteEffect => effect.type === "write_marker";
const isRead = (effect: OwnershipEffect) => effect.type === "read_live_marker";

type Ctx<A> = {
  readonly ports: RunnerPorts<A>;
  readonly policy: OwnershipPolicy;
};

/** Either the run carries on with this record, or it has an outcome. */
type Step =
  | { readonly kind: "run"; readonly run: RunRecord }
  | { readonly kind: "stop"; readonly outcome: RunOutcome };
const carryOn = (run: RunRecord): Step => ({ kind: "run", run });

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

/**
 * What a live marker says about one write:
 * - `landed`: it holds exactly this write;
 * - `absent`: no marker, or an older generation, so this write is not (yet) live;
 * - `foreign`: anything else (unrecognized, a newer or different write). Only the
 *   machine may judge it; the loop never writes over it.
 */
function classify(live: OwnerMarker, write: WriteEffect): "landed" | "absent" | "foreign" {
  if (live.source === "unrecognized") return "foreign";
  if (live.generation === write.generation && sameTimeline(live.timeline, write.timeline))
    return live.source === "explicit" ? "landed" : "foreign";
  if (live.source === "absent" || live.generation < write.generation) return "absent";
  return "foreign";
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

/** Sleep until `at`, again if the timer woke early. False when it never got there. */
async function sleepPast<A>(ctx: Ctx<A>, at: number, tries = 0): Promise<boolean> {
  await ctx.ports.sleepUntil(at);
  if (ctx.ports.now() >= at) return true;
  if (tries >= EARLY_WAKE_TRIES) return false;
  return sleepPast(ctx, at, tries + 1);
}

/**
 * Feed the machine one event and save before any effect runs. A rejected event
 * changes nothing, so neither the step nor the patch is applied: the saved step
 * stays where a resume can trust it.
 */
async function apply<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  event: OwnershipEvent,
  patch: (record: OwnershipRecord) => Partial<RunRecord> = () => ({}),
) {
  const result = transition(run.ownership, event, ctx.policy);
  const next: RunRecord =
    result.outcome === "rejected"
      ? { ...run, ownership: result.record }
      : { ...run, ownership: result.record, ...patch(result.record) };
  await ctx.ports.save(next);
  for (const effect of result.effects)
    if (effect.type === "alert")
      ctx.ports.alert(`ownership-${effect.code}`, { customerId: run.customerId });
  return { run: next, result };
}

async function finish<A>(ctx: Ctx<A>, run: RunRecord, outcome: RunOutcome): Promise<Step> {
  await ctx.ports.save({ ...run, step: "done", outcome });
  return { kind: "stop", outcome };
}

async function needsOperator<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  reason: string,
  why: readonly string[] = [],
): Promise<Step> {
  ctx.ports.alert("handover-runner-stopped", { customerId: run.customerId, reason });
  return finish(ctx, run, { kind: "needs-operator", reason, reasons: why });
}

// ---------------------------------------------------------------------------
// Marker writes

/**
 * Read the live marker, then continue. While a handback is pending an unreadable
 * read is retried until its deadline (a handback is never given up early);
 * anywhere else it stops the run, fail closed.
 */
async function withLive<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  then: (live: LiveMarker) => Promise<Step>,
): Promise<Step> {
  const live = await readLiveOrNull(ctx);
  if (live !== null) return then(live);
  ctx.ports.alert("handover-marker-unreadable", { customerId: run.customerId });
  const pending = pendingOf(run.ownership);
  if (run.ownership.state === "handback_pending" && pending !== null) {
    if (ctx.ports.now() + HANDBACK_RETRY_SECONDS < pending.deadline) {
      await ctx.ports.sleepUntil(ctx.ports.now() + HANDBACK_RETRY_SECONDS);
      return withLive(ctx, run, then);
    }
    return needsOperator(ctx, run, "handback-not-landed", ["marker-unreadable"]);
  }
  return needsOperator(ctx, run, "marker-unreadable");
}

/** A live read fed to the machine, which judges it (landed, in sync, foreign). */
async function observe<A>(ctx: Ctx<A>, run: RunRecord, live: LiveMarker): Promise<Step> {
  const seen = await apply(ctx, run, {
    type: "MARKER_OBSERVED",
    source: "live_read",
    marker: live.marker,
    at: ctx.ports.now(),
    landedAt: live.landedAt,
  });
  return drive(ctx, seen.run, seen.result.effects);
}

/** Run the machine's effects: a write goes through `deliver`, a live-read request is honoured. */
async function drive<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  effects: readonly OwnershipEffect[],
): Promise<Step> {
  const write = effects.find(isWrite);
  if (write) return deliver(ctx, run, write);
  if (effects.some(isRead)) return withLive(ctx, run, (live) => observe(ctx, run, live));
  return carryOn(run);
}

/** L1: fresh facts, the machine's guards at the pending flipAt, and a preview. */
async function recheck<A>(ctx: Ctx<A>, run: RunRecord): Promise<readonly string[]> {
  const pending = pendingOf(run.ownership);
  if (pending === null) return ["no-pending-flip"];
  const facts = await gatherOrMissing(ctx);
  if (!facts.ok) return [facts.missing];
  const guards = transitionRejections({
    direction: "handover",
    facts: facts.transition,
    record: run.ownership,
    policy: ctx.policy,
    at: ctx.ports.now(),
    flipAt: pending.flipAt,
  });
  const preview = await ctx.ports.preview(facts.adoption).catch(previewFailed);
  return [...new Set([...guards, ...previewHolds(preview)])];
}

function previewHolds(preview: PreviewResult): readonly string[] {
  if (preview.status === "would-adopt") return [];
  return preview.status === "held" ? preview.holds : [preview.status];
}

function sendingStep(run: RunRecord): RunStep {
  if (run.ownership.state === "handback_pending") return "handback-sending";
  if (run.ownership.state === "handover_pending") return "write-sending";
  return run.step;
}

/**
 * Send one marker write the machine asked for: a pending flip's or a fence.
 * A handover send needs a passing L1 first, every time. The deadline is checked
 * again after the save, right before the request leaves.
 */
async function deliver<A>(ctx: Ctx<A>, run: RunRecord, write: WriteEffect): Promise<Step> {
  const pending = pendingOf(run.ownership);
  const ownWrite = pending !== null && pending.generation === write.generation;
  const past = () => write.notAfter !== null && ctx.ports.now() >= write.notAfter;
  if (!past() && ownWrite && run.ownership.state === "handover_pending") {
    const failed = await recheck(ctx, run);
    if (failed.length > 0) return abortPending(ctx, run, failed);
  }
  if (past()) return dropped(ctx, run, write);
  const sending: RunRecord = {
    ...run,
    step: sendingStep(run),
    writeSent: run.writeSent || ownWrite,
  };
  await ctx.ports.save(sending);
  if (past()) return dropped(ctx, sending, write);
  const response = await ctx.ports.writeMarker(write).catch(noResponse);
  if (response.status === "ok") return observe(ctx, sending, response);
  if (response.failure === "key_in_use" || response.failure === "rate_limited")
    await ctx.ports.sleepUntil(ctx.ports.now() + WRITE_BACKOFF_SECONDS);
  // Never assume an unknown outcome: read the marker back before deciding.
  return withLive(ctx, sending, (live) => {
    const seen = classify(live.marker, write);
    if (seen !== "absent") return observe(ctx, sending, live);
    return notLanded(ctx, sending, write, response.failure, live);
  });
}

/** The write's deadline passed unsent: tell the machine, which asks for a live read. */
async function dropped<A>(ctx: Ctx<A>, run: RunRecord, write: WriteEffect): Promise<Step> {
  const result = await apply(ctx, run, {
    type: "WRITE_DROPPED",
    generation: write.generation,
    at: ctx.ports.now(),
  });
  return drive(ctx, result.run, result.result.effects);
}

/**
 * The live read shows the write absent. A pending flip's failure goes to the
 * machine with fresh facts and the marker just read; a fence's goes without.
 * Unreadable facts abort a handover (abort reads live first) and are retried for
 * a handback until its deadline.
 */
async function notLanded<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  write: WriteEffect,
  failure: MarkerWriteFailure,
  live: LiveMarker,
): Promise<Step> {
  const pending = pendingOf(run.ownership);
  let facts: TransitionFacts | null = null;
  if (pending !== null && pending.generation === write.generation) {
    const gathered = await gatherOrMissing(ctx);
    if (!gathered.ok) {
      if (run.ownership.state === "handover_pending")
        return abortPending(ctx, run, [gathered.missing]);
      if (ctx.ports.now() + HANDBACK_RETRY_SECONDS < pending.deadline) {
        await ctx.ports.sleepUntil(ctx.ports.now() + HANDBACK_RETRY_SECONDS);
        return withLive(ctx, run, (again) =>
          classify(again.marker, write) === "absent"
            ? notLanded(ctx, run, write, failure, again)
            : observe(ctx, run, again),
        );
      }
      return needsOperator(ctx, run, "handback-not-landed", [gathered.missing]);
    }
    facts = { ...gathered.transition, liveMarker: live.marker };
  }
  const failed = await apply(ctx, run, {
    type: "MARKER_WRITE_FAILED",
    generation: write.generation,
    failure,
    at: ctx.ports.now(),
    error: failure,
    facts,
  });
  return drive(ctx, failed.run, failed.result.effects);
}

/**
 * Cancel a handover flip that is still pending. The live read comes first: a
 * write that landed after an earlier absent read is observed, never fenced.
 */
async function abortPending<A>(ctx: Ctx<A>, run: RunRecord, why: readonly string[]): Promise<Step> {
  const write = pendingWrite(run.ownership);
  return withLive(ctx, run, async (live) => {
    if (write !== null && classify(live.marker, write) !== "absent") return observe(ctx, run, live);
    const aborted = await apply(ctx, run, {
      type: "ABORT_REQUESTED",
      at: ctx.ports.now(),
      reason: "L1 re-check failed",
      liveMarker: live.marker,
    });
    if (aborted.result.outcome === "rejected")
      return needsOperator(ctx, aborted.run, "abort-rejected", aborted.result.reasons);
    const settled = await drive(ctx, aborted.run, aborted.result.effects);
    if (settled.kind === "stop") return settled;
    return settleHandover(ctx, settled.run, why);
  });
}

/**
 * Where a handover flip ended. Committed → adopt at flipAt. Settled back on
 * Rails → if a write went out, one last live read after the deadline and grace,
 * so a late landing becomes a conflict for the desk, not a silent CB owner.
 */
async function settleHandover<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  why: readonly string[],
): Promise<Step> {
  const { ownership } = run;
  if (ownership.state === "conflict")
    return needsOperator(ctx, run, "ownership-conflict", [ownership.conflict.reason]);
  if (ownership.state === "cb_owned") return adoptAtFlip(ctx, { ...run, step: "committed" });
  if (ownership.state !== "rails_owned") return needsOperator(ctx, run, "flip-unsettled");
  if (!run.writeSent) return finish(ctx, run, { kind: "aborted-before-write", reasons: why });
  if (run.deadline === null) return needsOperator(ctx, run, "deadline-unknown");
  await sleepPast(ctx, run.deadline + LANDING_GRACE_SECONDS);
  return withLive(ctx, run, async (live) => {
    const seen = await observe(ctx, run, live);
    if (seen.kind === "stop") return seen;
    if (seen.run.ownership.state === "rails_owned")
      return finish(ctx, seen.run, {
        kind: "write-not-landed",
        reasons: why.length > 0 ? why : ["not-confirmed"],
      });
    return settleHandover(ctx, seen.run, why);
  });
}

// ---------------------------------------------------------------------------
// The phases

/** Steps 2–4: preview, then request; the accepted request saves flipAt and the deadline. */
async function request<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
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
    (record) => {
      const pending = pendingOf(record);
      return {
        step: "requested",
        flipAt: pending?.flipAt ?? null,
        deadline: pending?.deadline ?? null,
      };
    },
  );
  if (requested.result.outcome === "rejected")
    return finish(ctx, requested.run, {
      kind: "held-before-marker",
      stage: "request",
      reasons: requested.result.reasons,
    });
  return sendHandover(ctx, requested.run);
}

/** The write is held for L1 (amendment) until deadline − SEND_MARGIN_SECONDS. */
async function sendHandover<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  const write = pendingWrite(run.ownership);
  if (write === null || write.notAfter === null) return needsOperator(ctx, run, "no-pending-write");
  await ctx.ports.sleepUntil(write.notAfter - SEND_MARGIN_SECONDS);
  const sent = await deliver(ctx, run, write);
  if (sent.kind === "stop") return sent;
  // Settled on Rails with nothing sent means the deadline passed first.
  return settleHandover(ctx, sent.run, sent.run.writeSent ? [] : ["deadline-passed-unsent"]);
}

/** §2 step 6: at flipAt, adopt with the live ownership read on every attempt, then read back. */
async function adoptAtFlip<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  const { flipAt } = run;
  if (flipAt === null) return needsOperator(ctx, run, "flip-time-unknown");
  const adopting: RunRecord = { ...run, step: "adopting" };
  await ctx.ports.save(adopting);
  // Adopting before flipAt would read Rails as the owner and hand back for nothing.
  if (!(await sleepPast(ctx, flipAt))) return needsOperator(ctx, adopting, "clock-before-flip");
  const facts = await gatherOrMissing(ctx);
  if (!facts.ok) return held(ctx, adopting, [facts.missing]);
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
  return held(ctx, adopting, adopted.status === "held" ? adopted.holds : [adopted.status]);
}

/** A hold after the marker landed, whatever the cause: the desk is told, then the handback. */
async function held<A>(ctx: Ctx<A>, run: RunRecord, holds: readonly string[]): Promise<Step> {
  ctx.ports.alert("handover-adoption-held", { customerId: run.customerId, holds: holds.join(",") });
  return handBack(ctx, { ...run, holds });
}

/**
 * Hand the customer straight back (ruling 2). Our own marker write is a Stripe
 * event, so the settle guard can refuse at first: the try is saved, then the
 * loop waits it out and asks again. Any other refusal stops for the desk.
 */
async function handBack<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  const backing: RunRecord = { ...run, step: "handing-back" };
  await ctx.ports.save(backing);
  const facts = await gatherOrMissing(ctx);
  if (!facts.ok) {
    if (run.handbackTries >= HANDBACK_SETTLE_TRIES)
      return needsOperator(ctx, backing, "handback-facts-unreadable", [facts.missing]);
    const waiting: RunRecord = { ...backing, handbackTries: run.handbackTries + 1 };
    await ctx.ports.save(waiting);
    await ctx.ports.sleepUntil(ctx.ports.now() + HANDBACK_RETRY_SECONDS);
    return handBack(ctx, waiting);
  }
  const requested = await apply(
    ctx,
    backing,
    {
      type: "HANDBACK_REQUESTED",
      batchId: run.batchId,
      at: ctx.ports.now(),
      facts: facts.transition,
    },
    (record) => ({
      step: "handback-sending",
      deadline: pendingOf(record)?.deadline ?? null,
      writeSent: false,
    }),
  );
  if (requested.result.outcome !== "rejected") return sendHandback(ctx, requested.run);
  const refused = requested.result.reasons;
  const last = facts.transition.lastStripeEventAt;
  if (
    refused.every((reason) => reason === "recent_stripe_activity") &&
    last !== null &&
    run.handbackTries < HANDBACK_SETTLE_TRIES
  ) {
    // The try is saved before the wait, so a crash mid-wait still spends it.
    const waiting: RunRecord = { ...backing, handbackTries: run.handbackTries + 1 };
    await ctx.ports.save(waiting);
    await sleepPast(ctx, last + ctx.policy.eventSettleSeconds);
    return handBack(ctx, waiting);
  }
  return needsOperator(ctx, backing, "handback-refused", refused);
}

/** The handback's write, then its outcome. A handback is never aborted. */
async function sendHandback<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  const write = pendingWrite(run.ownership);
  if (write === null) return needsOperator(ctx, run, "handback-not-pending");
  const sent = await deliver(ctx, run, write);
  if (sent.kind === "stop") return sent;
  return settleHandback(ctx, sent.run);
}

async function settleHandback<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  const { ownership } = run;
  if (ownership.state === "conflict")
    return needsOperator(ctx, run, "ownership-conflict", [ownership.conflict.reason]);
  if (ownership.state !== "rails_owned") {
    ctx.ports.alert("handover-handback-not-landed", { customerId: run.customerId });
    return needsOperator(ctx, run, "handback-not-landed", [ownership.state]);
  }
  const from = run.flipAt;
  const to = ownership.timeline.at(-1)?.since;
  if (from === null || to === undefined) return needsOperator(ctx, run, "window-unknown");
  return finish(ctx, run, {
    kind: "handed-back",
    holds: run.holds,
    window: { from, to },
    gapSeconds: to - from,
    handbackTries: run.handbackTries,
  });
}

/** A resumed sending step: what went out before the crash is read back first. */
function resumeSending<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  const write = pendingWrite(run.ownership);
  const handback = run.step === "handback-sending";
  if (write === null) return handback ? settleHandback(ctx, run) : settleHandover(ctx, run, []);
  return withLive(ctx, run, async (live) => {
    if (classify(live.marker, write) !== "absent") {
      const seen = await observe(ctx, run, live);
      if (seen.kind === "stop") return seen;
      return handback ? settleHandback(ctx, seen.run) : settleHandover(ctx, seen.run, []);
    }
    // Not landed: a handover goes through L1 again with fresh facts (deliver runs it).
    return handback ? sendHandback(ctx, run) : sendHandover(ctx, run);
  });
}

/** Pick up a saved run where it stopped. Every branch reads live state before acting. */
function resume<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  const { ownership } = run;
  if (ownership.state === "conflict")
    return needsOperator(ctx, run, "ownership-conflict", [ownership.conflict.reason]);
  switch (run.step) {
    case "started":
      return ownership.state === "rails_owned"
        ? request(ctx, run)
        : needsOperator(ctx, run, "not-rails-owned", [ownership.state]);
    case "requested":
      return ownership.state === "handover_pending"
        ? sendHandover(ctx, run)
        : settleHandover(ctx, run, []);
    case "write-sending":
    case "handback-sending":
      return resumeSending(ctx, run);
    case "committed":
    case "adopting":
      // A committed adoption is idempotent: a re-run returns already-adopted.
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

/** A fresh run on a customer the runner has seen before: sync with the live marker first. */
async function startOn<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  await ctx.ports.save(run);
  return withLive(ctx, run, async (live) => {
    const seen = await observe(ctx, run, live);
    if (seen.kind === "stop") return seen;
    return resume(ctx, seen.run);
  });
}

/**
 * Move one customer to CourseBuilder, or resume this batch's run for it. The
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
  const fresh = {
    format: RUN_RECORD_FORMAT,
    customerId: input.customerId,
    batchId: input.batchId,
    step: "started",
    flipAt: null,
    deadline: null,
    writeSent: false,
    holds: [],
    handbackTries: 0,
    outcome: null,
  } as const;
  const saved = await ports.load();
  if (saved !== null) {
    if (saved.customerId !== input.customerId || saved.ownership.customerId !== input.customerId)
      throw new Error("The run record is another customer's");
    if (saved.batchId === input.batchId) {
      if (saved.step === "done" && saved.outcome !== null) return saved.outcome;
      const resumed = await resume(ctx, saved);
      return resumed.kind === "stop" ? resumed.outcome : stopped(ctx, resumed.run);
    }
    // Another batch's run is unfinished: never start over it.
    if (saved.step !== "done")
      return { kind: "needs-operator", reason: "unfinished-run", reasons: [saved.batchId] };
    // The machine record carries on, so generations and keys are never reused.
    const next = await startOn(ctx, { ...fresh, ownership: saved.ownership });
    return next.kind === "stop" ? next.outcome : stopped(ctx, next.run);
  }
  const live = await readLiveOrNull(ctx);
  if (live === null) {
    ports.alert("handover-marker-unreadable", { customerId: input.customerId });
    return { kind: "needs-operator", reason: "marker-unreadable", reasons: [] };
  }
  // The watermark is Stripe's time for the read, never CourseBuilder's clock.
  const created = createOwnershipRecord({
    customerId: input.customerId,
    marker: live.marker,
    at: live.landedAt,
  });
  const run: RunRecord = { ...fresh, ownership: created.record };
  await ports.save(run);
  for (const effect of created.effects)
    if (effect.type === "alert")
      ports.alert(`ownership-${effect.code}`, { customerId: input.customerId });
  const result = await resume(ctx, run);
  return result.kind === "stop" ? result.outcome : stopped(ctx, result.run);
}

/** A phase that returned without an outcome is a bug in the loop: stop for the desk. */
async function stopped<A>(ctx: Ctx<A>, run: RunRecord): Promise<RunOutcome> {
  const result = await needsOperator(ctx, run, "no-outcome");
  return result.kind === "stop"
    ? result.outcome
    : { kind: "needs-operator", reason: "no-outcome", reasons: [] };
}
