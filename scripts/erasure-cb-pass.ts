// Operator-only maintenance CLI. There is no production permission or application import.
import { markerSql, markerMatches } from "../apps/web/src/marketing/marker";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { openSync, writeSync, fsyncSync, closeSync } from "node:fs";
import { basename } from "node:path";
import { lookupIndexes, foreignKeys, orderChanges } from "./erasure-cb-schema";
import { checkCascades, checkWriteConstraints } from "./erasure-cb-constraints";
import { erasedSubject, rediscoveryFindings } from "./erasure-cb-rediscovery";
import { preAxiomCoverageBlockers } from "./erasure-cb-preaxiom";
import { verifySentinelGuard } from "./erasure-cb-guard";
import {
  readbackSchema,
  anchorsOnly,
  finishReadback,
  isMovingRead,
  writersFrom,
  writersSchema,
} from "./erasure-cb-readback";
import { commitCheckHolds, createCommitCheck } from "./erasure-cb-commit-check";
import { heldChanges } from "./erasure-cb-held";
import {
  legacyIndexMarkers,
  legacyIndexSubject,
  type LegacyIndexSubject,
} from "./erasure-cb-legacy-index";
import {
  deletedRailsIds,
  fenceLegacyIndexWriter,
  legacyIndexAccess,
  legacyIndexMarkersPresent,
  legacyIndexRemaining,
  recordLegacyIndexErasure,
  recordLegacyIndexSuppressionKey,
} from "./erasure-cb-legacy-index-db";
import { readFormerHashes, readMovedMembers } from "./erasure-cb-moved-members";
import type { Neighbour } from "./erasure-cb-shared-address";
import { listedRailsIds, readNeighbours } from "./erasure-cb-shared-address-db";
import { parseArgs } from "node:util";
import {
  creationExceptionsSchema,
  reviewedBlockerExceptionSchema,
  reviewedExceptionFailure,
} from "./erasure-cb-exceptions";
import {
  NATIVE_REQUEST_SOURCE,
  applyNativeRequests,
  railsIdOfFacts,
  readPassRequests,
  refuseWrongAccount,
} from "./erasure-cb-native-request";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  buildPlan,
  marketingListFits,
  candidateCommitment,
  mergePlans,
  resolveHolds,
  keyed,
  publicReceipt,
  sha,
  date,
  TOMBSTONE,
  retainedWriterPolicies,
  type Candidate,
  type Change,
  type Match,
  type Column,
  type RailsFacts,
  type Snapshot,
} from "./erasure-cb-model";
import { isWithinAYear } from "./erasure-cb-earlier-payment";
import {
  connect,
  identifier,
  deadlineTimeout,
  inventory,
  ignoredTables,
  mutateBatch,
  verifyBatch,
  changeBatches,
  PRIMARY_KEY_BATCH_SIZE,
  queryRows,
  type Db,
  isReadBudgetError,
  databaseTime,
} from "./erasure-cb-store";
import {
  discover,
  schemaSql,
  walk,
  targeted,
  findingsFor,
  heldOwnSnapshot,
  lockPrimaryRows,
  type Discovery,
} from "./erasure-cb-reads";
import {
  readStripe,
  createGuestLedger,
  guestLedgerDiagnostics,
  isRunLevelStripeFailure,
  type BillingIdentity,
  type BillingFault,
} from "./erasure-cb-stripe";
import { sequence } from "./erasure-cb-sequence";
import { readCreationCensus } from "./erasure-cb-temporal";
import { assertNativeSignupErased } from "./erasure-cb-native-signup";
import {
  backupSchema,
  sourceProofSchema,
  assertEverythingAsked,
  railsEvidenceSchema,
  checkSource,
  checkBackup,
  backupWitnesses,
  livenessColumns,
  livenessTimestamp,
  type SourceProof,
  temporalEvidence,
  refuse,
  errorCode,
  ErasureError,
  ReadTimeoutError,
  sourceFingerprint,
} from "./erasure-cb-evidence";

import { assertSubjectPin, readPinnedSubjects, selectSubjects } from "./erasure-cb-subjects";

const groupSchema = z.enum([
  "returned",
  "paid",
  "delete",
  "erasure-time-unknown",
  "held: unresolved coverage",
  "charged after erasure",
]);
// 10 records what the writers were doing. A version-9 receipt was reviewed for a
// run with the grant writer paused, so it can't approve one with writers on.
const RECEIPT_VERSION = 10;
const receiptSchema = z.object({
  version: z.literal(RECEIPT_VERSION),
  writers: writersSchema,
  candidateSha256: z.string().regex(/^[a-f0-9]{64}$/),
  subjectSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  maxDeleteUsers: z.number().int().positive().nullable(),
  writerWindowMs: z.number().int().positive(),
  maxLockRoundTrips: z.number().int().positive(),
  mode: z.literal("dry-run"),
  asOf: z.iso.datetime(),
  creationExceptionSha256: z.string().nullable(),
  // The pinned CourseBuilder-native request file (erasure-cb-native-request.ts).
  nativeRequestSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .optional(),
  // A native preflight receipt is the writer's eligibility evidence, never an apply plan.
  nativePreflight: z.boolean().optional(),
  source: z.string(),
  schema: z.string(),
  railsEvidenceSha256: z.string(),
  erasureAuthoritySha256: z.string(),
  auxiliarySentinel: z.enum(["not-needed", "absent", "valid", "collision"]),
  expectedDeleteCount: z.number().int().nonnegative(),
  groups: z.object({ returned: z.number(), paid: z.number(), delete: z.number() }),
  commitment: z.string(),
  targets: z.array(
    z.object({
      prefix: z.string(),
      subject: z.string(),
      group: groupSchema,
      liveSubscriptions: z.number(),
      commitment: z.string(),
    }),
  ),
});
const sealedSchema = z.object({ iv: z.string(), tag: z.string(), ciphertext: z.string() });
const pinnedPlanSchema = z.object({
  receiptSha256: z.string(),
  creationExceptionSha256: z.string().nullable().optional(),
  reviewedBlockerExceptions: z.array(reviewedBlockerExceptionSchema).default([]),
  nativeRequestSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .optional(),
  subjectSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  targets: z.array(
    z.object({
      id: z.string(),
      hmac: z.string(),
      group: groupSchema,
    }),
  ),
});
import { ERASURE_SENTINEL_EMAIL } from "@egghead/core/erasure-sentinel";
type SealedPurpose = "plan" | "rails-evidence";
function cipherKey(key: string, purpose: SealedPurpose) {
  return new Uint8Array(
    hkdfSync(
      "sha256",
      key,
      "egghead-erasure-cb-v1",
      purpose === "plan" ? "private-target-plan-v2" : "rails-evidence-v2",
      32,
    ),
  );
}
export function sealPlan(value: unknown, key: string, purpose: SealedPurpose = "plan"): string {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", cipherKey(key, purpose), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return JSON.stringify({
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    ciphertext: ciphertext.toString("hex"),
  });
}
export function openPlan(value: string, key: string, purpose: SealedPurpose = "plan"): unknown {
  const sealed = sealedSchema.parse(JSON.parse(value));
  const decipher = createDecipheriv(
    "aes-256-gcm",
    cipherKey(key, purpose),
    Buffer.from(sealed.iv, "hex"),
  );
  decipher.setAuthTag(Buffer.from(sealed.tag, "hex"));
  return JSON.parse(
    Buffer.concat([
      decipher.update(Buffer.from(sealed.ciphertext, "hex")),
      decipher.final(),
    ]).toString(),
  );
}
export function assertApplicable(input: {
  receipt: ReturnType<typeof publicReceipt>;
  pinned: {
    source: string;
    schema: string;
    commitment: string;
    expectedDeleteCount: number;
    groups: { delete: number };
  };
  expectedSha: string;
  actualSha: string;
}) {
  if (input.receipt.groups.delete === 0) refuse("NOTHING_DELETABLE");
  if (input.expectedSha !== input.actualSha) refuse("RECEIPT_SHA_MISMATCH");
  if (input.receipt.source !== input.pinned.source) refuse("SOURCE_MISMATCH");
  if (input.receipt.schema !== input.pinned.schema) refuse("SCHEMA_MISMATCH");
  if (input.receipt.commitment !== input.pinned.commitment) refuse("DELETE_SET_DRIFT");
  if (
    input.receipt.groups.delete !== input.pinned.groups.delete ||
    input.receipt.groups.delete !== input.pinned.expectedDeleteCount
  )
    refuse("DELETE_COUNT_DRIFT");
  if (
    input.receipt.blockers.length ||
    input.receipt.targets.some((t) => t.group === "delete" && t.blockers.length)
  )
    refuse("COVERAGE_UNRESOLVED");
}
async function pinnedFile(path: string | undefined, expected: string | undefined, code: string) {
  if (!path || !expected) refuse(code);
  const bytes = await readFile(path, "utf8");
  if (sha(bytes) !== expected) refuse(code);
  return bytes;
}
function combine(data: Snapshot[], columns: Awaited<ReturnType<typeof inventory>>): Snapshot {
  const combined: Snapshot = {};
  const present = new Map<string, Set<string>>();
  for (const snapshot of data)
    for (const [table, rows] of Object.entries(snapshot)) {
      const primary = columns.filter((c) => c.table === table && c.primary).map((c) => c.column);
      const prior = combined[table] ?? [],
        keys = present.get(table) ?? new Set<string>();
      for (const row of rows) {
        const key = JSON.stringify(primary.map((column) => row[column] ?? null));
        if (!keys.has(key)) {
          keys.add(key);
          prior.push(row);
        }
      }
      present.set(table, keys);
      combined[table] = prior;
    }
  combined["egghead_User"] ??= [];
  combined["egghead_ErasureSuppression"] ??= [];
  return combined;
}
function billing(
  data: Snapshot,
  discovery: Discovery,
  rails: Map<string, RailsFacts>,
  neighbours: ReadonlyMap<string, readonly Neighbour[]>,
  asOf: number,
): BillingIdentity[] {
  return [...discovery.matches].map(([id, match]) => {
    const user = data["egghead_User"]?.find((r) => r["id"] === id);
    // Another old account that goes with them mustn't have a running plan either.
    const others = neighbours.get(id) ?? [];
    const customers = [
      ...(data["egghead_MerchantCustomer"] ?? [])
        .filter((r) => r["userId"] === id)
        .flatMap((r) =>
          typeof r["identifier"] === "string" && r["identifier"].startsWith("cus_")
            ? [r["identifier"]]
            : [],
        ),
      ...others.flatMap((other) => other.customerIds),
    ];
    const ownCustomerIds = new Set(
      (data["egghead_MerchantCustomer"] ?? [])
        .filter((row) => row["userId"] === id)
        .map((row) => row["id"]),
    );
    const subscriptionIds = [
      ...(data["egghead_MerchantSubscription"] ?? [])
        .filter((row) => ownCustomerIds.has(row["merchantCustomerId"]))
        .flatMap((row) =>
          typeof row["identifier"] === "string" && row["identifier"].startsWith("sub_")
            ? [row["identifier"]]
            : [],
        ),
      ...others.flatMap((other) => other.subscriptionIds),
    ];
    return {
      id,
      hmac: match.hmac,
      coverageGaps: [
        ...(!user
          ? ["USER_ROW_MISSING"]
          : typeof user["email"] !== "string"
            ? ["USER_EMAIL_MISSING"]
            : []),
        ...([
          ...["egghead_MerchantCustomer", "egghead_MerchantCharge"].flatMap((table) =>
            (data[table] ?? []).filter((row) => row["userId"] === id),
          ),
          ...(data["egghead_MerchantSubscription"] ?? []).filter((row) =>
            ownCustomerIds.has(row["merchantCustomerId"]),
          ),
        ].some((row) => typeof row["identifier"] !== "string" || !row["identifier"])
          ? ["STRIPE_ID_UNRESOLVED"]
          : []),
      ],
      subscriptionIds,
      checkoutChargeIds: (data["egghead_Purchase"] ?? [])
        .filter(
          (row) =>
            row["userId"] === id &&
            (data["egghead_MerchantSession"] ?? []).some(
              (session) =>
                session["id"] === row["merchantSessionId"] &&
                typeof session["identifier"] === "string" &&
                session["identifier"].startsWith("cs_"),
            ) &&
            (date(row["createdAt"]) ?? -Infinity) >
              (date(rails.get(match.hmac)?.erasureAt) ?? Infinity) &&
            Number(row["totalAmount"]) > 0 &&
            row["status"] === "Valid",
        )
        .flatMap((purchase) =>
          (data["egghead_MerchantCharge"] ?? [])
            .filter(
              (charge) =>
                charge["id"] === purchase["merchantChargeId"] &&
                charge["userId"] === id &&
                !charge["merchantSubscriptionId"],
            )
            .flatMap((charge) =>
              typeof charge["identifier"] === "string" ? [charge["identifier"]] : [],
            ),
        ),
      emails: [
        ...new Set([
          ...match.rawEmails,
          ...(typeof user?.["email"] === "string" ? [user["email"]] : []),
        ]),
      ],
      customerIds: customers,
      hasRecentPurchase:
        (data["egghead_Purchase"] ?? []).some(
          (row) =>
            row["userId"] === id &&
            row["status"] !== "Refunded" &&
            isWithinAYear(date(row["createdAt"]), asOf),
        ) ||
        (rails.get(match.hmac)?.purchases ?? []).some(
          (purchase) => purchase.unrefunded && isWithinAYear(date(purchase.createdAt), asOf),
        ),
      rails: rails.get(match.hmac),
    };
  });
}
function needsSentinel(candidates: Candidate[]) {
  return candidates.some((candidate) =>
    candidate.changes.some((change) =>
      Object.entries(change.set ?? {}).some(
        ([column, value]) =>
          value === TOMBSTONE &&
          ["userId", "sourceUserId", "targetUserId", "invitedById"].includes(column),
      ),
    ),
  );
}
export async function inspectSentinel(
  db: Db,
  columns: Column[],
  lock = false,
  deadlineAt?: number,
): Promise<"absent" | "valid" | "collision"> {
  const rows = await queryRows(
    db,
    "SELECT * FROM egghead_User WHERE id = ?",
    [TOMBSTONE],
    deadlineTimeout(deadlineAt, "TRANSACTION_WRITE_BUDGET_EXCEEDED"),
  );
  if (lock) await lockPrimaryRows(db, columns, "egghead_User", rows, deadlineAt);
  const row = rows[0];
  if (
    row &&
    (row["id"] !== TOMBSTONE ||
      row["email"] !== ERASURE_SENTINEL_EMAIL ||
      row["name"] !== "Erased" ||
      row["role"] !== "user" ||
      row["fields"] !== "{}")
  )
    return "collision";
  let authCollision = false;
  await sequence(
    [
      "Account",
      "Session",
      "Entitlement",
      "UserRole",
      "UserPermission",
      "PersonalAccessToken",
      "DeviceAccessToken",
      "LegacyFeedToken",
      "OrganizationMembership",
    ],
    async (table) => {
      const tableName = "egghead_" + table;
      await walk({
        db,
        columns,
        table: tableName,
        select: columns
          .filter((column) => column.table === tableName)
          .map((column) => column.column),
        filter: "`userId` IN (?)",
        values: [TOMBSTONE],
        deadlineAt: deadlineAt ?? performance.now() + 10000,
        page: async (found) => {
          if (lock) await lockPrimaryRows(db, columns, tableName, found, deadlineAt);
          if (found.length) {
            authCollision = true;
            return false;
          }
          return undefined;
        },
      });
    },
  );
  return authCollision ? "collision" : row ? "valid" : "absent";
}
async function sentinel(
  db: Db,
  columns: Column[],
  deadlineAt: number,
): Promise<"created" | "verified"> {
  const state = await inspectSentinel(db, columns, true, deadlineAt);
  if (state === "collision") refuse("SENTINEL_COLLISION");
  if (state === "absent") {
    await db.execute(
      {
        sql: "INSERT INTO egghead_User (id,email,name,role,fields,createdAt) VALUES (?, ?, 'Erased', 'user', '{}', '1970-01-01 00:00:01')",
        timeout: deadlineTimeout(deadlineAt, "TRANSACTION_WRITE_BUDGET_EXCEEDED"),
      },
      [TOMBSTONE, ERASURE_SENTINEL_EMAIL],
    );
    return "created";
  }
  return "verified";
}
/** The backup, and the newest row on live that shows live has moved on since it. */
async function readBackupProof(
  db: Db,
  args: { "backup-proof"?: string | undefined; "backup-sha"?: string | undefined },
  sourceProof: SourceProof,
) {
  const backupBytes = await pinnedFile(
    args["backup-proof"],
    args["backup-sha"],
    "BACKUP_PROOF_PIN_REQUIRED",
  );
  const backup = backupSchema.parse(JSON.parse(backupBytes));
  const table = sourceProof.livenessTable;
  const column = identifier(livenessColumns[table]);
  // This is an aggregate liveness probe, not a client-side full-table snapshot.
  const [row] = await queryRows(db, `SELECT MAX(${column}) AS newest FROM ${identifier(table)}`);
  const newest = livenessTimestamp(table, row?.["newest"]);
  if (newest === null) refuse("PRODUCTION_LIVENESS_UNKNOWN");
  checkBackup(backup, sourceProof, Date.now(), newest);
  return { backup, backupBytes, newest };
}
/**
 * Reasons to leave one person out and carry on. In each, the transaction was
 * rolled back, the pass's own statements behaved, and someone else's change or
 * the size of the job is the cause. Anything not listed here stops the run:
 * a wrong affected-row count or a failed readback of rows the pass has locked
 * means the pass itself is wrong, and the next person isn't safe either.
 */
