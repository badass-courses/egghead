import { z } from "zod";

/** Decimal Rails users.id (BIGINT UNSIGNED). Kept as a string so it is never rounded. */
const railsUserIdSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,19}$/)
  .refine((text) => BigInt(text) <= 18446744073709551615n)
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
  | "index_run_complete_failed";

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
  } catch {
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
    startRun: (run: LegacyIdentityRun) =>
      sanitized("index_run_start_failed", async () => {
        assertSourceRunId(run.runId);
        if (!SHA256.test(run.inputSha256)) throw new Error("invalid digest");
        await client.query(
          "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, completedAt) VALUES (?, ?, ?, ?, NULL)",
          [run.runId, run.inputSha256, run.rowCount, run.startedAt],
        );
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
        // VALUES() rather than a row alias: Vitess parses the older form.
        await client.query(
          "INSERT INTO egghead_LegacyIdentityIndex (emailHmac, railsUserId, hasLiveRailsSubscription, refreshedAt, sourceRunId) VALUES ? ON DUPLICATE KEY UPDATE hasLiveRailsSubscription = VALUES(hasLiveRailsSubscription), refreshedAt = VALUES(refreshedAt), sourceRunId = VALUES(sourceRunId)",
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
          "UPDATE egghead_LegacyIdentityIndexRun SET completedAt = ? WHERE runId = ? AND completedAt IS NULL",
          [completedAt, assertSourceRunId(runId)],
        );
        if (affected.parse(result).affectedRows !== 1) throw new Error("not recorded");
      }),
  };
}
