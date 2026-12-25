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
/** With `locked`, reads only those rows and holds them until the transaction ends. */
async function readAccountLifts(db: Pick<Connection, "execute">, locked: readonly string[] = []) {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT hmac, ${unixMs("liftedAt")}, ${unixMs("railsReturnedAt")}, railsReturnedUserId, ${unixMs("reErasedAt")}
     FROM egghead_ErasureSuppression
     WHERE liftedAt IS NOT NULL AND railsReturnedAt IS NOT NULL AND railsReturnedUserId IS NOT NULL${
       locked.length > 0 ? ` AND hmac IN (${locked.map(() => "?").join(", ")}) FOR SHARE` : ""
     }`,
    [...locked],
  );
  return new Map(accountLiftRows.parse(rows).map((row): [string, AccountLift] => [row.hmac, row]));
}

/** Reuse the import's guarded target connection, not a second runtime pool.
 * `check` and `contains` hold every listed address, lifted or not. `forAccount` also
 * lets an address through when a lift names the Rails account the row belongs to.
 * An import that writes calls `confirmLifts` first, inside its write transaction. */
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
  /** Every address a lift opened, with the account it was opened for. */
  const opened = new Map<string, string>();
  const forAccount = (railsUserId: string) => {
    let usedLift = false;
    const containsForAccount = async (hmac: string) => {
      if (!(await contains(hmac))) return false;
      if (!importKey()) return true;
      lifts ??= readAccountLifts(db);
      const lift = (await lifts).get(hmac);
      if (!lift || !liftedForAccount(lift, railsUserId, now())) return true;
      usedLift = true;
      opened.set(hmac, railsUserId);
      return false;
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
    return {
      check: checkForAccount,
      contains: containsForAccount,
      /** Whether a lift has let one of this account's addresses through so far. */
      usedLift: () => usedLift,
    };
  };
  /** A member erased again since the lifts were read must not be written back. Their
   * erasure ends the lift before it deletes anything. The shared lock makes it wait for
   * this transaction, so it then finds whatever was written. */
  const confirmLifts = async () => {
    if (opened.size === 0) return;
    const current = await readAccountLifts(db, [...opened.keys()]);
    for (const [hmac, railsUserId] of opened) {
      const lift = current.get(hmac);
      if (!lift || !liftedForAccount(lift, railsUserId, now()))
        throw new Error("A lift ended during this import. This batch stopped; run it again.");
    }
  };
  return { check, contains, forAccount, confirmLifts };
}
