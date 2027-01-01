import { z } from "zod";
import { date, keyed, type Match, type RailsFacts, type Snapshot } from "./erasure-cb-model";

import { newerRailsAccountSchema, preAxiomBindingSchema } from "./erasure-cb-preaxiom";

export class ErasureError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ErasureError";
  }
}
// Only schema/query names reach this error. Never attach SQL, parameters or driver causes.
export class ReadTimeoutError extends ErasureError {
  constructor(readonly queryName: string) {
    if (!/^[A-Za-z0-9_.-]{1,160}$/.test(queryName)) throw new Error("unsafe query name");
    super("DB_READ_TIMEOUT:" + queryName);
  }
}
export function refuse(code: string): never {
  throw new ErasureError(code);
}
export function errorCode(error: unknown): string {
  if (error instanceof ErasureError) return error.code;
  if (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
  )
    return `IO_${error.code}`;
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "HTTP_READ_TIMEOUT";
    if (error.name === "AbortError") return "OPERATION_ABORTED";
    if (error.name === "ZodError") return "BOUNDARY_DATA_INVALID";
    if (error instanceof SyntaxError) return "JSON_INVALID";
    const causes: Record<string, string> = {
      "affected row count drift": "AFFECTED_ROW_COUNT_DRIFT",
      "delete readback failed": "DELETE_READBACK_FAILED",
      "anonymization readback failed": "ANONYMIZATION_READBACK_FAILED",
      "unbounded mutation refused": "UNBOUNDED_MUTATION_REFUSED",
      "unsafe identifier": "UNSAFE_SQL_IDENTIFIER",
    };
    return Object.hasOwn(causes, error.message)
      ? (causes[error.message] ?? "UNEXPECTED_IO_FAILURE")
      : "UNEXPECTED_IO_FAILURE";
  }
  return "UNEXPECTED_IO_FAILURE";
}
/** The database a run reads or writes: host, port, database and branch, keyed. Credentials are not part of it. */
export function sourceFingerprint(raw: string, key: string, branch: string): string {
  const url = new URL(raw);
  return keyed(
    { host: url.hostname, port: url.port || "3306", database: url.pathname, branch },
    key,
  );
}
export const sourceProofSchema = z.object({
  verifiedBy: z.literal("Lockjaw"),
  livenessTable: z
    .enum([
      "egghead_User",
      "egghead_LessonProgress",
      "egghead_ResourceProgress",
      "egghead_MerchantEvents",
      "GrantEventReceipt",
    ])
    .default("egghead_LessonProgress"),
  branch: z.string().min(1),
  credentialId: z.string().min(1),
  credentialBinding: z.string().regex(/^[a-f0-9]{64}$/),
  role: z.enum(["reader", "readwriter"]),
  verifiedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export const backupSchema = z.object({
  verifiedBy: z.literal("Lockjaw"),
  sourceBranch: z.string(),
  sourceCredentialId: z.string(),
  branch: z.string().regex(/^erasure-backup-[a-z0-9-]+$/),
  createdAt: z.iso.datetime(),
  verifiedAt: z.iso.datetime(),
  restoredFromBackup: z.literal(true),
  dataReadbackSha256: z.string().regex(/^[a-f0-9]{64}$/),
  approval: z.string().min(1),
  destroyPolicy: z.literal("7 days after clean readback"),
});
export const railsFactSchema = z.object({
  preAxiomBindings: z.array(preAxiomBindingSchema).optional(),
  preAxiomReadComplete: z.boolean().optional(),
  preAxiomUnresolvedBindings: z.number().int().nonnegative().optional(),
  preAxiomLiveSubscriptions: z.number().int().nonnegative().optional(),
  authoritySource: z.enum(["axiom-completed-deletion-start", "custody-erase-receipt"]).optional(),
  // Everything Rails logged for the account: when its first deletion started, and
  // when its last one finished. Null when a custody receipt gave the date.
  firstDeletionStartedAt: z.iso.datetime().nullable().optional(),
  lastDeletionCompletedAt: z.iso.datetime().nullable().optional(),
  authorityConflict: z.boolean().optional(),
  custodyUnresolvedUpperBound: z.boolean().optional(),
  // How many Rails users the address resolved to. Absent in older evidence,
  // which therefore never qualifies a CourseBuilder-native request.
  railsUserCount: z.number().int().nonnegative().optional(),
  resolvedRailsUserId: z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .nullable()
    .optional(),
  /** Whether the resolved account signs in with this address today. An opt-out or a
   * contact can lead to an account as well. Absent in older evidence. */
  loginAtAddress: z.boolean().optional(),
  /** The account and its contacts have no address left but the account's own scrambled one. */
  onlyOwnScrambledAddress: z.boolean().optional(),
  // Set together, only when a deleted account's address is on newer Rails
  // accounts today. Every other fact here is then the deleted account's alone.
  ownRailsUserId: z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .optional(),
  newerRailsAccounts: z.array(newerRailsAccountSchema).nonempty().optional(),
  importedAt: z.iso.datetime().nullable().default(null),
  erasureAt: z.iso.datetime().nullable(),
  userCreatedAt: z.iso.datetime().nullable(),
  lastSignInAt: z.iso.datetime().nullable(),
  /** The older of the two sign-in times Rails keeps, null when it has only one. */
  previousSignInAt: z.iso.datetime().nullable().optional(),
  /** Whether both have the same IP address. The address itself never leaves Rails. */
  sameSignInIp: z.boolean().optional(),
  /** Lesson views, progress, tokens, grants and sessions after the deletion: since the last
   * completion (or the custody receipt's own) if that's within ten minutes of the start,
   * and since the start if not. */
  activityAfterDeletion: z.number().int().nonnegative().optional(),
  subscriptionIds: z.array(z.string().regex(/^sub_[A-Za-z0-9]+$/)).default([]),
  customerIds: z.array(z.string().regex(/^cus_[A-Za-z0-9]+$/)),
  subscriptions: z.array(
    z.object({
      createdAt: z.iso.datetime(),
      live: z.boolean(),
      /** Null for a plan that Stripe never had. Absent in older evidence, as is the next. */
      stripeId: z
        .string()
        .regex(/^sub_[A-Za-z0-9]+$/)
        .nullable()
        .optional(),
      paidUntil: z.iso.datetime().nullable().optional(),
    }),
  ),
  purchases: z.array(
    z.object({
      createdAt: z.iso.datetime(),
      unrefunded: z.boolean(),
      selfInitiated: z.boolean().default(false),
      /** The Stripe charge Rails has for it. Absent in older evidence. */
      chargeId: z
        .string()
        .regex(/^(?:ch|py)_[A-Za-z0-9]+$/)
        .nullable()
        .optional(),
    }),
  ),
  coverage: z.enum(["complete", "partial"]),
});
export const railsEvidenceSchema = z.object({
  version: z.literal(2),
  capturedAt: z.iso.datetime(),
  candidateSha256: z.string(),
  erasureDateAuthority: z.string().min(1),
  erasureAuthoritySha256: z.string().regex(/^[a-f0-9]{64}$/),
  facts: z.array(z.object({ hmac: z.string().regex(/^[a-f0-9]{64}$/), evidence: railsFactSchema })),
});
/**
 * Refuses evidence whose exporter didn't ask everything yet. These three came last, and
 * the schema has them as optional so that older files can still be read. Without them a
 * person holds for a reason that isn't true, and "nobody looked" reads like "nothing there".
 */
export function assertEverythingAsked(facts: z.infer<typeof railsEvidenceSchema>["facts"]) {
  const older = facts.some(
    ({ evidence }) =>
      evidence.loginAtAddress === undefined ||
      evidence.subscriptions.some(
        (plan) => plan.stripeId === undefined || plan.paidUntil === undefined,
      ),
  );
  if (older) refuse("RAILS_EVIDENCE_OUTDATED");
}
export type SourceProof = z.infer<typeof sourceProofSchema>;
export const livenessColumns = {
  egghead_User: "updatedAt",
  egghead_LessonProgress: "updatedAt",
  egghead_ResourceProgress: "updatedAt",
  egghead_MerchantEvents: "createdAt",
  GrantEventReceipt: "observedAt",
} satisfies Record<SourceProof["livenessTable"], "updatedAt" | "createdAt" | "observedAt">;
/** The tables that can show that live has moved on since the backup. Only these two have an
 * index on their time. The query on any other can take longer than it may. */
export const backupWitnesses: ReadonlySet<SourceProof["livenessTable"]> = new Set([
  "GrantEventReceipt",
  "egghead_MerchantEvents",
]);
export function livenessTimestamp(
  table: SourceProof["livenessTable"],
  value: unknown,
): number | null {
  if (table !== "GrantEventReceipt") return typeof value === "string" ? date(value) : null;
  // Grant handler stores Date.now() unchanged: epoch milliseconds, never epoch seconds.
  const timestamp =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value)
        ? Number(value)
        : NaN;
  return Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : null;
}
export function checkSource(
  proof: SourceProof,
  raw: string,
  key: string,
  apply: boolean,
  now: number,
) {
  if (proof.credentialBinding !== keyed(raw, key)) refuse("CREDENTIAL_BINDING_MISMATCH");
  const age = now - Date.parse(proof.verifiedAt);
  if (age < 0 || age > 3600000 || Date.parse(proof.expiresAt) <= now)
    refuse("SOURCE_ATTESTATION_EXPIRED");
  if (apply && proof.role !== "readwriter") refuse("WRITER_ROLE_REQUIRED");
  if (!apply && proof.role !== "reader") refuse("READER_ROLE_REQUIRED");
}
export function checkBackup(
  proof: z.infer<typeof backupSchema>,
  source: SourceProof,
  now: number,
  newest: number,
) {
  if (
    proof.sourceBranch !== source.branch ||
    proof.sourceCredentialId !== source.credentialId ||
    proof.branch === source.branch
  )
    refuse("BACKUP_BRANCH_BINDING_MISMATCH");
  const age = now - Date.parse(proof.verifiedAt);
  if (age < 0 || age > 3600000 || Date.parse(proof.createdAt) > now) refuse("BACKUP_PROOF_EXPIRED");
  if (now - Date.parse(proof.createdAt) > 24 * 3600000) refuse("BACKUP_TOO_OLD");
  if (newest <= Date.parse(proof.createdAt) || newest > now + 300000)
    refuse("PRODUCTION_LIVENESS_NOT_NEWER_THAN_BACKUP");
}
function histogram(values: (number | null)[]) {
  const buckets: Record<string, number> = {};
  for (const timestamp of values) {
    const label =
      timestamp === null
        ? "unknown"
        : new Date(Math.floor(timestamp / 3600000) * 3600000).toISOString();
    buckets[label] = (buckets[label] ?? 0) + 1;
  }
  return buckets;
}
function clusters(values: (number | null)[]) {
  const buckets = new Map<number, number>();
  for (const timestamp of values)
    if (timestamp !== null) {
      const second = Math.floor(timestamp / 1000) * 1000;
      buckets.set(second, (buckets.get(second) ?? 0) + 1);
    }
  return [...buckets]
    .filter(([, count]) => count >= 3)
    .map(([timestamp, count]) => ({ timestamp, count }));
}
function publicClusters(source: { timestamp: number; count: number }[]) {
  const hours = new Map<number, number>();
  for (const row of source) {
    const hour = Math.floor(row.timestamp / 3600000) * 3600000;
    hours.set(hour, (hours.get(hour) ?? 0) + row.count);
  }
  return [...hours].map(([hour, count]) => ({ hour: new Date(hour).toISOString(), count }));
}
function compare(
  a: number | null,
  b: number | null,
  into: Record<"before" | "equal" | "after" | "unknown", number>,
) {
  into[a === null || b === null ? "unknown" : a < b ? "before" : a > b ? "after" : "equal"]++;
}
export function temporalEvidence(input: {
  data: Snapshot;
  matches: Map<string, Match>;
  rails: Map<string, RailsFacts>;
  key?: string;
  reviewedSubjects?: ReadonlySet<string>;
  creationCensus?: { data: Snapshot; matches: Map<string, Match> };
}) {
  const tombstones: (number | null)[] = [],
    users: (number | null)[] = [],
    erasures: (number | null)[] = [];
  const userVsTombstone = { before: 0, equal: 0, after: 0, unknown: 0 };
  const tombstoneVsErasure = { before: 0, equal: 0, after: 0, unknown: 0 };
  const clockless = (hmac: string) => {
    const facts = input.rails.get(hmac);
    return facts?.preAxiomBindings !== undefined && facts.erasureAt === null;
  };
  const selectedCreation = new Map(
    (input.data["egghead_User"] ?? []).map((row) => [row["id"], date(row["createdAt"])]),
  );
  for (const [id, match] of input.matches) {
    // These subjects are judged by the four-condition predicate, never a date
    // or an import-cluster exception. Known-time authority retains its old gate.
    if (clockless(match.hmac)) continue;
    const tombstone = input.data["egghead_ErasureSuppression"]?.find(
      (r) => r["hmac"] === match.hmac,
    );
    const rail = input.rails.get(match.hmac);
    const t = date(tombstone?.["createdAt"]),
      u = selectedCreation.get(id) ?? null,
      e = date(rail?.erasureAt);
    tombstones.push(t);
    users.push(u);
    erasures.push(e);
    compare(u, t, userVsTombstone);
    compare(t, e, tombstoneVsErasure);
  }
  const census = input.creationCensus;
  const censusCreation = census
    ? new Map((census.data["egghead_User"] ?? []).map((row) => [row["id"], date(row["createdAt"])]))
    : selectedCreation;
  const creationTimes = census
    ? [...census.matches]
        .filter(([, match]) => !clockless(match.hmac))
        .map(([id]) => censusCreation.get(id) ?? null)
    : users;
  const importClusters = { tombstones: clusters(tombstones), users: clusters(creationTimes) };
  const codes: string[] = [];
  // Unknown erasure times are an explicitly held fourth group, never a fallback date.
  if (
    [...input.matches].some(
      ([id, match]) =>
        !clockless(match.hmac) && selectedCreation.has(id) && selectedCreation.get(id) === null,
    ) ||
    (census !== undefined &&
      [...census.matches].some(
        ([id, match]) => !clockless(match.hmac) && (censusCreation.get(id) ?? null) === null,
      ))
  )
    codes.push("SOURCE_DATE_MISSING");
  const unreviewedCreationClusters = importClusters.users.filter((cluster) =>
    [...input.matches]
      .filter(
        ([id, match]) =>
          !clockless(match.hmac) &&
          Math.floor((censusCreation.get(id) ?? -Infinity) / 1000) * 1000 === cluster.timestamp,
      )
      .some(
        ([id]) => !input.key || !input.reviewedSubjects?.has(keyed(id, input.key).slice(0, 16)),
      ),
  );
  if (unreviewedCreationClusters.length) codes.push("IMPORT_SHAPED_DATES_REQUIRE_REVIEW");
  const warnings: string[] = [];
  if (importClusters.tombstones.length) warnings.push("TOMBSTONE_LOAD_CLUSTER_INFORMATIONAL");
  if (tombstones.some((v) => v === null)) warnings.push("TOMBSTONE_LOAD_TIME_MISSING");
  return {
    codes,
    warnings,
    tombstones: histogram(tombstones),
    users: histogram(users),
    railsErasures: histogram(erasures),
    userVsTombstone,
    tombstoneVsErasure,
    importClusters: {
      users: publicClusters(importClusters.users),
      tombstones: publicClusters(importClusters.tombstones),
    },
    unreviewedCreationClusters: publicClusters(unreviewedCreationClusters),
  };
}
