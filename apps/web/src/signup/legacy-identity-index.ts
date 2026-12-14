import { z } from "zod";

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

export function assertSourceRunId(runId: string) {
  if (!RUN_ID.test(runId)) throw new Error("Invalid legacy identity run id");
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

export type LegacyIdentityStoreCode =
  | "index_lookup_failed"
  | "index_run_read_failed"
  | "index_run_start_failed"
  | "index_upsert_failed"
  | "index_count_failed"
  | "index_run_complete_failed"
  | "index_run_abandon_failed"
  /** Another run is open and younger than OPEN_RUN_BOUND_MS: single writer. */
  | "index_run_open";

/** An open run younger than this blocks a new one. Older, it is presumed dead;
 * an operator can also abandon it explicitly at any age.
 */
export const OPEN_RUN_BOUND_MS = 6 * 60 * 60 * 1000;

/** Any failure inside a store method, as a fixed code: no message text, no
 * cause. Driver errors quote SQL parameters (digests, ids, addresses); they are
 * dropped here and never attached, logged or returned.
 */
export class LegacyIdentityStoreFailed extends Error {
  constructor(readonly code: LegacyIdentityStoreCode) {
    super(`legacy_identity_store_failed: ${code}`);
    this.name = "LegacyIdentityStoreFailed";
  }
}

async function sanitized<T>(code: LegacyIdentityStoreCode, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    // A store refusal is already value-free and keeps its own code.
    if (error instanceof LegacyIdentityStoreFailed) throw error;
    throw new LegacyIdentityStoreFailed(code);
  }
}

export type LegacyIdentityHit = {
  readonly railsUserId: RailsUserId;
  readonly hasLiveRailsSubscription: boolean;
};

export type LegacyIdentityRow = LegacyIdentityHit & { readonly emailHmac: string };

/** The newest fully loaded run. Rows count only if that run (or a later one)
 * stamped them: `refreshedAt >= startedAt`.
 */
export type CompletedRun = { readonly startedAt: number; readonly completedAt: number };

const hitRows = z.array(
  z.object({
    railsUserId: z.string(),
    hasLiveRailsSubscription: z.union([z.literal(0), z.literal(1)]),
  }),
);
const millis = z
  .string()
  .regex(/^[0-9]{1,15}$/)
  .transform(Number);
const completedRows = z.array(z.object({ startedAt: millis, completedAt: millis }));
const countRows = z.array(z.object({ n: z.union([z.number(), z.string()]) }));
const affected = z.object({ affectedRows: z.number() });

/** Read side for start-time routing. SELECT only. */
export function legacyIdentityIndexReader(client: SqlQueryClient) {
  return {
    /**
     * Only rows the newest completed run (or a later, possibly unfinished one)
     * stamped. A row no full run has touched since, such as an address a Rails
     * user changed away from, is kept in the table but is no hit.
     */
    lookup: (emailHmac: string, eligibleFrom: number): Promise<readonly LegacyIdentityHit[]> =>
      sanitized("index_lookup_failed", async () => {
        if (!EMAIL_HMAC.test(emailHmac)) throw new Error("invalid digest");
        if (!Number.isSafeInteger(eligibleFrom)) throw new Error("invalid floor");
        // Text protocol: MySQL 8.4 refuses numeric binary LIMIT parameters.
        const [rows] = await client.query(
          "SELECT CAST(railsUserId AS CHAR) AS railsUserId, hasLiveRailsSubscription FROM egghead_LegacyIdentityIndex WHERE emailHmac = ? AND refreshedAt >= ? ORDER BY railsUserId LIMIT 16",
          [emailHmac, eligibleFrom],
        );
        return hitRows.parse(rows).map((row) => ({
          railsUserId: parseRailsUserId(row.railsUserId),
          hasLiveRailsSubscription: row.hasLiveRailsSubscription === 1,
        }));
      }),
    /** Newest completed run, or null. Incomplete runs never count. */
    newestCompletedRun: (): Promise<CompletedRun | null> =>
      sanitized("index_run_read_failed", async () => {
        const [rows] = await client.query(
          "SELECT CAST(startedAt AS CHAR) AS startedAt, CAST(completedAt AS CHAR) AS completedAt FROM egghead_LegacyIdentityIndexRun WHERE completedAt IS NOT NULL ORDER BY completedAt DESC LIMIT 1",
        );
        return completedRows.parse(rows)[0] ?? null;
      }),
  };
}

export type LegacyIdentityIndexReader = ReturnType<typeof legacyIdentityIndexReader>;

export type LegacyIdentityRun = {
  readonly runId: string;
  readonly inputSha256: string;
  readonly rowCount: number;
  readonly startedAt: number;
};

/** Loader write side. Upsert only, never delete. Idempotent: rerunning the same
 * input leaves the same (emailHmac, railsUserId, flag) set.
 */
