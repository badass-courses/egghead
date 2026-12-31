import { and, eq, gt, isNull } from "drizzle-orm";
import { DO_NOT_CONTACT_SOURCE, erasureSuppression } from "../db/erasure-suppression";
import { verificationTokens } from "../db/schema";
import type { getMembershipDatabase } from "../subscriptions/database";
import type { Transaction } from "../subscriptions/store";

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

/** The mark of a block that its owner may lift. Null when the address isn't blocked, and for
 * somebody who asked never to be contacted. */
export async function liftableBlock(
  db: ReturnType<typeof getMembershipDatabase>,
  hmac: string,
): Promise<string | null> {
  const [row] = await db
    .select(columns)
    .from(erasureSuppression)
    .where(eq(erasureSuppression.hmac, hmac))
    .limit(1);
  return row && row.liftedAt === null && row.source !== DO_NOT_CONTACT_SOURCE ? markOf(row) : null;
}

/**
 * Lift that block, in the transaction that finds or makes the account, after the account's
 * own lock. "open" when another press of the same person's lifted it before. Null, and
 * nothing written, when there is no such block any more: deleted again since, never to be
 * contacted, or gone. The caller then rolls back.
 *
 * `theirs`: the account at the address surely belongs to whoever reads its mail. Without
 * that nothing is lifted. An address that is open already asks for no more than the ordinary
 * sign-in email does.
 *
 * `railsUserId` is the one old account that surely is theirs. Only then does the lift count
 * for the import and for mail about an old plan (access/account-lift.ts).
 */
export async function liftBlock(
  tx: Transaction,
  input: {
    readonly hmac: string;
    readonly mark: string;
    readonly theirs: boolean;
    readonly railsUserId: string | null;
    readonly now: Date;
  },
): Promise<"lifted" | "open" | null> {
  const { hmac, mark, theirs, railsUserId, now } = input;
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
  if (!theirs) return null;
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
