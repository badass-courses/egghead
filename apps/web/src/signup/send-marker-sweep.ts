import { and, inArray, like, lt } from "drizzle-orm";
import { verificationTokens } from "../db/schema";
import type { getMembershipDatabase } from "../subscriptions/database";
import { mapInOrder } from "../subscriptions/grants/in-order";
import { SEND_WINDOW_PURPOSES } from "./native-signup-identifiers";

/** Rows read, and at most deleted by identifier, at once. */
const BATCH = 100;
/** Per kind of email in one run. What is left goes the next day. */
const MAX_BATCHES = 200;

export type SendMarkerSweep = {
  readonly batches: number;
  /** False when a kind hit the cap; rows may be left. */
  readonly complete: boolean;
};

/**
 * Deletes the expired markers of every email limit (coursebuilder/send-window.ts).
 * Anyone can type any address into the sign-up form, so without this the hashes of
 * people with no account would stay for good. An expired marker counts for nothing.
 *
 * The rows are read without locks and each delete checks the expiry again, so a
 * marker written meanwhile stays. Only these purposes are read or deleted.
 */
export async function sweepSendMarkers(
  database: ReturnType<typeof getMembershipDatabase>,
  now: Date,
  maxBatches = MAX_BATCHES,
): Promise<SendMarkerSweep> {
  const sweep = async (purpose: string, batches: number): Promise<SendMarkerSweep> => {
    const expired = await database
      .select({ identifier: verificationTokens.identifier })
      .from(verificationTokens)
      .where(
        and(
          like(verificationTokens.identifier, `${purpose}:%`),
          lt(verificationTokens.expires, now),
        ),
      )
      .limit(BATCH);
    if (expired.length)
      await database.delete(verificationTokens).where(
        and(
          inArray(
            verificationTokens.identifier,
            expired.map((row) => row.identifier),
          ),
          lt(verificationTokens.expires, now),
        ),
      );
    const done = batches + 1;
    if (expired.length < BATCH) return { batches: done, complete: true };
    if (done >= maxBatches) return { batches: done, complete: false };
    return sweep(purpose, done);
  };
  const results = await mapInOrder(SEND_WINDOW_PURPOSES, (purpose) => sweep(purpose, 0));
  return {
    batches: results.reduce((sum, result) => sum + result.batches, 0),
    complete: results.every((result) => result.complete),
  };
}
