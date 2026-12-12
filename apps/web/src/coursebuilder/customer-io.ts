import { runtimeSuppressionCheck } from "../access/erasure-suppression";

/** There is no Customer.io producer today. Future identify adapters must enter
 * here before emitting an event or creating/updating a marketing profile.
 * Account access, self-service sign-in and renewal notices grant no permission.
 */
export async function identifyCustomerIo<T>(input: { email: string; identify: () => Promise<T> }) {
  if (await runtimeSuppressionCheck("send")(input.email)) return { status: "erased" } as const;
  return { status: "identified", result: await input.identify() } as const;
}
