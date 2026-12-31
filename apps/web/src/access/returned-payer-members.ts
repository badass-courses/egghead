import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { assertBridgeFresh, sequenceBridge } from "./access-bridge-model";
import { LiftInputError, type LiftSnapshot } from "./returned-payer-lift";
import type { ReturnedProof } from "./returned-payer-proof";

/** Who one lifted row belongs to. It has ids and a date, never an address or a hash. */
export type LiftMembers = {
  /** The row's place in the proof file, from 1. The table's only id is the hash.
   * It means nothing with any other proof file. */
  row: number;
  /** Whether a deletion began before or after this decides what the comparison finds. */
  liftedAt: string | null;
  /** The person lifted it themselves. The source's own words can name somebody. */
  fromSignIn: boolean;
  /** The account the lift names. One from a sign-in names it only if it was the only old
   * account at the address, and its owner pressed our button. */
  liftRailsUserId: string | null;
  /** Everyone here who has the address now, with the Rails id on their row. */
  members: { id: string; railsUserId: string | null }[];
  /** Every live Rails account that has the address now. */
  railsUserIds: string[];
};

/**
 * Finds the member and the Rails accounts behind every lifted row, for the daily
 * comparison. Addresses are matched by hash, and Rails' side comes hashed in its
 * proof file.
 *
 * With a wrong key nothing matches, and every row would look as if it had no
 * member. So one listed address must first lead to the same person on both
 * sides: a member here whose Rails account the proof has under the same hash.
 */
export async function findLiftMembers(input: {
  proof: ReturnedProof;
  snapshot: LiftSnapshot;
  key: string;
  now: number;
  maxAgeMs: number;
}): Promise<LiftMembers[]> {
  if (input.now - Date.parse(input.proof.capturedAt) > input.maxAgeMs)
    throw new LiftInputError("The Rails proof is too old. Collect a new one and run this again.");
  assertBridgeFresh(input.proof.capturedAt, input.now, input.maxAgeMs);
  const lifted = input.snapshot.rows.filter((row) => row.liftedAt !== null);
  // Nothing to misread, so nothing to prove the key for.
  if (lifted.length === 0) return [];
  const subjects = new Map(
    input.proof.subjects.map((subject, index) => [
      subject.hmac,
      { row: index + 1, railsUserIds: subject.liveUsers.map((live) => live.railsUserId) },
    ]),
  );
  const members = new Map<string, LiftMembers["members"]>();
  let keyProved = false;
  await sequenceBridge(input.snapshot.users, async (user) => {
    if (!normalizeSuppressionEmail(user.email)) return;
    const hmac = await suppressionHmac(user.email, input.key);
    const subject = subjects.get(hmac);
    if (!subject) return;
    members.set(hmac, [
      ...(members.get(hmac) ?? []),
      { id: user.id, railsUserId: user.legacyRailsUserId },
    ]);
    keyProved ||=
      user.legacyRailsUserId !== null && subject.railsUserIds.includes(user.legacyRailsUserId);
  });
  if (!keyProved)
    throw new LiftInputError(
      "The key check failed: no listed address leads to the same person here and in Rails. The key here or in Rails may be wrong. Don't read this as rows without a member. Ask whoever owns the lifts.",
    );
  return lifted
    .map((row) => {
      const subject = subjects.get(row.hmac);
      if (!subject)
        throw new LiftInputError(
          "The proof file doesn't have every lifted row. Export the candidates and collect the proof again.",
        );
      return {
        row: subject.row,
        liftedAt: row.liftedAt,
        fromSignIn: row.liftedSource === "self sign-in",
        liftRailsUserId: row.railsReturnedUserId,
        members: members.get(row.hmac) ?? [],
        railsUserIds: subject.railsUserIds,
      };
    })
    .toSorted((a, b) => a.row - b.row);
}
