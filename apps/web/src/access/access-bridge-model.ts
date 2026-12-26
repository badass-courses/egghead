import { createHash } from "node:crypto";
import { z } from "zod";
import type { HandedOverTeam } from "./handed-over";
import type { LegacyAccountReview } from "./rails-access-delta";

const text = z.string().min(1);
export function indexBridgeRows<T>(items: readonly T[], key: (item: T) => string) {
  const index = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const bucket = index.get(id) ?? [];
    bucket.push(item);
    index.set(id, bucket);
  }
  return index;
}
/** Serial I/O on one MySQL connection; never parallelize transaction statements. */
export async function sequenceBridge<T, R>(
  items: readonly T[],
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  await items.reduce(
    (previous, item) =>
      previous.then(async () => {
        results.push(await task(item));
        return undefined;
      }),
    Promise.resolve(),
  );
  return results;
}
export const hmacSchema = z.string().regex(/^[a-f0-9]{64}$/);
const iso = z.iso.datetime({ offset: true });
const record = z.record(z.string(), z.unknown());
export const bridgeUserSchema = z.strictObject({
  id: text,
  email: z.string(),
  legacyRailsUserId: text.nullable(),
});
export const bridgeGrantSchema = z.strictObject({
  id: text,
  entitlementType: text,
  userId: text.nullable(),
  organizationId: text.nullable(),
  organizationMembershipId: text.nullable(),
  sourceType: text,
  sourceId: text,
  metadata: record,
  expiresAt: iso.nullable(),
  deletedAt: iso.nullable(),
});
export const bridgeMembershipSchema = z.strictObject({
  id: text,
  organizationId: text.nullable(),
  userId: text,
  role: text,
  fields: record,
});
export type BridgeUser = z.infer<typeof bridgeUserSchema>;
export type BridgeGrant = z.infer<typeof bridgeGrantSchema>;
export type BridgeMembership = z.infer<typeof bridgeMembershipSchema>;
export type BridgeSnapshot = {
  users: BridgeUser[];
  entitlements: BridgeGrant[];
  memberships: BridgeMembership[];
  organizationIds: string[];
  /** All rows, including lifted rows. Never filter liftedAt. */
  suppressionHmacs: string[];
  /** Missing capability fails closed. Provenance must bind the actual source id. */
  accountLifts?: {
    hmac: string;
    liftedAt: string;
    railsReturnedAt: string;
    railsReturnedUserId: string;
    reErasedAt: string | null;
  }[];
  /** Skip mappings even while the writer is off, so activation cannot overlap. */
  mappedSourceIds: string[];
  /** Teams CourseBuilder owns, from the same markers the import reads. */
  handedOver: HandedOverTeam[];
  writerEnabled: boolean;
};
export const pendingSchema = z.strictObject({
  format: z.literal("egghead-bridge-pending/v1"),
  generatedAt: iso,
  coverage: z.tuple([
    z.literal("queues"),
    z.literal("scheduled"),
    z.literal("retry"),
    z.literal("dead"),
  ]),
  hmacs: z.array(hmacSchema),
});
export const openSchema = z.strictObject({
  format: z.literal("egghead-bridge-open/v1"),
  generatedAt: iso,
  hmacs: z.array(hmacSchema),
});
export const exhaustedSchema = z.strictObject({
  capturedAt: iso,
  pairs: z.array(
    z.strictObject({
      stripeSubscriptionId: z.string().regex(/^sub_[A-Za-z0-9_]+$/),
      railsAccountSubscriptionId: z.string().regex(/^[1-9]\d*$/),
    }),
  ),
});
export const canariesSchema = z.array(z.strictObject({ email: text, hmac: hmacSchema })).min(1);
export type BridgeInputs = {
  key: string;
  now: number;
  maxAgeMs: number;
  pending: z.infer<typeof pendingSchema>;
  open: z.infer<typeof openSchema>;
  exhausted: z.infer<typeof exhaustedSchema>;
  canaries: z.infer<typeof canariesSchema>;
};
export const bucketNames = [
  "add",
  "extend",
  "would-shorten-or-end",
  "would_become_open_ended",
  "unchanged",
  "excluded-suppressed",
  "excluded-pending",
  "excluded-open",
  "excluded-exhausted",
  "unmatched",
  "writer-owned-skipped",
  "ambiguous",
] as const;
export type BridgeBucket = (typeof bucketNames)[number];
export const countsSchema = z.strictObject({
  add: z.number().int().nonnegative(),
  extend: z.number().int().nonnegative(),
  "would-shorten-or-end": z.number().int().nonnegative(),
  would_become_open_ended: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  "excluded-suppressed": z.number().int().nonnegative(),
  "excluded-pending": z.number().int().nonnegative(),
  "excluded-open": z.number().int().nonnegative(),
  "excluded-exhausted": z.number().int().nonnegative(),
  unmatched: z.number().int().nonnegative(),
  "writer-owned-skipped": z.number().int().nonnegative(),
  ambiguous: z.number().int().nonnegative(),
});
const subjectSchema = z.strictObject({
  railsUserId: text,
  userId: text,
  email: text,
});
export function bridgeLaterBoundary(before: BridgeGrant, after: BridgeGrant): boolean {
  return (
    before.expiresAt !== null &&
    after.expiresAt !== null &&
    Date.parse(after.expiresAt) > Date.parse(before.expiresAt)
  );
}
const opSchema = z
  .strictObject({
    kind: z.enum(["add", "extend"]),
    subject: subjectSchema,
    before: bridgeGrantSchema.nullable(),
    after: bridgeGrantSchema,
  })
  .refine(
    (op) =>
      op.after.userId === op.subject.userId &&
      op.after.deletedAt === null &&
      (op.kind === "add"
        ? op.before === null && op.after.organizationId === null
        : op.before !== null &&
          bridgeLaterBoundary(op.before, op.after) &&
          sameGrantScope(op.before, op.after)),
    "bridge requires subject-only adds or strictly later dated boundaries with unchanged scope",
  );
