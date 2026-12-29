import { isReadOnlyBeta } from "../runtime";
import { inngest } from "./client";
import { grantConfigurationRecovery } from "./grant-configuration-recovery";
import { nativeSignupRetention } from "./native-signup-retention";
import { teamOverCapacitySweep } from "./over-capacity-sweep";
import { yearlySubscriptionRenewal } from "./subscription-renewal";
import { subscriptionPaymentReceipt } from "./subscription-receipt";
import { subscriptionReceiptCheck } from "./subscription-receipt-check";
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
        subscriptionPaymentReceipt,
        subscriptionReceiptCheck,
        grantConfigurationRecovery,
        nativeSignupRetention,
        teamOverCapacitySweep,
        ...(localWorkshopPurchasesEnabled() ? [stripeWorkshopLocalPurchase] : []),
      ],
};
