// `legacy-identity-index.ts --check-seal <run id>`: may this load seal the legacy
// identity index, and is a sealed index still whole? Read-only. Counts and fixed words
// only: never an address, a digest, a Rails id or a key fingerprint.
import { z } from "zod";
import {
  legacyIdentityKeyFingerprint,
  legacyRailsIdMarker,
  type LegacyIdentityKey,
} from "../apps/web/src/signup/legacy-identity-hmac";
import {
  LegacyIdentityStoreFailed,
  assertSourceRunId,
  databaseErrorNumber,
  parseRailsUserId,
  type RailsUserId,
  type SqlQueryClient,
} from "../apps/web/src/signup/legacy-identity-index";
import { LEGACY_INDEX_SEAL_ENV } from "../apps/web/src/signup/signup-route";

/** The counts on the day the index was sealed, as that check printed them. */
export type SealBaseline = {
  readonly rows: number;
  readonly marked: number;
  readonly erasures: number;
};

/** What the operator typed. */
export type SealTerms = {
  /** Null on the day of the seal: the load's own count is then the measure. */
  readonly baseline: SealBaseline | null;
  /** Rows the load withheld or lost, confirmed by number. Only without a baseline. */
  readonly missing: number;
  /** Marks, confirmed by number. Null when nobody said: a load can't tell how many there
   * should be. Only without a baseline. */
  readonly marked: number | null;
  /** People only older loads know, confirmed by number. */
  readonly leftOut: number;
  /** Those of them the load before still had. Only without a baseline. */
  readonly leftOutSinceLastLoad: number;
  /** A seal set while the daily load still runs. */
  readonly trial: boolean;
};

/** What the four tables say about one load. */
export type SealFacts = {
  readonly run: {
    readonly rowCount: number;
    readonly completed: boolean;
    readonly keyMatches: boolean;
    /** When its export was taken. Nobody who joined later is in it. */
    readonly exportCapturedAt: number | null;
  } | null;
  /** Rows that would count: written by this load or a later one. */
  readonly rows: number;
  /** Of those, the ones marked as still paying on Rails. */
  readonly marked: number;
  /** Deletion marks, and those under another key. */
  readonly erasures: number;
  readonly foreignErasures: number;
  /** People with a deletion mark who have rows, whichever load wrote them, and the rows. */
  readonly deletedPeople: number;
  readonly deletedRows: number;
  /** People who only have rows from older loads. Sealed, they are strangers. */
  readonly leftOut: number;
  /** Of those, the ones the completed load before this one still had, or a load that never
   * finished in between. */
  readonly leftOutSinceLastLoad: number;
  /** Every load started after this one: finished, unfinished or abandoned. */
  readonly newerRuns: number;
  readonly newerCompletedRuns: number;
};

export type SealProblem =
  /** No load has this id. */
  | "run_unknown"
  | "run_not_completed"
  /** The load was made under another key than this process has. */
  | "key_mismatch"
  | "erasure_key_mismatch"
  /** Rows are gone that neither a deletion since the seal nor the operator explains. */
  | "rows_missing"
  /** More marks are gone than deletions explain: people who pay on the old site could
   * buy a second plan. */
  | "marks_missing"
  /** The operator didn't say how many marks there should be, or said another number. An
   * export that lost them is whole in every other way. */
  | "marks_unconfirmed"
  /** In a trial: a newer load took marks away, as it should when plans end. Or its export
   * lost them, so somebody has to look. */
  | "marks_changed"
  /** Older loads know people this one doesn't, and the operator didn't say how many. */
  | "people_left_out"
  /** The same for those whom the load before still had. The total hides them. */
  | "people_left_out_since_last_load"
  /** Not the last load. Rows of a later one count too, even if it never finished. */
  | "newer_run"
  /** Deletion marks are gone. Nothing ever removes one. */
  | "erasures_missing"
  /** Deleted people are in the table again. Only a restore of an old copy does that. */
  | "deleted_people_back";

/** The daily load still runs. At the end the seal has to name the last one. */
export type SealWarning = "newer_run";

const raised = (flags: Readonly<Record<string, boolean>>) =>
  Object.entries(flags).flatMap(([name, is]) => (is ? [name] : []));

/**
 * Without a baseline, the load's own count is the measure, and the operator confirms by
 * number what is missing from it, its marks, and who only older loads know. With one, each deletion since that day explains one row
 * and one mark: the export has one row for each person.
 */