export type BridgeOp = z.infer<typeof opSchema>;
export const heldSchema = z.strictObject({
  railsUserId: text.nullable(),
  userId: text.nullable(),
  email: z.string().nullable(),
  reason: z.enum(bucketNames),
  paidSubscription: z.boolean().optional(),
  detail: z.enum(["sql-boundary-or-scope-guard", "source-no-longer-authorized"]).optional(),
});
export const wouldBridgeSchema = z.strictObject({
  subject: subjectSchema,
  reason: z.enum(["shortening", "seat-removal"]),
  before: bridgeGrantSchema,
  proposedExpiresAt: iso.nullable(),
});
export type BridgeWould = z.infer<typeof wouldBridgeSchema>;
export type BridgeHeld = z.infer<typeof heldSchema>;
const planSchema = z.strictObject({
  format: z.literal("egghead-access-bridge-plan/v2"),
  target: hmacSchema,
  exportSha256: hmacSchema,
  exportedAt: iso,
  generatedAt: iso,
  maxAgeMs: z.number().int().positive(),
  /** Frozen custody evidence hashes, never the key or raw queues. */
  pendingSha256: hmacSchema,
  openSha256: hmacSchema,
  exhaustedSha256: hmacSchema,
  counts: countsSchema,
  mappedExpiringWriterOff: z.number().int().nonnegative(),
  exhaustedOutsideScope: z.number().int().nonnegative(),
  unmatchedPaid: z.number().int().nonnegative(),
  ops: z.array(opSchema),
});
export type BridgePlan = z.infer<typeof planSchema>;
/**
 * An old subscription's grant beside an account plan, for a person to look at.
 * `account_grant_missing`: covered, but the dated grant can't be made yet, so
 * the old one is given if it can be. `account_grant_held`: the dated one is held
 * on purpose (the grant writer, the exhausted list, or a row or membership that
 * doesn't match), so the old one isn't given either.
 */
