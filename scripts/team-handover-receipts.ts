// Team seats S5 runner: receipts and desk cases (s5-runner-scoping.svx §4).
//
// One JSON file per receipt in the runner's private `--out` folder, plus a line
// in its run log. Receipts carry opaque ids, codes, counts and times only: never
// an email, a name, card or invoice details, or an amount. Every builder takes
// named fields and copies them one by one, so nothing a caller passes rides along.
//
// Four kinds (Piston, 2026-12-16, 3n4twg4agslw2 and 3n4u2x2uh7j5m):
// - `run`: one handover run for one customer and its outcome, with the access
//   read side the operator stated;
// - `handed-back-planned`: a deliberate handback of an adopted team, with the
//   read-back facts as booleans (chunk 4 writes it);
// - `renewal-confirmed`: the first CourseBuilder-owned renewal after adoption,
//   tied to the adopting run by customer and generation (chunk 4 writes it);
// - `desk-cleared`: the desk cleared one customer's stopped run, naming who
//   and when, so that customer may run again.
// The canary refusals (`team-handover-canary.ts`) and the runner read them back.
import { randomBytes } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  PEOPLE_CHECKS,
  releaseMismatches,
  RUN_ROLES,
  type RunOutcome,
  type RunRecord,
} from "./team-handover-loop";

export const HANDOVER_RECEIPT_FORMAT = "egghead-handover-receipt/v1";
export const DESK_CASE_FORMAT = "egghead-handover-desk-case/v1";
export const RUN_LOG = "handover-runs.jsonl";

export const CANARY_ROLES = RUN_ROLES;
export type CanaryRole = (typeof CANARY_ROLES)[number];

const customerId = z.string().regex(/^cus_[A-Za-z0-9_]+$/);
const subscriptionId = z.string().regex(/^sub_[A-Za-z0-9_]+$/);
/** CourseBuilder and Rails ids: opaque, bounded, no spaces or `@`. */
const opaqueId = z.string().regex(/^[A-Za-z0-9_:.-]{1,191}$/);
const code = z.string().regex(/^[a-z0-9_:-]{1,80}$/);
const codes = z.array(code).max(64);
const epoch = z.number().int().nonnegative();
const count = z.number().int().nonnegative();
const machineState = z.enum([
  "rails_owned",
  "cb_owned",
  "handover_pending",
  "handback_pending",
  "conflict",
]);
const machineSide = z.object({ state: machineState, generation: z.number().int() }).strict();
/** Who cleared a desk stop: a desk or agent name, never a person's details. */
/**
 * Who may clear a desk stop (chunk 3 r2 item 16): desk names, never a person's.
 * Each follows the code rule, so nothing else reaches a receipt or the run log.
 */
// Lockjaw runs the production commands, so secret-desk is the likeliest to clear (Piston, r3).
export const DESK_NAMES = ["egghead-desk", "rails-off-boss", "secret-desk"] as const;
const deskName = z.enum(DESK_NAMES);
const outcomeKind = z.enum([
  "adopted",
  "readback-mismatch",
  "held-before-marker",
  "aborted-before-write",
  "write-not-landed",
  "handed-back",
  "released",
  "release-mismatch",
  "needs-operator",
]);
/** A fallback stands for a run's outcome, or for a confirmed renewal whose receipt failed (r3 B4). */
const fallbackKind = z.enum([...outcomeKind.options, "renewal-confirmed"]);

const outcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("adopted"), subscriptionId: opaqueId }).strict(),
  z
    .object({ kind: z.literal("readback-mismatch"), subscriptionId: opaqueId, mismatches: codes })
    .strict(),
  z
    .object({
      kind: z.literal("held-before-marker"),
      stage: z.enum(["gather", "preview", "request"]),
      reasons: codes,
    })
    .strict(),
  z.object({ kind: z.literal("aborted-before-write"), reasons: codes }).strict(),
  z.object({ kind: z.literal("write-not-landed"), reasons: codes }).strict(),
  z
    .object({
      kind: z.literal("handed-back"),
      holds: codes,
      window: z.object({ from: epoch, to: epoch }).strict(),
      gapSeconds: z.number().int(),
      handbackTries: z.number().int().nonnegative(),
    })
    .strict(),
  ...(["released", "release-mismatch"] as const).map((kind) =>
    z
      .object({
        kind: z.literal(kind),
        generation: z.number().int(),
        flipAt: epoch,
        facts: z
          .object({
            rowReleased: z.boolean(),
            importedGrantsReopened: z.boolean(),
            memberFlagsRestored: z.boolean(),
          })
          .strict(),
        people: z.object({ added: count, takenOff: count, check: z.enum(PEOPLE_CHECKS) }).strict(),
      })
      .strict(),
  ),
  z.object({ kind: z.literal("needs-operator"), reason: code, reasons: codes }).strict(),
]);

const base = {
  format: z.literal(HANDOVER_RECEIPT_FORMAT),
  role: z.enum(CANARY_ROLES),
  customerId,
  subscriptionId,
  /** One rule with codes (item 5): a batch id rides in reasons, so it must be one. */
  batchId: code,
  writtenAt: epoch,
};

