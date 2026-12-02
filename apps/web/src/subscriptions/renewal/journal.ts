import { z } from "zod";
import { FixedMessageError } from "../alerts";

export const terminalState = z.enum(["sent", "erased", "disabled", "rejected", "ambiguous"]);
export type TerminalState = z.infer<typeof terminalState>;
export type JournalState = "claimed" | TerminalState;
export type RenewalKey = { subscriptionId: string; periodEnd: number };
export type RenewalBacklog = { suffix: string; state: "claimed" | "ambiguous" };
export interface RenewalJournal {
  unresolved(): Promise<RenewalBacklog[]>;
  state(key: RenewalKey): Promise<JournalState | null>;
  claim(key: RenewalKey): Promise<boolean>;
  complete(key: RenewalKey, state: TerminalState): Promise<void>;
}
export interface RenewalSql {
  execute(sql: string, values: (string | number | null)[]): Promise<unknown>;
}
const changed = z.tuple([z.object({ affectedRows: z.number().int() }), z.unknown()]);
const rows = z.tuple([
  z.array(z.object({ state: z.enum(["claimed", ...terminalState.options]) })),
  z.unknown(),
]);
const duplicate = z.object({ code: z.literal("ER_DUP_ENTRY") });

/** Durable state machine (no leases, reclaim or automatic resend):
 * absent -- committed INSERT --> claimed -- one mail attempt --> terminal.
 * Crash at/after claim: claimed means ambiguous until operator reconciliation.
 * Any existing row excludes this subscription/period forever from auto-send.
 */
export function createRenewalJournal(db: RenewalSql): RenewalJournal {
  return {
    async unresolved() {
      return z
        .tuple([
          z.array(z.object({ suffix: z.string(), state: z.enum(["claimed", "ambiguous"]) })),
          z.unknown(),
        ])
        .parse(
          await db.execute(
            "SELECT RIGHT(subscriptionId, 8) AS suffix, state FROM RenewalNoticeClaim WHERE state IN ('claimed', 'ambiguous')",
            [],
          ),
        )[0];
    },
    async state(key) {
      return (
        rows.parse(
          await db.execute(
            "SELECT state FROM RenewalNoticeClaim WHERE subscriptionId = ? AND periodEnd = ?",
            [key.subscriptionId, key.periodEnd],
          ),
        )[0][0]?.state ?? null
      );
    },
    async claim(key) {
      try {
        const result = changed.parse(
          await db.execute(
            "INSERT INTO RenewalNoticeClaim (subscriptionId, periodEnd, state) VALUES (?, ?, 'claimed')",
            [key.subscriptionId, key.periodEnd],
          ),
        );
        return result[0].affectedRows === 1;
      } catch (error) {
        if (duplicate.safeParse(error).success) return false;
        throw new FixedMessageError("Renewal journal claim unavailable");
      }
    },
    async complete(key, state) {
      const result = changed.parse(
        await db.execute(
          "UPDATE RenewalNoticeClaim SET state = ?, updatedAt = UTC_TIMESTAMP(3) WHERE subscriptionId = ? AND periodEnd = ? AND state = 'claimed'",
          [state, key.subscriptionId, key.periodEnd],
        ),
      );
      if (result[0].affectedRows !== 1) throw new Error("Renewal journal outcome not recorded");
    },
  };
}
