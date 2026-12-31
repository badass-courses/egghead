import { z } from "zod";
import { mapInOrder } from "../subscriptions/grants/in-order";

const RAILS_USER_ID = /^[1-9][0-9]{0,19}$/;
const MAX_BIGINT_UNSIGNED = 18446744073709551615n;

/** Decimal Rails users.id (BIGINT UNSIGNED). Kept as a string so it is never rounded.
 * One check, in order: zod runs refinements even after a failed .regex, and
 * BigInt("<address>") throws a SyntaxError quoting its input. BigInt is reached
 * only for digit strings, and every issue carries a fixed message.
 */
const railsUserIdSchema = z
  .string({ error: "invalid Rails user id" })
  .superRefine((text, context) => {
    if (!RAILS_USER_ID.test(text) || BigInt(text) > MAX_BIGINT_UNSIGNED)
      context.addIssue({ code: "custom", message: "invalid Rails user id" });
  })
  .brand<"RailsUserId">();
export type RailsUserId = z.infer<typeof railsUserIdSchema>;

const EMAIL_HMAC = /^[0-9a-f]{64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** lii-<UTC second>-<8 hex of the input sha>. Nothing else can be stamped, so
 * a run id can never smuggle a digest, a Rails id or an address into the table.
 */
const RUN_ID = /^lii-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;

export function parseRailsUserId(value: unknown): RailsUserId {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  const parsed = railsUserIdSchema.safeParse(text);
  if (!parsed.success) throw new Error("Invalid Rails user id");
  return parsed.data;
}

export function isSourceRunId(runId: string) {
  return RUN_ID.test(runId);
}

export function assertSourceRunId(runId: string) {
  if (!isSourceRunId(runId)) throw new Error("Invalid legacy identity run id");
  return runId;
}

/** The only run id constructor: derived from the input digest and start time. */
export function legacyIdentityRunId(inputSha256: string, startedAt: number) {
  if (!SHA256.test(inputSha256)) throw new Error("Invalid input digest");
  const stamp = new Date(startedAt)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return assertSourceRunId(`lii-${stamp}-${inputSha256.slice(0, 8)}`);
}

/** The one method the index and routing need. mysql2 connections and pools fit
 * it; tests can stand in without a cast. Text protocol only.
 */
export type SqlQueryClient = {
  readonly query: (sql: string, values?: unknown[]) => Promise<readonly [unknown, unknown]>;
};

export const LEGACY_IDENTITY_STORE_CODES = [
  "index_lookup_failed",
  "index_run_read_failed",
  "index_run_start_failed",
  "index_upsert_failed",
  "index_count_failed",
  "index_run_complete_failed",
  "index_run_abandon_failed",
  /** Another run is open and younger than OPEN_RUN_BOUND_MS: single writer. */
  "index_run_open",
  /** The run was abandoned by an operator: it can never write or complete. */
  "index_run_abandoned",
  /** A completed run has a higher seq: this run can never write or complete. */
  "index_run_superseded",
  /** The run was started under a different index key: this writer can't extend it. */
  "index_key_mismatch",
  /** An erased-Rails-id marker is of another key generation: rotate markers first. */
  "index_marker_key_mismatch",
  "index_marker_rotate_failed",
  /** The re-digested markers are not exactly the stored old generation. */
  "index_marker_rotation_incomplete",
  /** No erasure pass has recorded the suppression key's fingerprint yet. */
  "index_suppression_key_unproven",
  /** The loader's suppression key is not the one the erasure pass proved. */
  "index_suppression_key_mismatch",
  /** The export was captured before the last recorded erasure (plus skew). */
  "index_export_predates_erasure",
  "index_preview_failed",
  "index_deleted_rows_failed",
  /** Not exactly the rows the check counted: nothing was deleted. */
  "index_deleted_rows_changed",
] as const;
export type LegacyIdentityStoreCode = (typeof LEGACY_IDENTITY_STORE_CODES)[number];

export function isLegacyIdentityStoreCode(value: unknown): value is LegacyIdentityStoreCode {
  return LEGACY_IDENTITY_STORE_CODES.some((code) => code === value);
}

/** An open run younger than this, by the database clock, blocks a new one.
 * Older, it is presumed dead; an operator can also abandon it at any age.
 */
export const OPEN_RUN_BOUND_MS = 6 * 60 * 60 * 1000;

/** Only what can be a number of the database's: from 1000 on, and two bytes. */
export const asErrorNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 1000 && value <= 65_535
    ? value
    : null;
/** The database's number for an error, or null. The only thing about a driver error
 * that can't quote what it was given. 1105 is PlanetScale's own, for anything that MySQL has
 * no number for: a transaction that it ended after 20 seconds, for example. */
export const databaseErrorNumber = (error: unknown) =>
  error instanceof Error && "errno" in error ? asErrorNumber(error.errno) : null;
export const withErrorNumber = (code: string, number: number | null) =>
  number === null ? code : `${code} (database error ${number})`;

/** Any failure inside a store method, as a fixed code: no message text, no
 * cause. Driver errors quote SQL parameters (digests, ids, addresses); they are
 * dropped here and never attached, logged or returned, except for their number.
 */
export class LegacyIdentityStoreFailed extends Error {
  constructor(
    readonly code: LegacyIdentityStoreCode,
    readonly databaseError: number | null = null,
  ) {
    super(`legacy_identity_store_failed: ${withErrorNumber(code, databaseError)}`);
    this.name = "LegacyIdentityStoreFailed";
  }
}

/** A refusal decided by this module. Module-private, so an injected client can
 * never construct one; `sanitized` turns it into a new public error.
 */
class StoreRefusal {
  constructor(readonly code: LegacyIdentityStoreCode) {}
}

/** Always a new, fixed error: nothing thrown inside (by a driver, an injected
 * client, or even a LegacyIdentityStoreFailed carrying extra properties) is
 * passed through, attached as a cause, or read beyond this module's own
 * refusal code and the database's number for it.
 */
async function sanitized<T>(code: LegacyIdentityStoreCode, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof StoreRefusal
      ? new LegacyIdentityStoreFailed(error.code)
      : new LegacyIdentityStoreFailed(code, databaseErrorNumber(error));
  }
}