const runReceiptSchema = z
  .object({
    ...base,
    kind: z.literal("run"),
    /** The access read side the operator stated with `--access-read-side`. */
    accessReadSide: z.enum(["cb", "rails"]),
    /** The reviewed team list it was picked from; null for a handback, which needs none. */
    teamsSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    organizationId: opaqueId.nullable(),
    railsSourceId: opaqueId.nullable(),
    before: machineSide.nullable(),
    /** Null when the run left no record (item 9): never a state nobody read. */
    after: machineSide.nullable(),
    /** The marker generation the run left live (the handover flip's, when adopted). */
    generation: z.number().int(),
    guards: codes,
    holds: codes,
    /** What this run's adoption wrote (item 18); null unless it adopted. */
    adoption: z
      .object({
        grantsWritten: z.number().int().nonnegative(),
        grantsClosed: z.number().int().nonnegative(),
        membershipsCleared: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    readBack: z.object({ ok: z.boolean(), mismatches: codes }).strict().nullable(),
    startedAt: epoch,
    flipAt: epoch.nullable(),
    /** When adoption committed (CourseBuilder's clock); null unless adopted. */
    adoptedAt: epoch.nullable(),
    finishedAt: epoch,
    outcome: outcomeSchema,
    /**
     * A resumed --next carried on without re-judging canary 1's renewal, because
     * its marker may already have gone out: the renewal was judged at the
     * batch's start only (r3 B1, Piston).
     */
    renewalJudgedAtStart: z.boolean(),
  })
  .strict();

const handedBackPlannedSchema = z
  .object({
    ...base,
    kind: z.literal("handed-back-planned"),
    /** The handback flip's marker generation. */
    generation: z.number().int(),
    flipAt: epoch,
    /** The read-back facts. Each must be true for the handback to count as proof. */
    rowReleased: z.boolean(),
    importedGrantsReopened: z.boolean(),
    memberFlagsRestored: z.boolean(),
    /** Who had come and gone here since the move: the handback undid both. */
    people: z.object({ added: count, takenOff: count }).strict(),
  })
  .strict();

const renewalConfirmedSchema = z
  .object({
    ...base,
    kind: z.literal("renewal-confirmed"),
    /** The run that adopted the team, and the generation it left live. */
    adoptingBatchId: opaqueId,
    generation: z.number().int(),
    invoiceId: z.string().regex(/^in_[A-Za-z0-9_]+$/),
    invoicePeriodStart: epoch,
    rowPeriodEnd: epoch,
    stripeCurrentPeriodEnd: epoch,
  })
  .strict();

/**
 * The desk cleared one customer's stop: the stopped run's batch and outcome, who
 * cleared it and when. The runner then lets that customer run once more.
 */
const deskClearedSchema = z
  .object({
    format: z.literal(HANDOVER_RECEIPT_FORMAT),
    kind: z.literal("desk-cleared"),
    customerId,
    clearedBatchId: opaqueId,
    /** The generation and outcome the cleared batch finished at (chunk 3 r2 item 5). */
    clearedGeneration: z.number().int(),
    clearedOutcome: outcomeKind,
    /**
     * What was cleared: a desk stop, or a batch whose receipt failed and whose
     * fallback is on file (item 14). Either way the desk has read the case.
     */
    cleared: z.enum(["desk-stop", "receipt-failed"]),
    clearedBy: deskName,
    writtenAt: epoch,
  })
  .strict();

const receiptFailedSchema = z
  .object({
    ...base,
    kind: z.literal("receipt-failed"),
    outcome: fallbackKind,
  })
  .strict();

const receiptSchema = z.discriminatedUnion("kind", [
  runReceiptSchema,
  handedBackPlannedSchema,
  renewalConfirmedSchema,
  deskClearedSchema,
  receiptFailedSchema,
]);
export type RunReceipt = z.infer<typeof runReceiptSchema>;
export type HandedBackPlannedReceipt = z.infer<typeof handedBackPlannedSchema>;
export type RenewalConfirmedReceipt = z.infer<typeof renewalConfirmedSchema>;
export type DeskClearedReceipt = z.infer<typeof deskClearedSchema>;
export type ReceiptFailedReceipt = z.infer<typeof receiptFailedSchema>;
export type HandoverReceipt = z.infer<typeof receiptSchema>;

export function parseReceipt(text: string): HandoverReceipt {
  return receiptSchema.parse(JSON.parse(text));
}

/** Copy a run outcome field by field: nothing beyond the schema rides along. */
function outcomeOnly(outcome: RunOutcome): RunReceipt["outcome"] {
  switch (outcome.kind) {
    case "adopted":
      return { kind: outcome.kind, subscriptionId: outcome.subscriptionId };
    case "readback-mismatch":
      return {
        kind: outcome.kind,
        subscriptionId: outcome.subscriptionId,
        mismatches: [...outcome.mismatches],
      };
    case "held-before-marker":
      return { kind: outcome.kind, stage: outcome.stage, reasons: [...outcome.reasons] };
    case "aborted-before-write":
    case "write-not-landed":
      return { kind: outcome.kind, reasons: [...outcome.reasons] };
    case "handed-back":
      return {
        kind: outcome.kind,
        holds: [...outcome.holds],
        window: { from: outcome.window.from, to: outcome.window.to },
        gapSeconds: outcome.gapSeconds,
        handbackTries: outcome.handbackTries,
      };
    case "released":
    case "release-mismatch":
      return {
        kind: outcome.kind,
        generation: outcome.generation,
        flipAt: outcome.flipAt,
        facts: {
          rowReleased: outcome.facts.rowReleased,
          importedGrantsReopened: outcome.facts.importedGrantsReopened,
          memberFlagsRestored: outcome.facts.memberFlagsRestored,
        },
        people: {
          added: outcome.people.added,
          takenOff: outcome.people.takenOff,
          check: outcome.people.check,
        },
      };
    default:
      return { kind: outcome.kind, reason: outcome.reason, reasons: [...outcome.reasons] };
  }
}

export type RunReceiptInput = Omit<
  RunReceipt,
  "format" | "kind" | "outcome" | "renewalJudgedAtStart"
> & {
  readonly outcome: RunOutcome;
  /** Default false: judged afresh, or not a --next batch. */
  readonly renewalJudgedAtStart?: boolean;
};

/** Build a run receipt; throws when a field isn't an id, a code, a count or a time. */
export function buildRunReceipt(input: RunReceiptInput): RunReceipt {
  return runReceiptSchema.parse({
    format: HANDOVER_RECEIPT_FORMAT,
    kind: "run",
    role: input.role,
    customerId: input.customerId,
    subscriptionId: input.subscriptionId,
    batchId: input.batchId,
    writtenAt: input.writtenAt,
    accessReadSide: input.accessReadSide,
    teamsSha256: input.teamsSha256,
    organizationId: input.organizationId,
    railsSourceId: input.railsSourceId,
    before: input.before && { state: input.before.state, generation: input.before.generation },
    after: input.after && { state: input.after.state, generation: input.after.generation },
    generation: input.generation,
    guards: [...input.guards],
    holds: [...input.holds],
    adoption: input.adoption && {
      grantsWritten: input.adoption.grantsWritten,
      grantsClosed: input.adoption.grantsClosed,
      membershipsCleared: input.adoption.membershipsCleared,
    },
    readBack: input.readBack && {
      ok: input.readBack.ok,
      mismatches: [...input.readBack.mismatches],
    },
    startedAt: input.startedAt,
    flipAt: input.flipAt,
    adoptedAt: input.adoptedAt,
    finishedAt: input.finishedAt,
    outcome: outcomeOnly(input.outcome),
    renewalJudgedAtStart: input.renewalJudgedAtStart ?? false,
  });
}

/**
 * Build the planned-handback receipt from a release outcome; throws when a field
 * isn't an id, a code, a time or a boolean. The read-back facts are copied as they
 * are, so a partial release is on the record and fails the canary gate.
 */
export function buildHandedBackPlannedReceipt(
  input: Omit<
    HandedBackPlannedReceipt,
    | "format"
    | "kind"
    | "generation"
    | "flipAt"
    | "rowReleased"
    | "importedGrantsReopened"
    | "memberFlagsRestored"
    | "people"
  > & { readonly outcome: Extract<RunOutcome, { kind: "released" | "release-mismatch" }> },
): HandedBackPlannedReceipt {
  return handedBackPlannedSchema.parse({
    format: HANDOVER_RECEIPT_FORMAT,
    kind: "handed-back-planned",
    role: input.role,
    customerId: input.customerId,
    subscriptionId: input.subscriptionId,
    batchId: input.batchId,
    writtenAt: input.writtenAt,
    generation: input.outcome.generation,
    flipAt: input.outcome.flipAt,
    rowReleased: input.outcome.facts.rowReleased,
    importedGrantsReopened: input.outcome.facts.importedGrantsReopened,
    memberFlagsRestored: input.outcome.facts.memberFlagsRestored,
    people: { added: input.outcome.people.added, takenOff: input.outcome.people.takenOff },
  });
}

/**
 * What the runner writes when a run's real receipt won't build (item 5): ids and
 * codes only, so it always builds. It proves nothing to the gates (provenance
 * ignores it), its batch reads as `run-receipt-missing`, and a desk case opens.
 */
export function buildReceiptFailedReceipt(input: {
  readonly role: CanaryRole;
  readonly customerId: string;
  readonly subscriptionId: string;
  readonly batchId: string;
  readonly writtenAt: number;
  readonly outcome: ReceiptFailedReceipt["outcome"];
}): ReceiptFailedReceipt {
  return receiptFailedSchema.parse({
    format: HANDOVER_RECEIPT_FORMAT,
    kind: "receipt-failed",
    role: input.role,
    customerId: input.customerId,
    subscriptionId: input.subscriptionId,
    batchId: input.batchId,
    writtenAt: input.writtenAt,
    outcome: input.outcome,
  });
}

/**
 * The ids a receipt needs, checked before a run moves anything (item 5): a run
 * whose receipt can't be written must not start. Codes for every bad one.
 */
export function receiptInputProblems(input: {
  readonly customerId: string;
  readonly subscriptionId: string;
  readonly batchId: string;
  readonly railsSourceId: string;
}): readonly string[] {
  return [
    ...(customerId.safeParse(input.customerId).success ? [] : ["customer-id-invalid"]),
    ...(subscriptionId.safeParse(input.subscriptionId).success ? [] : ["subscription-id-invalid"]),
    ...(code.safeParse(input.batchId).success ? [] : ["batch-id-invalid"]),
    ...(opaqueId.safeParse(input.railsSourceId).success ? [] : ["rails-source-id-invalid"]),
  ];
}

/** Build a renewal-confirmed receipt (chunk 4c); throws on a field that isn't one. */
export function buildRenewalConfirmedReceipt(
  input: Omit<RenewalConfirmedReceipt, "format" | "kind">,
): RenewalConfirmedReceipt {
  return renewalConfirmedSchema.parse({
    format: HANDOVER_RECEIPT_FORMAT,
    kind: "renewal-confirmed",
    role: input.role,
    customerId: input.customerId,
    subscriptionId: input.subscriptionId,
    batchId: input.batchId,
    writtenAt: input.writtenAt,
    adoptingBatchId: input.adoptingBatchId,
    generation: input.generation,
    invoiceId: input.invoiceId,
    invoicePeriodStart: input.invoicePeriodStart,
    rowPeriodEnd: input.rowPeriodEnd,
    stripeCurrentPeriodEnd: input.stripeCurrentPeriodEnd,
  });
}

/** Build a desk-cleared receipt; throws when a field isn't an id, a code or a time. */
export function buildDeskClearedReceipt(
  input: Omit<DeskClearedReceipt, "format" | "kind">,
): DeskClearedReceipt {
  return deskClearedSchema.parse({
    format: HANDOVER_RECEIPT_FORMAT,
    kind: "desk-cleared",
    customerId: input.customerId,
    clearedBatchId: input.clearedBatchId,
    clearedGeneration: input.clearedGeneration,
    clearedOutcome: input.clearedOutcome,
    cleared: input.cleared,
    clearedBy: input.clearedBy,
    writtenAt: input.writtenAt,
  });
}

/**
 * Has the desk cleared this customer's batch, as it finished: its generation
 * and outcome too (chunk 3 r2 item 5)? Pass proven receipts only. `cleared`
 * narrows it to one kind of clear.
 */
export function clearedByDesk(
  receipts: readonly HandoverReceipt[],
  finished: {
    readonly customerId: string;
    readonly batchId: string;
    readonly generation: number;
    readonly outcome: RunOutcome["kind"];
  },
  cleared: DeskClearedReceipt["cleared"] | null = null,
): boolean {
  return receipts.some(
    (receipt) =>
      receipt.kind === "desk-cleared" &&
      receipt.customerId === finished.customerId &&
      receipt.clearedBatchId === finished.batchId &&
      receipt.clearedGeneration === finished.generation &&
      receipt.clearedOutcome === finished.outcome &&
      (cleared === null || receipt.cleared === cleared),
  );
}

// ---------------------------------------------------------------------------
// Provenance

/** What provenance needs from a customer's run record. */
export type RecordHistory = Pick<RunRecord, "customerId" | "subscriptionId" | "history">;

/**
 * An adoption's receipt carries the adoptedAt its history entry saved, and only
 * that (r3 B2): the record, never the receipt, is the renewal judge's source.
 */
function adoptedAtBound(receipt: RunReceipt, record: RecordHistory) {
  const { kind } = receipt.outcome;
  if (kind !== "adopted" && kind !== "readback-mismatch") return true;
  const entry = record.history.findLast(
    (finished) =>
      finished.batchId === receipt.batchId &&
      finished.generation === receipt.generation &&
      finished.outcome === kind,
  );
  return entry?.adoptedAt !== undefined && receipt.adoptedAt === entry.adoptedAt;
}

/**
 * Does a receipt match a finished batch on its customer's run record (chunk 3 r1
 * item 3)? Same customer and subscription, and a history entry with its batch,
 * generation and outcome. An adopted run counts only with a read-back that
 * passed every check. A receipt with no such entry (forged, copied, or from
 * another root) proves nothing.
 */
function proves(receipt: HandoverReceipt, records: readonly RecordHistory[]): boolean {
  const record = records.find((entry) => entry.customerId === receipt.customerId);
  if (!record) return false;
  // The batch finished as the receipt says, for the role it names (chunk 3 r2 item 2).
  const finished = (
    batchId: string,
    generation: number | null,
    outcomes: readonly string[],
    role: CanaryRole | null,
  ) =>
    record.history.some(
      (entry) =>
        entry.batchId === batchId &&
        (generation === null || entry.generation === generation) &&
        outcomes.includes(entry.outcome) &&
        (role === null || entry.role === role),
    );
  switch (receipt.kind) {
    case "run":
      return (
        record.subscriptionId === receipt.subscriptionId &&
        finished(receipt.batchId, receipt.generation, [receipt.outcome.kind], receipt.role) &&
        adoptedAtBound(receipt, record) &&
        (receipt.outcome.kind !== "adopted" ||
          (receipt.readBack !== null &&
            receipt.readBack.ok &&
            receipt.readBack.mismatches.length === 0))
      );
    case "handed-back-planned": {
      const proven =
        receipt.rowReleased && receipt.importedGrantsReopened && receipt.memberFlagsRestored;
      return (
        record.subscriptionId === receipt.subscriptionId &&
        finished(
          receipt.batchId,
          receipt.generation,
          [proven ? "released" : "release-mismatch"],
          receipt.role,
        )
      );
    }
    case "renewal-confirmed":
      // The adoption it renews, and its own entry, with the invoice (chunk 3 r2 item 3).
      return (
        record.subscriptionId === receipt.subscriptionId &&
        finished(receipt.adoptingBatchId, receipt.generation, ["adopted"], receipt.role) &&
        record.history.some(
          (entry) =>
            entry.outcome === "renewal-confirmed" &&
            entry.batchId === receipt.batchId &&
            entry.generation === receipt.generation &&
            entry.role === receipt.role &&
            entry.invoiceId === receipt.invoiceId,
        )
      );
    case "desk-cleared":
      return finished(
        receipt.clearedBatchId,
        receipt.clearedGeneration,
        [receipt.clearedOutcome],
        null,
      );
    case "receipt-failed":
      // Our own fallback: proven by the batch it stands for. No gate counts it.
      return (
        record.subscriptionId === receipt.subscriptionId &&
        finished(receipt.batchId, null, [receipt.outcome], receipt.role)
      );
    default:
      return false;
  }
}

/** Split receipts into those a run record proves and the rest, which no gate counts. */
export function provenance(
  receipts: readonly HandoverReceipt[],
  records: readonly RecordHistory[],
): { readonly proven: readonly HandoverReceipt[]; readonly unproven: readonly HandoverReceipt[] } {
  return {
    proven: receipts.filter((receipt) => proves(receipt, records)),
    unproven: receipts.filter((receipt) => !proves(receipt, records)),
  };
}

// ---------------------------------------------------------------------------
// Desk cases

/**
 * One desk case per customer the run didn't move cleanly: every reason named,
 * opaque ids only. A hold after the marker adds the replay window and the
 * query for its `no-local-subscription` receipts (§2).
 */
const deskCaseSchema = z
  .object({
    format: z.literal(DESK_CASE_FORMAT),
    customerId,
    subscriptionId,
    batchId: code,
    openedAt: epoch,
    outcome: z.enum([
      "readback-mismatch",
      "held-before-marker",
      "aborted-before-write",
      "write-not-landed",
      "handed-back",
      "released",
      "release-mismatch",
      "needs-operator",
    ]),
    reasons: codes,
    replay: z
      .object({
        receipt: z.literal("no-local-subscription"),
        stripeSubscriptionId: subscriptionId,
        from: epoch,
        to: epoch,
      })
      .strict()
      .nullable(),
  })
  .strict();
export type DeskCase = z.infer<typeof deskCaseSchema>;

/** A released team whose people changed after the marker went out: somebody has to look. */
const PEOPLE_REASONS = {
  "as-asked": [],
  changed: ["people-changed-meanwhile"],
  unread: ["people-since-move-unreadable"],
} as const;

/** Every reason an outcome names, in order, without repeats. */
export function outcomeReasons(outcome: RunOutcome): readonly string[] {
  switch (outcome.kind) {
    case "adopted":
      return [];
    case "released":
      return PEOPLE_REASONS[outcome.people.check];
    case "release-mismatch":
      return [...releaseMismatches(outcome.facts), ...PEOPLE_REASONS[outcome.people.check]];
    case "readback-mismatch":
      return outcome.mismatches;
    case "handed-back":
      return outcome.holds;
    case "needs-operator":
      return [...new Set([outcome.reason, ...outcome.reasons])];
    default:
      return outcome.reasons;
  }
}

/** The desk case for a run, or null when the customer moved cleanly. */
export function deskCaseFor(receipt: RunReceipt): DeskCase | null {
  const { outcome } = receipt;
  if (outcome.kind === "adopted") return null;
  if (outcome.kind === "released" && outcomeReasons(outcome).length === 0) return null;
  return deskCaseSchema.parse({
    format: DESK_CASE_FORMAT,
    customerId: receipt.customerId,
    subscriptionId: receipt.subscriptionId,
    batchId: receipt.batchId,
    openedAt: receipt.finishedAt,
    outcome: outcome.kind,
    reasons: outcomeReasons(outcome),
    replay:
      outcome.kind === "handed-back"
        ? {
            receipt: "no-local-subscription",
            stripeSubscriptionId: receipt.subscriptionId,
            from: outcome.window.from,
            to: outcome.window.to,
          }
        : null,
  });
}

/** A fallback receipt's desk case: the receipt failed, so the desk rebuilds the record. */
function receiptFailedDeskCase(receipt: ReceiptFailedReceipt): DeskCase {
  return deskCaseSchema.parse({
    format: DESK_CASE_FORMAT,
    customerId: receipt.customerId,
    subscriptionId: receipt.subscriptionId,
    batchId: receipt.batchId,
    openedAt: receipt.writtenAt,
    outcome: "needs-operator",
    reasons: ["receipt-build-failed", receipt.outcome],
    replay: null,
  });
}

// ---------------------------------------------------------------------------
// The folder

/**
 * A batch id or customer id as a file-name part, one to one (chunk 3 r2 item 1):
 * `_` doubles, `:` is `_-`, and a capital is `_` and its lowercase letter, so no
 * two ids share a file, even on a case-insensitive disk. Anything else can't be
 * an id, so it throws.
 */
export function fileKey(value: string): string {
  return value.replaceAll(/[^a-z0-9.-]/g, (char) => {
    if (char === "_") return "__";
    if (char === ":") return "_-";
    if (/^[A-Z]$/.test(char)) return `_${char.toLowerCase()}`;
    throw new Error("Not an id");
  });
}

/** A temp name of its own, so two writers never share one (chunk 3 r2 item 8). */
export const tempName = (file: string) => `${file}.${randomBytes(8).toString("hex")}.tmp`;

/** A receipt for this kind, customer and batch is on file already: never overwritten (item 8). */
export class ReceiptExistsError extends Error {}

async function syncFolder(dir: string) {
  const folder = await open(dir, "r");
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

/**
 * Write a new file durably: temp, fsync, then a hard link that fails when the
 * name exists. False when it does; an existing file is never replaced.
 */
async function writeNew(file: string, text: string): Promise<boolean> {
  const temp = tempName(file);
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temp, file);
    return true;
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "EEXIST") return false;
    throw error;
  } finally {
    await unlink(temp);
  }
}

