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
//   3. every marker write (handover, handback, fence) goes through `deliver`: a
//      live read first, and only a marker that routes like CB's confirmed timeline
//      at an older generation is written over; the deadline is checked again after
//      the record is saved, `key_in_use` and `rate_limited` back off, and an unknown
//      outcome is read back live, never assumed. Any read that isn't that goes to
//      the machine, which commits it, ignores it or raises the conflict;
//   4. at flipAt (re-sleeping after an early wake), adopt with the live ownership
//      read, then read back;
//   5. adoption held or facts unreadable after the marker landed → alert, then
//      HANDBACK_REQUESTED, waiting out the settle guard our own write trips. A
//      handback is never aborted: its reads and facts are retried (bounded) until
//      its deadline, then one last read, then the run stops for the desk;
//   6. a flip that settles as not landed after a write went out gets one last
//      live read at flipAt plus the marker cache; a landing then is the desk's.
//
// A resume reads live first and hands the read to the machine; a write is sent
// again only while the flip is still pending, a resumed handback re-runs its
// guards, and a fence left by a crash is sent or dropped before anything else.
//
// `runPlannedHandback` is the deliberate inverse for an adopted team (canary 0's
// proof, chunk 4): the same handback phase, then at the handback's flipAt the
// store's release, then a separate read-back of the release.
//
// The record is one file per customer: the machine record survives across runs,
// so issued generations and idempotency keys are never reused. It is saved durably
// before every effect, so a crashed run resumes from it and never repeats a write.
import { randomBytes } from "node:crypto";
import { open, readdir, readFile, rename, unlink } from "node:fs/promises";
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
} from "@egghead/core/owner-timeline";

/** L1 runs, and the write goes, this long before the write deadline. */
export const SEND_MARGIN_SECONDS = 2 * 60;
/** Wait before retrying a write Stripe refused as `key_in_use` or `rate_limited`. */
export const WRITE_BACKOFF_SECONDS = 5;
/** Wait between retries of a handback's live read or facts. */
export const HANDBACK_RETRY_SECONDS = 15;
/** A pending handback's reads and facts: at most this many retries, whatever the clock does. */
export const HANDBACK_RETRY_LIMIT = 60;
/** Waiting out `recent_stripe_activity` for a handback: give up after this many tries. */
const HANDBACK_SETTLE_TRIES = 3;
/** Unreadable facts before a handback request: give up after this many retries. */
const HANDBACK_FACTS_TRIES = 3;
/** Sleeps that wake early are retried this many times before the run stops. */
const EARLY_WAKE_TRIES = 5;
/** Live reads, each after waiting out Stripe's lag, before Stripe's time reaches a flip. */
const STRIPE_FLIP_TRIES = 5;
export const RUN_RECORD_FORMAT = "egghead-handover-run/v1";
/** The Stripe client's timeout for every request, a live read or a marker write. */
export const STRIPE_REQUEST_TIMEOUT_SECONDS = 10;
/**
 * How long after `sendSavedAt` a send saved but never answered is settled (B7,
 * loop r4): the post-save live read's full timeout, then the write's, plus slack.
 */
export const SEND_SETTLE_SECONDS = 2 * STRIPE_REQUEST_TIMEOUT_SECONDS + 5;

// ---------------------------------------------------------------------------
// Ports

/** What a preview or adoption reports; the handover store's results fit this. */
export type PreviewResult =
  | { readonly status: "would-adopt" }
  | { readonly status: "held"; readonly holds: readonly string[] }
  | { readonly status: "already-adopted" | "not-mapped" };
export type AdoptOutcome =
  | {
      readonly status: "adopted" | "already-adopted";
      readonly subscriptionId: string;
      /** The store's own stamp from the adopting transaction, epoch seconds (r4 B1). */
      readonly adoptedAt: number;
    }
  | { readonly status: "held"; readonly holds: readonly string[] }
  | { readonly status: "not-owner" | "not-mapped" };

export type Gathered<A> =
  | { readonly ok: true; readonly transition: TransitionFacts; readonly adoption: A }
  | { readonly ok: false; readonly missing: string };

/**
 * The live customer marker and Stripe's time for the read (its response `Date`),
 * null when Stripe gave none. A read without a time can't be ordered against
 * others, so the loop treats it as unreadable.
 */
export type LiveMarker = { readonly marker: OwnerMarker; readonly landedAt: number | null };
type TimedMarker = { readonly marker: OwnerMarker; readonly landedAt: number };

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
  /**
   * A planned handback's release (the handover store's `releaseHandedOver`), with
   * Stripe's period end read fresh by the caller. Ownership is read live inside.
   */
  readonly release: (
    readOwnership: () => Promise<{ owner: "rails" | "cb"; stripeCustomerId: string }>,
  ) => Promise<ReleaseOutcome>;
  /**
   * A planned handback, right before it asks for its flip: why it has to stay where it is,
   * or who has come and gone here since the move. Never asked once a marker went out.
   */
  readonly beforeHandback: () => Promise<BeforeHandback>;
  /** The same people, read again once the team is released; null when it can't. */
  readonly peopleSinceMove: () => Promise<PeopleSinceMove | null>;
  /** What a release must restore, read before it; null unless the row is adopted (r4 B2). */
  readonly restorationSet: () => Promise<RestorationSet | null>;
  /** The separate read-back after a release, against the set read before it. */
  readonly readBackRelease: (expected: RestorationSet | null) => Promise<ReleaseFacts>;
  /** The customer's record, across runs. */
  readonly load: () => Promise<RunRecord | null>;
  /** Durable before it resolves (fsync). Runs before every effect. */
  readonly save: (run: RunRecord) => Promise<void>;
  /** Value-free: codes and opaque ids only. */
  readonly alert: (code: string, detail: Record<string, string | number>) => void;
};

export type ReleaseOutcome =
  | { readonly status: "released" | "already-released" }
  | { readonly status: "held"; readonly holds: readonly string[] }
  | { readonly status: "not-adopted" | "not-owner" };
/** Who has come to the team here since its move, and who has gone; the hash says who. */
export type PeopleSinceMove = {
  readonly added: number;
  readonly takenOff: number;
  readonly sha256: string;
};
export type BeforeHandback =
  | { readonly ok: true; readonly people: PeopleSinceMove }
  | { readonly ok: false; readonly holds: readonly string[] };
/**
 * Whom a released team lost and got back, counted after the release. `changed`: they aren't
 * the ones counted before the marker went out. `unread`: nobody could say.
 */
export const PEOPLE_CHECKS = ["as-asked", "changed", "unread"] as const;
export type PeopleReleased = {
  readonly added: number;
  readonly takenOff: number;
  readonly check: (typeof PEOPLE_CHECKS)[number];
};
/** A release's restoration set: ids only, so it is value-free on the record (r4 B2). */
export type RestorationSet = {
  readonly grantIds: readonly string[];
  readonly membershipIds: readonly string[];
};

/** What a release read-back shows; a planned handback proves nothing unless all are true. */
export type ReleaseFacts = {
  readonly rowReleased: boolean;
  readonly importedGrantsReopened: boolean;
  readonly memberFlagsRestored: boolean;
};

