import { z } from "zod";
import { FixedMessageError } from "../alerts";
import type { RenewalSql } from "../renewal/journal";

export const receiptTerminalState = z.enum(["sent", "erased", "disabled", "rejected", "ambiguous"]);
export type ReceiptTerminalState = z.infer<typeof receiptTerminalState>;
export type ReceiptJournalState = "claimed" | "released" | ReceiptTerminalState;

export interface ReceiptJournal {
  state(invoiceId: string): Promise<ReceiptJournalState | null>;
  claim(invoiceId: string): Promise<boolean>;
  release(invoiceId: string): Promise<void>;
  complete(invoiceId: string, state: ReceiptTerminalState): Promise<void>;
}
const changed = z.tuple([z.object({ affectedRows: z.number().int() }), z.unknown()]);
const rows = z.tuple([
  z.array(z.object({ state: z.enum(["claimed", "released", ...receiptTerminalState.options]) })),
  z.unknown(),
]);
const duplicate = z.object({ code: z.literal("ER_DUP_ENTRY") });

/** Durable state machine, one row per Stripe invoice (no leases, TTL or delete):
 * absent or released -- claim --> claimed -- one mail attempt --> terminal.
 * claimed -- the provider definitely refused the request (401, 403, 429) --> released.
 * A crash or an unproved response after the claim leaves claimed or ambiguous: never
 * mailed again. Per-invoice concurrency 1 keeps a released row to one taker.
 */
export function createReceiptJournal(db: RenewalSql): ReceiptJournal {
  const update = async (sql: string, values: string[]) =>
    changed.parse(await db.execute(sql, values))[0].affectedRows === 1;
  return {
    async state(invoiceId) {
      return (
        rows.parse(
          await db.execute("SELECT state FROM SubscriptionReceiptClaim WHERE invoiceId = ?", [
            invoiceId,
          ]),
        )[0][0]?.state ?? null
      );
    },
    async claim(invoiceId) {
      try {
        // Autocommit: the claim is durable before the provider is called.
        const result = changed.parse(
          await db.execute(
            "INSERT INTO SubscriptionReceiptClaim (invoiceId, state) VALUES (?, 'claimed')",
            [invoiceId],
          ),
        );
        return result[0].affectedRows === 1;
      } catch (error) {
        if (!duplicate.safeParse(error).success)
          throw new FixedMessageError("Receipt journal claim unavailable");
      }
      // Only a released row (the provider refused, nothing was accepted) is taken back.
      return update(
        "UPDATE SubscriptionReceiptClaim SET state = 'claimed', updatedAt = UTC_TIMESTAMP(3) WHERE invoiceId = ? AND state = 'released'",
        [invoiceId],
      );
    },
    async release(invoiceId) {
      const released = await update(
        "UPDATE SubscriptionReceiptClaim SET state = 'released', updatedAt = UTC_TIMESTAMP(3) WHERE invoiceId = ? AND state = 'claimed'",
        [invoiceId],
      );
      if (!released) throw new Error("Receipt journal claim not released");
    },
    async complete(invoiceId, state) {
      const recorded = await update(
        "UPDATE SubscriptionReceiptClaim SET state = ?, updatedAt = UTC_TIMESTAMP(3) WHERE invoiceId = ? AND state = 'claimed'",
        [state, invoiceId],
      );
      if (!recorded) throw new Error("Receipt journal outcome not recorded");
    },
  };
}
