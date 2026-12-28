import {
  NATIVE_SIGNUP_INTENT_TABLE,
  identityTokenIdentifiers,
} from "../apps/web/src/signup/native-signup-identifiers";
import { refuse } from "./erasure-cb-evidence";
import type { Change, Column } from "./erasure-cb-model";
import { deadlineTimeout, queryRows, type Db } from "./erasure-cb-store";

/** Deleted-subject readback for native signup rows, by every key they can
 * carry, not only the planned primary keys (Sol r1 data-3):
 * - intents by the subject's suppression HMAC and by its user id, since an
 *   intent linked by userId can hold another HMAC;
 * - checkout tokens and send-window markers for the subject's HMAC and every
 *   planned intent's HMAC;
 * - sign-in link tokens in the `signup-link:` range by their token, the user id.
 * Shared by the apply and its continuation.
 */
export async function assertNativeSignupErased(
  db: Db,
  columns: readonly Column[],
  subject: { readonly id: string; readonly hmac: string; readonly changes: readonly Change[] },
  deadlineAt: number,
): Promise<void> {
  const { hmac, id } = subject;
  const plannedHmacs = subject.changes
    .filter((change) => change.table === NATIVE_SIGNUP_INTENT_TABLE)
    .map((change) => change.before["identityHmac"])
    .filter((value) => typeof value === "string");
  const hmacs = [...new Set([hmac, ...plannedHmacs])];
  const placeholders = hmacs.map(() => "?").join(", ");
  if (columns.some((column) => column.table === NATIVE_SIGNUP_INTENT_TABLE)) {
    const linkedByUser = columns.some(
      (column) => column.table === NATIVE_SIGNUP_INTENT_TABLE && column.column === "userId",
    );
    const left = await queryRows(
      db,
      `SELECT 1 AS present FROM ${NATIVE_SIGNUP_INTENT_TABLE} WHERE identityHmac IN (${placeholders})${linkedByUser ? " OR userId = ?" : ""} LIMIT 1`,
      linkedByUser ? [...hmacs, id] : hmacs,
      deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
    );
    if (left.length) refuse("NATIVE_SIGNUP_READBACK_FAILED");
  }
  // Both predicates are primary-key reads or a prefix range on identifier.
  const identifiers = hmacs.flatMap(identityTokenIdentifiers);
  const tokens = await queryRows(
    db,
    `SELECT 1 AS present FROM egghead_VerificationToken WHERE identifier IN (${identifiers.map(() => "?").join(", ")}) OR (identifier LIKE 'signup-link:%' AND token = ?) LIMIT 1`,
    [...identifiers, id],
    deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
  );
  if (tokens.length) refuse("NATIVE_SIGNUP_READBACK_FAILED");
}