/** Outcomes the desk must clear before this customer gets a new batch. */
export const DESK_STOP_KINDS = [
  "needs-operator",
  "readback-mismatch",
  "handed-back",
  "release-mismatch",
] as const;
export type DeskStop = Extract<RunOutcome, { kind: (typeof DESK_STOP_KINDS)[number] }>;
export function isDeskStop(outcome: RunOutcome): outcome is DeskStop {
  return DESK_STOP_KINDS.some((kind) => kind === outcome.kind);
}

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
  | "releasing"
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
  /**
   * Cancelled with no write sent: nothing reached Stripe but a harmless fence.
   * `send-unconfirmed` among the reasons: a send was saved but never answered (a
   * crash), and the read after flipAt shows it did not land.
   */
  | { readonly kind: "aborted-before-write"; readonly reasons: readonly string[] }
  /** A write left and the flip settled back, confirmed by a live read after flipAt. */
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
  /**
   * A planned handback landed and the store released the team. `released` only
   * when every read-back fact is true; otherwise `release-mismatch`, for the desk.
   */
  | {
      readonly kind: "released" | "release-mismatch";
      /** The handback flip's marker generation. */
      readonly generation: number;
      readonly flipAt: number;
      readonly facts: ReleaseFacts;
      readonly people: PeopleReleased;
    }
  | {
      readonly kind: "needs-operator";
      readonly reason: string;
      readonly reasons: readonly string[];
    };

/** A run moves a customer to CourseBuilder, or hands an adopted one back on purpose. */
export type RunPurpose = "handover" | "planned-handback";

/** The canary step a run is for: saved with it, so a resume can't change it (chunk 3 r2 item 2). */
export const RUN_ROLES = ["canary-0", "canary-1", "next"] as const;
export type RunRole = (typeof RUN_ROLES)[number];

/** Which side the access read is on, as the operator stated it for the run (item 12). */
export type AccessReadSide = "cb" | "rails";

/**
 * Stops that moved nothing and saved nothing (chunk 3 r2 item 15): the ask
 * doesn't fit the record, so the caller refuses, with no run receipt.
 */
export const NOTHING_MOVED = [
  "subscription-mismatch",
  "batch-purpose-mismatch",
  "batch-role-mismatch",
  "read-side-mismatch",
  "no-handover-record",
  "unfinished-run",
  "desk-hold",
] as const;

export function movedNothing(outcome: RunOutcome): boolean {
  return (
    outcome.kind === "needs-operator" && NOTHING_MOVED.some((reason) => reason === outcome.reason)
  );
}

/**
 * One finished batch on this customer's record. Receipts count only when they
 * match an entry (chunk 3 r1 item 3), so the record keeps every batch's.
 */
export type RunHistoryEntry = {
  readonly batchId: string;
  readonly generation: number;
  /** A run's outcome, or a confirmed renewal of the adoption (chunk 3 r2 item 3). */
  readonly outcome: RunOutcome["kind"] | "renewal-confirmed";
  /** What the batch was asked to be (chunk 3 r2 item 2): proofs bind to it. */
  readonly role: RunRole;
  readonly purpose: RunPurpose | "confirm-renewal";
  /** The renewal's paid invoice, on a renewal entry only. */
  readonly invoiceId?: string | undefined;
  /** What the renewal judge read, on a renewal entry only: its receipt is rebuilt from it (r3 B4). */
  readonly renewal?:
    | {
        readonly invoicePeriodStart: number;
        readonly rowPeriodEnd: number;
        readonly stripePeriodEnd: number;
      }
    | undefined;
  /** When adoption committed, on an adoption's entry only (r3 B2): the renewal judge's source. */
  readonly adoptedAt?: number | undefined;
  /**
   * A resumed --next carried on without re-judging canary 1's renewal (r3 B1):
   * saved so a rebuilt receipt says so too (final r1). Absent means false.
   */
  readonly renewalJudgedAtStart?: true | undefined;
};