const holdOnePerson: ReadonlySet<string> = new Set([
  "PER_USER_DELETE_DRIFT",
  "LOCKED_PRIMARY_KEY_DRIFT",
  "TARGET_CLOSURE_DRIFT",
  "TARGET_REFERENCE_DRIFT",
  "TOO_LARGE_FOR_ONE_TRANSACTION",
  "TRANSACTION_WRITE_BUDGET_EXCEEDED",
  "TRANSACTION_COMMIT_BUDGET_EXCEEDED",
  ...commitCheckHolds,
]);
/**
 * The number of an error the database itself sent. A broken connection has an
 * errno too, a negative one from the operating system and without a SQL state.
 * That one says nothing about the statement, so it isn't counted here.
 */
const errnoOf = (error: unknown): number | null =>
  typeof error === "object" &&
  error !== null &&
  "errno" in error &&
  typeof error.errno === "number" &&
  error.errno > 0 &&
  "sqlState" in error &&
  typeof error.sqlState === "string"
    ? error.errno
    : null;
/**
 * Our own client timer ended this query. queryRows has already closed the
 * connection; a timed-out write has left it busy, so a ROLLBACK would queue
 * behind the stuck statement. Either way we are the ones who drop it.
 */
const timedOutHere = (error: unknown) =>
  error instanceof ReadTimeoutError ||
  (error instanceof Error && "code" in error && error.code === "PROTOCOL_SEQUENCE_TIMEOUT");
