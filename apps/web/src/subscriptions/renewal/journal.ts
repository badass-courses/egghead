import { z } from "zod";
import { FixedMessageError } from "../alerts";
import { chicagoDay, chicagoDayOffset } from "./policy";

export const terminalState = z.enum([
  "sent",
  "erased",
  "disabled",
  "rejected",
  "provider-error",
  "ambiguous",
]);
export type TerminalState = z.infer<typeof terminalState>;
export type JournalState = "claimed" | TerminalState;
export type RenewalKey = { subscriptionId: string; periodEnd: number };
export type RenewalBacklog = { suffix: string; state: "claimed" | "ambiguous" };
export interface RenewalJournal {
  unresolved(): Promise<RenewalBacklog[]>;
  state(key: RenewalKey): Promise<JournalState | null>;
  nearby(key: RenewalKey): Promise<"claimed" | "sent" | "ambiguous" | null>;
  claim(key: RenewalKey): Promise<boolean>;
  complete(key: RenewalKey, state: TerminalState): Promise<void>;
}
export interface RenewalSql {
  execute(sql: string, values: (string | number | null)[]): Promise<unknown>;
}
export interface RenewalTransactionSql extends RenewalSql {
  beginTransaction(): Promise<unknown>;
  commit(): Promise<unknown>;
  rollback(): Promise<unknown>;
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
export function createRenewalJournal(db: RenewalTransactionSql): RenewalJournal {
  async function nearby(key: RenewalKey) {
    const day = chicagoDay(new Date(key.periodEnd * 1000));
    const first = chicagoDayOffset(day, -2);
    const last = chicagoDayOffset(day, 2);
    // Broad indexed UTC envelope; Chicago calendar comparison is authoritative.
    const lower = Date.parse(`${first}T00:00:00Z`) / 1000;
    const upper = Date.parse(`${chicagoDayOffset(last, 1)}T00:00:00Z`) / 1000 + 7 * 3600;
    const neighbors = z
      .tuple([
        z.array(
          z.object({
            periodEnd: z.coerce.number().int(),
            state: z.enum(["claimed", "sent", "ambiguous"]),
          }),
        ),
        z.unknown(),
      ])
      .parse(
        await db.execute(
          "SELECT periodEnd, state FROM RenewalNoticeClaim WHERE subscriptionId = ? AND periodEnd BETWEEN ? AND ? AND state IN ('claimed', 'sent', 'ambiguous') ORDER BY periodEnd",
          [key.subscriptionId, lower, upper],
        ),
      )[0];
    const states = new Set(
      neighbors
        .filter((row) => {
          const actual = chicagoDay(new Date(row.periodEnd * 1000));
          return actual >= first && actual <= last;
        })
        .map((row) => row.state),
    );
    if (states.has("claimed")) return "claimed" as const;
    if (states.has("ambiguous")) return "ambiguous" as const;
    return states.has("sent") ? ("sent" as const) : null;
  }
  return {
    nearby,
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
        // Serialize by subscription, including concurrent claims for DIFFERENT
        // period ends. A SELECT-before-INSERT without this durable row lock races.
        await db.beginTransaction();
        await db.execute(
          "INSERT INTO RenewalNoticeSubscription (subscriptionId) VALUES (?) ON DUPLICATE KEY UPDATE subscriptionId = subscriptionId",
          [key.subscriptionId],
        );
        if (await nearby(key)) {
          await db.commit();
          return false;
        }
        const result = changed.parse(
          await db.execute(
            "INSERT INTO RenewalNoticeClaim (subscriptionId, periodEnd, state) VALUES (?, ?, 'claimed')",
            [key.subscriptionId, key.periodEnd],
          ),
        );
        await db.commit();
        return result[0].affectedRows === 1;
      } catch (error) {
        // A lost COMMIT acknowledgement is still no-send; the next connection
        // observes the committed claim. Caller closes this connection on failure.
        await db.rollback().catch(() => undefined);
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