export type RunRecord = {
  readonly format: typeof RUN_RECORD_FORMAT;
  readonly customerId: string;
  /** The run this step and outcome belong to. A new batch starts a new run on the same record. */
  readonly batchId: string;
  /** The team's Stripe subscription: one per customer, since the marker is customer-wide. */
  readonly subscriptionId: string;
  readonly purpose: RunPurpose;
  /** The canary step this batch is for, saved at its start. */
  readonly role: RunRole;
  readonly accessReadSide: AccessReadSide;
  readonly step: RunStep;
  readonly ownership: OwnershipRecord;
  /** The handover's flipAt, saved with the accepted request. */
  readonly flipAt: number | null;
  /** The current pending flip's write deadline, saved with the accepted request. */
  readonly deadline: number | null;
  /** A marker write for this run's current flip is about to leave (saved before the send). */
  readonly writeSent: boolean;
  /** A marker write for this run's current flip left: Stripe answered or the request failed. */
  readonly writeLeft: boolean;
  /** When this flip's send was saved, so a resume lets a request still in flight settle first (B7). */
  readonly sendSavedAt: number | null;
  /** A dropped write's live read is owed; a resume takes it before anything else (B3). */
  readonly pendingLiveRead: boolean;
  /** Why the handover flip was aborted, saved with the abort so a resume reports it. */
  readonly abortReasons: readonly string[];
  /** Why adoption didn't happen after the marker landed, for the handback outcome. */
  readonly holds: readonly string[];
  readonly handbackTries: number;
  readonly outcome: RunOutcome | null;
  /** Every finished batch, oldest first, carried across batches. */
  readonly history: readonly RunHistoryEntry[];
  /**
   * This batch's restoration set, saved before its release (r4 B2): a resume or
   * a rebuilt receipt reads the release back against it. Fresh per batch.
   */
  readonly restore?: RestorationSet | undefined;
  /** Who had come and gone here when this batch's handback was asked for. */
  readonly people?: PeopleSinceMove | undefined;
  /** The sha256 of the reviewed team list this batch was picked from. */
  readonly teamsSha256?: string | undefined;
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
  ...(["released", "release-mismatch"] as const).map((kind) =>
    z
      .object({
        kind: z.literal(kind),
        generation: z.number(),
        flipAt: z.number(),
        facts: z
          .object({
            rowReleased: z.boolean(),
            importedGrantsReopened: z.boolean(),
            memberFlagsRestored: z.boolean(),
          })
          .strict(),
        people: z
          .object({
            added: z.number().int().nonnegative(),
            takenOff: z.number().int().nonnegative(),
            check: z.enum(PEOPLE_CHECKS),
          })
          .strict(),
      })
      .strict(),
  ),
  z.object({ kind: z.literal("needs-operator"), reason: z.string(), reasons }).strict(),
]);
const runRecordSchema: z.ZodType<RunRecord> = z
  .object({
    format: z.literal(RUN_RECORD_FORMAT),
    customerId: z.string().regex(/^cus_[A-Za-z0-9_]+$/),
    batchId: z.string().min(1),
    subscriptionId: z.string().regex(/^sub_[A-Za-z0-9_]+$/),
    purpose: z.enum(["handover", "planned-handback"]),
    role: z.enum(RUN_ROLES),
    accessReadSide: z.enum(["cb", "rails"]),
    step: z.enum([
      "started",
      "requested",
      "write-sending",
      "committed",
      "adopting",
      "handing-back",
      "handback-sending",
      "releasing",
      "done",
    ]),
    ownership: ownershipRecordSchema,
    flipAt: z.number().nullable(),
    deadline: z.number().nullable(),
    writeSent: z.boolean(),
    writeLeft: z.boolean(),
    // Defaults for records saved before these fields (loop r4); none exist in production.
    sendSavedAt: z.number().nullable().default(null),
    pendingLiveRead: z.boolean().default(false),
    abortReasons: reasons,
    holds: reasons,
    handbackTries: z.number().int().nonnegative(),
    outcome: outcomeSchema.nullable(),
    restore: z
      .object({
        grantIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,191}$/)).max(1000),
        membershipIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,191}$/)).max(1000),
      })
      .strict()
      .optional(),
    people: z
      .object({
        added: z.number().int().nonnegative(),
        takenOff: z.number().int().nonnegative(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .strict()
      .optional(),
    teamsSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    history: z.array(
      z
        .object({
          batchId: z.string().min(1),
          generation: z.number().int().nonnegative(),
          outcome: z.enum([
            "adopted",
            "readback-mismatch",
            "held-before-marker",
            "aborted-before-write",
            "write-not-landed",
            "handed-back",
            "released",
            "release-mismatch",
            "needs-operator",
            "renewal-confirmed",
          ]),
          role: z.enum(RUN_ROLES),
          purpose: z.enum(["handover", "planned-handback", "confirm-renewal"]),
          invoiceId: z
            .string()
            .regex(/^in_[A-Za-z0-9_]+$/)
            .optional(),
          renewal: z
            .object({
              invoicePeriodStart: z.number().int().nonnegative(),
              rowPeriodEnd: z.number().int().nonnegative(),
              stripePeriodEnd: z.number().int().nonnegative(),
            })
            .strict()
            .optional(),
          adoptedAt: z.number().int().nonnegative().optional(),
          renewalJudgedAtStart: z.literal(true).optional(),
        })
        .strict(),
    ),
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
      const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
      const handle = await open(temp, "wx", 0o600);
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

export type RunLock = { readonly release: () => Promise<void> };

/**
 * The customer's lock for a whole run (ruling J): one file in the state folder,
 * created with O_EXCL, so two runs on one customer can't both issue the same
 * generation. A lock already there refuses (null): it may be a live run, and a
 * stale one, left by a crash, is the desk's to remove. It is never stolen.
 */
export function acquireRunLock(dir: string, customerId: string): Promise<RunLock | null> {
  return acquireLock(path.join(dir, `handover-run-${customerId}.lock`));
}

/**
 * The runner's own lock (chunk 3 r1 item 2): one per canonical root, held from
 * reading the receipts to writing the last one, so two runs can't both pass the
 * canary gate on the same history. Same rules: O_EXCL, refused when held, never stolen.
 */
export function acquireRunnerLock(dir: string): Promise<RunLock | null> {
  return acquireLock(path.join(dir, "handover-runner.lock"));
}

async function acquireLock(file: string): Promise<RunLock | null> {
  let handle;
  try {
    handle = await open(file, "wx", 0o600);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "EEXIST") return null;
    throw error;
  }
  try {
    await handle.writeFile(`${JSON.stringify({ pid: process.pid })}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return { release: () => unlink(file) };
}

/** A run record that won't parse, or names another customer than its file (chunk 3 r2 item 4). */
export class RootCorruptError extends Error {
  constructor() {
    super("A run record in the state folder is corrupt");
  }
}

function parseListed(name: string, text: string): RunRecord {
  let run: RunRecord;
  try {
    run = parseRunRecord(text);
  } catch {
    throw new RootCorruptError();
  }
  if (`handover-run-${run.customerId}.json` !== name) throw new RootCorruptError();
  return run;
}

/**
 * Every customer's run record in the state folder: the canary gate's liveness
 * check. A record that won't parse, or whose customer isn't its file's, throws
 * RootCorruptError: a copied record must never prove another customer's run.
 */
export async function listRunRecords(dir: string): Promise<readonly RunRecord[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return [];
    throw error;
  }
  const files = names.filter((name) => /^handover-run-cus_[A-Za-z0-9_]+\.json$/.test(name));
  return Promise.all(
    files.map(async (name) => parseListed(name, await readFile(path.join(dir, name), "utf8"))),
  );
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
const seedUnreadable = (): null => null;
const isWrite = (effect: OwnershipEffect): effect is WriteEffect => effect.type === "write_marker";
const isRead = (effect: OwnershipEffect) => effect.type === "read_live_marker";

type Ctx<A> = {
  readonly ports: RunnerPorts<A>;
  readonly policy: OwnershipPolicy;
  readonly renewalJudgedAtStart: boolean;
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

/** The outstanding fence's write, rebuilt from the saved record (a crash between a cancel and its send). */
function fenceWrite(record: OwnershipRecord): WriteEffect | null {
  const { fence } = record;
  if (fence === null) return null;
  return {
    type: "write_marker",
    customerId: record.customerId,
    generation: fence.generation,
    timeline: fence.timeline,
    metadata: ownerMarkerMetadata(fence.timeline, fence.generation),
    idempotencyKey: ownerMarkerIdempotencyKey(record.customerId, fence.generation, fence.keyNonce),
    notAfter: fence.notAfter,
  };
}

/**
 * What a live marker says about one of our writes (ruling A):
 * - `landed`: it holds exactly this write;
 * - `absent`: it routes exactly like the timeline CB last confirmed (no marker counts
 *   as rails from the start) and is older than this write and than anything we
 *   issued, so sending the write changes only what we meant to change;
 * - `foreign`: anything else: unrecognized, another timeline, or a generation at or
 *   above ours. Only the machine judges it; the loop never writes over it. A
 *   required fence (over a cancelled write that landed) therefore never retries
 *   over that write: the machine sees it, and the desk gets the conflict.
 */
function classify(
  live: OwnerMarker,
  write: WriteEffect,
  record: OwnershipRecord,
): "landed" | "absent" | "foreign" {
  if (live.source === "unrecognized") return "foreign";
  if (
    live.source === "explicit" &&
    live.generation === write.generation &&
    sameTimeline(live.timeline, write.timeline)
  )
    return "landed";
  if (
    sameTimeline(live.timeline, record.timeline) &&
    live.generation < write.generation &&
    live.generation <= record.issuedGeneration
  )
    return "absent";
  return "foreign";
}

/** A live read with Stripe's time. A read without one can't be ordered: unreadable. */
async function readLiveOrNull<A>(ctx: Ctx<A>): Promise<TimedMarker | null> {
  let live: LiveMarker;
  try {
    live = await ctx.ports.readLive();
  } catch {
    return null;
  }
  const { landedAt } = live;
  return landedAt === null ? null : { marker: live.marker, landedAt };
}

async function gatherOrMissing<A>(ctx: Ctx<A>): Promise<Gathered<A>> {
  try {
    return await ctx.ports.gather();
  } catch {
    return { ok: false, missing: "facts-unreadable" };
  }
}

/** Sleep until `at`, again if the timer woke early. False when it never got there. */
/**
 * Wait, bounded, until a live read's own Stripe time is at or past `at` (chunk 3
 * r2 item 9): ownership is decided in Stripe's time, never only ours, so a
 * runner clock running ahead can't decide a flip early. Null once it is; else
 * why not, for the desk.
 */
async function stripePast<A>(ctx: Ctx<A>, at: number, tries = 0): Promise<string | null> {
  const live = await readLiveOrNull(ctx);
  if (live !== null && live.landedAt >= at) return null;
  if (tries >= STRIPE_FLIP_TRIES)
    return live === null ? "stripe-time-unreadable" : "stripe-time-before-flip";
  const behind = live === null ? WRITE_BACKOFF_SECONDS : Math.max(1, at - live.landedAt);
  await ctx.ports.sleepUntil(ctx.ports.now() + behind);
  return stripePast(ctx, at, tries + 1);
}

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

async function finish<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  outcome: RunOutcome,
  extra: Pick<RunHistoryEntry, "adoptedAt"> = {},
): Promise<Step> {
  const entry: RunHistoryEntry = {
    batchId: run.batchId,
    generation: run.ownership.generation,
    outcome: outcome.kind,
    role: run.role,
    purpose: run.purpose,
    ...extra,
    ...(ctx.renewalJudgedAtStart ? { renewalJudgedAtStart: true as const } : {}),
  };
  await ctx.ports.save({ ...run, step: "done", outcome, history: [...run.history, entry] });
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
 * read is retried (bounded by count and by its deadline; a handback is never given
 * up early); anywhere else it stops the run, fail closed.
 */
async function withLive<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  then: (live: TimedMarker) => Promise<Step>,
  tries = 0,
): Promise<Step> {
  const live = await readLiveOrNull(ctx);
  if (live !== null) return then(live);
  ctx.ports.alert("handover-marker-unreadable", { customerId: run.customerId });
  const pending = pendingOf(run.ownership);
  if (run.ownership.state === "handback_pending" && pending !== null)
    return retryHandback(ctx, run, pending.deadline, tries, "marker-unreadable", (next) =>
      withLive(ctx, run, then, next),
    );
  return needsOperator(ctx, run, "marker-unreadable");
}

/**
 * One more try for a pending handback (ruling G): at most HANDBACK_RETRY_LIMIT
 * tries, so a clock that never moves can't spin, and the last sleep ends at the
 * deadline, so the final try happens there rather than up to a retry early.
 */
async function retryHandback<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  deadline: number,
  tries: number,
  why: string,
  again: (tries: number) => Promise<Step>,
): Promise<Step> {
  const now = ctx.ports.now();
  if (tries >= HANDBACK_RETRY_LIMIT || now >= deadline) return handbackNotLanded(ctx, run, [why]);
  await ctx.ports.sleepUntil(Math.min(now + HANDBACK_RETRY_SECONDS, deadline));
  return again(tries + 1);
}

/** A live read fed to the machine, which judges it (landed, in sync, foreign). */
async function observe<A>(ctx: Ctx<A>, run: RunRecord, live: TimedMarker): Promise<Step> {
  // A live read was taken: any owed one is paid.
  const seen = await apply(
    ctx,
    { ...run, pendingLiveRead: false },
    {
      type: "MARKER_OBSERVED",
      source: "live_read",
      marker: live.marker,
      at: ctx.ports.now(),
      landedAt: live.landedAt,
    },
  );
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

/**
 * A read that is not `absent` for `write` goes to the machine. If the write is
 * still wanted afterwards, the marker moved past it: a pending handover is
 * aborted, a pending handback stops for the desk, and a fence is dropped (the
 * machine reads live again). None of them is written over the marker.
 */
async function judge<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  write: WriteEffect,
  live: TimedMarker,
): Promise<Step> {
  const seen = await observe(ctx, run, live);
  if (seen.kind === "stop") return seen;
  const after = seen.run;
  const pending = pendingOf(after.ownership);
  if (pending !== null && pending.generation === write.generation) {
    if (after.ownership.state === "handover_pending")
      return abortPending(ctx, after, ["marker-moved"]);
    return handbackNotLanded(ctx, after, ["marker-moved"]);
  }
  if (after.ownership.fence?.generation === write.generation) return dropped(ctx, after, write);
  return carryOn(after);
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

/** Anything but `would-adopt` holds, `held` with no reasons included (ruling E). */
export function previewHolds(preview: PreviewResult): readonly string[] {
  if (preview.status === "would-adopt") return [];
  if (preview.status !== "held") return [preview.status];
  return preview.holds.length > 0 ? preview.holds : ["held"];
}

function sendingStep(run: RunRecord): RunStep {
  if (run.ownership.state === "handback_pending") return "handback-sending";
  if (run.ownership.state === "handover_pending") return "write-sending";
  return run.step;
}

/**
 * Send one marker write the machine asked for: a pending flip's or a fence.
 * A handover send needs a passing L1 first, every time. Then a live read: only a
 * marker on which the write is `absent` is written over (ruling A). The deadline
 * is checked again after the save, right before the request leaves.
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
  // Saved before the live read (B2), so the read sits right before the request.
  const sending: RunRecord = {
    ...run,
    step: sendingStep(run),
    writeSent: run.writeSent || ownWrite,
    sendSavedAt: ownWrite ? ctx.ports.now() : run.sendSavedAt,
  };
  await ctx.ports.save(sending);
  // Nothing left: the record says so (ruling I), so it can't report a write that never went.
  const unsent: RunRecord = { ...sending, writeSent: run.writeSent, sendSavedAt: run.sendSavedAt };
  if (past()) return dropped(ctx, unsent, write);
  return withLive(ctx, unsent, async (before) => {
    if (classify(before.marker, write, run.ownership) !== "absent")
      return judge(ctx, unsent, write, before);
    // Past the window by either clock: ours, or Stripe's on the read just taken (PR 189 M4).
    const pastInStripeTime = write.notAfter !== null && before.landedAt >= write.notAfter;
    if (past() || pastInStripeTime) return dropped(ctx, unsent, write);
    const response = await ctx.ports.writeMarker(write).catch(noResponse);
    const left: RunRecord = ownWrite ? { ...sending, writeLeft: true } : sending;
    if (ownWrite) await ctx.ports.save(left);
    if (response.status === "ok" && response.landedAt !== null)
      return observe(ctx, left, { marker: response.marker, landedAt: response.landedAt });
    const failure: MarkerWriteFailure = response.status === "ok" ? "timeout" : response.failure;
    if (failure === "key_in_use" || failure === "rate_limited")
      await ctx.ports.sleepUntil(ctx.ports.now() + WRITE_BACKOFF_SECONDS);
    // Never assume an unknown outcome: read the marker back before deciding.
    return withLive(ctx, left, (after) =>
      classify(after.marker, write, left.ownership) === "absent"
        ? notLanded(ctx, left, write, failure, 0)
        : judge(ctx, left, write, after),
    );
  });
}

/** The write's deadline passed unsent: tell the machine, which asks for a live read. */
async function dropped<A>(ctx: Ctx<A>, run: RunRecord, write: WriteEffect): Promise<Step> {
  // The read is owed with the drop in one save, so a crash before it still takes it (B3).
  const result = await apply(
    ctx,
    run,
    { type: "WRITE_DROPPED", generation: write.generation, at: ctx.ports.now() },
    () => ({ pendingLiveRead: true }),
  );
  return drive(ctx, result.run, result.result.effects);
}

async function failWrite<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  write: WriteEffect,
  failure: MarkerWriteFailure,
  facts: TransitionFacts | null,
): Promise<Step> {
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
 * The live read shows the write absent. A fence's failure goes to the machine as
 * is: the read just now was in sync and below it, and the retry reads again before
 * it goes. A pending flip's goes with fresh facts and a live read taken after them
 * (ruling B), so a write that landed meanwhile is committed, never fenced.
 * Unreadable facts abort a handover (abort reads live first) and are retried for
 * a handback.
 */
async function notLanded<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  write: WriteEffect,
  failure: MarkerWriteFailure,
  tries: number,
): Promise<Step> {
  const pending = pendingOf(run.ownership);
  if (pending === null || pending.generation !== write.generation)
    return failWrite(ctx, run, write, failure, null);
  const gathered = await gatherOrMissing(ctx);
  if (!gathered.ok) {
    if (run.ownership.state === "handover_pending")
      return abortPending(ctx, run, [gathered.missing]);
    return retryHandback(ctx, run, pending.deadline, tries, gathered.missing, (next) =>
      withLive(
        ctx,
        run,
        (again) =>
          classify(again.marker, write, run.ownership) === "absent"
            ? notLanded(ctx, run, write, failure, next)
            : judge(ctx, run, write, again),
        next,
      ),
    );
  }
  return withLive(
    ctx,
    run,
    (fresh) =>
      classify(fresh.marker, write, run.ownership) === "absent"
        ? failWrite(ctx, run, write, failure, {
            ...gathered.transition,
            liveMarker: fresh.marker,
          })
        : judge(ctx, run, write, fresh),
    tries,
  );
}

/**
 * Cancel a handover flip that is still pending. The live read goes to the machine
 * first: a write that landed after an earlier absent read is committed, never
 * fenced. The reasons are saved with the abort, so a resume reports them.
 */
async function abortPending<A>(ctx: Ctx<A>, run: RunRecord, why: readonly string[]): Promise<Step> {
  return withLive(ctx, run, async (live) => {
    const seen = await observe(ctx, run, live);
    if (seen.kind === "stop") return seen;
    if (seen.run.ownership.state !== "handover_pending") return settleHandover(ctx, seen.run, why);
    const aborted = await apply(
      ctx,
      seen.run,
      {
        type: "ABORT_REQUESTED",
        at: ctx.ports.now(),
        reason: "L1 re-check failed",
        liveMarker: live.marker,
      },
      () => ({ abortReasons: why }),
    );
    if (aborted.result.outcome === "rejected")
      return needsOperator(ctx, aborted.run, "abort-rejected", aborted.result.reasons);
    const settled = await drive(ctx, aborted.run, aborted.result.effects);
    if (settled.kind === "stop") return settled;
    return settleHandover(ctx, settled.run);
  });
}

/**
 * Where a handover flip ended. Committed → adopt at flipAt. Settled back on
 * Rails → if a write may have gone out, one last live read at flipAt plus the
 * marker cache (ruling F), so a late landing stops for the desk, never a silent
 * CB owner and never a late adoption.
 */
async function settleHandover<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  extra: readonly string[] = [],
): Promise<Step> {
  const { ownership } = run;
  if (ownership.state === "conflict")
    return needsOperator(ctx, run, "ownership-conflict", [ownership.conflict.reason]);
  if (ownership.state === "cb_owned") return adoptAtFlip(ctx, { ...run, step: "committed" }, false);
  if (ownership.state !== "rails_owned") return needsOperator(ctx, run, "flip-unsettled");
  const why = [...new Set([...run.abortReasons, ...extra])];
  if (!run.writeSent) return finish(ctx, run, { kind: "aborted-before-write", reasons: why });
  if (run.flipAt === null) return needsOperator(ctx, run, "flip-time-unknown");
  if (!(await sleepPast(ctx, run.flipAt + ctx.policy.markerCacheTtlSeconds)))
    return needsOperator(ctx, run, "grace-read-early");
  return withLive(ctx, run, async (live) => {
    const seen = await observe(ctx, run, live);
    if (seen.kind === "stop") return seen;
    const after = seen.run;
    const settled = after.ownership;
    if (settled.state === "conflict")
      return needsOperator(ctx, after, "ownership-conflict", [settled.conflict.reason]);
    if (settled.state !== "rails_owned")
      return needsOperator(ctx, after, "landed-after-settle", [settled.state]);
    // Saved before the send but never answered (a crash): it may or may not have left.
    if (!after.writeLeft)
      return finish(ctx, after, {
        kind: "aborted-before-write",
        reasons: [...why, "send-unconfirmed"],
      });
    return finish(ctx, after, {
      kind: "write-not-landed",
      reasons: why.length > 0 ? why : ["not-confirmed"],
    });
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

/**
 * §2 step 6: at flipAt, adopt with the live ownership read on every attempt, then
 * read back. `resumed` is a run that crashed inside this step: its adoption may
 * already have committed, so unreadable facts stop for the desk (ruling D).
 */
async function adoptAtFlip<A>(ctx: Ctx<A>, run: RunRecord, resumed: boolean): Promise<Step> {
  const { flipAt } = run;
  if (flipAt === null) return needsOperator(ctx, run, "flip-time-unknown");
  const adopting: RunRecord = { ...run, step: "adopting" };
  await ctx.ports.save(adopting);
  // Adopting before flipAt would read Rails as the owner and hand back for nothing.
  if (!(await sleepPast(ctx, flipAt))) return needsOperator(ctx, adopting, "clock-before-flip");
  const early = await stripePast(ctx, flipAt);
  if (early !== null) return needsOperator(ctx, adopting, early);
  const facts = await gatherOrMissing(ctx);
  if (!facts.ok) {
    if (!resumed) return held(ctx, adopting, [facts.missing]);
    ctx.ports.alert("handover-adoption-state-unknown", { customerId: run.customerId });
    return needsOperator(ctx, adopting, "adoption-state-unknown", [facts.missing]);
  }
  let adopted: AdoptOutcome;
  try {
    adopted = await ctx.ports.adopt(facts.adoption, liveOwnership(ctx, run.customerId));
  } catch (error) {
    if (error instanceof OwnershipUnreadable) return ownershipUnreadable(ctx, adopting);
    // One transaction: a throw may still have committed. Stop for the desk; never hand back blind.
    return needsOperator(ctx, adopting, "adoption-error");
  }
  if (adopted.status === "adopted" || adopted.status === "already-adopted") {
    // When adoption committed, as the store stamped it, even on a retry (r4 B1).
    const { adoptedAt } = adopted;
    const mismatches = await ctx.ports.readBack().catch(readBackFailed);
    if (mismatches.length === 0)
      return finish(
        ctx,
        adopting,
        { kind: "adopted", subscriptionId: adopted.subscriptionId },
        { adoptedAt },
      );
    ctx.ports.alert("handover-readback-mismatch", {
      customerId: run.customerId,
      subscriptionId: adopted.subscriptionId,
      mismatches: mismatches.join(","),
    });
    return finish(
      ctx,
      adopting,
      { kind: "readback-mismatch", subscriptionId: adopted.subscriptionId, mismatches },
      { adoptedAt },
    );
  }
  return held(ctx, adopting, adopted.status === "held" ? adopted.holds : [adopted.status]);
}

/** The store's ownership read could not be ordered: it never decided on it. */
class OwnershipUnreadable extends Error {}

/**
 * The store's ownership read (adoption and release), live on every attempt. A
 * read without Stripe's time is unreadable, as everywhere in the loop (B5), so
 * the store never acts on it.
 */
function liveOwnership<A>(ctx: Ctx<A>, customerId: string) {
  return async () => {
    const live = await readLiveOrNull(ctx);
    if (live === null) throw new OwnershipUnreadable("marker-unreadable");
    // Stripe's time for this read decides, never ours (chunk 3 r2 item 9).
    return { owner: ownerAt(live.marker.timeline, live.landedAt), stripeCustomerId: customerId };
  };
}

function ownershipUnreadable<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  ctx.ports.alert("handover-marker-unreadable", { customerId: run.customerId });
  return needsOperator(ctx, run, "ownership-unreadable");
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
 * Unreadable facts are retried on their own count: `handbackTries` counts settle
 * waits only.
 */
async function handBack<A>(ctx: Ctx<A>, run: RunRecord, factsTries = 0): Promise<Step> {
  const backing: RunRecord = { ...run, step: "handing-back" };
  await ctx.ports.save(backing);
  const facts = await gatherOrMissing(ctx);
  if (!facts.ok) {
    if (factsTries >= HANDBACK_FACTS_TRIES)
      return needsOperator(ctx, backing, "handback-facts-unreadable", [facts.missing]);
    await ctx.ports.sleepUntil(ctx.ports.now() + HANDBACK_RETRY_SECONDS);
    return handBack(ctx, backing, factsTries + 1);
  }
  // Nothing has been asked at Stripe yet, so a planned one can still stay where it is.
  // The tool's own return can't: its marker is out, and the team has to go back.
  let { people } = run;
  if (run.purpose === "planned-handback") {
    const before = await ctx.ports.beforeHandback();
    if (!before.ok)
      return finish(ctx, backing, {
        kind: "held-before-marker",
        stage: "request",
        reasons: before.holds,
      });
    ({ people } = before);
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
      writeLeft: false,
      sendSavedAt: null,
      people,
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
  if (ownership.state === "rails_owned") return afterHandback(ctx, run);
  return handbackNotLanded(ctx, run, [ownership.state]);
}

/**
 * A handback that ends not landed reads the marker once more first (ruling I): a
 * write that landed after all is a handback, and anything else goes to the desk.
 */
async function handbackNotLanded<A>(
  ctx: Ctx<A>,
  run: RunRecord,
  why: readonly string[],
): Promise<Step> {
  const live = await readLiveOrNull(ctx);
  let last = run;
  if (live !== null) {
    const seen = await observe(ctx, run, live);
    if (seen.kind === "stop") return seen;
    last = seen.run;
    const { ownership } = last;
    if (ownership.state === "rails_owned") return afterHandback(ctx, last);
    if (ownership.state === "conflict")
      return needsOperator(ctx, last, "ownership-conflict", [ownership.conflict.reason]);
  }
  ctx.ports.alert("handover-handback-not-landed", { customerId: run.customerId });
  return needsOperator(ctx, last, "handback-not-landed", why);
}

/** A landed handback: a planned one releases the team; one after a hold reports its gap. */
function afterHandback<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  return run.purpose === "planned-handback" ? releaseAtFlip(ctx, run) : handedBack(ctx, run);
}

/**
 * A planned handback has landed: at its flipAt, when Stripe routes the customer's
 * events to Rails again, release the team in one store transaction, then read the
 * release back separately. A release that holds, or fails, leaves the team as
 * CourseBuilder adopted it while Rails owns its events: alert, and the desk.
 */
async function releaseAtFlip<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  const last = run.ownership.timeline.at(-1);
  if (last?.owner !== "rails") return needsOperator(ctx, run, "flip-time-unknown");
  const flipAt = last.since;
  const waiting: RunRecord = { ...run, step: "releasing" };
  await ctx.ports.save(waiting);
  // Releasing before flipAt would read CourseBuilder as the owner: `not-owner`.
  if (!(await sleepPast(ctx, flipAt))) return needsOperator(ctx, waiting, "clock-before-flip");
  const early = await stripePast(ctx, flipAt);
  if (early !== null) return needsOperator(ctx, waiting, early);
  // The set to restore, read and saved before the release (r4 B2). A resume keeps
  // the one it saved. No baseline, no release (final r1 D2): release() only ever
  // runs with a saved set, so an already-released answer always has one too.
  let releasing = waiting;
  if (waiting.restore === undefined) {
    let restore: RestorationSet | null;
    try {
      restore = await ctx.ports.restorationSet();
    } catch {
      return needsOperator(ctx, waiting, "restoration-set-unreadable");
    }
    if (restore === null) return noBaseline(ctx, waiting);
    releasing = { ...waiting, restore };
    await ctx.ports.save(releasing);
  }
  let released: ReleaseOutcome;
  try {
    released = await ctx.ports.release(liveOwnership(ctx, run.customerId));
  } catch (error) {
    if (error instanceof OwnershipUnreadable) return ownershipUnreadable(ctx, releasing);
    // One transaction: a throw may still have committed; a re-run reports already-released.
    return needsOperator(ctx, releasing, "release-error");
  }
  if (released.status !== "released" && released.status !== "already-released") {
    const holds = released.status === "held" ? released.holds : [released.status];
    ctx.ports.alert("handover-release-held", {
      customerId: run.customerId,
      holds: holds.join(","),
    });
    return needsOperator(ctx, releasing, "release-held", holds);
  }
  let facts: ReleaseFacts;
  try {
    facts = await ctx.ports.readBackRelease(releasing.restore ?? null);
  } catch {
    return needsOperator(ctx, releasing, "release-readback-failed");
  }
  const proven = facts.rowReleased && facts.importedGrantsReopened && facts.memberFlagsRestored;
  if (!proven)
    ctx.ports.alert("handover-release-readback-mismatch", {
      customerId: run.customerId,
      mismatches: releaseMismatches(facts).join(","),
    });
  const people = await peopleReleased(ctx, releasing);
  return finish(ctx, releasing, {
    kind: proven ? "released" : "release-mismatch",
    generation: releasing.ownership.generation,
    flipAt,
    facts: {
      rowReleased: facts.rowReleased,
      importedGrantsReopened: facts.importedGrantsReopened,
      memberFlagsRestored: facts.memberFlagsRestored,
    },
    people,
  });
}

/**
 * Whether the people the release undid are the ones counted before the marker went out.
 * Once it was out nothing stops the handback, so a change since then is said out loud.
 */
async function peopleReleased<A>(ctx: Ctx<A>, run: RunRecord): Promise<PeopleReleased> {
  const now = await ctx.ports.peopleSinceMove().catch(seedUnreadable);
  const { added, takenOff } = now ?? run.people ?? { added: 0, takenOff: 0 };
  const same = now !== null && now.sha256 === run.people?.sha256;
  const check = now === null ? "unread" : same ? "as-asked" : "changed";
  if (check !== "as-asked")
    ctx.ports.alert("handover-people-changed-meanwhile", {
      customerId: run.customerId,
      check,
      added,
      takenOff,
    });
  return { added, takenOff, check };
}

/**
 * This planned handback may have asked Stripe already: a send was saved, or it's past one.
 * Until then it can still wait; from then on it always goes on, as a team between two
 * owners is worse than any reason to wait.
 */
export function handbackAsked(run: RunRecord): boolean {
  return run.writeSent || run.writeLeft || run.sendSavedAt !== null || run.step === "releasing";
}

/**
 * No set to restore and none saved: the row isn't adopted. Either it is already
 * released, with nothing to prove the restoration against, or it is in no state
 * a release fits. Neither releases (final r1 D2).
 */
async function noBaseline<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  let rowReleased: boolean;
  try {
    ({ rowReleased } = await ctx.ports.readBackRelease(null));
  } catch {
    return needsOperator(ctx, run, "restoration-set-unreadable");
  }
  return needsOperator(
    ctx,
    run,
    rowReleased ? "release-restore-set-missing" : "restoration-set-missing",
  );
}

/** The read-back facts that failed, as codes. */
export function releaseMismatches(facts: ReleaseFacts): readonly string[] {
  return [
    ...(facts.rowReleased ? [] : ["row-not-released"]),
    ...(facts.importedGrantsReopened ? [] : ["imported-grants-closed"]),
    ...(facts.memberFlagsRestored ? [] : ["member-flags-cleared"]),
  ];
}

async function handedBack<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  const from = run.flipAt;
  const to = run.ownership.timeline.at(-1)?.since;
  if (from === null || to === undefined) return needsOperator(ctx, run, "window-unknown");
  return finish(ctx, run, {
    kind: "handed-back",
    holds: run.holds,
    window: { from, to },
    gapSeconds: to - from,
    handbackTries: run.handbackTries,
  });
}

/**
 * A resumed handback still pending (ruling A, Sol B4): it is driven again through
 * the machine, so the guards re-run on facts read now. Our own earlier write can
 * trip the settle guard, so that one refusal is waited out while the deadline
 * allows; any other refusal cancels the handback and the desk hears.
 */
async function redriveHandback<A>(ctx: Ctx<A>, run: RunRecord, tries: number): Promise<Step> {
  const pending = pendingOf(run.ownership);
  if (run.ownership.state !== "handback_pending" || pending === null)
    return settleHandback(ctx, run);
  const facts = await gatherOrMissing(ctx);
  if (!facts.ok)
    return retryHandback(ctx, run, pending.deadline, tries, facts.missing, (next) =>
      redriveHandback(ctx, run, next),
    );
  const refused = transitionRejections({
    direction: "handback",
    facts: facts.transition,
    record: run.ownership,
    policy: ctx.policy,
    at: ctx.ports.now(),
    flipAt: pending.flipAt,
  });
  const last = facts.transition.lastStripeEventAt;
  if (
    refused.length > 0 &&
    refused.every((reason) => reason === "recent_stripe_activity") &&
    last !== null &&
    last + ctx.policy.eventSettleSeconds < pending.deadline &&
    tries < HANDBACK_RETRY_LIMIT
  ) {
    // A settle wait, counted and saved before it like a first handback's (B6).
    const waiting: RunRecord = { ...run, handbackTries: run.handbackTries + 1 };
    await ctx.ports.save(waiting);
    await sleepPast(ctx, last + ctx.policy.eventSettleSeconds);
    return redriveHandback(ctx, waiting, tries + 1);
  }
  // A write from before the crash may still land: the last read waits out the
  // deadline and the marker cache (B4, as ruling F).
  const lastRead = async (after: RunRecord, why: readonly string[]) => {
    if (!(await sleepPast(ctx, pending.deadline + ctx.policy.markerCacheTtlSeconds)))
      return needsOperator(ctx, after, "grace-read-early");
    return handbackNotLanded(ctx, after, why);
  };
  const requested = await apply(ctx, run, {
    type: "HANDBACK_REQUESTED",
    batchId: run.batchId,
    at: ctx.ports.now(),
    facts: facts.transition,
  });
  if (requested.result.outcome === "rejected")
    return lastRead(requested.run, ["handback-refused", ...requested.result.reasons]);
  const sent = await drive(ctx, requested.run, requested.result.effects);
  if (sent.kind === "stop") return sent;
  const { ownership } = sent.run;
  if (ownership.state === "rails_owned" || ownership.state === "conflict")
    return settleHandback(ctx, sent.run);
  return lastRead(sent.run, [ownership.state]);
}

/**
 * A resumed sending step: the live marker goes to the machine first, and a write
 * is sent again only if the flip is still pending afterwards (ruling A).
 */
async function resumeSending<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  const handback = run.step === "handback-sending";
  // A handback send saved but never answered may still be in flight: let it land
  // or die before the observe-first read (B7). A re-drive then writes the same
  // generation and timeline under a new key, so a double execution is harmless.
  if (handback && run.writeSent && !run.writeLeft) {
    if (run.sendSavedAt === null) return needsOperator(ctx, run, "send-time-unknown");
    if (!(await sleepPast(ctx, run.sendSavedAt + SEND_SETTLE_SECONDS)))
      return needsOperator(ctx, run, "clock-before-send-settled");
  }
  return withLive(ctx, run, async (live) => {
    const seen = await observe(ctx, run, live);
    if (seen.kind === "stop") return seen;
    const after = seen.run;
    if (after.ownership.state === "handback_pending") return redriveHandback(ctx, after, 0);
    // Still pending: a handover goes through L1 again with fresh facts (deliver runs it).
    if (after.ownership.state === "handover_pending") return sendHandover(ctx, after);
    return handback ? settleHandback(ctx, after) : settleHandover(ctx, after);
  });
}

/**
 * A fence saved by a cancel but never settled (a crash between the cancel and
 * its send, ruling C): send it, or drop it past notAfter, before anything else.
 */
async function resumeFence<A>(ctx: Ctx<A>, run: RunRecord, write: WriteEffect): Promise<Step> {
  const driven = await deliver(ctx, run, write);
  if (driven.kind === "stop") return driven;
  if (driven.run.ownership.fence !== null) return needsOperator(ctx, driven.run, "fence-unsettled");
  return resume(ctx, driven.run);
}

/** Pick up a saved run where it stopped. Every branch reads live state before acting. */
function resume<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  const { ownership } = run;
  if (ownership.state === "conflict")
    return needsOperator(ctx, run, "ownership-conflict", [ownership.conflict.reason]);
  // A dropped write's owed read comes before anything else (B3).
  if (run.pendingLiveRead)
    return withLive(ctx, run, async (live) => {
      const seen = await observe(ctx, run, live);
      return seen.kind === "stop" ? seen : resume(ctx, seen.run);
    });
  const fence = fenceWrite(ownership);
  if (fence !== null) return resumeFence(ctx, run, fence);
  switch (run.step) {
    case "started":
      return ownership.state === "rails_owned"
        ? request(ctx, run)
        : needsOperator(ctx, run, "not-rails-owned", [ownership.state]);
    case "requested":
      return ownership.state === "handover_pending"
        ? sendHandover(ctx, run)
        : settleHandover(ctx, run);
    case "write-sending":
    case "handback-sending":
      return resumeSending(ctx, run);
    case "committed":
    case "adopting":
      // A committed adoption is idempotent: a re-run returns already-adopted.
      return ownership.state === "cb_owned"
        ? adoptAtFlip(ctx, run, run.step === "adopting")
        : needsOperator(ctx, run, "not-cb-owned", [ownership.state]);
    case "handing-back":
      return handBack(ctx, run);
    case "releasing":
      // The release is idempotent: a re-run after a commit reports already-released.
      return ownership.state === "rails_owned"
        ? releaseAtFlip(ctx, run)
        : needsOperator(ctx, run, "not-rails-owned", [ownership.state]);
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

type RunInput = {
  readonly customerId: string;
  /** The customer's one team subscription in Stripe. */
  readonly subscriptionId: string;
  readonly batchId: string;
  readonly role: RunRole;
  readonly accessReadSide: AccessReadSide;
  readonly policy: OwnershipPolicy;
  /** The desk cleared this customer's last stop (a `desk-cleared` receipt names its batch). */
  readonly deskCleared?: boolean;
  /** The caller carried on without re-judging the renewal (r3 B1); saved on the entry. */
  readonly renewalJudgedAtStart?: boolean;
  /** The reviewed team list's sha256, saved with the batch for its receipt. */
  readonly teamsSha256?: string | undefined;
};

/**
 * Move one customer to CourseBuilder, or resume this batch's run for it. The
 * preconditions (R5, the receipt, the drain proof) and the per-customer lock are
 * the caller's: this runs only after `checkRunnerPreconditions` passed. A
 * customer whose last run stopped for the desk gets no new batch until the desk
 * clears it (`deskCleared`).
 */
export function runHandover<A>(ports: RunnerPorts<A>, input: RunInput): Promise<RunOutcome> {
  return runCustomer(ports, input, "handover");
}

/**
 * Hand an adopted team back to Rails on purpose, or resume this batch's run: the
 * handback flip, then the store's release at its flipAt, then the release read
 * back. Only for a customer this runner adopted (its record says CourseBuilder
 * owns it). Same preconditions, lock and desk-stop rule as a handover.
 */
export function runPlannedHandback<A>(ports: RunnerPorts<A>, input: RunInput): Promise<RunOutcome> {
  return runCustomer(ports, input, "planned-handback");
}

async function runCustomer<A>(
  ports: RunnerPorts<A>,
  input: RunInput,
  purpose: RunPurpose,
): Promise<RunOutcome> {
  const ctx: Ctx<A> = {
    ports,
    policy: input.policy,
    renewalJudgedAtStart: input.renewalJudgedAtStart === true,
  };
  const { customerId } = input;
  const fresh: Omit<RunRecord, "ownership"> = {
    format: RUN_RECORD_FORMAT,
    customerId,
    batchId: input.batchId,
    subscriptionId: input.subscriptionId,
    purpose,
    role: input.role,
    accessReadSide: input.accessReadSide,
    step: purpose === "handover" ? "started" : "handing-back",
    flipAt: null,
    deadline: null,
    writeSent: false,
    writeLeft: false,
    sendSavedAt: null,
    pendingLiveRead: false,
    abortReasons: [],
    holds: [],
    handbackTries: 0,
    outcome: null,
    history: [],
    ...(input.teamsSha256 === undefined ? {} : { teamsSha256: input.teamsSha256 }),
  };
  const stop = (reason: string, codes: readonly string[] = []): RunOutcome => {
    ports.alert("handover-runner-stopped", { customerId, reason });
    return { kind: "needs-operator", reason, reasons: codes };
  };
  const saved = await ports.load();
  if (saved !== null) {
    if (saved.customerId !== customerId || saved.ownership.customerId !== customerId)
      throw new Error("The run record is another customer's");
    // The marker is customer-wide: a second team subscription would flip with no row.
    if (saved.subscriptionId !== input.subscriptionId) return stop("subscription-mismatch");
    if (saved.batchId === input.batchId) {
      // A batch id names one run: never resume a handover as a handback, or back.
      if (saved.purpose !== purpose) return stop("batch-purpose-mismatch", [saved.purpose]);
      // Nor as another canary step, or under another read side (chunk 3 r2 items 2, 12).
      if (saved.role !== input.role) return stop("batch-role-mismatch", [saved.role]);
      if (saved.accessReadSide !== input.accessReadSide)
        return stop("read-side-mismatch", [saved.accessReadSide]);
      if (saved.step === "done" && saved.outcome !== null) return saved.outcome;
      const resumed = await resume(ctx, saved);
      return resumed.kind === "stop" ? resumed.outcome : stopped(ctx, resumed.run);
    }
    // Another batch's run is unfinished: never start over it.
    if (saved.step !== "done") {
      ports.alert("handover-unfinished-run", { customerId, batchId: saved.batchId });
      return { kind: "needs-operator", reason: "unfinished-run", reasons: [saved.batchId] };
    }
    if (saved.outcome !== null && isDeskStop(saved.outcome) && input.deskCleared !== true) {
      ports.alert("handover-desk-hold", {
        customerId,
        batchId: saved.batchId,
        outcome: saved.outcome.kind,
      });
      return {
        kind: "needs-operator",
        reason: "desk-hold",
        reasons: [saved.batchId, saved.outcome.kind],
      };
    }
    // The machine record carries on, so generations and keys are never reused.
    const run: RunRecord = { ...fresh, ownership: saved.ownership, history: saved.history };
    const next = purpose === "handover" ? await startOn(ctx, run) : await startPlanned(ctx, run);
    return next.kind === "stop" ? next.outcome : stopped(ctx, next.run);
  }
  // A planned handback needs the record of the handover it undoes.
  if (purpose === "planned-handback") return stop("no-handover-record");
  const seed = await ports.readLive().catch(seedUnreadable);
  if (seed === null) {
    ports.alert("handover-marker-unreadable", { customerId });
    return { kind: "needs-operator", reason: "marker-unreadable", reasons: [] };
  }
  // The watermark is Stripe's time for the read, never CourseBuilder's clock. With
  // no Stripe time it stays unset (ruling H).
  const created = createOwnershipRecord({
    customerId,
    marker: seed.marker,
    at: seed.landedAt ?? ports.now(),
  });
  const ownership: OwnershipRecord =
    seed.landedAt === null ? { ...created.record, lastObservedAt: null } : created.record;
  const run: RunRecord = { ...fresh, ownership };
  await ports.save(run);
  for (const effect of created.effects)
    if (effect.type === "alert") ports.alert(`ownership-${effect.code}`, { customerId });
  const result = await resume(ctx, run);
  return result.kind === "stop" ? result.outcome : stopped(ctx, result.run);
}

/**
 * A planned handback's first step: sync with the live marker, then hand back only
 * a customer CourseBuilder owns, settled (no flip, fence or conflict).
 */
async function startPlanned<A>(ctx: Ctx<A>, run: RunRecord): Promise<Step> {
  await ctx.ports.save(run);
  return withLive(ctx, run, async (live) => {
    const seen = await observe(ctx, run, live);
    if (seen.kind === "stop") return seen;
    const { ownership } = seen.run;
    if (ownership.state === "conflict")
      return needsOperator(ctx, seen.run, "ownership-conflict", [ownership.conflict.reason]);
    if (ownership.state !== "cb_owned" || ownership.fence !== null)
      return needsOperator(ctx, seen.run, "not-cb-owned", [ownership.state]);
    return handBack(ctx, seen.run);
  });
}

/** A phase that returned without an outcome is a bug in the loop: stop for the desk. */
async function stopped<A>(ctx: Ctx<A>, run: RunRecord): Promise<RunOutcome> {
  const result = await needsOperator(ctx, run, "no-outcome");
  return result.kind === "stop"
    ? result.outcome
    : { kind: "needs-operator", reason: "no-outcome", reasons: [] };
}
