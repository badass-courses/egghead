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

export type LegacyIdentityHit = {
  readonly railsUserId: RailsUserId;
  readonly hasLiveRailsSubscription: boolean;
};

export type LegacyIdentityRow = LegacyIdentityHit & { readonly emailHmac: string };

const hitRows = z.array(
  z.object({
    railsUserId: z.string(),
    hasLiveRailsSubscription: z.union([z.literal(0), z.literal(1)]),
  }),
);
const newestRows = z.array(
  z.object({
    newest: z
      .string()
      .regex(/^[0-9]+$/)
      .nullable(),
  }),
);
const countRows = z.array(z.object({ n: z.union([z.number(), z.string()]) }));
const affected = z.object({ affectedRows: z.number() });

/** Read side for start-time routing. SELECT only. */
export function legacyIdentityIndexReader(client: SqlQueryClient) {
  return {
    async lookup(emailHmac: string): Promise<readonly LegacyIdentityHit[]> {
      if (!EMAIL_HMAC.test(emailHmac)) throw new Error("Invalid legacy identity digest");
      // Text protocol: MySQL 8.4 refuses numeric binary LIMIT parameters.
      const [rows] = await client.query(
        "SELECT CAST(railsUserId AS CHAR) AS railsUserId, hasLiveRailsSubscription FROM egghead_LegacyIdentityIndex WHERE emailHmac = ? ORDER BY railsUserId LIMIT 16",
        [emailHmac],
      );
      return hitRows.parse(rows).map((row) => ({
        railsUserId: parseRailsUserId(row.railsUserId),
        hasLiveRailsSubscription: row.hasLiveRailsSubscription === 1,
      }));
    },
    /** Completion time (ms) of the newest fully loaded run, or null. Rows from
     * a started-but-incomplete run never count as freshness.
     */
    async newestCompletedRunAt(): Promise<number | null> {
      const [rows] = await client.query(
        "SELECT CAST(MAX(completedAt) AS CHAR) AS newest FROM egghead_LegacyIdentityIndexRun WHERE completedAt IS NOT NULL",
      );
      const newest = newestRows.parse(rows)[0]?.newest ?? null;
      return newest === null ? null : Number(newest);
    },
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
    async startRun(run: LegacyIdentityRun) {
      assertSourceRunId(run.runId);
      if (!SHA256.test(run.inputSha256)) throw new Error("Invalid input digest");
      await client.query(
        "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, completedAt) VALUES (?, ?, ?, ?, NULL)",
        [run.runId, run.inputSha256, run.rowCount, run.startedAt],
      );
    },
    async upsert(
      rows: readonly LegacyIdentityRow[],
      run: { readonly runId: string; readonly refreshedAt: number },
    ) {
      assertSourceRunId(run.runId);
      if (!Number.isSafeInteger(run.refreshedAt) || run.refreshedAt <= 0)
        throw new Error("Invalid refresh time");
      if (!rows.length) return;
      const values = rows.map((row) => {
        if (!EMAIL_HMAC.test(row.emailHmac)) throw new Error("Invalid legacy identity digest");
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
    },
    async countRun(runId: string): Promise<number> {
      const [rows] = await client.query(
        "SELECT COUNT(*) AS n FROM egghead_LegacyIdentityIndex WHERE sourceRunId = ?",
        [assertSourceRunId(runId)],
      );
      return Number(countRows.parse(rows)[0]?.n ?? 0);
    },
    /** Marks a run complete exactly once, after the caller's count readback. */
    async completeRun(runId: string, completedAt: number) {
      const [result] = await client.query(
        "UPDATE egghead_LegacyIdentityIndexRun SET completedAt = ? WHERE runId = ? AND completedAt IS NULL",
        [completedAt, assertSourceRunId(runId)],
      );
      if (affected.parse(result).affectedRows !== 1) throw new Error("Run completion not recorded");
    },
  };
}
