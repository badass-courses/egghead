import type { SuppressionCheck } from "./erasure-suppression";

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