export type LegacyIdentityHit = {
  readonly railsUserId: RailsUserId;
  readonly hasLiveRailsSubscription: boolean;
};

/** One index row as the loader writes it. keyFingerprint is the fingerprint of
 * the key that computed emailHmac: the key travels with the data, so a run can
 * only receive rows hashed under the key it was started with.
 */
export type LegacyIdentityRow = LegacyIdentityHit & {
  readonly emailHmac: string;
  readonly keyFingerprint: string;
  /** The same normalised email under the SUPPRESSION key. Never stored and never
   * compared with emailHmac: each batch checks it, under the loader lock, against
   * unlifted erasure tombstones, so a refresh never re-adds an erased address.
   */
  readonly suppressionHmac: string;
  /** suppressionKeyFingerprint of the key that computed suppressionHmac. */
  readonly suppressionKeyFingerprint: string;
  /** legacyRailsIdMarker of railsUserId under the index key. Never stored here:
   * a batch withholds the row when the erasure pass has recorded this marker.
   */
  readonly railsIdMarker: string;
  /** Never stored: whether the export rules out a deletion that has begun on the old site. */
  readonly startedDeletion: StartedDeletion;
};
export type StartedDeletion = "no" | "notStated" | "contactOff" | "ownOptOut";

/** One batch's outcome: rows written, and rows withheld because their address is erased. */
export type LegacyIdentityUpsertCounts = {
  readonly written: number;
  readonly erased: number;
  readonly blocked: BlockedRowCounts;
};

/** The newest fully loaded run, newest by its database sequence. Rows count
 * only if that run (or a later one) wrote them: `sourceRunSeq >= seq`.
 */
export type CompletedRun = {
  readonly seq: number;
  readonly completedAt: number;
  /** The loader's key fingerprint; the router reads only under the same key. */
  readonly keyFingerprint: string;
};

const hitRows = z.array(
  z.object({
    railsUserId: z.string(),
    hasLiveRailsSubscription: z.union([z.literal(0), z.literal(1)]),
  }),
);
const whole = z
  .string()
  .regex(/^[0-9]{1,15}$/)
  .transform(Number);
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
const completedRows = z.array(
  z.object({ seq: whole, completedAt: whole, keyFingerprint: fingerprint }),
);
const runStateRows = z.array(
  z.object({
    seq: whole,
    completedAt: whole.nullable(),
    abandonedAt: whole.nullable(),
    keyFingerprint: fingerprint,
    exportCapturedAt: whole.nullable(),
  }),
);
const captureRows = z.array(z.object({ exportCapturedAt: whole.nullable() }));
const countRows = z.array(z.object({ n: z.union([z.number(), z.string()]) }));
const tombstoneRows = z.array(
  z.object({ hmac: z.string(), source: z.string(), blockedAt: z.coerce.number() }),
);
const markerRows = z.array(z.object({ railsIdHmac: z.string() }));
const affected = z.object({ affectedRows: z.number() });
const lockRows = z.array(z.object({ id: z.literal(1) })).length(1);

