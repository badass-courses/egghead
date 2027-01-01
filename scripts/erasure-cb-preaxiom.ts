import { z } from "zod";
import { date } from "./erasure-cb-date";
import type { Row, RailsFacts, StripeEvidence, Match } from "./erasure-cb-model";

export const preAxiomBindingSchema = z
  .object({
    railsUserId: z.string().regex(/^[1-9][0-9]*$/),
    /** "log": no opt-out of its own, but the deletion log names account and address. */
    optOutSource: z.enum(["login", "contact", "log"]),
    scrambled: z.boolean(),
    namesClear: z.boolean(),
    canContact: z.boolean().nullable(),
    otherLiveUsers: z.number().int().nonnegative(),
  })
  .strict();
export type PreAxiomBinding = z.infer<typeof preAxiomBindingSchema>;
export const newerRailsAccountSchema = z
  .object({
    railsUserId: z.string().regex(/^[1-9][0-9]*$/),
    createdAt: z.iso.datetime().nullable(),
    /** Only asked for: nobody ever signed in to it, and it has nothing. Missing in older evidence. */
    neverUsed: z.boolean().optional(),
  })
  .strict();
export type NewerRailsAccount = z.infer<typeof newerRailsAccountSchema>;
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
  | "custody_unresolved_upper_bound"
  // The address is on a newer Rails account, and something about it isn't clear.
  | "newer_account_unclear";

/** Who gets an open-dispute read: only these are held on one. */
export const readsOpenDisputes = (rails: RailsFacts | undefined): boolean =>
  (rails?.preAxiomBindings !== undefined && !rails.erasureAt) ||
  rails?.newerRailsAccounts !== undefined;

export function jsonObject(value: unknown): Record<string, unknown> | null {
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
  const fields = jsonObject(user["fields"]);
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
  // Ours, not the import's: a second row for a course somebody had bought already, written
  // when its copy was merged into another one. They did nothing for it.
  "course_copy_merge",
]);

// No clock: extant native activity is disqualifying even if ancient. The caller
// supplies the existing bounded, complete candidate closure, never ad hoc SQL.
export function preAxiomHold(input: {
  user: Row;
  rails: RailsFacts | undefined;
  selected: ReadonlyMap<string, Row[]>;
  stripe: ReturnType<StripeEvidence["get"]>;
  /** Only newerAccountHold sets this, once it has checked every other account. */
  otherAccountsAreNewer?: boolean;
  /** All they paid is from before their deletion (erasure-cb-earlier-payment.ts). */
  paidOnlyBefore?: boolean;
  /** Organizations from our import that this person can leave (erasure-cb-organization.ts). */
  importedOrganizations?: ReadonlyMap<string, unknown>;
}): PreAxiomHold | null {
  const { user, rails, selected, stripe } = input;
  const id = boundRailsId(user);
  const bindings = rails?.preAxiomBindings;
  const binding = bindings?.find(
    (item) =>
      item.railsUserId === id &&
      (item.optOutSource === "login" ||
        (input.otherAccountsAreNewer === true && item.optOutSource === "log")),
  );
  if (bindings && new Set(bindings.map((item) => item.railsUserId)).size > 1)
    return "AUTHORITY_SOURCE_CONFLICT";
  if (!id || !bindings || !binding || rails?.preAxiomUnresolvedBindings !== 0)
    return "binding_unclear";
  if (binding.otherLiveUsers > 0 && !input.otherAccountsAreNewer) return "returned";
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
    if (get(name).some((row) => jsonObject(row["fields"])?.["source"] !== "rails_progress_import"))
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
  if (
    get("OrganizationMembership").some(
      (row) =>
        row["userId"] === user["id"] &&
        !(
          typeof row["organizationId"] === "string" &&
          input.importedOrganizations?.has(row["organizationId"])
        ),
    )
  )
    return "cb_activity:OrganizationMembership";
  let unknownSubscription = false;
  for (const row of [...get("Subscription"), ...get("MerchantSubscription")]) {
    const fields = jsonObject(row["fields"]);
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
    (stripe.recentPaid && input.paidOnlyBefore !== true) ||
    (stripe.paidChargesAfterErasure ?? 0) > 0 ||
    rails.preAxiomLiveSubscriptions > 0
  )
    return "paid";
  return null;
}

/** What our Rails import writes. A row anywhere else means someone used the account. */
const importedTables = new Set([
  "egghead_User",
  "egghead_LessonProgress",
  "egghead_ResourceProgress",
  "egghead_Entitlement",
  "egghead_LegacyFeedToken",
]);

// A deleted Rails account whose address is on a newer Rails account today. The
// address no longer says who is meant, so the account's own Rails id has to, and
// it may go only if nobody ever used it here. Anything unclear holds.
export function newerAccountHold(input: {
  user: Row;
  rails: RailsFacts;
  selected: ReadonlyMap<string, Row[]>;
  stripe: ReturnType<StripeEvidence["get"]>;
  paidOnlyBefore?: boolean;
}): PreAxiomHold | null {
  const { user, rails, selected } = input;
  const own = boundRailsId(user);
  const newer = rails.newerRailsAccounts ?? [];
  // The first deletion, not the last: an account made between two may be theirs.
  const deletedAt = date(rails.firstDeletionStartedAt ?? null) ?? NaN;
  if (own === null || rails.ownRailsUserId !== own) return "binding_unclear";
  const ids = new Set(newer.map((account) => account.railsUserId));
  if (
    ids.size !== newer.length ||
    ids.has(own) ||
    // Every live account on the address is accounted for, not just some.
    rails.preAxiomBindings?.some((binding) => binding.otherLiveUsers !== newer.length) !== false ||
    // One that existed before the deletion, or can't be dated, may be the same person's.
    !newer.every(({ createdAt }) => createdAt !== null && Date.parse(createdAt) > deletedAt)
  )
    return "newer_account_unclear";
  const hold = preAxiomHold({ ...input, otherAccountsAreNewer: true });
  if (hold) return hold;
  for (const [table, rows] of selected) {
    if (importedTables.has(table)) {
      const owner = table === "egghead_User" ? "id" : "userId";
      if (rows.some((row) => row[owner] !== user["id"])) return "newer_account_unclear";
      continue;
    }
    if (!rows.length) continue;
    // The sign-up index is found by address too, so a row can be the newer account's.
    if (
      table === "egghead_LegacyIdentityIndex" &&
      rows.every(({ railsUserId }) => railsUserId === own || railsUserId === Number(own))
    )
      continue;
    return `cb_activity:${table.replace(/^egghead_/, "")}`;
  }
  return null;
}
