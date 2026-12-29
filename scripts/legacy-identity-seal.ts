// `legacy-identity-index.ts --check-seal <run id>`: may this load seal the legacy
// identity index, and is a sealed index still whole? Read-only. Counts and fixed words
// only: never an address, a digest, a Rails id or a key fingerprint.
import { z } from "zod";
import {
  LegacyIdentityStoreFailed,
  assertSourceRunId,
  type SqlQueryClient,
} from "../apps/web/src/signup/legacy-identity-index";
import { LEGACY_INDEX_SEAL_ENV } from "../apps/web/src/signup/signup-route";

/** Rows and deletion marks on the day the index was sealed, as that check printed them. */
export type SealBaseline = { readonly rows: number; readonly erasures: number };

/** What the four tables say about one load. */
export type SealFacts = {
  readonly run: {
    readonly rowCount: number;
    readonly completed: boolean;
    readonly keyMatches: boolean;
  } | null;
  /** Rows that would count: written by this load or a later one. */
  readonly rows: number;
  /** Of those, the ones marked as still paying on Rails. */
  readonly marked: number;
  /** Deletion marks, and those under another key. */
  readonly erasures: number;
  readonly foreignErasures: number;
  /** Addresses on the block list, which a load leaves out. */
  readonly blocked: number;
  readonly newerRuns: number;
};

export type SealProblem =
  /** No load has this id. */
  | "run_unknown"
  | "run_not_completed"
  /** The load was made under another key than this process has. */
  | "key_mismatch"
  | "erasure_key_mismatch"
  /** More rows are gone than deletions explain. */
  | "rows_missing"
  /** Deletion marks are gone. Nothing ever removes one. */
  | "erasures_missing";

/** A deletion takes the person's own rows and any other row with their address. The
 * export has one row for each person, so this is more than one deletion has needed. */
export const MOST_ROWS_PER_ERASURE = 5;

/**
 * Without a baseline, the load's own count is the measure, and what the load left out on
 * purpose is allowed for: people deleted before it, and addresses on the block list.
 * With one, only deletions since that day can explain a missing row.
 */
export function judgeSeal(facts: SealFacts, baseline: SealBaseline | null) {
  const { run } = facts;
  if (!run) return { problems: ["run_unknown"] satisfies SealProblem[], missing: 0 };
  const missing = Math.max(0, (baseline?.rows ?? run.rowCount) - facts.rows);
  const explained = baseline
    ? Math.max(0, facts.erasures - baseline.erasures)
    : facts.erasures + facts.blocked;
  const found: Record<Exclude<SealProblem, "run_unknown">, boolean> = {
    run_not_completed: !run.completed,
    key_mismatch: !run.keyMatches,
    erasure_key_mismatch: facts.foreignErasures > 0,
    rows_missing: facts.rows === 0 || missing > explained * MOST_ROWS_PER_ERASURE,
    erasures_missing: baseline !== null && facts.erasures < baseline.erasures,
  };
  return {
    problems: Object.entries(found).flatMap(([problem, is]) => (is ? [problem] : [])),
    missing,
  };
}

const whole = z.string().regex(/^\d{1,15}$/);
const counted = whole.transform(Number);
const runRows = z.array(
  z.object({
    seq: whole,
    rowCount: counted,
    completed: z.union([z.literal(0), z.literal(1)]),
    keyMatches: z.union([z.literal(0), z.literal(1)]),
  }),
);
const totals = z
  .array(z.object({ total: counted, part: counted }))
  .length(1)
  .transform(([row]) => row ?? { total: 0, part: 0 });

/** One look at all four tables and the block list, in a transaction that can't write. */
export async function readSealFacts(
  db: SqlQueryClient,
  runId: string,
  keyFingerprint: string,
): Promise<SealFacts> {
  assertSourceRunId(runId);
  const count = async (sql: string, values: unknown[]) =>
    totals.parse((await db.query(sql, values))[0]);
  try {
    await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    try {
      const [found] = await db.query(
        "SELECT CAST(seq AS CHAR) AS seq, CAST(rowCount AS CHAR) AS rowCount, completedAt IS NOT NULL AS completed, keyFingerprint = ? AS keyMatches FROM egghead_LegacyIdentityIndexRun WHERE runId = ?",
        [keyFingerprint, runId],
      );
      const run = runRows.parse(found)[0] ?? null;
      const seq = run?.seq ?? "0";
      const rows = await count(
        "SELECT CAST(COUNT(*) AS CHAR) AS total, CAST(COALESCE(SUM(hasLiveRailsSubscription), 0) AS CHAR) AS part FROM egghead_LegacyIdentityIndex WHERE sourceRunSeq >= ?",
        [seq],
      );
      const erasures = await count(
        "SELECT CAST(COUNT(*) AS CHAR) AS total, CAST(COALESCE(SUM(keyFingerprint <> ?), 0) AS CHAR) AS part FROM egghead_LegacyIdentityErasure",
        [keyFingerprint],
      );
      const blocked = await count(
        "SELECT CAST(COUNT(*) AS CHAR) AS total, '0' AS part FROM egghead_ErasureSuppression WHERE liftedAt IS NULL",
        [],
      );
      const newer = await count(
        "SELECT CAST(COUNT(*) AS CHAR) AS total, '0' AS part FROM egghead_LegacyIdentityIndexRun WHERE completedAt IS NOT NULL AND seq > ?",
        [seq],
      );
      return {
        run: run && {
          rowCount: run.rowCount,
          completed: run.completed === 1,
          keyMatches: run.keyMatches === 1,
        },
        rows: rows.total,
        marked: rows.part,
        erasures: erasures.total,
        foreignErasures: erasures.part,
        blocked: blocked.total,
        newerRuns: newer.total,
      };
    } finally {
      await db.query("ROLLBACK");
    }
  } catch {
    // A driver error can quote what it was given.
    throw new LegacyIdentityStoreFailed("index_run_read_failed");
  }
}

/** What the operator sees. The setting and the daily check only when all is well. */
export function sealReport(runId: string, facts: SealFacts, baseline: SealBaseline | null) {
  const { problems, missing } = judgeSeal(facts, baseline);
  return {
    mode: "check-seal",
    runId,
    ok: problems.length === 0,
    problems,
    // A row an older load wrote for an address that has moved on since still counts
    // when the setting names that older load. At the end it has to name the last one.
    warnings: facts.newerRuns > 0 ? ["newer_completed_run"] : [],
    rows: facts.rows,
    missing,
    marked: facts.marked,
    erasures: facts.erasures,
    ...(problems.length === 0
      ? {
          setting: `${LEGACY_INDEX_SEAL_ENV}=${runId}`,
          daily: `--check-seal ${runId} --expect-rows ${facts.rows} --expect-erasures ${facts.erasures}`,
        }
      : {}),
  };
}
