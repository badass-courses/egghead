// Database side of the legacy identity index erasure policy: key custody, the
// loader fence inside an apply transaction, and the zero-row readback.
// Every refusal is a fixed code: no email, digest, key or fingerprint value.
import {
  LEGACY_IDENTITY_KEY_ENV,
  LegacyIdentityKeyRefused,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  legacyRailsIdMarker,
  suppressionKeyFingerprint,
  type LegacyIdentityKey,
} from "../apps/web/src/signup/legacy-identity-hmac";
import type { Column } from "./erasure-cb-model";
import { refuse } from "./erasure-cb-evidence";
import {
  LEGACY_INDEX_LOCK_TABLE,
  LEGACY_INDEX_MARKER_TABLE,
  LEGACY_INDEX_RUN_TABLE,
  LEGACY_INDEX_TABLE,
  type LegacyIndexAccess,
  type LegacyIndexSubject,
} from "./erasure-cb-legacy-index";
import { deadlineTimeout, queryRows, type Db } from "./erasure-cb-store";

const timeout = (deadlineAt: number | undefined) =>
  deadlineAt === undefined ? 5000 : deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED");

/**
 * Every run that wrote a stored row (rows keep the seq of the last run that
 * wrote them) must be known and keyed with this fingerprint. One stale row from
 * a rotated key would hide its subject from an HMAC delete, so a mixed or
 * unknown generation refuses rather than erasing by Rails id alone.
 * The newest completed run must match too, even when it wrote no rows, and
 * so must every erased-Rails-id marker: a marker of another generation would
 * silently stop fencing the loader.
 */
async function assertGenerations(db: Db, fingerprint: string, deadlineAt?: number) {
  const generations = await queryRows(
    db,
    `SELECT CAST(i.sourceRunSeq AS CHAR) AS seq, r.keyFingerprint AS keyFingerprint FROM (SELECT DISTINCT sourceRunSeq FROM ${LEGACY_INDEX_TABLE}) AS i LEFT JOIN ${LEGACY_INDEX_RUN_TABLE} AS r ON r.seq = i.sourceRunSeq`,
    [],
    timeout(deadlineAt),
  );
  if (generations.some((row) => typeof row["keyFingerprint"] !== "string"))
    refuse("LEGACY_INDEX_ROW_RUN_UNKNOWN");
  if (generations.some((row) => row["keyFingerprint"] !== fingerprint))
    refuse("LEGACY_INDEX_KEY_MISMATCH");
  const newest = await queryRows(
    db,
    `SELECT run.keyFingerprint AS keyFingerprint FROM ${LEGACY_INDEX_RUN_TABLE} AS run WHERE run.completedAt IS NOT NULL ORDER BY run.seq DESC LIMIT 1`,
    [],
    timeout(deadlineAt),
  );
  if (newest[0] && newest[0]["keyFingerprint"] !== fingerprint) refuse("LEGACY_INDEX_KEY_MISMATCH");
  const foreignMarkers = await queryRows(
    db,
    `SELECT 1 AS present FROM ${LEGACY_INDEX_MARKER_TABLE} WHERE keyFingerprint <> ? LIMIT 1`,
    [fingerprint],
    timeout(deadlineAt),
  );
  if (foreignMarkers.length) refuse("LEGACY_INDEX_KEY_MISMATCH");
}

/** The suppression key fingerprint recorded under the loader lock, or null. */
async function storedSuppressionFingerprint(db: Db, lock: boolean, deadlineAt?: number) {
  const rows = await queryRows(
    db,
    `SELECT id, suppressionKeyFingerprint FROM ${LEGACY_INDEX_LOCK_TABLE} WHERE id = 1${lock ? " FOR UPDATE" : ""}`,
    [],
    timeout(deadlineAt),
  );
  if (rows.length !== 1) refuse("LEGACY_INDEX_LOCK_ROW_MISSING");
  const stored = rows[0]?.["suppressionKeyFingerprint"];
  return typeof stored === "string" ? stored : null;
}

/**
 * Key custody, once per pass. The tables absent: nothing to do, no key needed.
 * Present: the key must be supplied and valid, and match every stored key
 * generation (index rows, newest completed run, markers). Required even with no
 * rows, because every erasure writes markers that fence later loads.
 */
