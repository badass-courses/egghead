// CourseBuilder-native erasure requests (Piston, 3n4r7w65kru5s and 3n4r7yccaduor).
//
// A person who only ever had a CourseBuilder account has no Rails erasure, so
// no Axiom event or custody receipt can certify one. The desk reviews their
// direct request instead. This module owns that reviewed file, the suppression
// rows it adds, and the seam that lets an eligible request stand in for the
// missing erasure time. It never touches custody, Axiom or the Rails contract.
//
// Order of work, each step waiting on the one before:
// 1. Support verifies the person and cancels any live subscription.
// 2. The desk writes the canonical request file; Lockjaw pins its SHA.
// 3. `pnpm erasure:native-request --apply` adds each request's suppression row
//    (source `cb_native_request`). Sign-in, signup starts and fulfilment refuse
//    the address from then on, so no new life can start.
// 4. The CB pass runs with `--native-requests` and the same pin. Only a subject
//    Rails has never known qualifies; anything else holds.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { RowDataPacket } from "mysql2";
import mysql, { type Connection } from "mysql2/promise";
import { z } from "zod";
import {
  assertDatabaseUrlForRuntime,
  getDatabaseUrl,
  mysqlConnectionOptionsFromUrl,
} from "../apps/web/src/db/local-docker";
import { errorCode, refuse } from "./erasure-cb-evidence";
import type { RailsFacts } from "./erasure-cb-model";

/** The suppression `source` a native request writes. Rails loads use `rails_mailkick`. */
export const NATIVE_REQUEST_SOURCE = "cb_native_request";
/** The authority source a qualifying native subject carries in plans and receipts. */
export const NATIVE_REQUEST_AUTHORITY = "cb-native-request";
/** The single finding an ineligible request adds; the subject holds, others continue. */
export const NATIVE_REQUEST_INELIGIBLE = "NATIVE_REQUEST_INELIGIBLE";

const hmacSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const nativeRequestSchema = z.strictObject({
  /** The address's suppression HMAC, never the address. */
  hmac: hmacSchema,
  /** The person's own request. Date-only means midnight UTC; at most milliseconds. */
  requestedAt: z.union([
    z.iso.date(),
    z.iso.datetime().refine((value) => !/\.\d{4,}Z$/.test(value)),
  ]),
  reviewer: z.string().trim().min(1).max(120),
  /** The desk's case reference; never an address, name or provider id. */
  supportReference: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});
export type NativeRequest = z.infer<typeof nativeRequestSchema>;
export const nativeRequestFileSchema = z.strictObject({
  version: z.literal(1),
  approval: z.string().trim().min(1).max(200),
  requests: z.array(nativeRequestSchema).min(1).max(100),
});
export type NativeRequestFile = z.infer<typeof nativeRequestFileSchema>;

/** The one accepted byte form: requests sorted by HMAC, compact JSON, one newline. */
export function canonicalNativeRequests(file: NativeRequestFile): string {
  const parsed = nativeRequestFileSchema.parse(file);
  return `${JSON.stringify({
    version: parsed.version,
    approval: parsed.approval,
    requests: parsed.requests
      .map(({ hmac, requestedAt, reviewer, supportReference }) => ({
        hmac,
        requestedAt,
        reviewer,
        supportReference,
      }))
      .toSorted((a, b) => a.hmac.localeCompare(b.hmac)),
  })}\n`;
}

export const nativeRequestSha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

/** Strict and canonical: duplicate keys, reordering or reformatting all refuse. */
export function parseNativeRequests(bytes: string): NativeRequestFile {
  let file: NativeRequestFile;
  try {
    file = nativeRequestFileSchema.parse(JSON.parse(bytes));
  } catch {
    return refuse("NATIVE_REQUEST_FILE_INVALID");
  }
  if (new Set(file.requests.map((request) => request.hmac)).size !== file.requests.length)
    refuse("NATIVE_REQUEST_FILE_INVALID");
  if (canonicalNativeRequests(file) !== bytes) refuse("NATIVE_REQUEST_FILE_NONCANONICAL");
  return file;
}

/** Reads and pins the file by the SHA of its exact bytes. */
export function readNativeRequests(path: string | undefined, expected: string | undefined) {
  if (!path || !expected) return refuse("NATIVE_REQUEST_PIN_REQUIRED");
  const bytes = readFileSync(path, "utf8");
  if (nativeRequestSha(bytes) !== expected) refuse("NATIVE_REQUEST_PIN_REQUIRED");
  return { file: parseNativeRequests(bytes), sha256: expected };
}

/** A request's moment as epoch ms; date-only is midnight UTC. */
export function requestedAtMs(request: NativeRequest): number {
  return Date.parse(request.requestedAt);
}

/** True only when Rails has no trace of this subject at all. The model still
 * checks the CB side (no Rails binding on the user, no index row, the
 * suppression row's source). */
function railsNeverKnew(rail: RailsFacts | undefined): boolean {
  return (
    rail !== undefined &&
    rail.coverage === "complete" &&
    rail.erasureAt === null &&
    rail.authoritySource === undefined &&
    rail.authorityConflict !== true &&
    rail.custodyUnresolvedUpperBound !== true &&
    (rail.preAxiomBindings?.length ?? 0) === 0 &&
    (rail.preAxiomUnresolvedBindings ?? 0) === 0 &&
    (rail.resolvedRailsUserId ?? null) === null &&
    rail.userCreatedAt === null &&
    rail.lastSignInAt === null &&
    rail.importedAt === null &&
    rail.customerIds.length === 0 &&
    (rail.subscriptionIds?.length ?? 0) === 0 &&
    rail.subscriptions.length === 0 &&
    rail.purchases.length === 0
  );
}

