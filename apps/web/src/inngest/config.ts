import { isReadOnlyBeta } from "../runtime";
import { inngest } from "./client";
import { yearlySubscriptionRenewal } from "./subscription-renewal";
import { stripeWorkshopLocalPurchase } from "./stripe-workshop-local";
import { localWorkshopPurchasesEnabled } from "../workshops/checkout-contract";
import {
  stripeCustomerSubscriptionUpdated,
  stripeSubscriptionCheckoutSessionComplete,
} from "./stripe-subscription";

export const inngestConfig = {
  client: inngest,
  functions: isReadOnlyBeta()
    ? []
    : [
        stripeSubscriptionCheckoutSessionComplete,
        stripeCustomerSubscriptionUpdated,
        yearlySubscriptionRenewal,
        ...(localWorkshopPurchasesEnabled() ? [stripeWorkshopLocalPurchase] : []),
      ],
};