export async function legacyIndexAccess(
  db: Db,
  columns: readonly Column[],
  env: Readonly<Record<string, string | undefined>>,
  suppressionKey: string,
): Promise<LegacyIndexAccess> {
  const tables = new Set(columns.map((column) => column.table));
  if (!tables.has(LEGACY_INDEX_TABLE)) {
    // Lost, not "not there yet": deleting now would leave no mark, and a restored
    // copy would bring the person back.
    if (
      [LEGACY_INDEX_RUN_TABLE, LEGACY_INDEX_LOCK_TABLE, LEGACY_INDEX_MARKER_TABLE].some((table) =>
        tables.has(table),
      )
    )
      refuse("LEGACY_INDEX_TABLE_MISSING");
    return { kind: "absent" };
  }
  if (!tables.has(LEGACY_INDEX_RUN_TABLE)) refuse("LEGACY_INDEX_RUN_TABLE_MISSING");
  if (!tables.has(LEGACY_INDEX_LOCK_TABLE)) refuse("LEGACY_INDEX_LOCK_TABLE_MISSING");
  if (!tables.has(LEGACY_INDEX_MARKER_TABLE)) refuse("LEGACY_INDEX_MARKER_TABLE_MISSING");
  const supplied = env[LEGACY_IDENTITY_KEY_ENV];
  if (supplied === undefined || supplied === "") refuse("LEGACY_INDEX_KEY_MISSING");
  let key: LegacyIdentityKey;
  try {
    key = await legacyIdentityKey(env);
  } catch (error) {
    if (error instanceof LegacyIdentityKeyRefused) refuse("LEGACY_INDEX_KEY_INVALID");
    throw error;
  }
  const fingerprint = await legacyIdentityKeyFingerprint(key);
  await assertGenerations(db, fingerprint);
  // The loader proves its suppression key against the one this pass records.
  const suppressionFingerprint = await suppressionKeyFingerprint(suppressionKey);
  const stored = await storedSuppressionFingerprint(db, false);
  if (stored !== null && stored !== suppressionFingerprint)
    refuse("LEGACY_INDEX_SUPPRESSION_KEY_MISMATCH");
  return { kind: "keyed", key, fingerprint, suppressionFingerprint };
}

/**
 * Inside an apply transaction, before any index row is read: take the loader's
 * singleton lock row, so no loader batch commits between this read and the
 * commit, then repeat the custody check against what is stored now. A loader
 * that wrote after the dry run is either seen here (and its rows change the
 * sealed plan, which refuses as drift) or waits for this commit.
 */
export async function fenceLegacyIndexWriter(
  db: Db,
  access: LegacyIndexAccess,
  deadlineAt?: number,
): Promise<void> {
  if (access.kind === "absent") {
    // Decided absent at custody: if the DDL has landed since, this subject's
    // markers and index rows were never planned, so nothing may commit.
    if (await legacyIndexTablePresent(db, deadlineAt)) refuse("LEGACY_INDEX_APPEARED");
    return;
  }
  const stored = await storedSuppressionFingerprint(db, true, deadlineAt);
  await assertGenerations(db, access.fingerprint, deadlineAt);
  // Record the proven suppression key once (this pass opened Rails evidence
  // sealed under it); a different one recorded since refuses.
  if (stored === null)
    await db.execute(
      {
        sql: `UPDATE ${LEGACY_INDEX_LOCK_TABLE} SET suppressionKeyFingerprint = ? WHERE id = 1 AND suppressionKeyFingerprint IS NULL`,
        timeout:
          deadlineAt === undefined
            ? 5000
            : deadlineTimeout(deadlineAt, "TRANSACTION_WRITE_BUDGET_EXCEEDED"),
      },
      [access.suppressionFingerprint],
    );
  else if (stored !== access.suppressionFingerprint)
    refuse("LEGACY_INDEX_SUPPRESSION_KEY_MISMATCH");
}

/**
 * The no-delete key record: one transaction under the loader lock. Custody has
 * already checked the stored generations and any recorded suppression key.
 * Records the proven suppression key's fingerprint and the first erasure stamp
 * only if none is recorded; the same key again changes nothing; a different
 * one refuses (changing it is a rotation). Returns whether it wrote.
 */
