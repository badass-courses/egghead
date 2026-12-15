import {
  NATIVE_SIGNUP_INTENT_TABLE,
  signupCheckoutIdentifier,
} from "../apps/web/src/signup/native-signup-identifiers";
import { refuse } from "./erasure-cb-evidence";
import type { Column } from "./erasure-cb-model";
import { deadlineTimeout, queryRows, type Db } from "./erasure-cb-store";

/** Deleted-subject readback for native signup rows. They are keyed by the
 * subject's suppression HMAC or hold its user id as a token, so prove none
 * remain, not only that the planned primary keys are gone. Shared by the apply
 * and its continuation.
 */
export async function assertNativeSignupErased(
  db: Db,
  columns: readonly Column[],
  subject: { readonly id: string; readonly hmac: string },
  deadlineAt: number,
): Promise<void> {
  const { hmac } = subject;
  if (columns.some((column) => column.table === NATIVE_SIGNUP_INTENT_TABLE)) {
    const left = await queryRows(
      db,
      `SELECT 1 AS present FROM ${NATIVE_SIGNUP_INTENT_TABLE} WHERE identityHmac = ? LIMIT 1`,
      [hmac],
      deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
    );
    if (left.length) refuse("NATIVE_SIGNUP_READBACK_FAILED");
  }
  // The sign-in link predicate is a primary-key prefix range on identifier.
  const tokens = await queryRows(
    db,
    "SELECT 1 AS present FROM egghead_VerificationToken WHERE identifier = ? OR (identifier LIKE 'signup-link:%' AND token = ?) LIMIT 1",
    [signupCheckoutIdentifier(hmac), subject.id],
    deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
  );
  if (tokens.length) refuse("NATIVE_SIGNUP_READBACK_FAILED");
}