/**
 * Put `text` at `file`, replacing whatever is there in one rename: a reader sees
 * the old file or the new one, never a partial write (PR 189 r1 Sol B4).
 */
async function writeReplacing(file: string, text: string, ports = replacePorts) {
  const temp = tempName(file);
  let opened = false;
  let renamed = false;
  try {
    const handle = await ports.open(temp, "wx", 0o600);
    opened = true;
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await ports.rename(temp, file);
    renamed = true;
  } finally {
    // A write, sync, close or rename that throws leaves no temp file behind (r2 S2).
    // Only a temp file this call created: an open that failed (EEXIST) made none (r3).
    if (opened && !renamed) await unlink(temp).catch(() => undefined);
  }
}

/** The file calls `writeReplacing` makes, a seam for its failure test (r2 S2). */
const replacePorts = { open, rename };

/** `writeReplacing` with its file calls injected: tests only. */
export const writeReplacingForTest = writeReplacing;

/** Replace the file unless it already holds exactly `text`; whether it wrote. */
async function replaceUnlessSame(file: string, text: string): Promise<boolean> {
  if ((await readIfThere(file)) === text) return false;
  await writeReplacing(file, text);
  return true;
}

/** Append one line and fsync it (item 7). */
async function appendDurably(file: string, text: string) {
  const handle = await open(file, "a", 0o600);
  try {
    await handle.appendFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The file's text, or null when there is none. */
async function readIfThere(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return null;
    throw error;
  }
}

/**
 * Write a receipt with its desk case, if any, to the root, each fsynced, then the
 * folder (item 7). The order is the crash story (PR 189 M8): the desk case
 * first, then the receipt, which marks the write complete, then the run log. A
 * retry that finds this exact receipt on file repairs a missing desk case or
 * log line instead of failing. A different receipt for the same kind, customer
 * and batch is never overwritten: ReceiptExistsError, with nothing written (item 8).
 */
export async function recordReceipt(out: string, receipt: HandoverReceipt) {
  await mkdir(out, { recursive: true, mode: 0o700 });
  const batch = receipt.kind === "desk-cleared" ? receipt.clearedBatchId : receipt.batchId;
  // A desk clear names what it cleared, so one batch can hold both kinds (r3 G1).
  const kind = receipt.kind === "desk-cleared" ? `desk-cleared-${receipt.cleared}` : receipt.kind;
  const name = `receipt-${kind}-${fileKey(receipt.customerId)}-${fileKey(batch)}`;
  const receiptFile = path.join(out, `${name}.json`);
  const text = JSON.stringify(receipt);
  const onFile = await readIfThere(receiptFile);
  if (onFile !== null && onFile !== `${text}\n`)
    throw new ReceiptExistsError(`A ${receipt.kind} receipt for this batch is on file`);
  const deskCase =
    receipt.kind === "run"
      ? deskCaseFor(receipt)
      : receipt.kind === "receipt-failed"
        ? receiptFailedDeskCase(receipt)
        : null;
  // The case names the receipt it came with, so a run's case and its fallback's never collide (r3 G2).
  const caseFile = path.join(
    out,
    `desk-case-${receipt.kind}-${fileKey(receipt.customerId)}-${fileKey(batch)}.json`,
  );
  const caseText = `${JSON.stringify(deskCase)}\n`;
  // With no receipt on file, a case already there is not yet a record (a crash
  // between the two): one that differs is replaced whole (r1 Sol B4). Once the
  // receipt is on file, its case is never rewritten, only put back if missing.
  const written =
    deskCase !== null &&
    (onFile === null
      ? await replaceUnlessSame(caseFile, caseText)
      : await writeNew(caseFile, caseText));
  // The completion marker. Lost to a racing writer only if that one wrote other text.
  if (onFile === null && !(await writeNew(receiptFile, `${text}\n`))) {
    if ((await readIfThere(receiptFile)) !== `${text}\n`)
      throw new ReceiptExistsError(`A ${receipt.kind} receipt for this batch is on file`);
  }
  const log = path.join(out, RUN_LOG);
  const logged = (await readIfThere(log))?.split("\n").includes(text) === true;
  if (!logged) await appendDurably(log, `${text}\n`);
  await syncFolder(out);
  return deskCase === null ? null : { deskCase, written };
}

/** A receipt's desk case, and whether this write opened it or found it on file (r3 G2). */
export type RecordedCase = { readonly deskCase: DeskCase; readonly written: boolean };

/**
 * Every receipt in `--out`, oldest first. A file that doesn't parse throws: the
 * canary refusals must never read a partial history as a complete one.
 */
export async function loadReceipts(out: string): Promise<readonly HandoverReceipt[]> {
  let names: string[];
  try {
    names = await readdir(out);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return [];
    throw error;
  }
  const files = names.filter((name) => name.startsWith("receipt-") && name.endsWith(".json"));
  const receipts = await Promise.all(
    files.map(async (name) => parseReceipt(await readFile(path.join(out, name), "utf8"))),
  );
  return receipts.toSorted((a, b) => a.writtenAt - b.writtenAt);
}
