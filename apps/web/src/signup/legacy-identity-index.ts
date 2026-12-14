import type { Connection, Pool } from "mysql2/promise";
import { z } from "zod";

/** Decimal Rails users.id (BIGINT UNSIGNED). Kept as a string so it is never rounded. */
const railsUserIdSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,19}$/)
  .refine((text) => BigInt(text) <= 18446744073709551615n)
  .brand<"RailsUserId">();
export type RailsUserId = z.infer<typeof railsUserIdSchema>;

const EMAIL_HMAC = /^[0-9a-f]{64}$/;
const RUN_ID = /^[A-Za-z0-9._:-]{1,64}$/;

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

export type LegacyIdentityHit = {
  readonly railsUserId: RailsUserId;
  readonly hasLiveRailsSubscription: boolean;
};

export type LegacyIdentityRow = LegacyIdentityHit & { readonly emailHmac: string };

type QueryClient = Pick<Connection, "query"> | Pick<Pool, "query">;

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

/** Read side for start-time routing. SELECT only. */
export function legacyIdentityIndexReader(client: QueryClient) {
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
    /** Newest refresh in ms, or null for an empty index. Served by its own key. */
    async newestRefreshedAt(): Promise<number | null> {
      const [rows] = await client.query(
        "SELECT CAST(MAX(refreshedAt) AS CHAR) AS newest FROM egghead_LegacyIdentityIndex",
      );
      const newest = newestRows.parse(rows)[0]?.newest ?? null;
      return newest === null ? null : Number(newest);
    },
  };
}

export type LegacyIdentityIndexReader = ReturnType<typeof legacyIdentityIndexReader>;

/** Loader write side. Upsert only, never delete. Idempotent: rerunning the same
 * input leaves the same (emailHmac, railsUserId, flag) set.
 */
export function legacyIdentityIndexWriter(client: QueryClient) {
  return {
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
  };
}