/** MySQL gives up on a lock after 50 seconds by default; allow a little more. */
const CLOSED_ROLLBACK_WAIT_MS = 60000;
export type CliDependencies = {
  http?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  beforeTransaction?: (candidate: Candidate, db: Db) => Promise<void>;
  /** Test seam: runs after custody, before the key record's locked transaction. */
  beforeRecordKey?: (db: Db) => Promise<void>;
  beforeMutations?: (candidate: Candidate, db: Db) => Promise<void>;
  emit?: (value: unknown) => void;
  monotonicNow?: () => number;
  commit?: (db: Db, timeout: number) => Promise<void>;
  rollback?: (db: Db) => Promise<void>;
  connect?: typeof connect;
  repoDir?: string;
  readBudgetMs?: number;
  /** Test seam: how long after an apply a scan counts as the later one. */
  laterScanMs?: number;
  /** Test seam: how long to wait for a closed connection's transaction to end. */
  closedRollbackWaitMs?: number;
  beforeRead?: (
    phase:
      | "initial"
      | "preflight"
      | "commit-check"
      | "held-readback"
      | "deleted-readback"
      | "index-readback"
      | "refusals-readback",
    id: string,
    db: Db,
  ) => Promise<void>;
};
export async function runCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
  deps: CliDependencies = {},
): Promise<number> {
  const monotonicNow = deps.monotonicNow ?? performance.now.bind(performance);
  const emit = deps.emit ?? ((value: unknown) => console.log(JSON.stringify(value)));
  const args = parseArgs({
    args: argv,
    options: {
      apply: { type: "boolean", default: false },
      "sentinel-guard-live": { type: "string" },
      "grant-writer-paused": { type: "string" },
      "writer-window-ms": { type: "string" },
      "max-delete-users": { type: "string" },
      "readback-only": { type: "string" },
      "readback-sha": { type: "string" },
      receipt: { type: "string" },
      "receipt-sha": { type: "string" },
      "sealed-plan": { type: "string" },
      "source-proof": { type: "string" },
      "source-sha": { type: "string" },
      "schema-file": { type: "string" },
      "rails-evidence": { type: "string" },
      "rails-sha": { type: "string" },
      "subject-file": { type: "string" },
      "subject-sha": { type: "string" },
      "backup-proof": { type: "string" },
      "backup-sha": { type: "string" },
      out: { type: "string" },
      "max-lock-round-trips": { type: "string" },
      "creation-exceptions": { type: "string" },
      "creation-exceptions-sha": { type: "string" },
      "native-requests": { type: "string" },
      "native-requests-sha": { type: "string" },
      "native-preflight": { type: "boolean", default: false },
      "record-index-suppression-key": { type: "boolean", default: false },
    },
  }).values;
  // The no-delete key record writes one lock row field; it proves the key the
  // way apply does (fresh Rails evidence sealed under it) and takes no other mode.
  const recordKey = args["record-index-suppression-key"];
  if (recordKey && (args.apply || args["readback-only"] !== undefined))
    refuse("RECORD_KEY_MODE_CONFLICT");
  if (recordKey && (args["rails-evidence"] === undefined || args["rails-sha"] === undefined))
    refuse("RAILS_EVIDENCE_PIN_REQUIRED");
  if (recordKey && env["EGGHEAD_ERASURE_OPERATOR"] !== "Lockjaw")
    refuse("LOCKJAW_OPERATOR_REQUIRED");
  if (args.apply && env["EGGHEAD_ERASURE_OPERATOR"] !== "Lockjaw")
    refuse("LOCKJAW_OPERATOR_REQUIRED");
  if (args.apply && args["readback-only"]) refuse("READBACK_ONLY_NOT_APPLY");
  // Native preflight (Sol r1): the writer's read-only eligibility run, before any
  // suppression row exists. Dry run only.
  const nativePreflight = args["native-preflight"];
  if (nativePreflight && (args.apply || args["readback-only"] !== undefined || recordKey))
    refuse("NATIVE_PREFLIGHT_DRY_RUN_ONLY");
  if (nativePreflight && (!args["native-requests"] || !args["native-requests-sha"]))
    refuse("NATIVE_REQUEST_PIN_REQUIRED");
  // Readback verifies the saved plan and current DB state, not fresh Rails facts.
  if (
    args["readback-only"] &&
    (args["rails-evidence"] !== undefined || args["rails-sha"] !== undefined)
  )
    refuse("READBACK_RAILS_EVIDENCE_NOT_USED");
  const writers = writersFrom(args["grant-writer-paused"]);
  const sentinelGuardLive = args.apply
    ? await verifySentinelGuard(args["sentinel-guard-live"], deps.repoDir)
    : null;
  const key = z.string().min(1).parse(env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);
  const marketingKey =
    env["EGGHEAD_MARKETING_OPT_OUT"] === "true" ? env["EGGHEAD_MARKETING_HMAC_KEY"] : undefined;
  if (
    env["EGGHEAD_MARKETING_OPT_OUT"] === "true" &&
    (!marketingKey ||
      marketingKey.trim() !== marketingKey ||
      key.trim() !== key ||
      marketingKey === key)
  )
    refuse("MARKETING_LIST_UNAVAILABLE");
  const raw = z.string().min(1).parse(env["ERASURE_CB_DATABASE_URL"]);
  const stripeKey = z.string().min(1).parse(env["ERASURE_STRIPE_READ_KEY"]);
  const out = z.string().min(1).parse(args.out);
  const now = Date.now();
  const subjectFile =
    args["subject-file"] !== undefined || args["subject-sha"] !== undefined
      ? await readPinnedSubjects(args["subject-file"], args["subject-sha"])
      : null;
  const subjects = subjectFile?.subjects ?? null;
  const subjectSha256 = subjectFile?.sha256;
  const subjectPin = subjectSha256 !== undefined ? { subjectSha256 } : {};
  const sourceBytes = await pinnedFile(
    args["source-proof"],
    args["source-sha"],
    "SOURCE_PROOF_PIN_REQUIRED",
  );
  const sourceProof = sourceProofSchema.parse(JSON.parse(sourceBytes));
  checkSource(sourceProof, raw, key, args.apply || recordKey, now);
  if (args.apply && !backupWitnesses.has(sourceProof.livenessTable))
    refuse("LIVENESS_TABLE_NOT_ALLOWED");
  const source = sourceFingerprint(raw, key, sourceProof.branch);
  const pinnedBytes = args.apply
    ? await pinnedFile(args.receipt, args["receipt-sha"], "RECEIPT_SHA_MISMATCH")
    : null;
  const pinned = pinnedBytes ? receiptSchema.parse(JSON.parse(pinnedBytes)) : null;
  // 2s closure reserve; 100ms per lock/write/readback round trip. Read cap 80, total cap 53.
  const conservativeCap = Math.floor(Math.min((10000 - 2000) / 100, (18000 - 2000) / (3 * 100)));
  const maxLockRoundTrips = z.coerce
    .number()
    .int()
    .min(1)
    .max(conservativeCap)
    .parse(args["max-lock-round-trips"] ?? pinned?.maxLockRoundTrips ?? conservativeCap);
  if (pinned && pinned.maxLockRoundTrips !== maxLockRoundTrips)
    refuse("LOCK_ROUND_TRIP_CAP_CHANGED");
  const asOf = pinned ? Date.parse(pinned.asOf) : now;
  if (now - asOf > 86400000 || now < asOf) refuse("RECEIPT_EXPIRED_OR_FUTURE");
  const sealed = args.apply
    ? pinnedPlanSchema.parse(
        openPlan(await readFile(z.string().parse(args["sealed-plan"]), "utf8"), key),
      )
    : null;
  if (sealed && pinned)
    assertSubjectPin({
      actual: subjectSha256,
      receipt: pinned.subjectSha256,
      sealed: sealed.subjectSha256,
    });
  if (sealed && sealed.receiptSha256 !== sha(pinnedBytes)) refuse("SEALED_PLAN_RECEIPT_MISMATCH");
  if (
    sealed &&
    pinned &&
    sha(
      JSON.stringify({
        version: 2,
        hmacs: [...new Set(sealed.targets.map((target) => target.hmac))].toSorted(),
      }) + "\n",
    ) !== pinned.candidateSha256
  )
    refuse("PINNED_CANDIDATE_SHA_MISMATCH");
  const maxDeleteUsers = args["max-delete-users"]
    ? z.coerce.number().int().positive().parse(args["max-delete-users"])
    : (pinned?.maxDeleteUsers ?? null);
  const writerWindowMs = z.coerce
    .number()
    .int()
    .positive()
    .max(3600000)
    .parse(args["writer-window-ms"] ?? pinned?.writerWindowMs ?? 3600000);
  if (
    pinned &&
    (maxDeleteUsers !== pinned.maxDeleteUsers || writerWindowMs !== pinned.writerWindowMs)
  )
    refuse("PINNED_BATCH_OR_WINDOW_CHANGED");
  if (pinned && pinned.source !== source) refuse("SOURCE_MISMATCH");
  // The approval was given for a run with the writers in this state.
  if (pinned && sha(pinned.writers) !== sha(writers)) refuse("WRITERS_STATE_CHANGED");
  const railsBytes = args["rails-evidence"]
    ? await pinnedFile(args["rails-evidence"], args["rails-sha"], "RAILS_EVIDENCE_PIN_REQUIRED")
    : null;
  const railsFile = railsBytes
    ? railsEvidenceSchema.parse(openPlan(railsBytes, key, "rails-evidence"))
    : null;
  // Every run that decides about people. Recording the key only takes the file as its proof.
  if (railsFile && !recordKey) assertEverythingAsked(railsFile.facts);
  if (pinned && railsFile?.erasureAuthoritySha256 !== pinned.erasureAuthoritySha256)
    refuse("ERASURE_AUTHORITY_CHANGED");
  if (railsFile) {
    const age = now - Date.parse(railsFile.capturedAt);
    if (age < 0 || age > (args.apply || recordKey ? 15 * 60000 : 86400000))
      refuse("RAILS_EVIDENCE_EXPIRED");
  }
  const exceptionBytes =
    args["creation-exceptions"] || args["creation-exceptions-sha"]
      ? await pinnedFile(
          args["creation-exceptions"],
          args["creation-exceptions-sha"],
          "CREATION_EXCEPTION_PIN_REQUIRED",
        )
      : null;
  const exceptions = exceptionBytes
    ? creationExceptionsSchema.parse(JSON.parse(exceptionBytes))
    : null;
  const reviewedBlockerExceptions = exceptions?.entries ?? [];
  const creationExceptionSha256 = exceptionBytes ? sha(exceptionBytes) : null;
  if (pinned && pinned.creationExceptionSha256 !== creationExceptionSha256)
    refuse("CREATION_EXCEPTION_CHANGED");
  if (
    sealed &&
    (((sealed.creationExceptionSha256 !== undefined ||
      sealed.reviewedBlockerExceptions.length > 0) &&
      sealed.creationExceptionSha256 !== creationExceptionSha256) ||
      sha(sealed.reviewedBlockerExceptions) !== sha(reviewedBlockerExceptions))
  )
    refuse("SEALED_CREATION_EXCEPTION_CHANGED");
  // Native requests: pinned by their exact bytes, and identical at apply.
  const nativeRequests =
    args["native-requests"] || args["native-requests-sha"]
      ? readPassRequests(args["native-requests"], args["native-requests-sha"])
      : null;
  const nativeRequestSha256 = nativeRequests?.sha256 ?? null;
  if (pinned && (pinned.nativeRequestSha256 ?? null) !== nativeRequestSha256)
    refuse("NATIVE_REQUEST_CHANGED");
  if (sealed && (sealed.nativeRequestSha256 ?? null) !== nativeRequestSha256)
    refuse("SEALED_NATIVE_REQUEST_CHANGED");
  if (pinned?.nativePreflight === true) refuse("NATIVE_PREFLIGHT_RECEIPT_NOT_APPLICABLE");
  const openConnection = deps.connect ?? connect;
  const writeMode = (args.apply && !args["readback-only"]) || recordKey;
  let db = await openConnection(raw, writeMode ? "read-write" : "read-only");
  const reconnect = async () => {
    db.destroy();
    db = await openConnection(raw, writeMode ? "read-write" : "read-only");
  };
  const commitCheck = createCommitCheck(() => openConnection(raw, "read-only"));
  /**
   * After we close a connection mid-transaction, prove its work is gone.
   *
   * COMMIT was never sent on it, and MySQL and Vitess roll back a session that
   * ends without one, so that transaction can never commit. What isn't known is
   * when: the server may still be waiting on a lock for it. So take the person's
   * own row lock on a new connection. The old transaction took that lock before
   * it wrote anything. So once we hold it, and the row is still there, either its
   * writes are undone or it never got as far as writing. If that can't be shown,
   * the run stops.
   */
  const rolledBackAfterClose = async (id: string): Promise<boolean> => {
    const giveUpAt = performance.now() + (deps.closedRollbackWaitMs ?? CLOSED_ROLLBACK_WAIT_MS);
    const attempt = async (): Promise<boolean> => {
      await db.beginTransaction();
      try {
        const rows = await queryRows(
          db,
          "SELECT id FROM egghead_User WHERE id = ? FOR UPDATE NOWAIT",
          [id],
        );
        return rows.length === 1;
      } catch (error) {
        // 3572: the lock is still taken, by the old session or by a writer.
        if (errnoOf(error) !== 3572) throw error;
      } finally {
        await db.rollback();
      }
      if (performance.now() >= giveUpAt) return false;
      await delay(250);
      return attempt();
    };
    try {
      await reconnect();
      return await attempt();
    } catch {
      return false;
    }
  };
  const faults: BillingFault[] = [];
  let faultFd: number | undefined;
  let journalOpened = false;
  const onFault = (fault: BillingFault) => {
    if (faults.some((previous) => previous.prefix === fault.prefix && previous.kind === fault.kind))
      return;
    try {
      faultFd ??= openSync(`${out}.faults.jsonl`, "wx", 0o600);
      writeSync(faultFd, JSON.stringify({ event: "support_fault", ...fault }) + "\n");
      fsyncSync(faultFd);
      if (journalOpened) {
        const receiptFd = openSync(out, "a", 0o600);
        try {
          writeSync(receiptFd, JSON.stringify({ event: "support_fault", ...fault }) + "\n");
          fsyncSync(receiptFd);
        } finally {
          closeSync(receiptFd);
        }
      }
    } catch {
      refuse("SUPPORT_FAULT_WRITE_FAILED");
    }
    faults.push(fault);
    emit({ event: "support_fault", ...fault });
  };
  try {
    const columns = await inventory(db);
    if (!marketingListFits(columns, Boolean(marketingKey))) refuse("MARKETING_LIST_UNAVAILABLE");
    if (marketingKey && !markerMatches(await queryRows(db, markerSql), marketingKey))
      refuse("MARKETING_LIST_UNAVAILABLE");
    // Index key custody before any read: refuses with a fixed code, never skips.
    const legacyIndex = await legacyIndexAccess(db, columns, env, key);
    if (recordKey) {
      // railsBytes is pinned and opened under the key above: that is the proof.
      if (deps.beforeRecordKey) await deps.beforeRecordKey(db);
      const recorded = await recordLegacyIndexSuppressionKey(
        db,
        legacyIndex,
        sha(railsBytes ?? refuse("RAILS_EVIDENCE_PIN_REQUIRED")),
      );
      await writeFile(
        out,
        JSON.stringify({ event: "index_suppression_key_recorded", recorded }) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      emit({ event: "index_suppression_key_recorded", recorded });
      return 0;
    }
    const ignoredTableNames = await ignoredTables(db);
    const unindexedLookups = await lookupIndexes(db, columns);
    const dependencies = await foreignKeys(db);
    const ddl = await schemaSql(db, columns);
    const schema = sha(ddl);
    const began = monotonicNow();
    if (args["schema-file"] && sha(await readFile(args["schema-file"], "utf8")) !== schema)
      refuse("SCHEMA_MISMATCH");
    if (pinned && pinned.schema !== schema) refuse("SCHEMA_MISMATCH");
    if (args["readback-only"]) {
      const readbackBytes = await pinnedFile(
        args["readback-only"],
        args["readback-sha"],
        "READBACK_PLAN_PIN_REQUIRED",
      );
      const saved = readbackSchema.parse(openPlan(readbackBytes, key));
      await writeFile(out, "", { flag: "wx", mode: 0o600 });
      const append = async (event: unknown) =>
        writeFile(out, JSON.stringify(event) + "\n", { flag: "a", mode: 0o600 });
      return await finishReadback({
        marketingKey,
        plan: saved,
        key,
        legacyIndex,
        source,
        schema,
        getDb: () => db,
        reconnect,
        journal: append,
        readBudget: Math.min(10000, deps.readBudgetMs ?? 10000),
        ...(deps.laterScanMs === undefined ? {} : { laterScanMs: deps.laterScanMs }),
        ...(deps.beforeRead ? { beforeRead: deps.beforeRead } : {}),
      });
    }
    // Before the scan, which takes most of the hour. A wrong proof, or a table that
    // answers too slowly, ends the run here. And what members do during the scan
    // can't make the newest row look like one from the future.
    const backedUp = args.apply ? await readBackupProof(db, args, sourceProof) : null;
    // Preflight: each request stands in as an unlifted native tombstone, in
    // memory only. An existing row (lifted or not) means the writer would refuse.
    const provisional = new Set(
      nativePreflight ? (nativeRequests?.file.requests.map((request) => request.hmac) ?? []) : [],
    );
    if (provisional.size) {
      const existing = await queryRows(
        db,
        `SELECT hmac FROM egghead_ErasureSuppression WHERE hmac IN (${[...provisional].map(() => "?").join(", ")})`,
        [...provisional],
      );
      if (existing.length) refuse("NATIVE_REQUEST_ALREADY_SUPPRESSED");
    }
    const withProvisional = (snapshot: Snapshot, hmac: string): Snapshot =>
      provisional.has(hmac)
        ? {
            ...snapshot,
            egghead_ErasureSuppression: [
              ...(snapshot["egghead_ErasureSuppression"] ?? []),
              { hmac, source: NATIVE_REQUEST_SOURCE, createdAt: null, liftedAt: null },
            ],
          }
        : snapshot;
    const tables = new Set(columns.map((column) => column.table));
    // Rails has a moved member under the address they left, so the evidence has to
    // cover that one too.
    const formerHashes = await readFormerHashes(
      db,
      tables,
      (nativeRequests?.file.requests ?? []).flatMap((request) =>
        request.oldMember ? [request.hmac] : [],
      ),
    );
    const { moved, byNobodyKnown } = await readMovedMembers(
      db,
      tables,
      key,
      (railsFile?.facts ?? []).map((row) => row.hmac),
    );
    const requestedHashes = new Set(nativeRequests?.file.requests.map((request) => request.hmac));
    const marked = await deletedRailsIds(
      db,
      legacyIndex,
      (railsFile?.facts ?? []).flatMap(({ evidence }) => railsIdOfFacts(evidence) ?? []),
    );
    const deleted = new Set(
      (railsFile?.facts ?? []).flatMap(({ hmac, evidence }) => {
        const railsUserId = railsIdOfFacts(evidence);
        return railsUserId !== null && requestedHashes.has(hmac) && marked.has(railsUserId)
          ? [railsUserId]
          : [];
      }),
    );
    const leftRailsIds = new Set([...marked, ...moved.map((member) => member.railsUserId)]);
    // Whose customers and plans Rails means: a moved member's are theirs, never
    // whoever's has the address now.
    const references = new Map<string, Set<string>>();
    for (const { hmac, evidence } of railsFile?.facts ?? []) {
      const railsUserId = railsIdOfFacts(evidence);
      const member = moved.find(
        (entry) => entry.former === hmac && entry.railsUserId === railsUserId,
      );
      // Nobody's any more: they are deleted, and only their address is left in Rails.
      if (railsUserId !== null && deleted.has(railsUserId)) continue;
      for (const id of [...evidence.customerIds, ...evidence.subscriptionIds]) {
        const owners = references.get(id) ?? new Set<string>();
        owners.add(member?.now ?? hmac);
        references.set(id, owners);
      }
    }
    const discovery = await discover(db, columns, key, {
      requiredHashes: [...provisional],
      alsoInCandidates: formerHashes,
      onReadTimeout: async (error) => {
        emit({ event: "discovery_read_held", code: errorCode(error) });
        await reconnect();
      },
      fullPayloads: railsFile !== null,
      references,
      ...(railsFile ? { expectedCandidateSha: railsFile.candidateSha256 } : {}),
    });
    const scannedMs = monotonicNow() - began;
    const findings = findingsFor(discovery);
    const fullHmacs = new Set([
      ...[...discovery.matches.values()].map((match) => match.hmac),
      ...formerHashes,
    ]);
    const fullCandidateBytes =
      JSON.stringify({ version: 2, hmacs: [...fullHmacs].toSorted() }) + "\n";
    // A request naming an address its member has since left has no candidate, or
    // the wrong one. Say so before the generic refusals below.
    await refuseWrongAccount(db, columns, nativeRequests?.file.requests ?? [], discovery.matches);
    const matches = selectSubjects(discovery.matches, subjects);
    const candidateBytes =
      JSON.stringify({
        version: 2,
        hmacs: [...new Set([...matches.values()].map((m) => m.hmac))].toSorted(),
      }) + "\n";
    const candidateSha = sha(candidateBytes);
    if (
      sealed &&
      [...matches].some(
        ([id, match]) =>
          !sealed.targets.some((target) => target.id === id && target.hmac === match.hmac),
      )
    )
      refuse("CANDIDATE_SET_WIDENED");
    const vanished = sealed?.targets.filter((target) => !matches.has(target.id)) ?? [];
    if (
      railsFile &&
      (railsFile.candidateSha256 !== sha(fullCandidateBytes) ||
        railsFile.facts.length !== fullHmacs.size ||
        new Set(railsFile.facts.map((row) => row.hmac)).size !== fullHmacs.size ||
        railsFile.facts.some((row) => !fullHmacs.has(row.hmac)))
    )
      refuse("RAILS_CANDIDATE_SET_MISMATCH");
    // An eligible native request supplies its subject's erasure time; an
    // ineligible one holds that subject only. Resolve it before the pre-Axiom
    // guard, so a native subject's request time counts there (Macroscope M1).
    const evidenceAt = new Map(railsFile?.facts.map((row) => [row.hmac, row.evidence]));
    const listed = await listedRailsIds(
      db,
      legacyIndex,
      key,
      [...matches.values()].flatMap((match) => {
        const railsUserId = evidenceAt.get(match.hmac)?.resolvedRailsUserId;
        return requestedHashes.has(match.hmac) && railsUserId
          ? [{ hmac: match.hmac, emails: match.rawEmails, railsUserId }]
          : [];
      }),
    );
    const native = railsFile
      ? applyNativeRequests({
          requests: nativeRequests?.file.requests ?? [],
          rails: evidenceAt,
          candidates: new Set([...matches.values()].map((match) => match.hmac)),
          moved,
          deleted,
          listed,
          addressesAt: (hmac) =>
            [...matches.values()].flatMap((match) => (match.hmac === hmac ? match.rawEmails : [])),
          asOf,
        })
      : null;
    const preAxiomEnabled = [...(native?.rails.values() ?? [])].some(
      (evidence) => evidence.preAxiomBindings !== undefined && evidence.erasureAt === null,
    );
    // A peer's unread closure is missing batch-wide coverage, not evidence of absence.
    if (preAxiomEnabled && matches.size < discovery.matches.size)
      refuse("PRE_AXIOM_UNSELECTED_CLOSURES_UNREAD");
    if (!args.apply) {
      await writeFile(`${out}.candidates.json`, fullCandidateBytes, { mode: 0o600, flag: "wx" });
      await writeFile(`${out}.live-schema.sql`, ddl, { mode: 0o600, flag: "wx" });
    }
    if (!args["schema-file"] || !args["rails-evidence"]) {
      if (args.apply) refuse("SCHEMA_AND_RAILS_EVIDENCE_REQUIRED");
      await writeFile(
        out,
        JSON.stringify({
          version: 2,
          mode: "evidence-required",
          code: "SCHEMA_AND_RAILS_EVIDENCE_REQUIRED",
          matched: matches.size,
          ...subjectPin,
          candidateSha: sha(fullCandidateBytes),
          ...(subjects !== null ? { selectedCandidateSha: candidateSha } : {}),
          source,
          schema,
          payloadScanMs: scannedMs,
          scannedRows: discovery.scannedRows,
          deliveryLinksCheckedInSql: discovery.deliveryLinksCheckedInSql,
        }) + "\n",
        { mode: 0o600, flag: "wx" },
      );
      emit({
        event: "evidence_required",
        code: "SCHEMA_AND_RAILS_EVIDENCE_REQUIRED",
        matched: matches.size,
      });
      return 2;
    }
    if (!railsFile || !railsBytes || !native) refuse("RAILS_EVIDENCE_PIN_REQUIRED");
    // An address only somebody's evidence stands under is nobody to plan for.
    const found = new Set([...discovery.matches.values()].map((match) => match.hmac));
    const rails = new Map([...native.rails].filter(([hmac]) => found.has(hmac)));
    for (const [hmac, codes] of native.findings)
      findings.set(hmac, [...(findings.get(hmac) ?? []), ...codes]);
    const exceptionFailure = reviewedExceptionFailure({
      entries: reviewedBlockerExceptions,
      erasures: new Map(
        [...matches].map(([id, match]) => [
          keyed(id, key).slice(0, 16),
          date(rails.get(match.hmac)?.erasureAt),
        ]),
      ),
      asOf,
    });
    if (exceptionFailure) refuse(exceptionFailure);
    const targetData: Snapshot[] = [],
      targetById = new Map<string, Snapshot>();
    const oversizedSubjects = new Set<string>(),
      slowSubjects = new Set<string>();
    const slowReadReasons = new Map<string, string>();
    const readBudget = Math.min(10000, deps.readBudgetMs ?? 10000);
    // Reads against the final scan, as the resumed readback does. The first scan can
    // name rows a writer has since removed, which would read as drift every time.
    const neighboursNow = (on: Db, id: string, match: Match, deadlineAt: number) =>
      readNeighbours({
        db: on,
        tables,
        key,
        access: legacyIndex,
        id,
        match,
        rail: rails.get(match.hmac),
        factsAt: (hmac) => evidenceAt.get(hmac),
        evidenceTakenAt: Date.parse(railsFile.capturedAt),
        deadlineAt,
      });
    const neighbours = new Map<string, readonly Neighbour[]>();
    const indexInput = (id: string, match: Match) => ({
      access: legacyIndex,
      rail: rails.get(match.hmac),
      neighbours: neighbours.get(id) ?? [],
    });
    const heldRead = async (id: string, match: Match, scan: Discovery) => {
      const deadlineAt = performance.now() + readBudget;
      await deps.beforeRead?.("held-readback", id, db);
      return targeted({
        marketingKey,
        db,
        columns,
        id,
        match,
        discovery: scan,
        deadlineAt,
        legacyIndex: indexInput(id, match),
      });
    };
    const anchors = async (id: string, hmac: string): Promise<Snapshot> =>
      withProvisional(
        {
          egghead_User: await queryRows(db, "SELECT * FROM egghead_User WHERE id=? LIMIT 1", [id]),
          egghead_ErasureSuppression: await queryRows(
            db,
            "SELECT * FROM egghead_ErasureSuppression WHERE hmac=?",
            [hmac],
          ),
        },
        hmac,
      );
    const timings: {
      prefix: string;
      subject: string;
      readMs: number;
      rows: number;
      lockedRows: number;
      lockingRoundTrips: number;
      mutationRoundTrips: number;
      lockCostCountComplete: boolean;
    }[] = [];
    await sequence([...matches], async ([id, match]) => {
      const start = monotonicNow();
      let lockedRows = 0,
        lockingRoundTrips = 0;
      let data: Snapshot;
      try {
        const deadlineAt = performance.now() + readBudget;
        await deps.beforeRead?.("initial", id, db);
        neighbours.set(id, await neighboursNow(db, id, match, deadlineAt));
        data = withProvisional(
          await targeted({
            marketingKey,
            db,
            columns,
            id,
            match,
            discovery,
            deadlineAt,
            legacyIndex: indexInput(id, match),
            onLocks: (cost) => {
              lockedRows += cost.rows;
              lockingRoundTrips += cost.roundTrips;
              if (lockingRoundTrips > maxLockRoundTrips) refuse("TOO_LARGE_FOR_ONE_TRANSACTION");
            },
          }),
          match.hmac,
        );
      } catch (error) {
        if (isReadBudgetError(error)) {
          emit({ event: "candidate_read_held", code: errorCode(error) });
          slowReadReasons.set(id, errorCode(error));
          slowSubjects.add(id);
          await reconnect();
        } else if (errorCode(error) === "TOO_LARGE_FOR_ONE_TRANSACTION") oversizedSubjects.add(id);
        else throw error;
        data = await anchors(id, match.hmac).catch((anchorError: unknown) => {
          if (!isReadBudgetError(anchorError)) throw anchorError;
          return { egghead_User: [], egghead_ErasureSuppression: [] };
        });
      }
      if (
        args.apply &&
        lockingRoundTrips > maxLockRoundTrips &&
        pinned?.targets.some(
          (target) => target.subject === keyed(id, key).slice(0, 16) && target.group === "delete",
        )
      )
        refuse("TOO_LARGE_FOR_ONE_TRANSACTION");
      targetData.push(data);
      targetById.set(id, data);
      timings.push({
        subject: keyed(id, key).slice(0, 16),
        prefix: match.hmac.slice(0, 16),
        readMs: monotonicNow() - start,
        lockedRows,
        lockingRoundTrips,
        mutationRoundTrips: 0,
        lockCostCountComplete: !oversizedSubjects.has(id) && !slowSubjects.has(id),
        rows: Object.values(data).reduce((n, rows) => n + rows.length, 0),
      });
    });
    const data = combine(targetData, columns);
    const dates = temporalEvidence({
      data,
      matches,
      rails,
      key,
      reviewedSubjects: new Set(exceptions?.subjects ?? []),
      ...(subjects !== null
        ? {
            creationCensus: {
              data: await readCreationCensus(db, discovery.matches, performance.now() + 10000),
              matches: discovery.matches,
            },
          }
        : {}),
    });
    const guestLedger = createGuestLedger();
    const stripeInput = {
      guestLedger,
      guestWindows: 3,
      key: stripeKey,
      hmacKey: key,
      asOf,
      onFault,
      ...(deps.http ? { http: deps.http } : {}),
      ...(deps.wait ? { wait: deps.wait } : {}),
    };
    const identities = billing(data, { ...discovery, matches }, rails, neighbours, asOf);
    for (const identity of identities)
      if (slowSubjects.has(identity.id))
        identity.coverageGaps = [
          ...(identity.coverageGaps ?? []),
          "TRANSACTION_READ_BUDGET_EXCEEDED",
        ];
    for (const identity of identities)
      if (oversizedSubjects.has(identity.id))
        identity.coverageGaps = [...(identity.coverageGaps ?? []), "TOO_LARGE_FOR_ONE_TRANSACTION"];
    // No Stripe call is made inside any database transaction, including dry runs.
    const stripeBegan = monotonicNow();
    const stripe = await readStripe({ ...stripeInput, identities });
    const stripeMs = monotonicNow() - stripeBegan;
    const planningStart = monotonicNow();
    const pieces: Awaited<ReturnType<typeof buildPlan>>[] = [];
    await sequence([...matches], async ([id, match]) => {
      const snapshot = targetById.get(id);
      if (!snapshot) refuse("TARGET_CLOSURE_MISSING");
      pieces.push(
        await buildPlan({
          marketingKey,
          snapshot,
          columns,
          key,
          asOf,
          stripe,
          matches: new Map([[id, match]]),
          rails,
          findings,
          reviewedBlockerExceptions,
          payloadMatches: discovery.hits.filter((hit) => hit.hmac === match.hmac),
          legacyIndex,
          neighbours,
          leftRailsIds,
          leftByNobodyKnown: byNobodyKnown,
        }),
      );
    });
    for (const piece of pieces)
      for (const candidate of piece.candidates) {
        candidate.blockers.push(...(discovery.userBlockers.get(candidate.id) ?? []));
        if (slowSubjects.has(candidate.id))
          candidate.blockers.push(
            "TRANSACTION_READ_BUDGET_EXCEEDED",
            slowReadReasons.get(candidate.id) ?? "TRANSACTION_READ_BUDGET_EXCEEDED",
          );
      }
    const plan = resolveHolds({
      ...mergePlans(pieces),
      blockers: [
        ...discovery.blockers,
        ...preAxiomCoverageBlockers({
          rails,
          stripe,
          matches,
          incompleteReads: slowSubjects.size + oversizedSubjects.size,
        }),
      ],
    });
    for (const candidate of plan.candidates) {
      const timing = timings.find((row) => row.subject === keyed(candidate.id, key).slice(0, 16));
      if (timing) timing.mutationRoundTrips = changeBatches(candidate.changes).length;
      if (
        args.apply &&
        timing &&
        timing.mutationRoundTrips > maxLockRoundTrips &&
        pinned?.targets.some((row) => row.subject === timing.subject && row.group === "delete")
      )
        refuse("TOO_LARGE_FOR_ONE_TRANSACTION");
      if (
        timing &&
        Math.max(timing.lockingRoundTrips, timing.mutationRoundTrips) > maxLockRoundTrips
      ) {
        candidate.blockers.push("TOO_LARGE_FOR_ONE_TRANSACTION");
        candidate.group = "held: unresolved coverage";
      }
    }
    for (const candidate of plan.candidates)
      if (
        timings.some(
          (timing) =>
            timing.subject === keyed(candidate.id, key).slice(0, 16) && timing.readMs > 10000,
        )
      ) {
        candidate.blockers.push("TRANSACTION_READ_BUDGET_EXCEEDED");
        if (candidate.group === "delete") candidate.group = "held: unresolved coverage";
      }
    if (maxDeleteUsers !== null) {
      let selected = 0;
      for (const candidate of plan.candidates)
        if (candidate.group === "delete" && ++selected > maxDeleteUsers) {
          candidate.group = "held: unresolved coverage";
          candidate.blockers.push("BATCH_DEFERRED");
        }
    }
    checkCascades(
      plan.candidates.filter((c) => c.group === "delete").flatMap((c) => c.changes),
      dependencies,
    );
    const auxiliarySentinel =
      needsSentinel(plan.candidates.filter((candidate) => candidate.group === "delete")) ||
      (pinned !== null && pinned.auxiliarySentinel !== "not-needed")
        ? await inspectSentinel(db, columns)
        : "not-needed";
    if (auxiliarySentinel === "collision") {
      if (args.apply) refuse("SENTINEL_COLLISION");
      plan.blockers.push("SENTINEL_COLLISION");
    }
    if (pinned && auxiliarySentinel !== pinned.auxiliarySentinel) refuse("SENTINEL_STATE_DRIFT");
    await checkWriteConstraints(
      db,
      plan.candidates.filter((c) => c.group === "delete").flatMap((c) => c.changes),
      auxiliarySentinel === "absent",
    );
    const baseReceipt = publicReceipt({ plan, key, source, schema, asOf });
    // Every other old account at somebody's address, and what becomes of it: whoever
    // approves the plan has to see one that goes along. Private, like the candidates.
    const accounts = plan.candidates.flatMap(({ id, hmac, group, blockers }) =>
      (neighbours.get(id) ?? []).map((other) => ({
        hmac,
        personGoes: group === "delete" && !blockers.length,
        railsUserId: other.railsUserId,
        goes: other.goes,
        code: other.hold ?? null,
        hasAccountHere: other.hasAccountHere,
        paysInRails: other.paysInRails,
        paysInIndex: other.paysInIndex,
      })),
    );
    const sharedBytes = JSON.stringify({ version: 3, accounts }) + "\n";
    if (!args.apply && accounts.length)
      await writeFile(`${out}.shared-addresses.json`, sharedBytes, { mode: 0o600, flag: "wx" });
    const remainingApplyMs = plan.candidates
      .filter((candidate) => candidate.group === "delete")
      .reduce(
        (sum, candidate) =>
          sum +
          19500 +
          10000 +
          2 * (guestLedger.customerReadMs.get(candidate.id) ?? 0) +
          // Read again just before the delete, for this person alone.
          (candidate.clearedDespiteEarlierPayment ? 2 * guestLedger.disputeScanMs : 0) +
          2 * guestLedger.maxPageMs,
        subjects !== null ? 10000 : 0,
      );
    const projectedApplyMs = (args.apply ? 0 : scannedMs) + remainingApplyMs;
    const availableWindowMs = args.apply
      ? Math.min(Date.parse(sourceProof.expiresAt), Date.parse(sourceProof.verifiedAt) + 3600000) -
        Date.now()
      : writerWindowMs;
    const profileCounts = marketingKey
      ? {
          unprovenMarketingProfileRows: new Set(
            plan.candidates.flatMap((c) => c.unprovenProfileRows ?? []),
          ).size,
          unprovenSavedChoices: new Set(
            plan.candidates.flatMap((c) => c.unprovenSavedChoices ?? []),
          ).size,
        }
      : {};
    const fullReceipt = {
      ...profileCounts,
      remainingApplyMs,
      maxDeleteUsers,
      writerWindowMs,
      projectedApplyMs,
      availableWindowMs,
      ...baseReceipt,
      auxiliarySentinel,
      tables: {
        ...baseReceipt.tables,
        ...(auxiliarySentinel !== "not-needed"
          ? {
              egghead_User: {
                ...(baseReceipt.tables["egghead_User"] ?? { delete: 0, anonymize: 0 }),
                insertSentinel: auxiliarySentinel === "absent" ? 1 : 0,
              },
            }
          : {}),
      },
      version: RECEIPT_VERSION,
      sentinelGuardLive,
      writers,
      unindexedLookups,
      foreignKeys: dependencies,
      supportFaults: faults,
      faultJournal: faults.length ? `${basename(out)}.faults.jsonl` : null,
      maxLockRoundTrips,
      primaryKeyBatchSize: PRIMARY_KEY_BATCH_SIZE,
      maxLockRowsUpperBound: maxLockRoundTrips * PRIMARY_KEY_BATCH_SIZE,
      creationExceptionSha256,
      reviewedCreationSubjects: exceptions?.subjects.length ?? 0,
      reviewedBlockerExceptions: reviewedBlockerExceptions.length,
      nativeRequestSha256,
      nativeRequests: nativeRequests?.file.requests.length ?? 0,
      ignoredTables: ignoredTableNames,
      legacyIdentityIndex: legacyIndex.kind,
      sharedAddresses: {
        accounts: accounts.length,
        sha256: accounts.length ? sha(sharedBytes) : null,
      },
      retainedWriterPolicies: Object.fromEntries(retainedWriterPolicies),
      stripeMs,
      discoveryMs: scannedMs,
      ...guestLedgerDiagnostics(guestLedger),
      nativePreflight,
      readyForApply:
        !nativePreflight &&
        baseReceipt.groups.delete > 0 &&
        !baseReceipt.blockers.length &&
        !dates.codes.length,
      branch: sourceProof.branch,
      credentialId: sourceProof.credentialId,
      sourceProofSha256: sha(sourceBytes),
      railsEvidenceSha256: sha(railsBytes),
      erasureAuthoritySha256: railsFile.erasureAuthoritySha256,
      candidateSha256: candidateSha,
      ...subjectPin,
      dates,
      timings,
      planningMs: monotonicNow() - planningStart,
      payloadScanMs: scannedMs,
      scannedRows: discovery.scannedRows,
      deliveryLinksCheckedInSql: discovery.deliveryLinksCheckedInSql,
      // The slowest first. The User and Account tables are there twice: the census reads them too.
      scans: discovery.scans.toSorted((a, b) => b.ms - a.ms).slice(0, 12),
      attestationRemainingMs: Math.max(
        0,
        Math.min(Date.parse(sourceProof.expiresAt), Date.parse(sourceProof.verifiedAt) + 3600000) -
          Date.now(),
      ),
      scanWindowWarning: scannedMs > 15 * 60000 ? "DISCOVERY_MAY_EXCEED_ATTESTATION_WINDOW" : null,
    };
    if (projectedApplyMs > availableWindowMs) {
      if (args.apply) refuse("APPLY_WINDOW_PROJECTION_EXCEEDED");
      await writeFile(
        out,
        JSON.stringify({
          ...fullReceipt,
          readyForApply: false,
          mode: "window-refused",
          code: "APPLY_WINDOW_PROJECTION_EXCEEDED",
        }) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      emit({
        event: "window_refused",
        code: "APPLY_WINDOW_PROJECTION_EXCEEDED",
        projectedApplyMs,
        availableWindowMs,
      });
      return 2;
    }
    if (dates.codes.length) {
      if (args.apply) refuse(dates.codes[0] ?? "DATE_AUTHORITY_INVALID");
      await writeFile(
        out,
        JSON.stringify({
          ...fullReceipt,
          mode: "dates-refused",
          code: dates.codes[0],
          groups: {
            returned: null,
            paid: null,
            delete: null,
            "erasure-time-unknown": fullReceipt.groups["erasure-time-unknown"],
          },
          expectedDeleteCount: null,
        }) + "\n",
        { mode: 0o600, flag: "wx" },
      );
      emit({
        event: "dates_refused",
        codes: dates.codes,
        unknownTime: fullReceipt.groups["erasure-time-unknown"],
        activity: fullReceipt.unknownTimeActivity,
      });
      return 2;
    }
    if (!args.apply) {
      const bytes = JSON.stringify(fullReceipt, null, 2) + "\n";
      await writeFile(out, bytes, { mode: 0o600, flag: "wx" });
      await writeFile(
        `${out}.sealed-plan`,
        sealPlan(
          {
            receiptSha256: sha(bytes),
            creationExceptionSha256,
            reviewedBlockerExceptions,
            nativeRequestSha256,
            ...subjectPin,
            targets: plan.candidates.map(({ id, hmac, group }) => ({ id, hmac, group })),
          },
          key,
        ),
        { mode: 0o600, flag: "wx" },
      );
      emit({
        event: "dry_run",
        sha256: sha(bytes),
        groups: fullReceipt.groups,
        blockerCounts: fullReceipt.blockerCounts,
        ...profileCounts,
        paidChargesAfterErasure: fullReceipt.paidChargesAfterErasure,
        payloadScanMs: scannedMs,
        expectedDeleteCount: fullReceipt.groups.delete,
        readyForApply: fullReceipt.readyForApply,
      });
      return faults.length
        ? 4
        : fullReceipt.blockers.length ||
            fullReceipt.targets.some(
              (target) => target.group === "delete" && target.blockers.length,
            )
          ? 2
          : fullReceipt.groups.delete === 0 && fullReceipt.targets.length > 0
            ? 3
            : 0;
    }
    if (!pinned || !pinnedBytes || !sealed) refuse("APPLY_PREREQUISITES_MISSING");
    const deleteIds = new Set(sealed.targets.filter((t) => t.group === "delete").map((t) => t.id));
    const deletePlan = { ...plan, candidates: plan.candidates.filter((c) => deleteIds.has(c.id)) };
    const recount = publicReceipt({ plan: deletePlan, key, source, schema, asOf });
    if (slowSubjects.size) {
      if (plan.blockers.length) refuse("COVERAGE_UNRESOLVED");
      if (
        pinned.expectedDeleteCount !==
        sealed.targets.filter((target) => target.group === "delete").length
      )
        refuse("DELETE_COUNT_DRIFT");
      for (const candidate of deletePlan.candidates) {
        if (slowSubjects.has(candidate.id)) continue;
        const approved = pinned.targets.find(
          (target) => target.subject === keyed(candidate.id, key).slice(0, 16),
        );
        if (
          candidate.group !== "delete" ||
          candidate.blockers.length ||
          approved?.commitment !== candidateCommitment(candidate, key)
        )
          refuse("DELETE_SET_DRIFT");
      }
      deletePlan.candidates = deletePlan.candidates.filter(
        (candidate) => !slowSubjects.has(candidate.id),
      );
      for (const id of slowSubjects) deleteIds.delete(id);
    } else
      assertApplicable({
        receipt: recount,
        pinned,
        actualSha: sha(pinnedBytes),
        expectedSha: z.string().parse(args["receipt-sha"]),
      });
    if (!backedUp) refuse("APPLY_PREREQUISITES_MISSING");
    const { backup, backupBytes, newest } = backedUp;
    if (
      remainingApplyMs >
      Math.min(availableWindowMs, Date.parse(backup.verifiedAt) + 3600000 - Date.now())
    )
      refuse("APPLY_WINDOW_PROJECTION_EXCEEDED");
    const preflightHolds = new Map<string, string>();
    // Count EVERY proposed delete again before any transaction/commit, not just when its turn arrives.
    await sequence(deletePlan.candidates, async (candidate) => {
      const match = discovery.matches.get(candidate.id);
      if (!match) refuse("TARGET_MATCH_MISSING");
      let count = 0;
      const deadlineAt = performance.now() + readBudget;
      try {
        await deps.beforeRead?.("preflight", candidate.id, db);
        await targeted({
          marketingKey,
          db,
          columns,
          id: candidate.id,
          match,
          discovery,
          deadlineAt,
          legacyIndex: indexInput(candidate.id, match),
          onLocks: (cost) => {
            count += cost.roundTrips;
            if (count > maxLockRoundTrips) refuse("TOO_LARGE_FOR_ONE_TRANSACTION");
          },
        });
      } catch (error) {
        const slow = isReadBudgetError(error);
        if (!slow && !isMovingRead(error)) throw error;
        const code = slow ? "TRANSACTION_READ_BUDGET_EXCEEDED" : errorCode(error);
        preflightHolds.set(candidate.id, code);
        slowSubjects.add(candidate.id);
        deleteIds.delete(candidate.id);
        candidate.group = "held: unresolved coverage";
        candidate.blockers.push(code);
        if (slow) await reconnect();
      }
    });
    deletePlan.candidates = deletePlan.candidates.filter(
      (candidate) => !slowSubjects.has(candidate.id),
    );
    checkSource(sourceProof, raw, key, true, Date.now());
    checkBackup(backup, sourceProof, Date.now(), newest);
    const journal = async (value: unknown) =>
      writeFile(out, JSON.stringify(value) + "\n", { flag: "a", mode: 0o600 });
    await writeFile(out, "", { flag: "wx", mode: 0o600 });
    journalOpened = true;
    await journal({
      event: "apply_started",
      approvedDeleteSubjects: sealed.targets
        .filter((target) => target.group === "delete")
        .map((target) => keyed(target.id, key).slice(0, 16)),
      pinnedCandidateSha256: pinned.candidateSha256,
      candidateSha256: candidateSha,
      discoveryMs: scannedMs,
      stripeMs,
      projectedApplyMs,
      guestCursorSeconds:
        guestLedger.state.kind === "ready" ? guestLedger.state.cursorSeconds : null,
      sentinelGuardLive,
      writers,
      supportFaults: faults,
      deferredReadSubjects: slowSubjects.size,
      groups: publicReceipt({ plan, key, source, schema, asOf }).groups,
      receiptSha256: sha(pinnedBytes),
      creationExceptionSha256,
      reviewedBlockerExceptions: reviewedBlockerExceptions.length,
      nativeRequestSha256,
      nativeRequests: nativeRequests?.file.requests.length ?? 0,
      sourceBranch: sourceProof.branch,
      sourceCredentialId: sourceProof.credentialId,
      livenessTable: sourceProof.livenessTable,
      livenessNewestAt: new Date(newest).toISOString(),
      backupBranch: backup.branch,
      backupProofSha256: sha(backupBytes),
      freshRailsEvidenceSha256: sha(railsBytes),
      erasureAuthoritySha256: railsFile.erasureAuthoritySha256,
      destroyPolicy: backup.destroyPolicy,
    });
    await sequence(vanished, (target) =>
      journal({
        event: "vanished",
        subject: keyed(target.id, key).slice(0, 16),
        prefix: target.hmac.slice(0, 16),
        cleanupAuthorized: false,
      }),
    );
    await sequence([...slowSubjects], (id) =>
      journal({
        event: "user_held",
        subject: keyed(id, key).slice(0, 16),
        code: preflightHolds.get(id) ?? "TRANSACTION_READ_BUDGET_EXCEEDED",
      }),
    );
    const readbackPending = new Set<string>(),
      retrySubjects = new Set<string>();
    // Every change sent in a transaction that didn't commit, for the held readback.
    const undone: Change[] = [];
    /** Everyone deleted, and when. Null if the database couldn't say. */
    const committedIds = new Map<string, string | null>();
    /** COMMIT was sent for this person and we can't say how it ended. */
    let unanswered: Candidate | undefined;
    const indexSubjects = new Map<string, LegacyIndexSubject>();
    const expectedNow = (id: string, before: Snapshot, committed: Change[]) =>
      heldOwnSnapshot(slowSubjects.has(id) ? anchorsOnly(before) : before, id, committed);
    /**
     * Save what a later, read-only look needs. Every apply leaves one, however it
     * ended: a writer can add a row about someone after the last scan has passed
     * its table, so nobody is finished until a later scan finds nothing.
     */
    let savedPlan: { readbackPlan: string; readbackSha256: string } | undefined;
    const saveReadback = async () => {
      // Once is enough: what stopped the run after this can't have changed it.
      if (savedPlan) return savedPlan;
      const sealedPerson = ({ id, hmac, changes }: Candidate) => ({
        id,
        hmac,
        changes,
        legacyIndex: indexSubjects.get(id) ?? refuse("LEGACY_INDEX_SUBJECT_MISSING"),
      });
      const done = deletePlan.candidates.filter((candidate) => committedIds.has(candidate.id));
      const committed = done.flatMap((candidate) => candidate.changes);
      const bytes = sealPlan(
        readbackSchema.parse({
          kind: "readback-v3",
          savedAt: new Date().toISOString(),
          journal: (await readFile(out, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
          writers,
          source,
          schema,
          receiptSha: sha(pinnedBytes),
          sentinelGuardLive,
          // The index key generation the sealed HMACs and markers were made under.
          legacyIndexFingerprint: legacyIndex.kind === "keyed" ? legacyIndex.fingerprint : null,
          supportFaults: faults,
          deleted: done.map(sealedPerson),
          unanswered: unanswered ? sealedPerson(unanswered) : null,
          held: [...targetById]
            .filter(([id]) => !committedIds.has(id))
            .map(([id, before]) => ({
              id,
              hmac: (discovery.matches.get(id) ?? refuse("HELD_MATCH_MISSING")).hmac,
              anchorOnly: oversizedSubjects.has(id) || slowSubjects.has(id),
              expected: expectedNow(id, before, committed),
            })),
          undone,
        }),
        key,
      );
      await writeFile(`${out}.readback-sealed`, bytes, { flag: "wx", mode: 0o600 });
      savedPlan = {
        readbackPlan: basename(`${out}.readback-sealed`),
        readbackSha256: sha(bytes),
      };
      return savedPlan;
    };
    try {
      let sentinelInserts = 0;
      await sequence(deletePlan.candidates, async (candidate) => {
        let state: "not-started" | "open" | "commit-requested" | "commit-acknowledged" =
          "not-started";
        let sent: Change[] = [];
        try {
          const identity = identities.find((item) => item.id === candidate.id);
          if (!identity) refuse("BILLING_IDENTITY_MISSING");
          const freshStripeStarted = monotonicNow();
          const freshStripe = await readStripe({ ...stripeInput, identities: [identity] });
          const freshStripeMs = monotonicNow() - freshStripeStarted;
          if (freshStripe.get(candidate.id)?.coverageGaps?.includes("STRIPE_READ_TIMEOUT"))
            refuse("STRIPE_READ_TIMEOUT");
          if (deps.beforeTransaction) await deps.beforeTransaction(candidate, db);
          checkSource(sourceProof, raw, key, true, Date.now());
          checkBackup(backup, sourceProof, Date.now(), newest);
          await commitCheck.ready();
          const start = monotonicNow();
          await db.beginTransaction();
          state = "open";
          // Before even the first snapshot read. Wait for any loader or
          // typed stop and see what it committed, also under repeatable read.
          await fenceLegacyIndexWriter(db, legacyIndex, start + 10000);
          const match = discovery.matches.get(candidate.id);
          if (!match) refuse("TARGET_MATCH_MISSING");
          // Asked again: a mark or an account can be new since the plan.
          const others = await neighboursNow(db, candidate.id, match, start + 10000);
          neighbours.set(candidate.id, others);
          let transactionLockRoundTrips = 0;
          const fresh = await targeted({
            marketingKey,
            db,
            columns,
            id: candidate.id,
            match,
            discovery,
            lock: true,
            deadlineAt: start + 10000,
            legacyIndex: indexInput(candidate.id, match),
            onLocks: (cost) => {
              transactionLockRoundTrips += cost.roundTrips;
              if (transactionLockRoundTrips > maxLockRoundTrips)
                refuse("TOO_LARGE_FOR_ONE_TRANSACTION");
            },
          });
          const current = await buildPlan({
            marketingKey,
            snapshot: fresh,
            columns,
            key,
            asOf,
            stripe: freshStripe,
            matches: new Map([[candidate.id, match]]),
            rails,
            findings,
            reviewedBlockerExceptions,
            payloadMatches: discovery.hits,
            legacyIndex,
            neighbours,
            leftRailsIds,
            leftByNobodyKnown: byNobodyKnown,
          });
          // Kept for the zero-row readback: the user row is gone after commit.
          indexSubjects.set(
            candidate.id,
            await legacyIndexSubject(legacyIndex, {
              user: (fresh["egghead_User"] ?? []).find((row) => row["id"] === candidate.id),
              rawEmails: match.rawEmails,
              rail: rails.get(match.hmac),
              neighbours: neighbours.get(candidate.id) ?? [],
            }),
          );
          const observed = current.candidates.find((c) => c.id === candidate.id);
          if (
            !observed ||
            candidateCommitment(observed, key) !== candidateCommitment(candidate, key) ||
            observed.group !== "delete" ||
            observed.blockers.length ||
            current.blockers.length
          )
            refuse("PER_USER_DELETE_DRIFT");
          if (monotonicNow() - start > 10000) refuse("TRANSACTION_READ_BUDGET_EXCEEDED");
          await deps.beforeMutations?.(candidate, db);
          const sentinelEffect = needsSentinel([observed])
            ? await sentinel(db, columns, start + 15000)
            : "not-needed";
          const changes = orderChanges(observed.changes, dependencies);
          const batches = changeBatches(changes);
          if (batches.length > maxLockRoundTrips) refuse("TOO_LARGE_FOR_ONE_TRANSACTION");
          sent = changes;
          await sequence(batches, async (batch) => {
            if (monotonicNow() - start > 15000) refuse("TRANSACTION_WRITE_BUDGET_EXCEEDED");
            await mutateBatch(db, columns, batch, start + 15000);
          });
          await sequence(batches, (batch) => verifyBatch(db, columns, batch, start + 18000));
          // The erasure stamp and erased Rails ids, under the loader lock the fence holds.
          await recordLegacyIndexErasure(
            db,
            legacyIndex,
            observed.legacyIndexMarkers ?? [],
            sha(pinnedBytes),
            start + 18000,
          );
          if (monotonicNow() - start > 18000) refuse("TRANSACTION_READBACK_BUDGET_EXCEEDED");
          // The same reads as above, through the same code, on the second connection.
          // What still gets past: a row added to a table between this read of that table
          // and COMMIT, or a copy in a column only the full scan covers. The final scan
          // looks for both.
          let othersNow: readonly Neighbour[] = [];
          const changed = await commitCheck.compare(
            fresh,
            async (witness) => {
              await deps.beforeRead?.("commit-check", candidate.id, witness);
              othersNow = await neighboursNow(witness, candidate.id, match, start + 18000);
              return targeted({
                marketingKey,
                db: witness,
                columns,
                id: candidate.id,
                match,
                discovery,
                deadlineAt: start + 18000,
                legacyIndex: indexInput(candidate.id, match),
              });
            },
            (cause) =>
              journal({
                event: "commit_check_failed",
                subject: keyed(candidate.id, key).slice(0, 16),
                cause,
              }),
          );
          if (changed.length) {
            await journal({
              event: "rows_changed_before_commit",
              subject: keyed(candidate.id, key).slice(0, 16),
              tables: changed,
            });
            refuse("ROWS_CHANGED_BEFORE_COMMIT");
          }
          // Their account, mark or release is in tables this person has no row in.
          if (sha(othersNow) !== sha(others)) {
            await journal({
              event: "other_accounts_changed_before_commit",
              subject: keyed(candidate.id, key).slice(0, 16),
            });
            refuse("ROWS_CHANGED_BEFORE_COMMIT");
          }
          const commitTimeout = deadlineTimeout(
            start + 19500,
            "TRANSACTION_COMMIT_BUDGET_EXCEEDED",
          );
          // From here on the server may have the COMMIT. Any error is an uncertain
          // commit and stops the run, however the connection looks.
          state = "commit-requested";
          if (deps.commit) await deps.commit(db, commitTimeout);
          else await db.query({ sql: "COMMIT", timeout: commitTimeout });
          state = "commit-acknowledged";
          // Read after COMMIT, so anything made before it is dated no later than this.
          const committedAt = await databaseTime(db).catch(() => null);
          committedIds.set(candidate.id, committedAt);
          if (sentinelEffect === "created") sentinelInserts++;
          await journal({
            event: "user_committed",
            committedAt,
            sentinelEffect,
            prefix: candidate.hmac.slice(0, 16),
            subject: keyed(candidate.id, key).slice(0, 16),
            rows: changes.length,
            transactionMs: monotonicNow() - start,
            stripeMs: freshStripeMs,
            lockingRoundTrips: transactionLockRoundTrips,
            mutationRoundTrips: batches.length,
          });
          if (committedAt === null) await reconnect();
        } catch (error) {
          const code = errorCode(error);
          // Never after COMMIT was sent: a ROLLBACK can't change how that ended, and
          // its "yes" would read as proof that nothing was committed.
          const rollbackNeeded = state === "open";
          // Record the original cause BEFORE rollback; rollback itself may fail.
          try {
            await journal({
              event: "stopped",
              code,
              prefix: candidate.hmac.slice(0, 16),
              transactionState: state,
              rollbackRequested: rollbackNeeded,
            });
          } catch {
            emit({
              event: "journal_failed",
              code,
              prefix: candidate.hmac.slice(0, 16),
              transactionState: state,
            });
          }
          let rollbackAcknowledged = !rollbackNeeded;
          if (state === "open") undone.push(...sent);
          if (state === "commit-requested") {
            unanswered = candidate;
            db.destroy();
          } else if (rollbackNeeded && timedOutHere(error)) {
            db.destroy();
            rollbackAcknowledged = await rolledBackAfterClose(candidate.id);
            if (rollbackAcknowledged)
              await journal({
                event: "closed_connection_rolled_back",
                subject: keyed(candidate.id, key).slice(0, 16),
              });
            else emit({ event: "rollback_unproven", code, prefix: candidate.hmac.slice(0, 16) });
          } else if (rollbackNeeded) {
            try {
              if (deps.rollback) await deps.rollback(db);
              else await db.rollback();
              rollbackAcknowledged = true;
            } catch {
              emit({ event: "rollback_failed", code, prefix: candidate.hmac.slice(0, 16) });
            }
          }
          const lockRetry = ["IO_ER_LOCK_DEADLOCK", "IO_ER_LOCK_WAIT_TIMEOUT"].includes(code);
          const sqlError = errnoOf(error) !== null;
          const localTimeout = code === "STRIPE_READ_TIMEOUT" || isReadBudgetError(error);
          if (
            (lockRetry || sqlError || localTimeout || holdOnePerson.has(code)) &&
            (state === "open" || state === "not-started") &&
            rollbackAcknowledged
          ) {
            retrySubjects.add(candidate.id);
            deleteIds.delete(candidate.id);
            candidate.group = "held: unresolved coverage";
            const heldCode =
              code === "IO_ER_LOCK_DEADLOCK"
                ? "DEADLOCK_RETRY"
                : code === "IO_ER_LOCK_WAIT_TIMEOUT"
                  ? "LOCK_WAIT_RETRY"
                  : localTimeout || holdOnePerson.has(code)
                    ? code
                    : "SQL_ERROR_HELD";
            candidate.blockers.push(heldCode);
            await journal({
              event: "user_held",
              classification: "retry",
              code: heldCode,
              cause: code,
              subject: keyed(candidate.id, key).slice(0, 16),
              rollbackAcknowledged: true,
            });
            return;
          }
          throw error instanceof ErasureError ? error : new ErasureError(code);
        }
      });
      deletePlan.candidates = deletePlan.candidates.filter(
        (candidate) => !retrySubjects.has(candidate.id),
      );
      await sequence(deletePlan.candidates, async (candidate) => {
        try {
          const deadlineAt = performance.now() + readBudget;
          await deps.beforeRead?.("deleted-readback", candidate.id, db);
          if (
            (
              await queryRows(
                db,
                "SELECT id FROM egghead_User WHERE id = ?",
                [candidate.id],
                deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
              )
            ).length
          )
            refuse("FINAL_USER_READBACK_FAILED");
          await sequence(changeBatches(candidate.changes), (batch) =>
            verifyBatch(db, columns, batch, deadlineAt),
          );
          await assertNativeSignupErased(db, columns, candidate, deadlineAt);
          const indexSubject = indexSubjects.get(candidate.id);
          if (!indexSubject) refuse("LEGACY_INDEX_SUBJECT_MISSING");
          if ((await legacyIndexRemaining(db, legacyIndex, indexSubject, deadlineAt)) !== 0)
            refuse("LEGACY_INDEX_READBACK_FAILED");
          const markers = await legacyIndexMarkers(legacyIndex, indexSubject);
          if (
            (await legacyIndexMarkersPresent(db, legacyIndex, markers, deadlineAt)) !==
            markers.length
          )
            refuse("LEGACY_INDEX_MARKER_READBACK_FAILED");
        } catch (error) {
          if (!isReadBudgetError(error)) throw error;
          readbackPending.add(candidate.id);
          await journal({
            event: "readback_pending",
            subject: keyed(candidate.id, key).slice(0, 16),
            code: "TRANSACTION_READ_BUDGET_EXCEEDED",
          });
          await reconnect();
        }
      });
      const rediscoveryStarted = monotonicNow();
      const finalColumns = await inventory(db);
      if (sha(await schemaSql(db, finalColumns)) !== schema) refuse("FINAL_SCHEMA_DRIFT");
      const deletedAt = new Map(
        deletePlan.candidates.map(({ id, hmac }) => [hmac, committedIds.get(id) ?? null]),
      );
      const remaining = await discover(db, finalColumns, key, {
        requiredHashes: [...deletedAt.keys()],
        requiredSubjects: deletePlan.candidates.map(erasedSubject),
      });
      const finalFindings = rediscoveryFindings(remaining, deletedAt);
      await journal({
        event: "rediscovery",
        scanMs: monotonicNow() - rediscoveryStarted,
        ...finalFindings,
      });

      const committed = deletePlan.candidates.flatMap((candidate) => candidate.changes);
      let heldDataChanged = 0;
      await sequence([...targetById], async ([id, before]) => {
        if (deleteIds.has(id)) return;
        const match = discovery.matches.get(id);
        if (!match) refuse("HELD_MATCH_MISSING");
        let after: Snapshot;
        try {
          after =
            oversizedSubjects.has(id) || slowSubjects.has(id)
              ? await anchors(id, match.hmac)
              : await heldRead(id, match, remaining);
        } catch (error) {
          const slow = isReadBudgetError(error);
          if (!slow && !isMovingRead(error)) throw error;
          readbackPending.add(id);
          await journal({
            event: "readback_pending",
            subject: keyed(id, key).slice(0, 16),
            code: slow ? "TRANSACTION_READ_BUDGET_EXCEEDED" : errorCode(error),
          });
          if (slow) await reconnect();
          return;
        }
        const changed = heldChanges({
          columns,
          expected: expectedNow(id, before, committed),
          now: heldOwnSnapshot(after, id),
          committed,
          undone,
        });
        if (changed.pass.length) refuse("HELD_DATA_READBACK_DRIFT");
        if (!changed.others.length) return;
        heldDataChanged++;
        await journal({
          event: "held_data_changed",
          subject: keyed(id, key).slice(0, 16),
          tables: changed.others,
        });
      });
      if (
        deletePlan.candidates.length &&
        sentinelInserts !==
          (auxiliarySentinel === "absent" && needsSentinel(deletePlan.candidates) ? 1 : 0)
      )
        refuse("SENTINEL_WRITE_COUNT_DRIFT");
      const heldIds = new Set([
        ...sealed.targets.filter((t) => t.group !== "delete").map((t) => t.id),
        ...slowSubjects,
        ...retrySubjects,
      ]);
      const heldStripe = await readStripe({
        ...stripeInput,
        identities: identities.filter((i) => heldIds.has(i.id)),
      }).catch(async (error: unknown) => {
        await journal({ event: "held_billing_unavailable", code: errorCode(error) });
        if (isRunLevelStripeFailure(error)) throw error;
        return null;
      });
      await sequence(
        pinned.targets.filter((t) =>
          [...heldIds].some((id) => keyed(id, key).slice(0, 16) === t.subject),
        ),
        async (held) => {
          const latest = heldStripe
            ? [...heldStripe].find(([id]) => keyed(id, key).slice(0, 16) === held.subject)?.[1]
            : undefined;
          if (latest?.live !== held.liveSubscriptions)
            await journal({
              event: "held_billing_changed",
              prefix: held.prefix,
              liveSubscriptions: latest?.live ?? null,
            });
        },
      );
      // Only now: what the scan found is about erased people, and the held ones
      // had to be compared either way.
      if (finalFindings.unresolved) refuse("FINAL_SUPPRESSION_REDISCOVERY_FAILED");
      const savedReadback = await saveReadback();
      if (readbackPending.size || slowSubjects.size || retrySubjects.size || vanished.length) {
        await journal({
          event: "readback_pending",
          pending: readbackPending.size,
          deferred: slowSubjects.size,
          retry: retrySubjects.size,
          cleanupAuthorized: false,
          ...savedReadback,
        });
        return faults.length ? 4 : 2;
      }
      await journal({
        event: "clean_readback",
        remainingDeleteUsers: 0,
        writers,
        heldDataChanged,
        ...guestLedgerDiagnostics(guestLedger),
        heldBillingChecked: heldStripe !== null,
        backupBranch: backup.branch,
        ...savedReadback,
        destroyAfter: new Date(Date.now() + 7 * 86400000).toISOString(),
      });
      return faults.length ? 4 : 0;
    } catch (error) {
      const savedReadback = await saveReadback().catch((saveError: unknown) => {
        emit({ event: "readback_plan_failed", code: errorCode(saveError) });
        return {};
      });
      try {
        await journal({
          event: "apply_stopped",
          code: errorCode(error),
          backupBranch: backup.branch,
          cleanupAuthorized: false,
          ...savedReadback,
        });
      } catch {
        emit({ event: "journal_failed", code: errorCode(error) });
      }
      throw error;
    }
  } catch (error) {
    if (args.apply || args["readback-only"] || !isReadBudgetError(error)) throw error;
    // Before the identity census completes there is no trustworthy candidate set.
    // Emit a non-approval diagnostic, never a partial census masquerading as a dry receipt.
    const diagnostic = {
      version: 1,
      mode: "held: incomplete read",
      code: errorCode(error),
      expectedDeleteCount: 0,
      readyForApply: false,
      candidateCoverage: "unverified",
    };
    await writeFile(out, JSON.stringify(diagnostic) + "\n", { flag: "wx", mode: 0o600 });
    emit({ event: "dry_read_held", code: diagnostic.code });
    return 3;
  } finally {
    if (faultFd !== undefined) closeSync(faultFd);
    await commitCheck.close();
    await db.end().catch(() => undefined);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  runCli(process.argv.slice(2), process.env)
    .then((code) => {
      process.exitCode = code;
      return code;
    })
    .catch((error: unknown) => {
      console.error(JSON.stringify({ event: "erasure_cb_pass_failed", code: errorCode(error) }));
      process.exitCode = 1;
    });
