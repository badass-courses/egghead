import type { SuppressionCheck } from "./erasure-suppression";

/** Generic SDK mail may resolve an alias through database collation before
 * delivery. Check both identities; an unlisted spelling cannot borrow the
 * permission of a stored, erased recipient. Requested auth has a separate seam.
 */
export function guardSdkVerificationToken<Token extends { identifier: string }, Result>(input: {
  check: SuppressionCheck;
  lookup: (email: string) => Promise<{ email: string | null } | null | undefined>;
  operation: (token: Token) => Promise<Result>;
}) {
  return async (token: Token): Promise<Result> => {
    if (await input.check(token.identifier)) {
      throw new Error("erasure_suppression: verification refused");
    }
    const target = await input.lookup(token.identifier);
    if (target && (target.email === null || (await input.check(target.email)))) {
      throw new Error("erasure_suppression: verification refused");
    }
    return input.operation(token);
  };
}

/** Published CourseBuilder sendServerEmail bypasses provider callbacks, but
 * creates a token through the adapter before any Postmark delivery. Throwing
 * here stops that path and intentionally prevents magic-link sign-in for erased
 * addresses. It does not prohibit ordinary registration or OAuth sign-in.
 */
export function guardVerificationToken<Token extends { identifier: string }, Result>(
  check: SuppressionCheck,
  operation: (token: Token) => Promise<Result>,
) {
  return async (token: Token): Promise<Result> => {
    if (await check(token.identifier)) throw new Error("erasure_suppression: verification refused");
    return operation(token);
  };
}
