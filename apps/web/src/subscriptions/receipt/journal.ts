import { z } from "zod";
import { FixedMessageError } from "../alerts";
import {
  terminalState,
  type JournalState,
  type RenewalSql,
  type TerminalState,
} from "../renewal/journal";

export interface ReceiptJournal {
  state(invoiceId: string): Promise<JournalState | null>;
  claim(invoiceId: string): Promise<boolean>;
  complete(invoiceId: string, state: TerminalState): Promise<void>;
}
const changed = z.tuple([z.object({ affectedRows: z.number().int() }), z.unknown()]);
const rows = z.tuple([
  z.array(z.object({ state: z.enum(["claimed", ...terminalState.options]) })),
  z.unknown(),
]);
const duplicate = z.object({ code: z.literal("ER_DUP_ENTRY") });

/** Durable state machine, one row per Stripe invoice (no leases, reclaim or resend):
 * absent -- committed INSERT --> claimed -- one mail attempt --> terminal.
 * A crash after the claim leaves claimed, which means ambiguous: never mailed again.
 */
export function createReceiptJournal(db: RenewalSql): ReceiptJournal {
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
        if (duplicate.safeParse(error).success) return false;
        throw new FixedMessageError("Receipt journal claim unavailable");
      }
    },
    async complete(invoiceId, state) {
      const result = changed.parse(
        await db.execute(
          "UPDATE SubscriptionReceiptClaim SET state = ?, updatedAt = UTC_TIMESTAMP(3) WHERE invoiceId = ? AND state = 'claimed'",
          [state, invoiceId],
        ),
      );
      if (result[0].affectedRows !== 1) throw new Error("Receipt journal outcome not recorded");
    },
  };
}
