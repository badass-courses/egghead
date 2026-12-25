import {
  createSuppressionCheck,
  type SuppressionCheck,
  type SuppressionPurpose,
} from "@egghead/core/erasure-suppression";
import { and, eq, isNull } from "drizzle-orm";
import type { Connection, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { erasureSuppression } from "../db/erasure-suppression";
import { requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";
import type { getEggheadDatabase } from "../db/adapter";
import { liftedForAccount, type AccountLift } from "./account-lift";

export function runtimeSuppressionCheck(
  purpose: SuppressionPurpose,
  reader?: Pick<ReturnType<typeof getEggheadDatabase>, "select">,
) {
  let snapshot: Promise<ReadonlySet<string>> | undefined;
  const check = createSuppressionCheck({
    purpose,
    key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    contains: async (hmac) => {
      const { getEggheadDatabase } = await import("../db/adapter");
      const db = reader ?? getEggheadDatabase();
      if (purpose === "import") {
        snapshot ??= db
          .select({ hmac: erasureSuppression.hmac })
          .from(erasureSuppression)
          .then((rows) => new Set(rows.map((row) => row.hmac)));
        return (await snapshot).has(hmac);
      }
      const rows = await db
        .select({ hmac: erasureSuppression.hmac })
        .from(erasureSuppression)
        .where(
          purpose === "access"
            ? and(eq(erasureSuppression.hmac, hmac), isNull(erasureSuppression.liftedAt))
            : eq(erasureSuppression.hmac, hmac),
        )
        .limit(1);
      return rows.length > 0;
    },
  });
  return async (email: string) => {
    requireBetaAuthSuppressionKey();
    return check(email);
  };
}

const importKey = () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
/** Milliseconds, not dates: the feed import's connection sets no time zone. */
const liftTime = z.coerce
  .number()
  .int()
  .positive()
  .transform((ms) => new Date(ms).toISOString());
const accountLiftRows = z.array(
  z.object({
    hmac: z.string(),
    liftedAt: liftTime,
    railsReturnedAt: liftTime,
    railsReturnedUserId: z.string(),
    reErasedAt: liftTime.nullable(),
  }),
);
const unixMs = (column: string) => `ROUND(UNIX_TIMESTAMP(${column}) * 1000) AS ${column}`;
async function readAccountLifts(db: Pick<Connection, "execute">) {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT hmac, ${unixMs("liftedAt")}, ${unixMs("railsReturnedAt")}, railsReturnedUserId, ${unixMs("reErasedAt")}
     FROM egghead_ErasureSuppression
     WHERE liftedAt IS NOT NULL AND railsReturnedAt IS NOT NULL AND railsReturnedUserId IS NOT NULL`,
  );
  return new Map(accountLiftRows.parse(rows).map((row): [string, AccountLift] => [row.hmac, row]));
}

/** Reuse the import's guarded target connection, not a second runtime pool.
 * `check` and `contains` hold every listed address, lifted or not. `forAccount` also
 * lets an address through when a lift names the Rails account the row belongs to. */
export function mysqlSuppressionLookup(
  db: Pick<Connection, "execute">,
  now: () => number = Date.now,
) {
  let snapshot: Promise<ReadonlySet<string>> | undefined;
  const contains = async (hmac: string) => {
    // Source HMAC evidence is also fail-closed without the configured Rails key.
    if (!importKey()) return true;
    snapshot ??= db
      .execute<Array<RowDataPacket & { hmac: string }>>(
        "SELECT hmac FROM egghead_ErasureSuppression",
      )
      .then(([rows]) => new Set(rows.map((row) => row.hmac)));
    return (await snapshot).has(hmac);
  };
  const check = createSuppressionCheck({ purpose: "import", key: importKey, contains });
  let lifts: ReturnType<typeof readAccountLifts> | undefined;
  const forAccount = (railsUserId: string) => {
    const containsForAccount = async (hmac: string) => {
      if (!(await contains(hmac))) return false;
      if (!importKey()) return true;
      lifts ??= readAccountLifts(db);
      const lift = (await lifts).get(hmac);
      return !lift || !liftedForAccount(lift, railsUserId, now());
    };
    let own: SuppressionCheck | undefined;
    const checkForAccount: SuppressionCheck = async (email) => {
      // Almost nobody is listed, so the second look is only made for those who are.
      if (!(await check(email))) return false;
      own ??= createSuppressionCheck({
        purpose: "import",
        key: importKey,
        contains: containsForAccount,
      });
      return own(email);
    };
    return { check: checkForAccount, contains: containsForAccount };
  };
  return { check, contains, forAccount };
}

export function mysqlSuppressionCheck(db: Pick<Connection, "execute">) {
  return mysqlSuppressionLookup(db).check;
}