function assertSeq(seq: number) {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("invalid run sequence");
  return seq;
}

/** Read side for start-time routing. SELECT only. */
export function legacyIdentityIndexReader(client: SqlQueryClient) {
  return {
    /**
     * Only rows the newest completed run (or a later, possibly unfinished one)
     * wrote. A row no full run has touched since, such as an address a Rails
     * user changed away from, is kept in the table but is no hit.
     */
    lookup: (emailHmac: string, eligibleFromSeq: number): Promise<readonly LegacyIdentityHit[]> =>
      sanitized("index_lookup_failed", async () => {
        if (!EMAIL_HMAC.test(emailHmac)) throw new Error("invalid digest");
        // Text protocol: MySQL 8.4 refuses numeric binary LIMIT parameters.
        const [rows] = await client.query(
          "SELECT CAST(railsUserId AS CHAR) AS railsUserId, hasLiveRailsSubscription FROM egghead_LegacyIdentityIndex AS li WHERE li.emailHmac = ? AND li.sourceRunSeq >= ? ORDER BY li.railsUserId LIMIT 16",
          [emailHmac, assertSeq(eligibleFromSeq)],
        );
        return hitRows.parse(rows).map((row) => ({
          railsUserId: parseRailsUserId(row.railsUserId),
          hasLiveRailsSubscription: row.hasLiveRailsSubscription === 1,
        }));
      }),
    /** Newest completed run by seq, or null. Incomplete runs never count.
     * ORDER BY names the table column: a bare `seq` would bind to the CHAR
     * alias and sort as text, ranking run 9 above run 14.
     */
    newestCompletedRun: (): Promise<CompletedRun | null> =>
      sanitized("index_run_read_failed", async () => {
        const [rows] = await client.query(
          "SELECT CAST(seq AS CHAR) AS seq, CAST(completedAt AS CHAR) AS completedAt, keyFingerprint FROM egghead_LegacyIdentityIndexRun AS run WHERE run.completedAt IS NOT NULL ORDER BY run.seq DESC LIMIT 1",
        );
        return completedRows.parse(rows)[0] ?? null;
      }),
    /** The completed run with exactly this id, or null. */
    completedRun: (runId: string): Promise<CompletedRun | null> =>
      sanitized("index_run_read_failed", async () => {
        const [rows] = await client.query(
          "SELECT CAST(seq AS CHAR) AS seq, CAST(completedAt AS CHAR) AS completedAt, keyFingerprint FROM egghead_LegacyIdentityIndexRun WHERE runId = ? AND completedAt IS NOT NULL LIMIT 1",
          [assertSourceRunId(runId)],
        );
        return completedRows.parse(rows)[0] ?? null;
      }),
    /** When the export behind a completed run was taken, or null when nobody wrote it down. */
    capturedAt: (seq: number): Promise<number | null> =>
      sanitized("index_run_read_failed", async () => {
        const [rows] = await client.query(
          "SELECT CAST(exportCapturedAt AS CHAR) AS exportCapturedAt FROM egghead_LegacyIdentityIndexRun WHERE seq = ? AND completedAt IS NOT NULL LIMIT 1",
          [assertSeq(seq)],
        );
        return captureRows.parse(rows)[0]?.exportCapturedAt ?? null;
      }),
  };
}

export type LegacyIdentityIndexReader = ReturnType<typeof legacyIdentityIndexReader>;

export type LegacyIdentityRun = {
  readonly runId: string;
  readonly inputSha256: string;
  readonly rowCount: number;
  readonly startedAt: number;
  /** legacyIdentityKeyFingerprint of the key that hashed this run's rows. */
  readonly keyFingerprint: string;
  /** suppressionKeyFingerprint of the loader's suppression key, proven at start. */
  readonly suppressionKeyFingerprint: string;
  /** The export's capture time (ms) from its Lockjaw manifest; stored on the run. */
  readonly exportCapturedAt: number;
};

/** A started run: its id, its database sequence and its (informational) start.
 * It carries no key: the key check binds to the rows and the plan, never to a
 * handle that could be reused with data hashed under another key.
 */
export type StartedRun = {
  readonly runId: string;
  readonly seq: number;
  readonly refreshedAt: number;
};