export function judgeSeal(facts: SealFacts, terms: SealTerms) {
  const { run } = facts;
  const { baseline, trial } = terms;
  if (!run) return { problems: ["run_unknown"], warnings: new Array<string>(), missing: 0 };
  const missing = Math.max(0, (baseline?.rows ?? run.rowCount) - facts.rows);
  const deleted = baseline ? Math.max(0, facts.erasures - baseline.erasures) : 0;
  const marksGone = baseline !== null && baseline.marked - facts.marked > deleted;
  const newer = facts.newerRuns > 0;
  // Before the end, a plan that ended on Rails loses its mark with the next load.
  const byNewerLoad = trial && facts.newerCompletedRuns > 0;
  const found: Record<Exclude<SealProblem, "run_unknown">, boolean> = {
    run_not_completed: !run.completed,
    key_mismatch: !run.keyMatches,
    erasure_key_mismatch: facts.foreignErasures > 0,
    rows_missing: facts.rows === 0 || (baseline ? missing > deleted : missing !== terms.missing),
    marks_missing: marksGone && !byNewerLoad,
    marks_unconfirmed: baseline === null && facts.marked !== terms.marked,
    marks_changed: marksGone && byNewerLoad,
    // A deletion can take one of them later, so after the seal this may only fall.
    people_left_out: baseline ? facts.leftOut > terms.leftOut : facts.leftOut !== terms.leftOut,
    people_left_out_since_last_load:
      baseline === null && facts.leftOutSinceLastLoad !== terms.leftOutSinceLastLoad,
    newer_run: newer && !trial,
    erasures_missing: baseline !== null && facts.erasures < baseline.erasures,
    deleted_people_back: facts.deletedRows > 0,
  };
  const said: Record<SealWarning, boolean> = { newer_run: newer && trial };
  return { problems: raised(found), warnings: raised(said), missing };
}

const whole = z.string().regex(/^\d{1,15}$/);
const counted = whole.transform(Number);
const runRows = z.array(
  z.object({
    seq: whole,
    rowCount: counted,
    completed: z.union([z.literal(0), z.literal(1)]),
    keyMatches: z.union([z.literal(0), z.literal(1)]),
    exportCapturedAt: counted.nullable(),
  }),
);
const totals = z
  .array(z.object({ total: counted, part: counted }))
  .length(1)
  .transform(([row]) => row ?? { total: 0, part: 0 });

/** Works in one snapshot that can't write. A driver error can quote what it was given, so
 * only its number comes out. */
async function readOnly<T>(db: SqlQueryClient, work: () => Promise<T>): Promise<T> {
  try {
    await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    try {
      return await work();
    } finally {
      await db.query("ROLLBACK");
    }
  } catch (error) {
    throw new LegacyIdentityStoreFailed("index_run_read_failed", databaseErrorNumber(error));
  }
}

const markRows = z.array(z.object({ railsIdHmac: z.string() }));
const peopleRows = z.array(z.object({ railsUserId: whole, total: counted }));
const PEOPLE_PER_READ = 20_000;

/**
 * Everybody with a deletion mark who has rows. A mark is one-way, so each person's is
 * worked out here and compared. The marks are read first: a deletion in between takes the
 * rows too, and is no finding.
 */
export async function deletedPeople(
  db: SqlQueryClient,
  key: LegacyIdentityKey,
  perRead = PEOPLE_PER_READ,
) {
  const fingerprint = await legacyIdentityKeyFingerprint(key);
  const marks = await readOnly(db, async () => {
    const [found] = await db.query(
      "SELECT railsIdHmac FROM egghead_LegacyIdentityErasure WHERE keyFingerprint = ?",
      [fingerprint],
    );
    return new Set(markRows.parse(found).map((row) => row.railsIdHmac));
  });
  const railsUserIds: RailsUserId[] = [];
  let rows = 0;
  const readFrom = async (after: string): Promise<void> => {
    const page = await readOnly(db, async () => {
      const [found] = await db.query(
        `SELECT CAST(railsUserId AS CHAR) AS railsUserId, CAST(COUNT(*) AS CHAR) AS total FROM egghead_LegacyIdentityIndex AS person WHERE person.railsUserId > CAST(? AS UNSIGNED) GROUP BY person.railsUserId ORDER BY person.railsUserId LIMIT ${perRead}`,
        [after],
      );
      return peopleRows.parse(found);
    });
    const own = await Promise.all(page.map((row) => legacyRailsIdMarker(row.railsUserId, key)));
    for (const [index, person] of page.entries())
      if (marks.has(own[index] ?? "")) {
        railsUserIds.push(parseRailsUserId(person.railsUserId));
        rows += person.total;
      }
    const last = page.at(-1);
    if (last && page.length === perRead) await readFrom(last.railsUserId);
  };
  if (marks.size > 0) await readFrom("0");
  return { railsUserIds, rows };
}