export type BridgeLegacyReview = Omit<LegacyAccountReview, "reason"> & {
  userId: string;
  reason: LegacyAccountReview["reason"] | "account_grant_missing" | "account_grant_held";
};
export type BridgeDraft = BridgePlan & {
  held: BridgeHeld[];
  would: BridgeWould[];
  legacyReview: BridgeLegacyReview[];
};

export function bridgeHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
/** Stable comparison for MySQL JSON objects, independent of key order. */
export function canonicalBridge(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalBridge).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalBridge(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
export function sameBridgeExpiry(a: string | null, b: string | null): boolean {
  return a === null || b === null ? a === null && b === null : Date.parse(a) === Date.parse(b);
}
export function sameGrantScope(a: BridgeGrant, b: BridgeGrant): boolean {
  const { expiresAt: _aExpiry, ...aScope } = a;
  const { expiresAt: _bExpiry, ...bScope } = b;
  return canonicalBridge(aScope) === canonicalBridge(bScope);
}
export function sameGrant(a: BridgeGrant | null, b: BridgeGrant | null): boolean {
  return a === null || b === null
    ? a === null && b === null
    : sameBridgeExpiry(a.expiresAt, b.expiresAt) && sameGrantScope(a, b);
}
export function freezeBridgePlan(draft: BridgeDraft) {
  const { held: _held, would: _would, legacyReview: _legacyReview, ...data } = draft;
  const plan = planSchema.parse(data);
  const serialized = `${canonicalBridge(plan)}\n`;
  return { plan, text: serialized, hash: bridgeHash(serialized) };
}
export function parseBridgePlan(serialized: string, expectedHash: string): BridgePlan {
  hmacSchema.parse(expectedHash);
  if (bridgeHash(serialized) !== expectedHash) throw new Error("plan hash mismatch");
  const plan = planSchema.parse(JSON.parse(serialized));
  if (new Set(plan.ops.map((op) => op.after.id)).size !== plan.ops.length)
    throw new Error("duplicate plan grant");
  return plan;
}
export function assertBridgeFresh(at: string, now: number, maxAgeMs: number) {
  const timestamp = Date.parse(iso.parse(at));
  if (
    !Number.isFinite(now) ||
    !Number.isSafeInteger(maxAgeMs) ||
    maxAgeMs <= 0 ||
    timestamp > now ||
    now - timestamp > maxAgeMs
  )
    throw new Error("stale or future bridge evidence");
}
/**
 * The exhausted-retry list, checked: fresh by the given clock, captured before
 * Rails was exported, and no subscription named twice. The bridge and the full
 * import share it. Returns the Rails account subscription ids.
 */
export function exhaustedPlanIds(
  input: z.infer<typeof exhaustedSchema>,
  exportedAt: string,
  now: number,
  maxAgeMs: number,
): ReadonlySet<string> {
  const exhausted = exhaustedSchema.parse(input);
  assertBridgeFresh(exhausted.capturedAt, now, maxAgeMs);
  if (Date.parse(exhausted.capturedAt) > Date.parse(exportedAt))
    throw new Error("exhausted retry capture is later than Rails snapshot");
  const planIds = new Set(exhausted.pairs.map((pair) => pair.railsAccountSubscriptionId));
  if (
    new Set(exhausted.pairs.map((pair) => pair.stripeSubscriptionId)).size !==
      exhausted.pairs.length ||
    planIds.size !== exhausted.pairs.length
  )
    throw new Error("ambiguous exhausted retry binding");
  return planIds;
}
export function emptyBridgeCounts(): z.infer<typeof countsSchema> {
  return {
    add: 0,
    extend: 0,
    "would-shorten-or-end": 0,
    would_become_open_ended: 0,
    unchanged: 0,
    "excluded-suppressed": 0,
    "excluded-pending": 0,
    "excluded-open": 0,
    "excluded-exhausted": 0,
    unmatched: 0,
    "writer-owned-skipped": 0,
    ambiguous: 0,
  };
}