/** One transaction on the loader's dedicated connection (never a pool). */
async function inTransaction<T>(client: SqlQueryClient, work: () => Promise<T>): Promise<T> {
  await client.query("START TRANSACTION");
  try {
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * Single writer: the singleton lock row, taken first. A plain row lock, so it
 * serializes start, complete and abandon at READ COMMITTED and REPEATABLE READ
 * alike. Every decision read after it is a locking read, which sees the latest
 * committed rows whatever the isolation level or snapshot.
 */
function underLock<T>(client: SqlQueryClient, work: () => Promise<T>): Promise<T> {
  return inTransaction(client, async () => {
    const [rows] = await client.query(
      "SELECT id FROM egghead_LegacyIdentityIndexLock WHERE id = 1 FOR UPDATE",
    );
    lockRows.parse(rows);
    return work();
  });
}

const erasureProofRows = z.array(
  z.object({
    suppressionKeyFingerprint: z.string().nullable(),
    lastErasureAppliedAt: whole.nullable(),
  }),
);

/** Clock bound between the export's source clock and the database's. */
export const EXPORT_CAPTURE_SKEW_MS = 5 * 60 * 1000;

/** Whether an export can say who lives at an address that has been blocked since then. Taken
 * earlier, or about the same time, it can still list the account that the block is about. */
export const exportIsAfterBlock = (exportCapturedAt: number | null, blockedAt: number) =>
  exportCapturedAt !== null && blockedAt + EXPORT_CAPTURE_SKEW_MS < exportCapturedAt;

/** Blocks that record a deletion the old site had finished. A request made here may still
 * wait there, and a wish never to be contacted says nothing about an account. */
const DELETED_THERE: ReadonlySet<string> = new Set(["rails_mailkick", "confirmed_erasure"]);

/** Why a row of a blocked address stays out of the index. */
export type BlockedRowReason =
  /** The export doesn't say whether somebody has started to delete the account there. */
  | "notStated"
  /** It could have been started: the account gets no mail from us any more. */
  | "contactOff"
  | "ownOptOut"
  /** The block doesn't come from a finished deletion on the old site. */
  | "otherBlock"
  /** Blocked too shortly before the export, or after it. */
  | "blockedSince";

type Tombstone = z.infer<typeof tombstoneRows>[number];

/**
 * Whether a blocked address's account is another, living one: somebody had an account
 * deleted and has one again. Its row then belongs in the index, or nobody could tell that
 * the account is there when its owner comes back. The row opens nothing by itself: every
 * reader asks the block list first.
 */
function whyBlockedRowStaysOut(
  row: Pick<LegacyIdentityRow, "startedDeletion">,
  block: Tombstone,
  exportCapturedAt: number | null,
): BlockedRowReason | null {
  if (!DELETED_THERE.has(block.source)) return "otherBlock";
  if (!exportIsAfterBlock(exportCapturedAt, block.blockedAt)) return "blockedSince";
  return row.startedDeletion === "no" ? null : row.startedDeletion;
}

/** What a load does with rows of blocked addresses, in numbers only. */
export type BlockedRowCounts = Readonly<Record<BlockedRowReason | "deletionMark", number>> & {
  /** Rows that come in although their address is blocked. */
  readonly comeIn: number;
};

/** Rows of a batch, sorted into those that are written and why each other one isn't. */
async function sortRows(
  client: SqlQueryClient,
  rows: readonly LegacyIdentityRow[],
  exportCapturedAt: number | null,
  lock: "" | " FOR SHARE",
) {
  const [tombstones] = await client.query(
    `SELECT hmac, source, ROUND(UNIX_TIMESTAMP(GREATEST(createdAt, COALESCE(reErasedAt, createdAt))) * 1000) AS blockedAt FROM egghead_ErasureSuppression WHERE liftedAt IS NULL AND hmac IN (?)${lock}`,
    [[...new Set(rows.map((row) => row.suppressionHmac))]],
  );
  const blocks = new Map(tombstoneRows.parse(tombstones).map((block) => [block.hmac, block]));
  // Erased Rails ids: markers the erasure pass recorded under this key.
  const [marked] = await client.query(
    `SELECT railsIdHmac FROM egghead_LegacyIdentityErasure WHERE railsIdHmac IN (?)${lock}`,
    [[...new Set(rows.map((row) => row.railsIdMarker))]],
  );
  const erasedIds = new Set(markerRows.parse(marked).map((row) => row.railsIdHmac));
  return rows.map((row) => {
    const block = blocks.get(row.suppressionHmac);
    const why = erasedIds.has(row.railsIdMarker)
      ? "deletionMark"
      : block
        ? whyBlockedRowStaysOut(row, block, exportCapturedAt)
        : null;
    return { row, blocked: block !== undefined, why };
  });
}

export const NO_BLOCKED_ROWS: BlockedRowCounts = {
  comeIn: 0,
  notStated: 0,
  contactOff: 0,
  ownOptOut: 0,
  otherBlock: 0,
  blockedSince: 0,
  deletionMark: 0,
};

export function addBlockedCounts(a: BlockedRowCounts, b: BlockedRowCounts): BlockedRowCounts {
  return {
    comeIn: a.comeIn + b.comeIn,
    notStated: a.notStated + b.notStated,
    contactOff: a.contactOff + b.contactOff,
    ownOptOut: a.ownOptOut + b.ownOptOut,
    otherBlock: a.otherBlock + b.otherBlock,
    blockedSince: a.blockedSince + b.blockedSince,
    deletionMark: a.deletionMark + b.deletionMark,
  };
}

function countBlocked(sorted: Awaited<ReturnType<typeof sortRows>>): BlockedRowCounts {
  const of = (reason: BlockedRowReason | "deletionMark") =>
    sorted.filter(({ why }) => why === reason).length;
  return {
    comeIn: sorted.filter(({ blocked, why }) => blocked && why === null).length,
    notStated: of("notStated"),
    contactOff: of("contactOff"),
    ownOptOut: of("ownOptOut"),
    otherBlock: of("otherBlock"),
    blockedSince: of("blockedSince"),
    deletionMark: of("deletionMark"),
  };
}

/** For a load's dry run: what it would do with these rows' blocks and marks. Reads only,
 * without a lock, and repeats the proofs that the load itself needs. It opens no
 * transaction, and its caller mustn't either: a whole load takes minutes, and PlanetScale
 * ends a transaction after 20 seconds. */
export function previewBlockedRows(
  client: SqlQueryClient,
  rows: readonly LegacyIdentityRow[],
  exportCapturedAt: number,
) {
  return sanitized("index_preview_failed", async () => {
    await assertErasureProofs(
      client,
      new Set(rows.map((row) => row.suppressionKeyFingerprint)),
      exportCapturedAt,
    );
    await mapInOrder([...new Set(rows.map((row) => row.keyFingerprint))], (keyFingerprint) =>
      assertMarkerKey(client, keyFingerprint, ""),
    );
    const sorted = await sortRows(client, rows, exportCapturedAt, "");
    return {
      counts: countBlocked(sorted),
      /** The rows of blocked addresses that come in, and the ones that don't. */
      comeIn: sorted.flatMap(({ row, blocked, why }) => (blocked && why === null ? [row] : [])),
      stayOut: sorted.flatMap(({ row, blocked, why }) => (blocked && why !== null ? [row] : [])),
    };
  });
}

/**
 * Under the lock, at run start and on every batch: the suppression key that
 * digested this data must be the one the CB erasure pass proved and recorded,
 * and the export must be captured after the last recorded erasure (by more
 * than the skew bound). Unproven, different or stale refuses, so a wrong key
 * can never quietly read no tombstones and a stale export can never restore an
 * erased person, whether or not a marker or tombstone names them.
 */
async function assertErasureProofs(
  client: SqlQueryClient,
  presented: ReadonlySet<string>,
  exportCapturedAt: number | null,
) {
  const [rows] = await client.query(
    "SELECT suppressionKeyFingerprint, CAST(lastErasureAppliedAt AS CHAR) AS lastErasureAppliedAt FROM egghead_LegacyIdentityIndexLock WHERE id = 1",
  );
  const proof = erasureProofRows.parse(rows)[0];
  const stored = proof?.suppressionKeyFingerprint ?? null;
  const lastErasure = proof?.lastErasureAppliedAt ?? null;
  if (stored === null || lastErasure === null)
    throw new StoreRefusal("index_suppression_key_unproven");
  if ([...presented].some((value) => value !== stored))
    throw new StoreRefusal("index_suppression_key_mismatch");
  if (exportCapturedAt === null || exportCapturedAt <= lastErasure + EXPORT_CAPTURE_SKEW_MS)
    throw new StoreRefusal("index_export_predates_erasure");
}

/** Under the lock: a mark of another key can't be compared with any row. */
async function assertMarkerKey(
  client: SqlQueryClient,
  keyFingerprint: string,
  lock: "" | " FOR SHARE" = " FOR SHARE",
): Promise<void> {
  const [foreign] = await client.query(
    `SELECT COUNT(*) AS n FROM egghead_LegacyIdentityErasure WHERE keyFingerprint <> ?${lock}`,
    [keyFingerprint],
  );
  if (Number(countRows.parse(foreign)[0]?.n ?? 0) > 0)
    throw new StoreRefusal("index_marker_key_mismatch");
}

/** Locking read of one run's state, or a fixed refusal. */
async function lockedRunState(client: SqlQueryClient, runId: string) {
  const [rows] = await client.query(
    "SELECT CAST(seq AS CHAR) AS seq, CAST(completedAt AS CHAR) AS completedAt, CAST(abandonedAt AS CHAR) AS abandonedAt, keyFingerprint, CAST(exportCapturedAt AS CHAR) AS exportCapturedAt FROM egghead_LegacyIdentityIndexRun WHERE runId = ? FOR UPDATE",
    [assertSourceRunId(runId)],
  );
  const state = runStateRows.parse(rows)[0];
  if (!state) throw new Error("unknown run");
  return state;
}

/** True when a completed run has a higher seq: this run can no longer move the floor. */
async function superseded(client: SqlQueryClient, seq: number) {
  const [rows] = await client.query(
    "SELECT COUNT(*) AS n FROM egghead_LegacyIdentityIndexRun WHERE completedAt IS NOT NULL AND seq > ? FOR SHARE",
    [seq],
  );
  return Number(countRows.parse(rows)[0]?.n ?? 0) > 0;
}

/** Loader write side. Upsert only, never delete. Idempotent: rerunning the same
 * input leaves the same (emailHmac, railsUserId, flag) set.
 * One connection per writer, never a pool, and calls must be sequential: each
 * method runs its own transaction on that connection.
 */
export function legacyIdentityIndexWriter(client: SqlQueryClient) {
  return {
    /** Under the lock: refuse while another run is open and younger than the
     * bound by the database clock, then insert. The database assigns seq and
     * startedDbAt; startedAt (the loader's clock) only names the run.
     */
    startRun: (run: LegacyIdentityRun): Promise<StartedRun> =>
      sanitized("index_run_start_failed", async () => {
        assertSourceRunId(run.runId);
        if (!SHA256.test(run.inputSha256)) throw new Error("invalid digest");
        fingerprint.parse(run.keyFingerprint);
        fingerprint.parse(run.suppressionKeyFingerprint);
        if (!Number.isSafeInteger(run.exportCapturedAt) || run.exportCapturedAt <= 0)
          throw new Error("invalid capture time");
        return underLock(client, async () => {
          await assertErasureProofs(
            client,
            new Set([run.suppressionKeyFingerprint]),
            run.exportCapturedAt,
          );
          // Age by the database clock, under the lock: a loader whose clock is
          // wrong can neither hide a live run nor revive a dead one.
          const [open] = await client.query(
            "SELECT COUNT(*) AS n FROM egghead_LegacyIdentityIndexRun WHERE completedAt IS NULL AND abandonedAt IS NULL AND startedDbAt > UTC_TIMESTAMP(3) - INTERVAL ? MICROSECOND FOR SHARE",
            [OPEN_RUN_BOUND_MS * 1000],
          );
          if (Number(countRows.parse(open)[0]?.n ?? 0) > 0)
            throw new StoreRefusal("index_run_open");
          await client.query(
            "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, completedAt, abandonedAt, keyFingerprint, exportCapturedAt) VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3), NULL, NULL, ?, ?)",
            [
              run.runId,
              run.inputSha256,
              run.rowCount,
              run.startedAt,
              run.keyFingerprint,
              run.exportCapturedAt,
            ],
          );
          const { seq } = await lockedRunState(client, run.runId);
          return { runId: run.runId, seq, refreshedAt: run.startedAt };
        });
      }),
    /** Explicit operator action, under the lock: marks an open run dead so a
     * new one can start. An abandoned run can never write or complete again.
     */
    abandonRun: (runId: string, abandonedAt: number) =>
      sanitized("index_run_abandon_failed", () =>
        underLock(client, async () => {
          const [result] = await client.query(
            "UPDATE egghead_LegacyIdentityIndexRun SET abandonedAt = ? WHERE runId = ? AND completedAt IS NULL AND abandonedAt IS NULL",
            [abandonedAt, assertSourceRunId(runId)],
          );
          if (affected.parse(result).affectedRows !== 1) throw new Error("not open");
        }),
      ),
    /**
     * One batch, one transaction, under the lock row like start, complete and
     * abandon: a batch and a completion never interleave, at any isolation
     * level. Under it the batch refuses if its run is abandoned or superseded,
     * or if any row was hashed under a key other than the run's. The upsert is
     * then monotonic by seq: a row written by a higher seq is never replaced.
     * MySQL applies these assignments left to right and later ones see earlier
     * results, so sourceRunSeq is assigned last and the guarded columns compare
     * against the stored value. No clock decides anything here.
     * VALUES() rather than a row alias: Vitess parses the older form.
     * ERASURE FENCE: still under the lock, rows whose suppression digest has an
     * unlifted tombstone are withheld (counted, never written), unless the export
     * shows another, living account there (whyBlockedRowStaysOut). The CB erasure
     * pass takes this same lock row before it reads index rows, so a batch either
     * commits before that read (and its rows are erased with the subject) or
     * runs after the tombstone exists (and withholds them).
     */
    upsert: (
      rows: readonly LegacyIdentityRow[],
      run: StartedRun,
    ): Promise<LegacyIdentityUpsertCounts> =>
      sanitized("index_upsert_failed", async () => {
        assertSourceRunId(run.runId);
        assertSeq(run.seq);
        if (!Number.isSafeInteger(run.refreshedAt) || run.refreshedAt <= 0)
          throw new Error("invalid refresh time");
        // Every row names the key that hashed it; each is checked against the run's.
        const rowFingerprints = new Set(rows.map((row) => fingerprint.parse(row.keyFingerprint)));
        const suppressionFingerprints = new Set(
          rows.map((row) => fingerprint.parse(row.suppressionKeyFingerprint)),
        );
        for (const row of rows)
          if (
            !EMAIL_HMAC.test(row.emailHmac) ||
            !EMAIL_HMAC.test(row.suppressionHmac) ||
            !EMAIL_HMAC.test(row.railsIdMarker)
          )
            throw new Error("invalid digest");
        return underLock(client, async () => {
          const state = await lockedRunState(client, run.runId);
          if (state.seq !== run.seq) throw new Error("run sequence mismatch");
          if (state.abandonedAt !== null) throw new StoreRefusal("index_run_abandoned");
          if ([...rowFingerprints].some((key) => key !== state.keyFingerprint))
            throw new StoreRefusal("index_key_mismatch");
          if (await superseded(client, run.seq)) throw new StoreRefusal("index_run_superseded");
          if (!rows.length) return { written: 0, erased: 0, blocked: NO_BLOCKED_ROWS };
          // The run's own stored capture time: a batch cannot claim a fresher one.
          await assertErasureProofs(client, suppressionFingerprints, state.exportCapturedAt);
          await assertMarkerKey(client, state.keyFingerprint);
          const sorted = await sortRows(client, rows, state.exportCapturedAt, " FOR SHARE");
          const values = sorted
            .filter(({ why }) => why === null)
            .map(({ row }) => [
              row.emailHmac,
              parseRailsUserId(row.railsUserId),
              row.hasLiveRailsSubscription ? 1 : 0,
              run.refreshedAt,
              run.runId,
              run.seq,
            ]);
          const counts = {
            written: values.length,
            erased: rows.length - values.length,
            blocked: countBlocked(sorted),
          };
          if (!values.length) return counts;
          const newer = "VALUES(sourceRunSeq) >= sourceRunSeq";
          await client.query(
            `INSERT INTO egghead_LegacyIdentityIndex (emailHmac, railsUserId, hasLiveRailsSubscription, refreshedAt, sourceRunId, sourceRunSeq) VALUES ? ON DUPLICATE KEY UPDATE hasLiveRailsSubscription = IF(${newer}, VALUES(hasLiveRailsSubscription), hasLiveRailsSubscription), refreshedAt = IF(${newer}, VALUES(refreshedAt), refreshedAt), sourceRunId = IF(${newer}, VALUES(sourceRunId), sourceRunId), sourceRunSeq = GREATEST(sourceRunSeq, VALUES(sourceRunSeq))`,
            [values],
          );
          return counts;
        });
      }),
    /** Every marker of one key generation, for a rotation to re-digest. Under the lock. */
    markersOf: (keyFingerprint: string): Promise<readonly string[]> =>
      sanitized("index_marker_rotate_failed", () =>
        underLock(client, async () => {
          const [rows] = await client.query(
            "SELECT railsIdHmac FROM egghead_LegacyIdentityErasure WHERE keyFingerprint = ? ORDER BY railsIdHmac FOR SHARE",
            [fingerprint.parse(keyFingerprint)],
          );
          return markerRows.parse(rows).map((row) => row.railsIdHmac);
        }),
      ),
    /**
     * Key rotation, one transaction under the lock: every stored marker must be
     * of the previous generation and be exactly the re-digested set (else
     * index_marker_rotation_incomplete, nothing written). Then the new
     * generation is inserted and the previous one deleted: the fence never lapses.
     */
    rotateMarkers: (input: {
      readonly previousFingerprint: string;
      readonly nextFingerprint: string;
      readonly pairs: readonly (readonly [previous: string, next: string])[];
    }): Promise<number> =>
      sanitized("index_marker_rotate_failed", () =>
        underLock(client, async () => {
          const previous = fingerprint.parse(input.previousFingerprint);
          const next = fingerprint.parse(input.nextFingerprint);
          if (previous === next) throw new Error("same key");
          for (const [old, fresh] of input.pairs)
            if (!EMAIL_HMAC.test(old) || !EMAIL_HMAC.test(fresh)) throw new Error("invalid digest");
          const [stored] = await client.query(
            "SELECT railsIdHmac, keyFingerprint FROM egghead_LegacyIdentityErasure FOR UPDATE",
          );
          const all = z
            .array(z.object({ railsIdHmac: z.string(), keyFingerprint: z.string() }))
            .parse(stored);
          if (all.some((row) => row.keyFingerprint !== previous))
            throw new StoreRefusal("index_marker_key_mismatch");
          const wanted = new Set(input.pairs.map(([old]) => old));
          if (
            wanted.size !== input.pairs.length ||
            wanted.size !== all.length ||
            all.some((row) => !wanted.has(row.railsIdHmac))
          )
            throw new StoreRefusal("index_marker_rotation_incomplete");
          if (!input.pairs.length) return 0;
          await client.query(
            "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES ?",
            [input.pairs.map(([, fresh]) => [fresh, next])],
          );
          const [removed] = await client.query(
            "DELETE FROM egghead_LegacyIdentityErasure WHERE keyFingerprint = ?",
            [previous],
          );
          if (affected.parse(removed).affectedRows !== input.pairs.length)
            throw new Error("rotation count drift");
          return input.pairs.length;
        }),
      ),
    /** After a restore only: rows of people who were deleted before it. All of them in
     * one transaction, and none if they aren't exactly `expected`, or if a mark is of
     * another key: its person can't be found, and would stay without a word. */
    deleteRowsOf: (
      railsUserIds: readonly RailsUserId[],
      expected: number,
      keyFingerprint: string,
    ): Promise<number> =>
      sanitized("index_deleted_rows_failed", () =>
        underLock(client, async () => {
          await assertMarkerKey(client, fingerprint.parse(keyFingerprint));
          const [removed] = await client.query(
            "DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId IN (?)",
            [railsUserIds],
          );
          if (affected.parse(removed).affectedRows !== expected)
            throw new StoreRefusal("index_deleted_rows_changed");
          return expected;
        }),
      ),
    countRun: (run: StartedRun): Promise<number> =>
      sanitized("index_count_failed", async () => {
        const [rows] = await client.query(
          "SELECT COUNT(*) AS n FROM egghead_LegacyIdentityIndex WHERE sourceRunSeq = ? AND sourceRunId = ?",
          [assertSeq(run.seq), assertSourceRunId(run.runId)],
        );
        return Number(countRows.parse(rows)[0]?.n ?? 0);
      }),
    /**
     * Under the lock, after the caller's count readback: completes the run only
     * if it is open, not abandoned, and no completed run has a higher seq, so
     * the eligibility floor never moves backwards. planKeyFingerprint is the
     * fingerprint of the key that hashed the plan being completed; it must be
     * the run's.
     */
    completeRun: (run: StartedRun, planKeyFingerprint: string, completedAt: number) =>
      sanitized("index_run_complete_failed", () =>
        underLock(client, async () => {
          const runId = run.runId;
          const state = await lockedRunState(client, runId);
          if (state.seq !== run.seq) throw new Error("run sequence mismatch");
          if (state.abandonedAt !== null) throw new StoreRefusal("index_run_abandoned");
          if (state.keyFingerprint !== planKeyFingerprint)
            throw new StoreRefusal("index_key_mismatch");
          if (state.completedAt !== null) throw new Error("already complete");
          if (await superseded(client, state.seq)) throw new StoreRefusal("index_run_superseded");
          const [result] = await client.query(
            "UPDATE egghead_LegacyIdentityIndexRun SET completedAt = ? WHERE runId = ? AND completedAt IS NULL AND abandonedAt IS NULL",
            [completedAt, assertSourceRunId(runId)],
          );
          if (affected.parse(result).affectedRows !== 1) throw new Error("not recorded");
        }),
      ),
  };
}