/**
 * Lets each eligible request supply its subject's erasure time: the request
 * moment becomes `erasureAt`, so Stripe evidence and activity checks use it as
 * the boundary, and the authority source is `cb-native-request`.
 *
 * Refuses the run when a request names no selected candidate or carries an
 * impossible date, since the reviewed file and the run disagree. An ineligible
 * subject only holds, with `NATIVE_REQUEST_INELIGIBLE`, and others continue.
 */
export function applyNativeRequests(input: {
  requests: readonly NativeRequest[];
  rails: ReadonlyMap<string, RailsFacts>;
  candidates: ReadonlySet<string>;
  asOf: number;
}): { rails: Map<string, RailsFacts>; findings: Map<string, string[]> } {
  const rails = new Map(input.rails);
  const findings = new Map<string, string[]>();
  for (const request of input.requests) {
    if (!input.candidates.has(request.hmac)) refuse("NATIVE_REQUEST_SUBJECT_NOT_DISCOVERED");
    const at = requestedAtMs(request);
    if (!Number.isFinite(at) || at > input.asOf) refuse("NATIVE_REQUEST_DATE_INVALID");
    const rail = rails.get(request.hmac);
    if (!rail || !railsNeverKnew(rail)) {
      findings.set(request.hmac, [NATIVE_REQUEST_INELIGIBLE]);
      continue;
    }
    rails.set(request.hmac, {
      ...rail,
      erasureAt: new Date(at).toISOString(),
      authoritySource: NATIVE_REQUEST_AUTHORITY,
    });
  }
  return { rails, findings };
}

const suppressionRows = z.array(
  z.strictObject({
    hmac: hmacSchema,
    source: z.string(),
    liftedAt: z.union([z.date(), z.string()]).nullable(),
  }),
);

/**
 * Adds one suppression row per request, in the caller's transaction.
 *
 * Any existing row for a request's HMAC refuses the whole batch, lifted or
 * not: an existing row means Rails, or an earlier request, already owns the
 * subject, and a lifted one needs the shared re-arm operation, never an upsert
 * (docs/runbooks/erasure-cb-pass.md). Reads back every new row.
 */
export async function appendNativeSuppressions(
  db: Pick<Connection, "execute">,
  hmacs: readonly string[],
): Promise<{ written: number }> {
  z.array(hmacSchema).min(1).max(100).parse(hmacs);
  if (new Set(hmacs).size !== hmacs.length) refuse("NATIVE_REQUEST_FILE_INVALID");
  const placeholders = hmacs.map(() => "?").join(", ");
  const [existing] = await db.execute<RowDataPacket[]>(
    `SELECT hmac FROM egghead_ErasureSuppression WHERE hmac IN (${placeholders}) FOR UPDATE`,
    [...hmacs],
  );
  if (existing.length) refuse("NATIVE_REQUEST_ALREADY_SUPPRESSED");
  await db.execute(
    `INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES ${hmacs.map(() => `(?, '${NATIVE_REQUEST_SOURCE}')`).join(", ")}`,
    [...hmacs],
  );
  const [raw] = await db.execute<RowDataPacket[]>(
    `SELECT hmac, source, liftedAt FROM egghead_ErasureSuppression WHERE hmac IN (${placeholders})`,
    [...hmacs],
  );
  const rows = suppressionRows.parse(raw);
  if (
    rows.length !== hmacs.length ||
    rows.some(
      (row) =>
        !hmacs.includes(row.hmac) || row.source !== NATIVE_REQUEST_SOURCE || row.liftedAt !== null,
    )
  )
    refuse("NATIVE_REQUEST_READBACK_FAILED");
  return { written: rows.length };
}

async function main() {
  const { values } = parseArgs({
    options: {
      requests: { type: "string" },
      "requests-sha": { type: "string" },
      apply: { type: "boolean", default: false },
      "confirm-database": { type: "string" },
    },
  });
  const { file, sha256 } = readNativeRequests(values.requests, values["requests-sha"]);
  const hmacs = file.requests.map((request) => request.hmac);
  if (!values.apply) {
    console.info(JSON.stringify({ mode: "dry-run", requests: hmacs.length, sha256, writes: 0 }));
    return;
  }
  if (
    process.env["EGGHEAD_ERASURE_NATIVE_REQUEST_APPROVED"] !== "true" ||
    !values["confirm-database"]
  )
    refuse("NATIVE_REQUEST_APPROVAL_REQUIRED");
  // The same operator-only maintenance capability as the Rails suppression load.
  assertDatabaseUrlForRuntime();
  if (process.env["EGGHEAD_DB_READ_ONLY"] === "true") refuse("NATIVE_REQUEST_READ_ONLY");
  const db = await mysql.createConnection(mysqlConnectionOptionsFromUrl(getDatabaseUrl()));
  try {
    const [identity] = await db.query<RowDataPacket[]>("SELECT DATABASE() AS databaseName");
    if (identity[0]?.["databaseName"] !== values["confirm-database"])
      refuse("NATIVE_REQUEST_WRONG_DATABASE");
    await db.beginTransaction();
    const result = await appendNativeSuppressions(db, hmacs);
    await db.commit();
    console.info(JSON.stringify({ mode: "apply", ...result, sha256 }));
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    await db.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    // Codes only: never SQL, parameters, rows or credentials.
    console.error(JSON.stringify({ event: "native_request_refused", code: errorCode(error) }));
    process.exitCode = 1;
  });
}
