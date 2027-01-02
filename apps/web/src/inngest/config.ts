import { teamGraceSweep } from "./team-grace";
import { teamGraceEnabled } from "../subscriptions/write-policy";
import { isReadOnlyBeta } from "../runtime";
import { inngest } from "./client";
import { disputePathCheck } from "./dispute-path-check";
import { marketingPreferenceCheck } from "./marketing-preferences";
import { marketingDeliver, marketingRecover } from "./marketing-delivery";
import { marketingRelayCheck } from "./marketing-relay-check";
import { deliveryEnabled } from "../marketing/delivery-request";
import { testProfileNamed } from "../marketing/relay-test-profile";
import { reportsEnabled } from "../marketing/report";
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
        disputePathCheck,
        grantConfigurationRecovery,
        nativeSignupRetention,
        teamOverCapacitySweep,
        ...(teamGraceEnabled() ? [teamGraceSweep] : []),
        ...(reportsEnabled() ? [marketingPreferenceCheck] : []),
        ...(deliveryEnabled() ? [marketingDeliver, marketingRecover] : []),
        ...(testProfileNamed() ? [marketingRelayCheck] : []),
        ...(localWorkshopPurchasesEnabled() ? [stripeWorkshopLocalPurchase] : []),
      ],
};