export async function recordLegacyIndexSuppressionKey(
  db: Db,
  access: LegacyIndexAccess,
  runSha256: string,
): Promise<boolean> {
  if (access.kind === "absent") refuse("LEGACY_INDEX_ABSENT");
  await db.beginTransaction();
  try {
    const stored = await storedSuppressionFingerprint(db, true);
    await assertGenerations(db, access.fingerprint);
    if (stored !== null && stored !== access.suppressionFingerprint)
      refuse("LEGACY_INDEX_SUPPRESSION_KEY_MISMATCH");
    const recorded = stored === null;
    if (recorded) {
      await db.execute(
        {
          sql: `UPDATE ${LEGACY_INDEX_LOCK_TABLE} SET suppressionKeyFingerprint = ? WHERE id = 1 AND suppressionKeyFingerprint IS NULL`,
          timeout: 5000,
        },
        [access.suppressionFingerprint],
      );
      await stampErasure(db, runSha256);
    }
    await db.commit();
    return recorded;
  } catch (error) {
    await db.rollback();
    throw error;
  }
}

/** Whether the index table exists now, whatever custody decided earlier. */
export async function legacyIndexTablePresent(db: Db, deadlineAt?: number): Promise<boolean> {
  const rows = await queryRows(
    db,
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
    [LEGACY_INDEX_TABLE],
    timeout(deadlineAt),
  );
  return Number(rows[0]?.["n"] ?? 0) > 0;
}

const markerList = (markers: readonly string[]) => markers.map(() => "?").join(",");

/** Markers present, of this key generation, among the given digests. */
export async function legacyIndexMarkersPresent(
  db: Db,
  access: LegacyIndexAccess,
  markers: readonly string[],
  deadlineAt?: number,
): Promise<number> {
  if (access.kind === "absent" || !markers.length) return 0;
  const rows = await queryRows(
    db,
    `SELECT COUNT(*) AS n FROM ${LEGACY_INDEX_MARKER_TABLE} WHERE keyFingerprint = ? AND railsIdHmac IN (${markerList(markers)})`,
    [access.fingerprint, ...markers],
    timeout(deadlineAt),
  );
  return Number(rows[0]?.["n"] ?? 0);
}

/** Of these Rails ids, the ones with a deletion mark of this key generation. */
export async function deletedRailsIds(
  db: Db,
  access: LegacyIndexAccess,
  railsUserIds: readonly string[],
  deadlineAt?: number,
): Promise<ReadonlySet<string>> {
  if (access.kind === "absent" || !railsUserIds.length) return new Set();
  const markers = new Map(
    await Promise.all(
      railsUserIds.map(async (id) => [await legacyRailsIdMarker(id, access.key), id] as const),
    ),
  );
  const rows = await queryRows(
    db,
    `SELECT railsIdHmac FROM ${LEGACY_INDEX_MARKER_TABLE} WHERE keyFingerprint = ? AND railsIdHmac IN (${markerList([...markers.keys()])})`,
    [access.fingerprint, ...markers.keys()],
    timeout(deadlineAt),
  );
  const marked = new Set(rows.map((row) => row["railsIdHmac"]));
  return new Set([...markers].flatMap(([marker, id]) => (marked.has(marker) ? [id] : [])));
}

const DB_NOW_MS = "CAST(ROUND(UNIX_TIMESTAMP(NOW(3)) * 1000) AS UNSIGNED)";

/** Under the held lock: stamp the last erasure (database clock, monotonic) and its run. */
async function stampErasure(db: Db, runSha256: string, deadlineAt?: number) {
  if (!/^[0-9a-f]{64}$/.test(runSha256)) refuse("LEGACY_INDEX_ERASURE_RUN_INVALID");
  await db.execute(
    {
      sql: `UPDATE ${LEGACY_INDEX_LOCK_TABLE} SET lastErasureAppliedAt = GREATEST(COALESCE(lastErasureAppliedAt, 0), ${DB_NOW_MS}), lastErasureRunSha256 = ? WHERE id = 1`,
      timeout:
        deadlineAt === undefined
          ? 5000
          : deadlineTimeout(deadlineAt, "TRANSACTION_WRITE_BUDGET_EXCEEDED"),
    },
    [runSha256],
  );
}

