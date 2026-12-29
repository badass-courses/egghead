import { marketingEnabled, maySendMarketing, type MarketingPerson } from "../marketing/opt-out";

/** There is no Customer.io producer today. Future identify adapters must enter
 * here before emitting an event or creating/updating a marketing profile.
 * Account access, self-service sign-in and renewal notices grant no permission.
 */
export async function identifyCustomerIo<T>(
  input: MarketingPerson & { identify: () => Promise<T> },
) {
  if (!(await maySendMarketing(input)))
    return { status: marketingEnabled() ? "suppressed" : "erased" } as const;
  return { status: "identified", result: await input.identify() } as const;
}
