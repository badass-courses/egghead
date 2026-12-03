import type { SuppressionCheck } from "./erasure-suppression";

/** Auth.js requested links ONLY. A refused request has the same public
 * verify-request response without persisting a token or sending mail. The
 * named provider independently checks permission/existing identity before
 * transport. Never install this no-op facade in the SDK/generic mail adapter:
 * the SDK continues to transport after token creation.
 */
export function guardRequestedVerificationToken<Token extends { identifier: string }, Result>(
  check: SuppressionCheck,
  operation: (token: Token) => Promise<Result>,
) {
  return async (token: Token): Promise<Result | Token> => {
    if (await check(token.identifier)) {
      console.warn("erasure_suppression: requested_token_not_issued count=1");
      return token;
    }
    return operation(token);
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
