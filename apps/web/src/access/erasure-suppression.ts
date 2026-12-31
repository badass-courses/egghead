import {
  createSuppressionCheck,
  type SuppressionCheck,
  type SuppressionPurpose,
} from "@egghead/core/erasure-suppression";
import { and, eq, isNotNull, isNull, lt, ne, not, or } from "drizzle-orm";
import type { Connection, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { DO_NOT_CONTACT_SOURCE, erasureSuppression } from "../db/erasure-suppression";
import { requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";
import type { getEggheadDatabase } from "../db/adapter";
import { storedLiftOpensFor } from "./account-lift";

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

/** Lifted, not erased again, and never someone who asked not to be contacted. */
export const openAgain = and(
  ne(erasureSuppression.source, DO_NOT_CONTACT_SOURCE),
  isNotNull(erasureSuppression.liftedAt),
  or(
    isNull(erasureSuppression.reErasedAt),
    lt(erasureSuppression.reErasedAt, erasureSuppression.liftedAt),
  ),
);

/** For mail that someone with an account here just asked for (their sign-in link, or a note
 * instead of it), and for a team owner's invitation. Every other mail keeps
 * `runtimeSuppressionCheck("send")`, which a lift doesn't open. The caller must have found
 * the account. */
export function accountMailSuppressionCheck(): SuppressionCheck {
  const check = createSuppressionCheck({
    purpose: "send",
    key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    contains: async (hmac) => {
      const { getEggheadDatabase } = await import("../db/adapter");
      const rows = await getEggheadDatabase()
        .select({ hmac: erasureSuppression.hmac })
        .from(erasureSuppression)
        .where(and(eq(erasureSuppression.hmac, hmac), openAgain && not(openAgain)))
        .limit(1);
      return rows.length > 0;
    },
  });
  return async (email) => {
    requireBetaAuthSuppressionKey();
    return check(email);
  };
}

/** For the one email that lets somebody back in whose address is blocked
 * (signup/old-account.ts), and for the note they get instead. It refuses only somebody who
 * asked never to be contacted. The caller has found a block that its owner may lift. */
export function returnMailSuppressionCheck(): SuppressionCheck {
  const check = createSuppressionCheck({
    purpose: "send",
    key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    contains: async (hmac) => {
      const { getEggheadDatabase } = await import("../db/adapter");
      const rows = await getEggheadDatabase()
        .select({ hmac: erasureSuppression.hmac })
        .from(erasureSuppression)
        .where(
          and(
            eq(erasureSuppression.hmac, hmac),
            eq(erasureSuppression.source, DO_NOT_CONTACT_SOURCE),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
  });
  return async (email) => {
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
const liftRow = z.object({
  hmac: z.string(),
  liftedAt: liftTime,
  railsReturnedAt: liftTime.nullable(),
  railsReturnedUserId: z.string().nullable(),
  reErasedAt: liftTime.nullable(),
});
type LiftRow = z.infer<typeof liftRow>;
/** A lift from a sign-in names no Rails account, so it opens nothing for an import. */
const liftedWithoutAccount = (lift: LiftRow, now: number) =>
  lift.railsReturnedUserId === null &&
  Date.parse(lift.liftedAt) <= now &&
  (lift.reErasedAt === null || lift.reErasedAt < lift.liftedAt);
const unixMs = (column: string) => `ROUND(UNIX_TIMESTAMP(${column}) * 1000) AS ${column}`;
/** With `locked`, reads only those rows and holds them until the transaction ends. */
async function readLifts(db: Pick<Connection, "execute">, locked: readonly string[] = []) {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT hmac, ${unixMs("liftedAt")}, ${unixMs("railsReturnedAt")}, railsReturnedUserId, ${unixMs("reErasedAt")}
     FROM egghead_ErasureSuppression
     WHERE liftedAt IS NOT NULL${
       locked.length > 0 ? ` AND hmac IN (${locked.map(() => "?").join(", ")}) FOR SHARE` : ""
     }`,
    [...locked],
  );
  return new Map(
    z
      .array(liftRow)
      .parse(rows)
      .map((row): [string, LiftRow] => [row.hmac, row]),
  );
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
  let lifts: ReturnType<typeof readLifts> | undefined;
  /** Every address a lift opened, with the account it was opened for. */
  const opened = new Map<string, string>();
  const forAccount = (railsUserId: string) => {
    let lifted = false;
    const containsForAccount = async (hmac: string) => {
      if (!(await contains(hmac))) return false;
      if (!importKey()) return true;
      lifts ??= readLifts(db);
      const lift = (await lifts).get(hmac);
      if (lift && liftedWithoutAccount(lift, now())) lifted = true;
      if (!lift || !storedLiftOpensFor(lift, railsUserId, now())) return true;
      lifted = true;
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
      /** Whether one of the addresses checked so far is lifted, for this account or by a
       * sign-in. A lift for another account doesn't count. */
      lifted: () => lifted,
    };
  };
  /** A member erased again since the lifts were read must not be written back. Their
   * erasure ends the lift before it deletes anything. The shared lock makes it wait for
   * this transaction, so it then finds whatever was written. */
  const confirmLifts = async () => {
    if (opened.size === 0) return;
    const current = await readLifts(db, [...opened.keys()]);
    for (const [hmac, railsUserId] of opened) {
      const lift = current.get(hmac);
      if (!lift || !storedLiftOpensFor(lift, railsUserId, now()))
        throw new Error("A lift ended during this import. This batch stopped; run it again.");
    }
  };
  return { check, contains, forAccount, confirmLifts };
}