/**
 * Inside the apply transaction, after the fence: stamp this erasure on the
 * lock row (every loader run must postdate it) and record the subject's erased
 * Rails ids. Markers are idempotent (an id erased twice keeps one), then read
 * back inside the transaction: every marker must be present before commit.
 */
export async function recordLegacyIndexErasure(
  db: Db,
  access: LegacyIndexAccess,
  markers: readonly string[],
  runSha256: string,
  deadlineAt?: number,
): Promise<void> {
  if (access.kind === "absent") return;
  await stampErasure(db, runSha256, deadlineAt);
  if (!markers.length) return;
  await db.execute(
    {
      sql: `INSERT INTO ${LEGACY_INDEX_MARKER_TABLE} (railsIdHmac, keyFingerprint) VALUES ${markers.map(() => "(?, ?)").join(",")} ON DUPLICATE KEY UPDATE keyFingerprint = keyFingerprint`,
      timeout:
        deadlineAt === undefined
          ? 5000
          : deadlineTimeout(deadlineAt, "TRANSACTION_WRITE_BUDGET_EXCEEDED"),
    },
    markers.flatMap((marker) => [marker, access.fingerprint]),
  );
  if ((await legacyIndexMarkersPresent(db, access, markers, deadlineAt)) !== markers.length)
    refuse("LEGACY_INDEX_MARKER_WRITE_FAILED");
}

/**
 * Continuation readback, inside the caller's read-only transaction: hold the
 * loader's lock row (FOR SHARE: the loader, a rotation reload and the purge all
 * take it FOR UPDATE) and repeat the custody check against what is stored now.
 * Until the caller commits, no generation can change under the index and
 * marker queries this check vouches for.
 */
export async function holdLegacyIndexForReadback(
  db: Db,
  access: LegacyIndexAccess,
  deadlineAt?: number,
): Promise<void> {
  if (access.kind === "absent") return;
  const rows = await queryRows(
    db,
    `SELECT id FROM ${LEGACY_INDEX_LOCK_TABLE} WHERE id = 1 FOR SHARE`,
    [],
    timeout(deadlineAt),
  );
  if (rows.length !== 1) refuse("LEGACY_INDEX_LOCK_ROW_MISSING");
  await assertGenerations(db, access.fingerprint, deadlineAt);
}

/**
 * Rows still selecting the subject: by Rails id and, with keyed access, by
 * index-key email HMAC. Only the rows of an account that stays, by its id, may
 * still be at the address. Custody decided absent but the table exists now: the
 * DDL landed during the pass, so this subject's address rows and markers were
 * never planned and zero cannot be proved. Refuses; rerun the pass.
 */
export async function legacyIndexRemaining(
  db: Db,
  access: LegacyIndexAccess,
  subject: LegacyIndexSubject,
  deadlineAt?: number,
): Promise<number> {
  const present = await legacyIndexTablePresent(db, deadlineAt);
  if (access.kind === "absent") {
    if (present) refuse("LEGACY_INDEX_APPEARED_DURING_APPLY");
    return 0;
  }
  if (!present) return 0;
  const predicates: string[] = [];
  const values: string[] = [];
  if (subject.railsUserIds.length) {
    predicates.push(`railsUserId IN (${subject.railsUserIds.map(() => "?").join(",")})`);
    values.push(...subject.railsUserIds);
  }
  if (access.kind === "keyed" && subject.emailHmacs.length) {
    const stays = subject.stays.length
      ? ` AND railsUserId NOT IN (${subject.stays.map(() => "?").join(",")})`
      : "";
    predicates.push(`(emailHmac IN (${subject.emailHmacs.map(() => "?").join(",")})${stays})`);
    values.push(...subject.emailHmacs, ...subject.stays);
  }
  if (!predicates.length) return 0;
  const rows = await queryRows(
    db,
    `SELECT COUNT(*) AS n FROM ${LEGACY_INDEX_TABLE} WHERE ${predicates.join(" OR ")}`,
    values,
    timeout(deadlineAt),
  );
  return Number(rows[0]?.["n"] ?? 0);
}
