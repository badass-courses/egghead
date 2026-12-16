import { z } from "zod";
import type { Row, RailsFacts, StripeEvidence, Match } from "./erasure-cb-model";

export const preAxiomBindingSchema = z
  .object({
    railsUserId: z.string().regex(/^[1-9][0-9]*$/),
    optOutSource: z.enum(["login", "contact"]),
    scrambled: z.boolean(),
    namesClear: z.boolean(),
    canContact: z.boolean().nullable(),
    otherLiveUsers: z.number().int().nonnegative(),
  })
  .strict();
export type PreAxiomBinding = z.infer<typeof preAxiomBindingSchema>;
export type AuthoritySource =
  | "axiom-completed-deletion-start"
  | "custody-erase-receipt"
  | "pre-axiom-binding"
  // A desk-reviewed CourseBuilder-native request (erasure-cb-native-request.ts).
  | "cb-native-request";
export type PreAxiomHold =
  | "AUTHORITY_SOURCE_CONFLICT"
  | "binding_unclear"
  | "returned"
  | `cb_activity:${string}`
  | "authored"
  | "paid"
  | "stripe_unknown"
  | "custody_unresolved_upper_bound";

function object(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return z.record(z.string(), z.unknown()).parse(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return null;
}

// The generated projection and its source JSON must agree. No email/id inference,
// alternate bridge metadata or timestamp can substitute for this binding.
export function boundRailsId(user: Row): string | null {
  const id = user["legacyRailsUserId"];
  const fields = object(user["fields"]);
  return typeof id === "string" && /^[1-9][0-9]*$/.test(id) && fields?.["legacyRailsUserId"] === id
    ? id
    : null;
}

export function preAxiomCoverageBlockers(input: {
  rails: Map<string, RailsFacts>;
  stripe: StripeEvidence;
  matches: Map<string, Match>;
  incompleteReads: number;
}): string[] {
  const enabled = [...input.matches.values()].some((match) => {
    const facts = input.rails.get(match.hmac);
    return facts?.preAxiomBindings !== undefined && facts.erasureAt === null;
  });
  if (!enabled) return [];
  const clockless = [...input.matches].filter(
    ([, match]) => !input.rails.get(match.hmac)?.erasureAt,
  );
  const partial =
    input.incompleteReads > 0 ||
    clockless.some(([id, match]) => {
      const facts = input.rails.get(match.hmac);
      const money = input.stripe.get(id);
      return (
        facts?.preAxiomBindings === undefined ||
        facts.preAxiomReadComplete !== true ||
        money?.complete !== true ||
        money.openDisputes === undefined ||
        Boolean(money.coverageGaps?.length)
      );
    });
  return partial ? ["PRE_AXIOM_PARTIAL_READ"] : [];
}

const importedGrants = new Set([
  "rails_account_subscription",
  "rails_managed_subscription",
  "rails_legacy_subscription",
  "rails_sellable_purchase",
  "rails_gift",
  "rails_bare_pro_active",
  "rails_user_role",
  "rails_legacy_basic_role",
]);

// No clock: extant native activity is disqualifying even if ancient. The caller
// supplies the existing bounded, complete candidate closure, never ad hoc SQL.
export function preAxiomHold(input: {
  user: Row;
  rails: RailsFacts | undefined;
  selected: ReadonlyMap<string, Row[]>;
  stripe: ReturnType<StripeEvidence["get"]>;
}): PreAxiomHold | null {
  const { user, rails, selected, stripe } = input;
  const id = boundRailsId(user);
  const bindings = rails?.preAxiomBindings;
  const binding = bindings?.find(
    (item) => item.railsUserId === id && item.optOutSource === "login",
  );
  if (bindings && new Set(bindings.map((item) => item.railsUserId)).size > 1)
    return "AUTHORITY_SOURCE_CONFLICT";
  if (!id || !bindings || !binding || rails?.preAxiomUnresolvedBindings !== 0)
    return "binding_unclear";
  if (binding.otherLiveUsers > 0) return "returned";
  if (!binding.scrambled || !binding.namesClear || binding.canContact !== false)
    return "binding_unclear";
  const get = (name: string) => selected.get(`egghead_${name}`) ?? [];
  for (const name of [
    "Session",
    "Account",
    "VerificationToken",
    "Purchase",
    "MerchantCharge",
    "PersonalAccessToken",
    "DeviceAccessToken",
    "DeviceVerification",
    "UserRole",
    "UserPermission",
  ]) {
    if (get(name).length) return `cb_activity:${name}`;
  }
  if (user["emailVerified"] !== null && user["emailVerified"] !== undefined)
    return "cb_activity:User";
  for (const name of ["LessonProgress", "ResourceProgress"]) {
    if (get(name).some((row) => object(row["fields"])?.["source"] !== "rails_progress_import"))
      return `cb_activity:${name}`;
  }
  if (
    get("Entitlement").some(
      (row) => typeof row["sourceType"] !== "string" || !importedGrants.has(row["sourceType"]),
    )
  )
    return "cb_activity:Entitlement";
  if (
    [
      "ContentContribution",
      "ContentResource",
      "ContentResourceVersion",
      "Comment",
      "QuestionResponse",
    ].some((name) => get(name).length) ||
    get("Organization").some((row) => row["personalOrganizationUserId"] === user["id"])
  )
    return "authored";
  // No live/deleted flag in the reviewed org schema: an extant org is live.
  if (get("OrganizationMembership").some((row) => row["userId"] === user["id"]))
    return "cb_activity:OrganizationMembership";
  let unknownSubscription = false;
  for (const row of [...get("Subscription"), ...get("MerchantSubscription")]) {
    const fields = object(row["fields"]);
    const statuses: unknown[] = [row["status"]];
    // The top-level status is mandatory. JSON may omit its status key, but a
    // present key is independent evidence: neither source may mask the other.
    if (fields && Object.hasOwn(fields, "status")) statuses.push(fields["status"]);
    if (
      statuses.some(
        (status) =>
          typeof status === "string" &&
          ["active", "past_due", "trialing", "unpaid", "incomplete", "paused"].includes(status),
      )
    )
      return "paid";
    if (
      (row["fields"] != null && fields === null) ||
      statuses.some(
        (status) =>
          typeof status !== "string" ||
          !["canceled", "incomplete_expired"].includes(status) ||
          status !== row["status"],
      )
    )
      unknownSubscription = true;
  }
  if (unknownSubscription) return "stripe_unknown";
  if (
    !stripe ||
    stripe.complete !== true ||
    stripe.openDisputes === undefined ||
    stripe.coverageGaps?.length ||
    rails?.preAxiomReadComplete !== true ||
    rails.preAxiomLiveSubscriptions === undefined
  )
    return "stripe_unknown";
  if (
    stripe.live > 0 ||
    stripe.openDisputes > 0 ||
    stripe.recentPaid ||
    (stripe.paidChargesAfterErasure ?? 0) > 0 ||
    rails.preAxiomLiveSubscriptions > 0
  )
    return "paid";
  return null;
}
