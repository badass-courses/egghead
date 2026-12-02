import { runtimeSuppressionCheck } from "../access/erasure-suppression";

/**
 * There is no CB Customer.io producer today. Any future identify adapter must
 * enter here before creating/updating a profile or emitting customer.io/identify.
 * Account access/lift is not permission to recreate a marketing profile.
 */
export async function identifyCustomerIo<T>(input: { email: string; identify: () => Promise<T> }) {
  if (await runtimeSuppressionCheck("marketing")(input.email)) {
    return { status: "erased" } as const;
  }
  return { status: "identified", result: await input.identify() } as const;
}
