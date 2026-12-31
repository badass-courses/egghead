import { and, eq, gt, isNull } from "drizzle-orm";
import { DO_NOT_CONTACT_SOURCE, erasureSuppression } from "../db/erasure-suppression";
import { verificationTokens } from "../db/schema";
import type { getMembershipDatabase } from "../subscriptions/database";
import type { Transaction } from "../subscriptions/store";
import { exportIsAfterBlock } from "./legacy-identity-index";

// The block on an address, for the person who reads its mail. Somebody can have had an
// account deleted and still have, or want, another one with the same address. Who they are
// is proved by the link we email them, and decided in old-account.ts.

const columns = {
  source: erasureSuppression.source,
  createdAt: erasureSuppression.createdAt,
  liftedAt: erasureSuppression.liftedAt,
  reErasedAt: erasureSuppression.reErasedAt,
};
type Row = {
  readonly source: string;
  readonly createdAt: Date;
  readonly liftedAt: Date | null;
  readonly reErasedAt: Date | null;
};

/** Which deletion a block is from. Every later one of the same address changes it, so a
 * link names the block it was made for and lifts no other. */
const markOf = (row: Row) => `${row.createdAt.getTime()}.${row.reErasedAt?.getTime() ?? 0}`;

/** The latest deletion that the block is from. */
const blockedAt = (row: Row) => Math.max(row.createdAt.getTime(), row.reErasedAt?.getTime() ?? 0);

/** An account that the old site lists at the address, and when that list was taken. */
export type OldAccount = {
  readonly railsUserId: string;
  readonly capturedAt: number | null;
  /** No other one is listed there. */
  readonly only: boolean;
};

/** The block that an address's owner may lift. Null when the address isn't blocked, and for
 * somebody who asked never to be contacted. */
export async function liftableBlock(
  db: ReturnType<typeof getMembershipDatabase>,
  hmac: string,
): Promise<{ readonly mark: string; readonly at: number } | null> {
  const [row] = await db
    .select(columns)
    .from(erasureSuppression)
    .where(eq(erasureSuppression.hmac, hmac))
    .limit(1);
  return row && row.liftedAt === null && row.source !== DO_NOT_CONTACT_SOURCE
    ? { mark: markOf(row), at: blockedAt(row) }
    : null;
}

/**
 * Lift that block, in the transaction that finds or makes the account, after the account's
 * own lock. "open" when another press of the same person's lifted it before. Null, and
 * nothing written, when there is no such block any more: deleted again since, never to be
 * contacted, or gone. The caller then rolls back.
 *
 * `account`: whose the account at the address is. "first" was made by this very press and has
 * no old number, so it's theirs. One with an old number is theirs only if the old site still
 * listed it here after the block. Any other, null, is what is left of the deleted one, and
 * nothing is lifted for it. An address that is open already asks for no more than the
 * ordinary sign-in email does.
 *
 * The lift names the old account when it's the only one here. Only then does it count for the
 * import and for mail about an old plan (access/account-lift.ts).
 */
export async function liftBlock(
  tx: Transaction,
  input: {
    readonly hmac: string;
    readonly mark: string;
    readonly account: "first" | OldAccount | null;
    readonly now: Date;
  },
): Promise<"lifted" | "open" | null> {
  const { hmac, mark, account, now } = input;
  const [row] = await tx
    .select(columns)
    .from(erasureSuppression)
    .where(eq(erasureSuppression.hmac, hmac))
    .limit(1)
    .for("update");
  if (!row || row.source === DO_NOT_CONTACT_SOURCE || markOf(row) !== mark) return null;
  const since = row.liftedAt ?? now;
  // A lift counts only when it is later than the deletion, everywhere it is read.
  if (row.reErasedAt !== null && row.reErasedAt.getTime() >= since.getTime()) return null;
  if (row.liftedAt !== null) return "open";
  if (account === null) return null;
  if (account !== "first" && !exportIsAfterBlock(account.capturedAt, blockedAt(row))) return null;
  const railsUserId = account !== "first" && account.only ? account.railsUserId : null;
  const [result] = await tx
    .update(erasureSuppression)
    .set({
      liftedAt: now,
      liftedSource: "self sign-in",
      railsReturnedAt: railsUserId === null ? null : now,
      railsReturnedUserId: railsUserId,
    })
    .where(and(eq(erasureSuppression.hmac, hmac), isNull(erasureSuppression.liftedAt)));
  return result.affectedRows === 1 ? "lifted" : null;
}

/** Whether the link's row is still there, and hold it until this transaction ends. A
 * deletion takes the row away with the rest, so whichever comes second sees the other. */
export async function holdLink(
  tx: Transaction,
  link: { readonly identifier: string; readonly token: string },
  now: Date,
): Promise<boolean> {
  const rows = await tx
    .select({ expires: verificationTokens.expires })
    .from(verificationTokens)
    .where(
      and(
        eq(verificationTokens.identifier, link.identifier),
        eq(verificationTokens.token, link.token),
        gt(verificationTokens.expires, now),
      ),
    )
    .limit(1)
    .for("share");
  return rows.length === 1;
}