export function legacyIdentityIndexWriter(client: SqlQueryClient) {
  return {
    /**
     * Single writer. The open-run check and the insert share one transaction;
     * FOR UPDATE takes next-key locks on the open range, so two loaders starting
     * together cannot both pass: InnoDB rolls one back as a deadlock and it
     * refuses. Needs a dedicated connection (the loader's), never a pool.
     */
    startRun: (run: LegacyIdentityRun) =>
      sanitized("index_run_start_failed", async () => {
        assertSourceRunId(run.runId);
        if (!SHA256.test(run.inputSha256)) throw new Error("invalid digest");
        await client.query("START TRANSACTION");
        try {
          const [open] = await client.query(
            "SELECT COUNT(*) AS n FROM egghead_LegacyIdentityIndexRun WHERE completedAt IS NULL AND abandonedAt IS NULL AND startedAt > ? FOR UPDATE",
            [run.startedAt - OPEN_RUN_BOUND_MS],
          );
          if (Number(countRows.parse(open)[0]?.n ?? 0) > 0)
            throw new LegacyIdentityStoreFailed("index_run_open");
          await client.query(
            "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, completedAt, abandonedAt) VALUES (?, ?, ?, ?, NULL, NULL)",
            [run.runId, run.inputSha256, run.rowCount, run.startedAt],
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      }),
    /** Explicit operator action: marks an open run dead so a new one can start.
     * An abandoned run can never complete, even if its process resumes.
     */
    abandonRun: (runId: string, abandonedAt: number) =>
      sanitized("index_run_abandon_failed", async () => {
        const [result] = await client.query(
          "UPDATE egghead_LegacyIdentityIndexRun SET abandonedAt = ? WHERE runId = ? AND completedAt IS NULL AND abandonedAt IS NULL",
          [abandonedAt, assertSourceRunId(runId)],
        );
        if (affected.parse(result).affectedRows !== 1) throw new Error("not open");
      }),
    /** refreshedAt is the run's startedAt, so every row a run touches is
     * eligible once that run, or any earlier one, is the newest completed run.
     */
    upsert: (
      rows: readonly LegacyIdentityRow[],
      run: { readonly runId: string; readonly refreshedAt: number },
    ) =>
      sanitized("index_upsert_failed", async () => {
        assertSourceRunId(run.runId);
        if (!Number.isSafeInteger(run.refreshedAt) || run.refreshedAt <= 0)
          throw new Error("invalid refresh time");
        if (!rows.length) return;
        const values = rows.map((row) => {
          if (!EMAIL_HMAC.test(row.emailHmac)) throw new Error("invalid digest");
          return [
            row.emailHmac,
            parseRailsUserId(row.railsUserId),
            row.hasLiveRailsSubscription ? 1 : 0,
            run.refreshedAt,
            run.runId,
          ];
        });
        // Monotonic: a row stamped by a newer run is never replaced, so a
        // resumed older load cannot pull a current row below the eligibility
        // floor or revert its live flag. MySQL applies these assignments left to
        // right and later ones see earlier results, so refreshedAt is assigned
        // last and the two guarded columns compare against the stored value.
        // VALUES() rather than a row alias: Vitess parses the older form.
        await client.query(
          "INSERT INTO egghead_LegacyIdentityIndex (emailHmac, railsUserId, hasLiveRailsSubscription, refreshedAt, sourceRunId) VALUES ? ON DUPLICATE KEY UPDATE hasLiveRailsSubscription = IF(VALUES(refreshedAt) >= refreshedAt, VALUES(hasLiveRailsSubscription), hasLiveRailsSubscription), sourceRunId = IF(VALUES(refreshedAt) >= refreshedAt, VALUES(sourceRunId), sourceRunId), refreshedAt = GREATEST(refreshedAt, VALUES(refreshedAt))",
          [values],
        );
      }),
    countRun: (runId: string): Promise<number> =>
      sanitized("index_count_failed", async () => {
        const [rows] = await client.query(
          "SELECT COUNT(*) AS n FROM egghead_LegacyIdentityIndex WHERE sourceRunId = ?",
          [assertSourceRunId(runId)],
        );
        return Number(countRows.parse(rows)[0]?.n ?? 0);
      }),
    /** Marks a run complete exactly once, after the caller's count readback. */
    completeRun: (runId: string, completedAt: number) =>
      sanitized("index_run_complete_failed", async () => {
        const [result] = await client.query(
          "UPDATE egghead_LegacyIdentityIndexRun SET completedAt = ? WHERE runId = ? AND completedAt IS NULL AND abandonedAt IS NULL",
          [completedAt, assertSourceRunId(runId)],
        );
        if (affected.parse(result).affectedRows !== 1) throw new Error("not recorded");
      }),
  };
}
