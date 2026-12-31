// Legacy identity index loader. Dry-run by default: hashes the export in
// process and prints counts only, without opening a database.
// A dry run with --manifest, --expect-manifest-sha256 and --confirm-target also reads the
// block list and the deletion marks, and prints what the load would do with rows of blocked
// addresses (`blocked`, `sharedAddresses`, `comeInWithPlan`, `stayOutWithPlan`). It opens no
// transaction: PlanetScale ends one after 20 seconds.
// --apply needs EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED=true, --expect-sha256
// matching the pinned export file, and --confirm-target user@host:port/database
// matching both DATABASE_URL and the connected schema. It records a run marker,
// upserts in batches, reads back, then marks the run complete. A load never deletes.
// --check-seal <run id> only reads: may this load seal the index, and is a sealed one
// still whole? It exits 1 when not. See legacy-identity-seal.ts.
// --delete-deleted-rows <count> is for a table restored from a copy, and the only mode
// that deletes: the rows of people with a deletion mark, if they are exactly that many.
// A load, dry or applied, needs EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: every batch withholds,
// under the loader lock, rows whose address has an unlifted erasure tombstone,
// and apply reports how many (erasedWithheld).
// Output is counts, the export file's sha256 and fixed refusal codes only;
// never an email, a row digest or a Rails id. The file sha is the one allowed
// digest: it covers the whole file and cannot be reversed to any address.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import mysql from "mysql2/promise";
import { z } from "zod";
import {
  assertDatabaseUrlForRuntime,
  getDatabaseUrl,
  mysqlConnectionOptionsFromUrl,
} from "../apps/web/src/db/local-docker";
import {
  LegacyIdentityKeyRefused,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
} from "../apps/web/src/signup/legacy-identity-hmac";
import {
  LegacyIdentityStoreFailed,
  assertSourceRunId,
  legacyIdentityIndexWriter,
  withErrorNumber,
} from "../apps/web/src/signup/legacy-identity-index";
import { LEGACY_INDEX_SEAL_ENV } from "../apps/web/src/signup/signup-route";
import { deletedPeople, readSealFacts, sealReport, type SealTerms } from "./legacy-identity-seal";
import {
  LegacyIdentityLoadFailed,
  LegacyIdentityLoadRefused,
  applyLegacyIdentityLoad,
  exportFileSha256,
  parseExportManifest,
  planMarkerRotation,
  parseLegacyIdentityExport,
  planLegacyIdentityLoad,
  previewLegacyIdentityLoad,
} from "../apps/web/src/signup/legacy-identity-load";

type ConnectionOptions = ReturnType<typeof mysqlConnectionOptionsFromUrl>;

/** The endpoint identity an operator must type back, built from the very
 * options object the loader connects with: user@host:port/database. A schema
 * name alone is not enough: two servers, or two PlanetScale branches on one
 * shared host, can serve the same schema name; the username is per branch and
 * password. No password is ever part of it.
 */
export function connectionTarget(options: ConnectionOptions) {
  return `${options.user}@${options.host}:${options.port}/${options.database}`;
}

export function databaseTarget(rawUrl: string) {
  return connectionTarget(mysqlConnectionOptionsFromUrl(rawUrl));
}

function cliArguments() {
  try {
    return parseArgs({
      options: {
        file: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        apply: { type: "boolean", default: false },
        "confirm-target": { type: "string" },
        "expect-sha256": { type: "string" },
        "batch-size": { type: "string", default: "1000" },
        "abandon-run": { type: "string" },
        "rotate-markers": { type: "boolean", default: false },
        "check-seal": { type: "string" },
        "expect-rows": { type: "string" },
        "expect-marked": { type: "string" },
        "expect-erasures": { type: "string" },
        "expect-left-out": { type: "string" },
        "expect-left-out-since-last-load": { type: "string" },
        "expect-missing": { type: "string" },
        trial: { type: "boolean", default: false },
        "sealed-run": { type: "string" },
        "delete-deleted-rows": { type: "string" },
        manifest: { type: "string" },
        "expect-manifest-sha256": { type: "string" },
        "max-rails-user-id": { type: "string" },
      },
    }).values;
  } catch {
    // Unknown flags (including the retired --run-id) are refused, not ignored.
    throw new LegacyIdentityLoadRefused("arguments_invalid");
  }
}

type CliArguments = ReturnType<typeof cliArguments>;