/** One look at the four tables, and one at everybody in them. */
export async function readSealFacts(
  db: SqlQueryClient,
  runId: string,
  key: LegacyIdentityKey,
): Promise<SealFacts> {
  assertSourceRunId(runId);
  const keyFingerprint = await legacyIdentityKeyFingerprint(key);
  const deleted = await deletedPeople(db, key);
  const count = async (sql: string, values: unknown[]) =>
    totals.parse((await db.query(sql, values))[0]);
  return readOnly(db, async () => {
    const [found] = await db.query(
      "SELECT CAST(seq AS CHAR) AS seq, CAST(rowCount AS CHAR) AS rowCount, completedAt IS NOT NULL AS completed, keyFingerprint = ? AS keyMatches, CAST(exportCapturedAt AS CHAR) AS exportCapturedAt FROM egghead_LegacyIdentityIndexRun WHERE runId = ?",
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
    const before = await count(
      "SELECT CAST(COALESCE(MAX(seq), 0) AS CHAR) AS total, '0' AS part FROM egghead_LegacyIdentityIndexRun WHERE completedAt IS NOT NULL AND seq < ?",
      [seq],
    );
    const leftOut = await count(
      "SELECT CAST(COUNT(DISTINCT older.railsUserId) AS CHAR) AS total, CAST(COUNT(DISTINCT CASE WHEN older.sourceRunSeq >= ? THEN older.railsUserId END) AS CHAR) AS part FROM egghead_LegacyIdentityIndex older LEFT JOIN egghead_LegacyIdentityIndex counts ON counts.railsUserId = older.railsUserId AND counts.sourceRunSeq >= ? WHERE older.sourceRunSeq < ? AND counts.railsUserId IS NULL",
      [before.total, seq, seq],
    );
    const newer = await count(
      "SELECT CAST(COUNT(*) AS CHAR) AS total, CAST(COALESCE(SUM(completedAt IS NOT NULL), 0) AS CHAR) AS part FROM egghead_LegacyIdentityIndexRun WHERE seq > ?",
      [seq],
    );
    return {
      run: run && {
        rowCount: run.rowCount,
        completed: run.completed === 1,
        keyMatches: run.keyMatches === 1,
        exportCapturedAt: run.exportCapturedAt,
      },
      rows: rows.total,
      marked: rows.part,
      erasures: erasures.total,
      foreignErasures: erasures.part,
      deletedPeople: deleted.railsUserIds.length,
      deletedRows: deleted.rows,
      leftOut: leftOut.total,
      leftOutSinceLastLoad: leftOut.part,
      newerRuns: newer.total,
      newerCompletedRuns: newer.part,
    };
  });
}

/** What the operator sees. The setting and the daily check only when all is well. */
export function sealReport(runId: string, facts: SealFacts, terms: SealTerms) {
  const { problems, warnings, missing } = judgeSeal(facts, terms);
  const taken = facts.run?.exportCapturedAt ?? null;
  const counts = `--expect-rows ${facts.rows} --expect-marked ${facts.marked} --expect-erasures ${facts.erasures} --expect-left-out ${facts.leftOut}`;
  return {
    mode: "check-seal",
    runId,
    ok: problems.length === 0,
    problems,
    warnings,
    exportTakenAt: taken === null ? null : new Date(taken).toISOString(),
    rows: facts.rows,
    missing,
    marked: facts.marked,
    erasures: facts.erasures,
    leftOut: facts.leftOut,
    deletedPeople: facts.deletedPeople,
    deletedRows: facts.deletedRows,
    leftOutSinceLastLoad: facts.leftOutSinceLastLoad,
    ...(problems.length === 0
      ? {
          setting: `${LEGACY_INDEX_SEAL_ENV}=${runId}`,
          daily: `--check-seal ${runId} ${counts}${terms.trial ? " --trial" : ""}`,
        }
      : {}),
  };
}
