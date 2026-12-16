import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";

// egghead_User.email compares under utf8mb4_0900_ai_ci, and so does its unique
// index: `jose@x` finds `josé@x`, and `JOSE@x` finds `jose@x`. Native signup
// takes printable-ASCII addresses only, and every users-by-email read it adds
// keeps a row only when that row's own address normalises to exactly the
// buyer's (PR 172 H3). No production address is outside ASCII today.

const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

/** True for a non-empty address of printable ASCII characters only. Check
 * the address as given, before lowercasing: U+212A KELVIN SIGN lowercases to
 * ASCII "k".
 */
export function isAsciiEmail(email: string): boolean {
  return PRINTABLE_ASCII.test(email);
}

/** True when a stored users.email is exactly this normalised ASCII address,
 * not merely equal to it under the column's accent- and case-folding collation.
 */
export function storedEmailIs(stored: string, emailNormalized: string): boolean {
  return isAsciiEmail(emailNormalized) && normalizeSuppressionEmail(stored) === emailNormalized;
}
