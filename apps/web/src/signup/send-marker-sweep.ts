import { and, inArray, like, lt } from "drizzle-orm";
import { verificationTokens } from "../db/schema";
import type { getMembershipDatabase } from "../subscriptions/database";
import { mapInOrder } from "../subscriptions/grants/in-order";
import { isSendWindowIdentifier, SEND_WINDOW_PURPOSES } from "./native-signup-identifiers";

/** The database that wrote a marker and this one may not agree on the time to the hour,
 * and a live one must never go. */
const EXPIRED_FOR_MS = 24 * 60 * 60 * 1000;
/** Rows read, and at most deleted by identifier, at once. */
const BATCH = 100;
/** Per kind of email in one run. What is left goes the next day. */
const MAX_BATCHES = 200;

export type SendMarkerSweep = {
  readonly batches: number;
  /** False when a kind hit the cap or read only rows it can't delete; some are left. */
  readonly complete: boolean;
};

/**
 * Deletes the markers of every email limit that expired more than a day ago
 * (coursebuilder/send-window.ts).
 * Anyone can type any address into the sign-up form, so without this the hashes of
 * people with no account would stay for good. An expired marker counts for nothing.
 *
 * The rows are read without locks and each delete checks the expiry again, so a
 * marker written meanwhile stays. Only these purposes are read or deleted. A row that
 * only looks like one stays: the writer refuses to delete it, which would stop the run.
 */
export async function sweepSendMarkers(
  database: ReturnType<typeof getMembershipDatabase>,
  now: Date,
  maxBatches = MAX_BATCHES,
): Promise<SendMarkerSweep> {
  const before = new Date(now.getTime() - EXPIRED_FOR_MS);
  const sweep = async (purpose: string, batches: number): Promise<SendMarkerSweep> => {
    const expired = await database
      .select({ identifier: verificationTokens.identifier })
      .from(verificationTokens)
      .where(
        and(
          like(verificationTokens.identifier, `${purpose}:%`),
          lt(verificationTokens.expires, before),
        ),
      )
      .limit(BATCH);
    const markers = expired.map((row) => row.identifier).filter(isSendWindowIdentifier);
    if (markers.length)
      await database
        .delete(verificationTokens)
        .where(
          and(
            inArray(verificationTokens.identifier, markers),
            lt(verificationTokens.expires, before),
          ),
        );
    const done = batches + 1;
    if (expired.length < BATCH) return { batches: done, complete: true };
    // Without one to delete, the next read would find the same rows.
    if (done >= maxBatches || !markers.length) return { batches: done, complete: false };
    return sweep(purpose, done);
  };
  const results = await mapInOrder(SEND_WINDOW_PURPOSES, (purpose) => sweep(purpose, 0));
  return {
    batches: results.reduce((sum, result) => sum + result.batches, 0),
    complete: results.every((result) => result.complete),
  };
}
