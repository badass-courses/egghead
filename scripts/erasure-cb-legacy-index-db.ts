// Database side of the legacy identity index erasure policy: key custody, the
// loader fence inside an apply transaction, and the zero-row readback.
// Every refusal is a fixed code: no email, digest, key or fingerprint value.
import {
  LEGACY_IDENTITY_KEY_ENV,
  LegacyIdentityKeyRefused,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  type LegacyIdentityKey,
} from "../apps/web/src/signup/legacy-identity-hmac";
import type { Column } from "./erasure-cb-model";
import { refuse } from "./erasure-cb-evidence";
import {
  LEGACY_INDEX_LOCK_TABLE,
  LEGACY_INDEX_RUN_TABLE,
  LEGACY_INDEX_TABLE,
  type LegacyIndexAccess,
  type LegacyIndexSubject,
} from "./erasure-cb-legacy-index";
import { deadlineTimeout, queryRows, type Db } from "./erasure-cb-store";

const timeout = (deadlineAt: number | undefined) =>
  deadlineAt === undefined ? 5000 : deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED");

async function hasRows(db: Db, deadlineAt?: number): Promise<boolean> {
  return (
    (
      await queryRows(
        db,
        `SELECT 1 AS present FROM ${LEGACY_INDEX_TABLE} LIMIT 1`,
        [],
        timeout(deadlineAt),
      )
    ).length > 0
  );
}

/**
 * Every run that wrote a stored row (rows keep the seq of the last run that
 * wrote them) must be known and keyed with this fingerprint. One stale row from
 * a rotated key would hide its subject from an HMAC delete, so a mixed or
 * unknown generation refuses rather than erasing by Rails id alone.
 * The newest completed run must match too, even when it wrote no rows.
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
}

/**
 * Key custody, once per pass. The tables absent: nothing to do, no key needed.
 * Present but empty with no key: unkeyed (each apply transaction re-checks).
 * Rows present: the key must be supplied, valid, and match every row's run.
 */
export async function legacyIndexAccess(
  db: Db,
  columns: readonly Column[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<LegacyIndexAccess> {
  const tables = new Set(columns.map((column) => column.table));
  if (!tables.has(LEGACY_INDEX_TABLE)) return { kind: "absent" };
  if (!tables.has(LEGACY_INDEX_RUN_TABLE)) refuse("LEGACY_INDEX_RUN_TABLE_MISSING");
  if (!tables.has(LEGACY_INDEX_LOCK_TABLE)) refuse("LEGACY_INDEX_LOCK_TABLE_MISSING");
  const present = await hasRows(db);
  const supplied = env[LEGACY_IDENTITY_KEY_ENV];
  if (supplied === undefined || supplied === "") {
    if (present) refuse("LEGACY_INDEX_KEY_MISSING");
    return { kind: "unkeyed" };
  }
  let key: LegacyIdentityKey;
  try {
    key = await legacyIdentityKey(env);
  } catch (error) {
    if (error instanceof LegacyIdentityKeyRefused) refuse("LEGACY_INDEX_KEY_INVALID");
    throw error;
  }
  const fingerprint = await legacyIdentityKeyFingerprint(key);
  if (present) await assertGenerations(db, fingerprint);
  return { kind: "keyed", key, fingerprint };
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
  if (access.kind === "absent") return;
  const locked = await queryRows(
    db,
    `SELECT id FROM ${LEGACY_INDEX_LOCK_TABLE} WHERE id = 1 FOR UPDATE`,
    [],
    timeout(deadlineAt),
  );
  if (locked.length !== 1) refuse("LEGACY_INDEX_LOCK_ROW_MISSING");
  if (access.kind === "unkeyed") {
    if (await hasRows(db, deadlineAt)) refuse("LEGACY_INDEX_KEY_MISSING");
    return;
  }
  await assertGenerations(db, access.fingerprint, deadlineAt);
}

/** Rows still selecting the subject, by Rails id or by index-key email HMAC. */
export async function legacyIndexRemaining(
  db: Db,
  access: LegacyIndexAccess,
  subject: LegacyIndexSubject,
  deadlineAt?: number,
): Promise<number> {
  if (access.kind === "absent") return 0;
  const predicates: string[] = [];
  const values: string[] = [];
  if (subject.railsUserIds.length) {
    predicates.push(`railsUserId IN (${subject.railsUserIds.map(() => "?").join(",")})`);
    values.push(...subject.railsUserIds);
  }
  if (subject.emailHmacs.length) {
    predicates.push(`emailHmac IN (${subject.emailHmacs.map(() => "?").join(",")})`);
    values.push(...subject.emailHmacs);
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