/** Approval for a write, the runtime allowlist, and a typed-back target that must
 * equal the options used to connect and the schema the server reports.
 */
async function openConfirmedTarget(values: CliArguments, access: "write" | "read" = "write") {
  if (access === "write" && process.env["EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED"] !== "true")
    throw new LegacyIdentityLoadRefused("approval_missing");
  if (!values["confirm-target"]) throw new LegacyIdentityLoadRefused("target_unconfirmed");
  // Operator maintenance capability: keep the runtime target allowlist, and
  // refuse a read-only request rather than silently writing nothing.
  let connection: ConnectionOptions;
  try {
    assertDatabaseUrlForRuntime();
    connection = mysqlConnectionOptionsFromUrl(getDatabaseUrl());
  } catch {
    throw new LegacyIdentityLoadRefused("database_target_refused");
  }
  // Confirmed and connected with the same object: what is typed back is what is used.
  if (values["confirm-target"] !== connectionTarget(connection))
    throw new LegacyIdentityLoadRefused("wrong_target");
  if (access === "write" && process.env["EGGHEAD_DB_READ_ONLY"] === "true")
    throw new LegacyIdentityLoadRefused("read_only_requested");
  const db = await mysql.createConnection(connection);
  try {
    const [identity] = await db.query("SELECT DATABASE() AS databaseName");
    const name = z.array(z.object({ databaseName: z.string().nullable() })).parse(identity)[0];
    if (name?.databaseName !== connection.database)
      throw new LegacyIdentityLoadRefused("wrong_target");
    return db;
  } catch (error) {
    await db.end();
    throw error;
  }
}

/** Audited operator action: mark one open run dead so a new run can start.
 * The output names the run id and time; the run row keeps abandonedAt.
 */
async function abandon(values: CliArguments, runId: string) {
  try {
    assertSourceRunId(runId);
  } catch {
    throw new LegacyIdentityLoadRefused("run_id_invalid");
  }
  if (values.file || values.apply || values["dry-run"])
    throw new LegacyIdentityLoadRefused("mode_conflict");
  const db = await openConfirmedTarget(values);
  try {
    const abandonedAt = Date.now();
    await legacyIdentityIndexWriter(db).abandonRun(runId, abandonedAt);
    console.info(JSON.stringify({ mode: "abandon", runId, abandonedAt }));
  } finally {
    await db.end();
  }
}

/** The previous index key, read under the index key's own rules (format, and
 * never the suppression key), from EGGHEAD_LEGACY_IDENTITY_HMAC_KEY_PREVIOUS.
 */
function previousKey() {
  return legacyIdentityKey({
    ...process.env,
    EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: process.env["EGGHEAD_LEGACY_IDENTITY_HMAC_KEY_PREVIOUS"],
  });
}

const COUNT = /^\d{1,9}$/;

/** Mean nothing without --check-seal. */
const SEAL_COUNTS = [
  "expect-rows",
  "expect-marked",
  "expect-erasures",
  "expect-left-out",
  "expect-missing",
  "expect-left-out-since-last-load",
] as const;

/** The counts of the day the index was sealed: the first four. On that day itself, all but
 * rows and erasures, which confirm what the check found. */
function sealTerms(values: CliArguments): SealTerms {
  const [rows, marked, erasures, leftOut, missing, leftOutSinceLastLoad] = SEAL_COUNTS.map(
    (name) => {
      const value = values[name];
      if (value === undefined) return undefined;
      if (!COUNT.test(value)) throw new LegacyIdentityLoadRefused("seal_baseline_invalid");
      return Number(value);
    },
  );
  const { trial } = values;
  if (rows === undefined && erasures === undefined)
    return {
      baseline: null,
      missing: missing ?? 0,
      marked: marked ?? null,
      leftOut: leftOut ?? 0,
      leftOutSinceLastLoad: leftOutSinceLastLoad ?? 0,
      trial,
    };
  if (
    rows === undefined ||
    marked === undefined ||
    erasures === undefined ||
    leftOut === undefined ||
    missing !== undefined ||
    leftOutSinceLastLoad !== undefined
  )
    throw new LegacyIdentityLoadRefused("seal_baseline_invalid");
  return {
    baseline: { rows, marked, erasures },
    missing: 0,
    marked: null,
    leftOut,
    leftOutSinceLastLoad: 0,
    trial,
  };
}

