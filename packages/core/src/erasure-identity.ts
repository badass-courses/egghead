import type { SuppressionCheck } from "./erasure-suppression";

/** Optional policy: refuse registration/lookup only when explicitly enabled by the app.
 * Mail suppression must not turn this on implicitly.
 */
export function guardEmailOperation<Rest extends unknown[], Result>(
  check: SuppressionCheck,
  operation: (email: string, ...rest: Rest) => Promise<Result>,
  blockRegistration: () => boolean,
) {
  return async (email: string, ...rest: Rest): Promise<Result> => {
    if (blockRegistration() && (await check(email)))
      throw new Error("erasure_suppression: identity operation refused");
    return operation(email, ...rest);
  };
}
