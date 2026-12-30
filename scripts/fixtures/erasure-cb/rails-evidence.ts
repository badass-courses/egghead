import { z } from "zod";
import { sealPlan } from "../../erasure-cb-pass";

const planSchema = z
  .looseObject({})
  .transform((plan) => Object.assign({ stripeId: null, paidUntil: null }, plan));
const evidenceSchema = z.looseObject({
  facts: z.array(
    z.looseObject({
      evidence: z
        .looseObject({ subscriptions: z.array(planSchema) })
        .transform((facts) => Object.assign({ loginAtAddress: false }, facts)),
    }),
  ),
});

/**
 * Evidence as today's exporter seals it. Whatever a test leaves out was asked, and there
 * was nothing: no login at the address, and no plan that Stripe or a date could end.
 * Evidence that a test broke on purpose is sealed as it is.
 */
export function sealEvidence(evidence: object, key: string): string {
  const { data } = evidenceSchema.safeParse(evidence);
  return sealPlan(data ?? evidence, key, "rails-evidence");
}