/** Read-only: may this load seal the index, and is a sealed one still whole? */
async function checkSeal(values: CliArguments, runId: string) {
  try {
    assertSourceRunId(runId);
  } catch {
    throw new LegacyIdentityLoadRefused("run_id_invalid");
  }
  if (
    values.file ||
    values.apply ||
    values["dry-run"] ||
    values["rotate-markers"] ||
    values["abandon-run"] !== undefined ||
    values["delete-deleted-rows"] !== undefined
  )
    throw new LegacyIdentityLoadRefused("mode_conflict");
  const terms = sealTerms(values);
  const key = await legacyIdentityKey(process.env);
  const db = await openConfirmedTarget(values, "read");
  try {
    const report = sealReport(runId, await readSealFacts(db, runId, key), terms);
    console.info(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
  } finally {
    await db.end();
  }
}

/** After a restore: takes out everybody who was deleted before it. The plan is the number
 * that --check-seal printed as deletedRows, and any other number deletes nothing. */
async function deleteDeletedRows(values: CliArguments, typed: string) {
  if (
    values.file ||
    values.apply ||
    values["dry-run"] ||
    values["rotate-markers"] ||
    values["abandon-run"] !== undefined
  )
    throw new LegacyIdentityLoadRefused("mode_conflict");
  if (!COUNT.test(typed) || Number(typed) === 0)
    throw new LegacyIdentityLoadRefused("deleted_rows_count_invalid");
  const key = await legacyIdentityKey(process.env);
  const db = await openConfirmedTarget(values);
  try {
    const { railsUserIds, rows } = await deletedPeople(db, key);
    if (rows !== Number(typed)) throw new LegacyIdentityLoadRefused("deleted_rows_changed");
    const deleted = await legacyIdentityIndexWriter(db).deleteRowsOf(
      railsUserIds,
      rows,
      await legacyIdentityKeyFingerprint(key),
    );
    console.info(
      JSON.stringify({ mode: "delete-deleted-rows", people: railsUserIds.length, deleted }),
    );
  } finally {
    await db.end();
  }
}

/** Key rotation, step one: re-digest every erased-Rails-id marker under the new
 * key before anything is loaded under it. Approved and target-confirmed like
 * apply. Output is counts only.
 */
async function rotate(values: CliArguments) {
  if (values.file || values.apply || values["dry-run"] || values["abandon-run"] !== undefined)
    throw new LegacyIdentityLoadRefused("mode_conflict");
  // Nothing can load a sealed index again, so a new key would lose it for good.
  if (process.env[LEGACY_INDEX_SEAL_ENV] !== undefined)
    throw new LegacyIdentityLoadRefused("index_sealed");
  // The setting is on web and maybe not here, so the operator looks there and says so.
  if (values["sealed-run"] === undefined)
    throw new LegacyIdentityLoadRefused("sealed_run_unstated");
  if (values["sealed-run"] !== "none") throw new LegacyIdentityLoadRefused("index_sealed");
  const raw = values["max-rails-user-id"];
  if (raw === undefined || !/^[1-9][0-9]{0,8}$/.test(raw))
    throw new LegacyIdentityLoadRefused("max_rails_user_id_invalid");
  const next = await legacyIdentityKey(process.env);
  const previous = await previousKey();
  const db = await openConfirmedTarget(values);
  try {
    const writer = legacyIdentityIndexWriter(db);
    const previousFingerprint = await legacyIdentityKeyFingerprint(previous);
    if (previousFingerprint === (await legacyIdentityKeyFingerprint(next)))
      throw new LegacyIdentityLoadRefused("rotation_same_key");
    const stored = await writer.markersOf(previousFingerprint);
    const plan = await planMarkerRotation({
      previous,
      next,
      maxRailsUserId: Number(raw),
      stored,
    });
    const rotated = await writer.rotateMarkers(plan);
    console.info(JSON.stringify({ mode: "rotate-markers", rotated }));
  } finally {
    await db.end();
  }
}

/** The pinned manifest's capture time for this export, or a fixed refusal. */
function manifestCapture(values: CliArguments, exportSha256: string): number {
  const path = values.manifest;
  const pin = values["expect-manifest-sha256"];
  if (path === undefined || pin === undefined)
    throw new LegacyIdentityLoadRefused("manifest_unpinned");
  const manifestBytes = readFileSync(path);
  if (exportFileSha256(manifestBytes) !== pin)
    throw new LegacyIdentityLoadRefused("manifest_sha_mismatch");
  return parseExportManifest(manifestBytes, exportSha256);
}

async function previewBlocked(
  values: CliArguments,
  plan: Awaited<ReturnType<typeof planLegacyIdentityLoad>>,
  exportCapturedAt: number,
) {
  const db = await openConfirmedTarget(values, "read");
  try {
    return await previewLegacyIdentityLoad(db, plan, exportCapturedAt);
  } finally {
    await db.end();
  }
}

async function main() {
  const values = cliArguments();
  const abandonRunId = values["abandon-run"];
  const sealRunId = values["check-seal"];
  if (values["sealed-run"] !== undefined && !values["rotate-markers"])
    throw new LegacyIdentityLoadRefused("mode_conflict");
  if (sealRunId !== undefined) return checkSeal(values, sealRunId);
  if (values.trial || SEAL_COUNTS.some((name) => values[name] !== undefined))
    throw new LegacyIdentityLoadRefused("seal_baseline_invalid");
  const deletedRows = values["delete-deleted-rows"];
  if (deletedRows !== undefined) return deleteDeletedRows(values, deletedRows);
  if (values["rotate-markers"]) return rotate(values);
  if (abandonRunId !== undefined) return abandon(values, abandonRunId);
  if (!values.file) throw new LegacyIdentityLoadRefused("file_missing");
  if (values.apply && values["dry-run"]) throw new LegacyIdentityLoadRefused("mode_conflict");
  // Refuse before reading the export: no key, no hashing, no counts.
  const key = await legacyIdentityKey(process.env);
  // The erasure fence needs the suppression key (the erasure pass's own name for it);
  // planLegacyIdentityLoad refuses suppression_key_missing before hashing anything.
  const suppressionKey = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] ?? "";
  const bytes = readFileSync(values.file);
  const sha256 = exportFileSha256(bytes);
  // A pinned digest is checked in either mode; apply requires one.
  if (values["expect-sha256"] !== undefined && values["expect-sha256"] !== sha256)
    throw new LegacyIdentityLoadRefused("input_sha_mismatch");
  if (values.apply && values["expect-sha256"] === undefined)
    throw new LegacyIdentityLoadRefused("input_sha_unpinned");
  // Apply needs the export's Lockjaw manifest, pinned like the export itself:
  // its capture time decides whether the export postdates every erasure.
  const exportCapturedAt =
    values.apply || values.manifest !== undefined || values["expect-manifest-sha256"] !== undefined
      ? manifestCapture(values, sha256)
      : undefined;
  const plan = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(bytes.toString("utf8")),
    key,
    suppressionKey,
  );
  // Apply always has a capture time here: manifestCapture refused otherwise.
  if (!values.apply || exportCapturedAt === undefined) {
    if (values["confirm-target"] !== undefined && exportCapturedAt === undefined)
      throw new LegacyIdentityLoadRefused("manifest_unpinned");
    const preview =
      values["confirm-target"] === undefined || exportCapturedAt === undefined
        ? {}
        : await previewBlocked(values, plan, exportCapturedAt);
    console.info(
      JSON.stringify({ mode: "dry-run", sha256, ...plan.counts, ...preview, writes: 0 }),
    );
    return;
  }
  const db = await openConfirmedTarget(values);
  try {
    const result = await applyLegacyIdentityLoad(legacyIdentityIndexWriter(db), plan, {
      inputSha256: sha256,
      startedAt: Date.now(),
      batchSize: Number(values["batch-size"]),
      exportCapturedAt,
    });
    console.info(JSON.stringify({ mode: "apply", sha256, ...plan.counts, ...result }));
  } finally {
    await db.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    // Only fixed refusal codes are printed. Driver errors can quote SQL values.
    const reason =
      error instanceof LegacyIdentityLoadRefused
        ? error.message
        : error instanceof LegacyIdentityKeyRefused
          ? "legacy_identity_load_refused: key_missing_or_malformed"
          : error instanceof LegacyIdentityLoadFailed
            ? error.message
            : error instanceof LegacyIdentityStoreFailed
              ? `legacy_identity_load_refused: ${withErrorNumber(error.code, error.databaseError)}`
              : "legacy_identity_load_failed: details withheld (no credentials or row data logged)";
    console.error(reason);
    process.exitCode = 1;
  });
}
