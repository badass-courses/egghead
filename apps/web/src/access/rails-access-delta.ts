// Paid-access delta between a Rails access export and CourseBuilder's projection.
//
// Pure: no database, no clock, no filesystem. `rails-access-delta-store.ts` reads
// and writes CourseBuilder; `scripts/access-delta.ts` is the CLI.
//
// Law (ADR-0008): only active subscriptions inside their paid period grant.
// Stable projection ids survive renewals and the paid-through law change.
// July 2026 projection ids and keys are retained. Existing subscription rows
// gain the strict law and paid boundary without duplicating grants.

import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { createHash } from "node:crypto";

import { z } from "zod";

import { accessGranted, strictPaidThroughRule } from "../subscriptions/ownership/access-rule";
import {
  checkCarried,
  planIsOver,
  type CarryCheck,
  type CarryList,
  type CarryPlans,
} from "./bare-pro-carry";
import type { BlockedPeople } from "./blocked-people";
import { changedByHand, OLD_TEAM_MEMBER_SOURCE } from "./old-team-mark";
import type { HandedOverTeam } from "./handed-over";
import {
  NO_WRITER_PLAN_OPTIONS,
  writerDates,
  writerPlans,
  type PlanDifference,
  type WriterPlanOptions,
  type WriterPlans,
} from "./writer-plans";

export const RAILS_ACCESS_EXPORT_FORMAT = "egghead-rails-access-export/v4";
export const ACCESS_DELTA_LAW = strictPaidThroughRule.name;

export const SUBSCRIPTION_SOURCE_TYPE = "rails_account_subscription";
const SUBSCRIPTION_ACCESS_LAW = strictPaidThroughRule.name;
const GIFT_ACCESS_LAW = "gift_expires_at_v1";
const MANAGED_ACCESS_LAW = "managed_paid_through_grace_v1";
const ROLE_SOURCE_TYPE = "rails_user_role";
const PURCHASE_SOURCE_TYPE = "rails_sellable_purchase";
const BASIC_SOURCE_TYPE = "rails_legacy_basic_role";
/**
 * Backed legacy `pro`: live backing Rails' ProStatusChecker ignores but
 * Subscription#hard_cancel! honours. Grants follow Rails `is_pro?` today: the
 * backing grants only users Rails grants as pro, and sets the row's expiry.
 */
export const BACKING_SOURCE_TYPES = {
  gift: "rails_gift",
  managed_subscription: "rails_managed_subscription",
  legacy_subscription: "rails_legacy_subscription",
} as const;
export type BackingSourceType = (typeof BACKING_SOURCE_TYPES)[keyof typeof BACKING_SOURCE_TYPES];
/** Bare `pro` holders who signed in recently: granted on the role alone. */
export const BARE_PRO_ACTIVE_SOURCE_TYPE = "rails_bare_pro_active";
/** Granted source types a first run must accept by count, and that alarm on growth. */
export type GatedSourceType = BackingSourceType | typeof BARE_PRO_ACTIVE_SOURCE_TYPE;
export const DEFAULT_BARE_PRO_ACTIVE_DAYS = 365;
const BASIC_ENTITLEMENT_TYPE = "egghead_basic_legacy_access";
const BASIC_ACCESS_LAW = "adr_0007_legacy_basic_role_access_projection";
export const ALL_ACCESS_TYPE = "egghead_all_access_subscription";
const LIFETIME_TYPE = "egghead_lifetime_access";
const STAFF_TYPE = "egghead_staff_special_access";
const MEMBERSHIP_ACCESS_TYPE = "egghead_membership_access";
const PLAYLIST_ACCESS_TYPE = "egghead_playlist_access";

/**
 * Source types this delta owns. Rows with any other source type (CourseBuilder
 * Stripe writes, legacy-pro quarantine rows) are never touched or revoked.
 */
export const DELTA_OWNED_SOURCE_TYPES: ReadonlySet<string> = new Set([
  ROLE_SOURCE_TYPE,
  SUBSCRIPTION_SOURCE_TYPE,
  PURCHASE_SOURCE_TYPE,
  BASIC_SOURCE_TYPE,
  ...Object.values(BACKING_SOURCE_TYPES),
  BARE_PRO_ACTIVE_SOURCE_TYPE,
]);

const RAILS_MEMBERSHIP_SOURCES: ReadonlySet<string> = new Set([
  "rails_account_user",
  "rails_scoped_account_role",
]);

// ---------------------------------------------------------------------------
// Export format

const nullableText = z.string().nullable();
const count = z.number().int().nonnegative();

const userLine = z.object({
  kind: z.literal("user"),
  railsUserId: z.string().min(1),
  email: nullableText,
  firstName: nullableText,
  lastName: nullableText,
  avatarUrl: nullableText,
  confirmedAt: nullableText,
  createdAt: nullableText,
  isBanned: z.boolean(),
  signInCount: z.number().int(),
  hasAuthenticationToken: z.boolean(),
});

const roleGrantLine = z.object({
  kind: z.literal("role_grant"),
  railsUserId: z.string().min(1),
  roleName: z.string().min(1),
});

const basicGrantLine = z.object({
  kind: z.literal("basic_grant"),
  railsUserId: z.string().min(1),
});

const subscriptionMember = z.object({
  railsAccountUserId: nullableText,
  railsUserId: z.string().min(1),
  hasMemberRole: z.boolean(),
  hasOwnerRole: z.boolean(),
  createdAt: nullableText,
});

const subscriptionLine = z.object({
  kind: z.literal("subscription"),
  railsAccountSubscriptionId: z.string().min(1),
  railsAccountId: nullableText,
  accountName: nullableText,
  accountSlug: nullableText,
  accountGuid: nullableText,
  status: z.string(),
  quantity: z.number().int(),
  currentPeriodStart: nullableText,
  currentPeriodEnd: nullableText,
  cancelAtPeriodEnd: z.boolean(),
  createdAt: nullableText,
  stripeCustomerIdPresent: z.boolean(),
  stripeSubscriptionIdPresent: z.boolean(),
  members: z.array(subscriptionMember),
});

/**
 * Rails applications whose purchases grant egghead access: 10 is egghead.io
 * (course purchases), 111 is egghead (lifetime memberships). Rails is
 * multi-tenant, so Just JavaScript, Epic React, Testing JavaScript, Technical
 * Interviews and Pure React purchases share `sellable_purchases`; they grant
 * nothing here. A null application id is the pre-application egghead era.
 */
export const EGGHEAD_RAILS_APPLICATION_IDS: ReadonlySet<string> = new Set(["10", "111"]);

export function isEggheadRailsApplication(applicationId: string | null) {
  return applicationId === null || EGGHEAD_RAILS_APPLICATION_IDS.has(applicationId);
}

const purchaseLine = z.object({
  kind: z.literal("purchase"),
  railsSellablePurchaseId: z.string().min(1),
  railsUserId: z.string().min(1),
  railsApplicationId: nullableText,
  sellableType: nullableText,
  sellableId: nullableText,
  purchaseState: nullableText,
  bulk: z.boolean(),
  restrictedToCountry: nullableText,
  expiresAt: nullableText,
  createdAt: nullableText,
});

/**
 * A Rails user holding the global `pro` role: Rails' own access decision
 * (`Ability#lesson_permissions` checks `is_pro?`). Cross-check only; grants nothing.
 */
const proHolderLine = z.object({
  kind: z.literal("pro_holder"),
  railsUserId: z.string().min(1),
  /** `GREATEST(current_sign_in_at, last_sign_in_at)` as a UTC date; null if never. */
  lastSignInOn: nullableText.default(null),
});

/**
 * A legacy subscription's place in Rails accounts, matched on the Stripe
 * customer inside the export SQL, so no Stripe id ever leaves Rails.
 */
const legacyAccountMatch = z.object({
  /** The legacy record stores a real Stripe customer. */
  stripeCustomerIdPresent: z.boolean(),
  /** Every Rails account with the same Stripe customer. Rails allows only one. */
  railsAccountIds: z.array(z.string().min(1)),
  /** One of those accounts has an account subscription in Rails, whatever its status. */
  accountSubscriptionOnRecord: z.boolean(),
  /** The legacy record stores a Stripe subscription id (almost none do). */
  stripeSubscriptionIdPresent: z.boolean(),
  /** Those accounts' subscription with the same Stripe subscription id, whatever its status. */
  railsAccountSubscriptionId: nullableText,
});

/**
 * Live legacy backing for `pro`: an active gift (`Gift.active`), membership of
 * an active managed subscription, or an active legacy subscription
 * (`Subscription.active`). Each grants all access while it is live.
 */
const backingGrantLine = z.object({
  kind: z.literal("backing_grant"),
  source: z.enum(["gift", "managed_subscription", "legacy_subscription"]),
  railsSourceId: z.string().min(1),
  railsUserId: z.string().min(1),
  /** Gifts only: claimed_at + COALESCE(duration_months, 12) months, UTC. */
  expiresAt: nullableText,
  /** Rails date for managed/legacy backing; managed requires a current paid-through date. */
  currentPeriodEnd: nullableText,
  heldReason: z
    .enum(["no_subscription", "cancelled", "no_period_end", "period_end_stale"])
    .nullable()
    .optional(),
  /** Legacy subscriptions only. Absent in v3 evidence; the v4 parser requires it. */
  accountMatch: legacyAccountMatch.nullable().optional(),
});

const manifestCounts = z.object({
  user: count,
  role_grant: count,
  basic_grant: count,
  subscription: count,
  purchase: count,
  pro_holder: count,
  backing_grant: count,
});

const manifestLine = z.object({
  kind: z.literal("manifest"),
  format: z.literal(RAILS_ACCESS_EXPORT_FORMAT),
  exportedAt: z.string(),
  counts: manifestCounts,
  /** Live backing for users Rails does not grant as pro: counted in SQL, never exported. */
  backedWithoutPro: z
    .object({ gift: count, managed_subscription: count, legacy_subscription: count })
    .optional(),
});

/** Shared validation only; recovery does not use the batch planner or store. */
export const railsAccessEvidenceSchema = z.strictObject({
  users: z.array(userLine),
  roleGrants: z.array(roleGrantLine),
  basicGrants: z.array(basicGrantLine),
  subscriptions: z.array(subscriptionLine),
  purchases: z.array(purchaseLine),
  proHolders: z.array(proHolderLine),
  backingGrants: z.array(backingGrantLine),
});

const exportLine = z.discriminatedUnion("kind", [
  userLine,
  roleGrantLine,
  basicGrantLine,
  subscriptionLine,
  purchaseLine,
  proHolderLine,
  backingGrantLine,
  manifestLine,
]);

export type RailsUser = z.infer<typeof userLine>;
export type RailsRoleGrant = z.infer<typeof roleGrantLine>;
export type RailsBasicGrant = z.infer<typeof basicGrantLine>;
export type RailsSubscription = z.infer<typeof subscriptionLine>;
export type RailsSubscriptionMember = z.infer<typeof subscriptionMember>;
export type RailsPurchase = z.infer<typeof purchaseLine>;
export type RailsProHolder = z.infer<typeof proHolderLine>;
export type RailsBackingGrant = z.infer<typeof backingGrantLine>;
export type RailsExportManifest = z.infer<typeof manifestLine>;

export interface RailsAccessExport {
  readonly sha256: string;
  readonly manifest: RailsExportManifest;
  readonly users: readonly RailsUser[];
  readonly roleGrants: readonly RailsRoleGrant[];
  readonly basicGrants: readonly RailsBasicGrant[];
  readonly subscriptions: readonly RailsSubscription[];
  readonly purchases: readonly RailsPurchase[];
  readonly proHolders: readonly RailsProHolder[];
  readonly backingGrants: readonly RailsBackingGrant[];
  /**
   * Rails user ids that grant lines reference but no user line carries (for
   * example a user row deleted under its gift). Held: granted nothing, and
   * their existing CourseBuilder rows are kept.
   */
  readonly orphanRailsUserIds: readonly string[];
}

export class RailsExportError extends Error {
  override readonly name = "RailsExportError";
}

/**
 * Parse and verify a Rails access export. Throws unless the manifest is the last
 * line and its counts match the lines read, so a truncated or partial export can
 * never turn into mass revocation.
 */
export function parseRailsAccessExport(text: string): RailsAccessExport {
  const sha256 = createHash("sha256").update(text).digest("hex");
  const users: RailsUser[] = [];
  const roleGrants: RailsRoleGrant[] = [];
  const basicGrants: RailsBasicGrant[] = [];
  const subscriptions: RailsSubscription[] = [];
  const purchases: RailsPurchase[] = [];
  const proHolders: RailsProHolder[] = [];
  const backingGrants: RailsBackingGrant[] = [];
  let manifest: RailsExportManifest | null = null;
  const lines = text.split("\n");

  for (const [index, raw] of lines.entries()) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (manifest) {
      throw new RailsExportError(`line ${index + 1}: data after the manifest line`);
    }

    let json: unknown;
    try {
      json = JSON.parse(trimmed);
    } catch {
      throw new RailsExportError(`line ${index + 1}: not valid JSON`);
    }
    const parsed = exportLine.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "invalid";
      throw new RailsExportError(`line ${index + 1}: ${where}`);
    }

    const line = parsed.data;
    switch (line.kind) {
      case "user":
        users.push(line);
        break;
      case "role_grant":
        roleGrants.push(line);
        break;
      case "basic_grant":
        basicGrants.push(line);
        break;
      case "subscription":
        subscriptions.push(line);
        break;
      case "purchase":
        purchases.push(line);
        break;
      case "pro_holder":
        proHolders.push(line);
        break;
      case "backing_grant":
        if (line.source === "legacy_subscription" && !line.accountMatch) {
          throw new RailsExportError(`line ${index + 1}: legacy_subscription without accountMatch`);
        }
        backingGrants.push(line);
        break;
      case "manifest":
        manifest = line;
        break;
    }
  }

  if (!manifest) {
    throw new RailsExportError("no manifest line: the export is incomplete or truncated");
  }

  const read = {
    user: users.length,
    role_grant: roleGrants.length,
    basic_grant: basicGrants.length,
    subscription: subscriptions.length,
    purchase: purchases.length,
    pro_holder: proHolders.length,
    backing_grant: backingGrants.length,
  };
  const kinds = [
    "user",
    "role_grant",
    "basic_grant",
    "subscription",
    "purchase",
    "pro_holder",
    "backing_grant",
  ] as const;
  for (const kind of kinds) {
    if (read[kind] !== manifest.counts[kind]) {
      throw new RailsExportError(
        `manifest says ${manifest.counts[kind]} ${kind} lines but the file has ${read[kind]}`,
      );
    }
  }

  const userIds = new Set<string>();
  for (const user of users) {
    if (userIds.has(user.railsUserId)) {
      throw new RailsExportError(`duplicate user line for Rails user ${user.railsUserId}`);
    }
    userIds.add(user.railsUserId);
  }
  const referenced = [
    ...roleGrants.map((grant) => grant.railsUserId),
    ...basicGrants.map((grant) => grant.railsUserId),
    ...purchases.map((purchase) => purchase.railsUserId),
    ...backingGrants.map((grant) => grant.railsUserId),
    ...subscriptions.flatMap((sub) => sub.members.map((member) => member.railsUserId)),
  ];
  const orphanRailsUserIds = [...new Set(referenced.filter((id) => !userIds.has(id)))].toSorted(
    (a, b) => Number(a) - Number(b) || a.localeCompare(b),
  );

  return {
    sha256,
    manifest,
    users,
    roleGrants,
    basicGrants,
    subscriptions,
    purchases,
    proHolders,
    backingGrants,
    orphanRailsUserIds,
  };
}

// ---------------------------------------------------------------------------
// Deterministic ids (identical to the July projection)

function authId(prefix: string, ...parts: Array<string | number>) {
  const input = parts.map((part) => String(part)).join(":");
  return `${prefix}_${createHash("sha1").update(input).digest("hex").slice(0, 32)}`;
}

export const projectionIds = {
  user: (railsUserId: string) => authId("eh_user", railsUserId),
  organization: (railsAccountId: string) => authId("eh_org", railsAccountId),
  membership: (railsAccountUserId: string) => authId("eh_orgmem", railsAccountUserId),
  roleMembership: (railsAccountId: string, railsUserId: string) =>
    authId("eh_orgmem", `role:${railsAccountId}:${railsUserId}`),
  product: (sellableType: string, sellableId: string) =>
    authId("eh_product", sellableType, sellableId),
  entitlement: (idempotencyKey: string) => authId("eh_entitlement", idempotencyKey),
};

export function normalizeEmail(value: string | null | undefined) {
  return (value ?? "").trim();
}

/** Mirrors the July projection's uniqueness key (MySQL `utf8mb4_0900_ai_ci`-like). */
export function emailUniquenessKey(value: string | null | undefined) {
  return normalizeEmail(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/** Rails `timestamp without time zone` columns hold UTC; json_build_object omits the offset. */
export function railsTimestampToIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const hasZone = /(?:z|[+-]\d{2}(?::?\d{2})?)$/i.test(value);
  const parsed = Date.parse(hasZone ? value : `${value.replace(" ", "T")}Z`);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

// MySQL TIMESTAMP ends in January 2038. Rails has far-future "effectively
// unexpired" purchases; the July projection stored those as no expiry.
const MAX_MYSQL_TIMESTAMP_MS = Date.UTC(2038, 0, 18, 23, 59, 59);

export function mysqlExpiryOrNull(iso: string | null): string | null {
  if (iso === null) return null;
  return Date.parse(iso) > MAX_MYSQL_TIMESTAMP_MS ? null : iso;
}

// ---------------------------------------------------------------------------
// CourseBuilder snapshot

export type JsonRecord = Record<string, unknown>;

export interface CbUser {
  readonly id: string;
  readonly email: string;
  readonly legacyRailsUserId: string | null;
  /**
   * Export emails MySQL's column collation says equal this user's email (the
   * store pairs them in SQL). Covers cases the JS key misses, such as `ß`/`ss`.
   */
  readonly matchedExportEmails: readonly string[];
}

export interface CbEntitlement {
  readonly id: string;
  readonly entitlementType: string;
  readonly userId: string | null;
  readonly organizationId: string | null;
  readonly organizationMembershipId: string | null;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly metadata: JsonRecord;
  /** ISO string or null. */
  readonly expiresAt: string | null;
  /** ISO string or null. */
  readonly deletedAt: string | null;
}

export interface CbMembership {
  readonly id: string;
  readonly organizationId: string | null;
  readonly userId: string;
  readonly role: string;
  readonly fields: JsonRecord;
}

/**
 * What the store read from CourseBuilder. `users` holds only users the export can
 * reference (by legacy Rails id or email). `entitlements` holds every live row
 * plus every soft-deleted row this delta owns.
 */
export interface CbSnapshot {
  readonly users: readonly CbUser[];
  /**
   * Export email -> its weight under the `egghead_User.email` column collation
   * (MySQL `WEIGHT_STRING`). Two emails with the same weight collide on the
   * unique key. Emails missing here fall back to `emailUniquenessKey`.
   */
  readonly exportEmailKeys: Readonly<Record<string, string>>;
  readonly entitlements: readonly CbEntitlement[];
  readonly memberships: readonly CbMembership[];
  readonly organizationIds: readonly string[];
  /**
   * Teams CourseBuilder adopted (`handed-over.ts`, ADR-0001 item 9, R5). The
   * import withholds every op in their organizations and their sources.
   */
  readonly handedOver: readonly HandedOverTeam[];
  /** Rails account subscriptions with a `GrantSubscriptionMap` row: the grant writer keeps their dates. */
  readonly mappedSourceIds: readonly string[];
  /**
   * Users whose Rails email in this export is an address an operator moved them
   * off (`db/member-email-changes.ts`). The import never puts it back.
   */
  readonly movedOffExportEmail: readonly string[];
  /** Who in the export is on the block list. The import changes nothing for them. */
  readonly blocked: BlockedPeople;
}

// ---------------------------------------------------------------------------
// Plan operations (JSON-serializable; dates are ISO strings)

export interface NewUser {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly role: string;
  readonly fields: JsonRecord;
  readonly emailVerified: string | null;
  readonly image: string | null;
  readonly createdAt: string | null;
}

export interface NewOrganization {
  readonly id: string;
  readonly name: string;
  readonly fields: JsonRecord;
  readonly createdAt: string | null;
}

export interface ExpectedMembership {
  readonly id: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly invitedById: string;
  readonly role: string;
  readonly fields: JsonRecord;
  readonly createdAt: string | null;
}

export interface ExpectedEntitlement {
  readonly id: string;
  readonly entitlementType: string;
  readonly userId: string | null;
  readonly organizationId: string | null;
  readonly organizationMembershipId: string | null;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly metadata: JsonRecord;
  readonly expiresAt: string | null;
  readonly createdAt: string | null;
}

export type DeltaOp =
  | {
      readonly kind: "user_create";
      readonly key: string;
      readonly railsUserId: string;
      readonly user: NewUser;
    }
  | {
      readonly kind: "user_link";
      readonly key: string;
      readonly userId: string;
      readonly railsUserId: string;
    }
  | {
      /** Rails is the source of truth for email until the flip. */
      readonly kind: "user_email_update";
      readonly key: string;
      readonly userId: string;
      readonly railsUserId: string;
      readonly email: string;
      readonly previousEmail: string;
    }
  | {
      readonly kind: "organization_create";
      readonly key: string;
      readonly organization: NewOrganization;
    }
  | {
      readonly kind: "membership_create" | "membership_update";
      readonly key: string;
      readonly membership: ExpectedMembership;
      readonly reasons: readonly string[];
    }
  | { readonly kind: "membership_revoke"; readonly key: string; readonly membershipId: string }
  | {
      readonly kind: "entitlement_grant" | "entitlement_extend" | "entitlement_update";
      readonly key: string;
      readonly entitlement: ExpectedEntitlement;
      readonly reasons: readonly string[];
    }
  | {
      readonly kind: "entitlement_revoke" | "entitlement_expire";
      readonly key: string;
      readonly entitlementId: string;
      /** Set when the person's account grant already pays for the same plan. */
      readonly reason?: typeof COVERED_BY_ACCOUNT_GRANT | undefined;
    };

export const COVERED_BY_ACCOUNT_GRANT = "covered_by_account_grant";
/** A managed grant dated because Rails no longer shows its team as paid. */
export const MANAGED_TEAM_NOT_PAID = "managed_team_not_paid";
/** A managed row that had no end gets one, or its end moves earlier: each needs an approval. */
export const MANAGED_FIRST_END = "managed_first_end";
export const MANAGED_EARLIER_END = "managed_earlier_end";

/** What a closed row says about who closed it and why. Giving it back removes both. */
export function revokedStamp(
  op: Extract<DeltaOp, { kind: "entitlement_revoke" | "entitlement_expire" }>,
) {
  if (op.kind === "entitlement_expire") {
    return { revokedBy: "rails_access_delta", revokedReason: "expired" };
  }
  return { revokedBy: "rails_access_delta", revokedReason: op.reason ?? "not_granted_by_rails" };
}

export type DeltaOpKind = DeltaOp["kind"];

export const DELTA_OP_KINDS: readonly DeltaOpKind[] = [
  "user_create",
  "user_email_update",
  "user_link",
  "organization_create",
  "membership_create",
  "membership_update",
  "entitlement_grant",
  "entitlement_extend",
  "entitlement_update",
  "membership_revoke",
  "entitlement_revoke",
  "entitlement_expire",
];

// Grants land before revokes so a crash mid-apply never removes access first.
const PHASE: Record<DeltaOpKind, number> = {
  user_create: 1,
  user_email_update: 1,
  user_link: 1,
  organization_create: 2,
  membership_create: 3,
  membership_update: 3,
  entitlement_grant: 4,
  entitlement_extend: 4,
  entitlement_update: 4,
  membership_revoke: 5,
  entitlement_revoke: 6,
  entitlement_expire: 6,
};

/**
 * The reason on a grant that ends when the plan's open grants end. The apply reads
 * those again under a lock: a renewal may have moved them, and this row with them
 * only if it was there.
 */
export const PLAN_END = "plan_end";

function opKey(kind: DeltaOpKind, id: string) {
  return `${PHASE[kind]}:${kind}:${id}`;
}

// ---------------------------------------------------------------------------
// Identity

export type IdentityOutcome =
  | {
      readonly kind: "matched";
      readonly userId: string;
      /** Rails email to write when CourseBuilder's differs under the collation. */
      readonly emailUpdate: { readonly from: string; readonly to: string } | null;
      /** The Rails email belongs to another user; the stale email is kept. */
      readonly emailHeld: boolean;
    }
  | { readonly kind: "linked"; readonly userId: string }
  | { readonly kind: "created"; readonly userId: string; readonly user: NewUser }
  | {
      readonly kind: "unresolved";
      readonly reason: "empty_email" | "duplicate_rails_email" | "email_owned_by_other_rails_user";
    };

function displayName(user: RailsUser) {
  return [user.firstName, user.lastName]
    .map((part) => (part ?? "").trim())
    .filter(Boolean)
    .join(" ");
}

function compact(record: Record<string, unknown>): JsonRecord {
  const result: JsonRecord = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/** Shared exact importer user shape; callers must authorize identity creation separately. */
export function newUserRow(user: RailsUser): NewUser {
  return {
    id: projectionIds.user(user.railsUserId),
    email: normalizeEmail(user.email),
    name: displayName(user),
    role: user.isBanned ? "banned" : "user",
    fields: {
      source: "rails_access_delta",
      legacyRailsUserId: user.railsUserId,
      isBanned: user.isBanned,
      signInCount: user.signInCount,
      hasAuthenticationToken: user.hasAuthenticationToken,
    },
    emailVerified: railsTimestampToIso(user.confirmedAt),
    image: user.avatarUrl,
    createdAt: railsTimestampToIso(user.createdAt),
  };
}

/** The unique-key identity of an email: the column collation's weight when known. */
export function emailKeyFor(snapshot: Pick<CbSnapshot, "exportEmailKeys">) {
  return (email: string | null | undefined) => {
    const normalized = normalizeEmail(email);
    const weight = snapshot.exportEmailKeys[normalized];
    return weight === undefined ? emailUniquenessKey(normalized) : `weight:${weight}`;
  };
}

/**
 * Match by legacy Rails id, then by email; Rails id order decides email
 * collisions. Emails compare under the column collation (`exportEmailKeys`), so
 * two Rails users MySQL would treat as one email never both become creates.
 */
export function resolveIdentities(
  railsExport: Pick<RailsAccessExport, "users">,
  snapshot: Pick<CbSnapshot, "users" | "exportEmailKeys" | "movedOffExportEmail">,
): Map<string, IdentityOutcome> {
  const movedOff = new Set(snapshot.movedOffExportEmail);
  const keyFor = emailKeyFor(snapshot);
  const byRailsId = new Map<string, CbUser>();
  const byEmail = new Map<string, CbUser>();
  const keysOf = (user: CbUser) => [
    keyFor(user.email),
    ...user.matchedExportEmails.map((email) => keyFor(email)),
  ];
  for (const user of snapshot.users) {
    if (user.legacyRailsUserId) byRailsId.set(user.legacyRailsUserId, user);
    for (const key of keysOf(user)) byEmail.set(key, user);
  }

  const ordered = railsExport.users.toSorted(
    (a, b) =>
      Number(a.railsUserId) - Number(b.railsUserId) || a.railsUserId.localeCompare(b.railsUserId),
  );
  const claimedEmail = new Set<string>();
  const outcomes = new Map<string, IdentityOutcome>();

  // Pass 1: legacy-id matches claim their CourseBuilder emails first.
  const drifted: { user: RailsUser; matched: CbUser }[] = [];
  for (const user of ordered) {
    // A legacy link is not evidence for a missing Rails source address.
    if (user.email === null || !normalizeSuppressionEmail(user.email)) {
      outcomes.set(user.railsUserId, { kind: "unresolved", reason: "empty_email" });
      continue;
    }
    const matched = byRailsId.get(user.railsUserId);
    if (!matched) continue;
    const ownKeys = keysOf(matched);
    for (const key of ownKeys) claimedEmail.add(key);
    const railsEmail = normalizeEmail(user.email);
    if (railsEmail && !ownKeys.includes(keyFor(railsEmail))) drifted.push({ user, matched });
    outcomes.set(user.railsUserId, {
      kind: "matched",
      userId: matched.id,
      emailUpdate: null,
      emailHeld: false,
    });
  }

  // Pass 1b: a matched user whose Rails email changed takes the Rails email,
  // unless another user (CourseBuilder or Rails) already holds it, or a recorded
  // email change moved the user off it.
  for (const { user, matched } of drifted) {
    const railsEmail = normalizeEmail(user.email);
    const key = keyFor(railsEmail);
    const holder = byEmail.get(key);
    const held =
      claimedEmail.has(key) ||
      (holder !== undefined && holder.id !== matched.id) ||
      movedOff.has(matched.id);
    if (!held) claimedEmail.add(key);
    outcomes.set(user.railsUserId, {
      kind: "matched",
      userId: matched.id,
      emailUpdate: held ? null : { from: matched.email, to: railsEmail },
      emailHeld: held,
    });
  }

  for (const user of ordered) {
    if (outcomes.has(user.railsUserId)) continue;
    const email = normalizeEmail(user.email);
    if (!email) {
      outcomes.set(user.railsUserId, { kind: "unresolved", reason: "empty_email" });
      continue;
    }
    const key = keyFor(email);
    if (claimedEmail.has(key)) {
      const holder = byEmail.get(key);
      outcomes.set(user.railsUserId, {
        kind: "unresolved",
        reason: holder?.legacyRailsUserId
          ? "email_owned_by_other_rails_user"
          : "duplicate_rails_email",
      });
      continue;
    }
    claimedEmail.add(key);
    const existing = byEmail.get(key);
    if (existing) {
      outcomes.set(
        user.railsUserId,
        existing.legacyRailsUserId
          ? { kind: "unresolved", reason: "email_owned_by_other_rails_user" }
          : { kind: "linked", userId: existing.id },
      );
      continue;
    }
    // Intended even at an address a recorded change moved a member off: this is
    // someone Rails signed up there since, and they must get what they paid for.
    const row = newUserRow(user);
    outcomes.set(user.railsUserId, { kind: "created", userId: row.id, user: row });
  }

  return outcomes;
}

function push(index: Map<string, string[]>, key: string, userId: string) {
  index.set(key, [...(index.get(key) ?? []), userId]);
}

/**
 * Every CourseBuilder account of these people: by Rails id, and by the address
 * Rails has for them. Usually one. When there are two, they may sign in with either.
 * With `identities`, also the one the plan matched or makes for them.
 */
export function accountsOf(
  railsExport: Pick<RailsAccessExport, "users">,
  snapshot: Pick<CbSnapshot, "users" | "exportEmailKeys">,
  railsUserIds: ReadonlySet<string>,
  identities: ReadonlyMap<string, IdentityOutcome> = new Map(),
): ReadonlyMap<string, ReadonlySet<string>> {
  const keyFor = emailKeyFor(snapshot);
  const byRailsId = new Map<string, string[]>();
  const byEmail = new Map<string, string[]>();
  for (const user of snapshot.users) {
    if (user.legacyRailsUserId !== null) push(byRailsId, user.legacyRailsUserId, user.id);
    const keys = new Set([user.email, ...user.matchedExportEmails].map((email) => keyFor(email)));
    for (const key of keys) push(byEmail, key, user.id);
  }
  const emails = new Map(railsExport.users.map((user) => [user.railsUserId, user.email]));
  return new Map(
    [...railsUserIds].map((id) => {
      const email = normalizeEmail(emails.get(id));
      const matched = email === "" ? [] : (byEmail.get(keyFor(email)) ?? []);
      const identity = identities.get(id);
      const resolved =
        identity === undefined || identity.kind === "unresolved" ? [] : [identity.userId];
      return [id, new Set([...(byRailsId.get(id) ?? []), ...matched, ...resolved])];
    }),
  );
}

/**
 * The same accounts without the ones linked to another Rails id. Such an account is
 * that person's, whatever address it has: what it can do says nothing about these.
 */
export function ownAccounts(
  accounts: ReadonlyMap<string, ReadonlySet<string>>,
  snapshot: Pick<CbSnapshot, "users">,
): ReadonlyMap<string, ReadonlySet<string>> {
  const linkedTo = new Map(snapshot.users.map((user) => [user.id, user.legacyRailsUserId]));
  return new Map(
    [...accounts].map(([railsUserId, userIds]) => [
      railsUserId,
      new Set(
        [...userIds].filter((userId) => (linkedTo.get(userId) ?? railsUserId) === railsUserId),
      ),
    ]),
  );
}

const textOrNull = (value: unknown) => (typeof value === "string" ? value : null);

/** Whom an op writes for. All null for an organization's own row, and for closing a row. */
export function opPerson(op: DeltaOp): {
  readonly userId: string | null;
  readonly railsUserId: string | null;
} {
  switch (op.kind) {
    case "user_create":
      return { userId: op.user.id, railsUserId: op.railsUserId };
    case "user_link":
    case "user_email_update":
      return { userId: op.userId, railsUserId: op.railsUserId };
    case "membership_create":
    case "membership_update":
      return {
        userId: op.membership.userId,
        railsUserId: textOrNull(op.membership.fields["legacyRailsUserId"]),
      };
    case "entitlement_grant":
    case "entitlement_extend":
    case "entitlement_update":
      return {
        userId: op.entitlement.userId,
        railsUserId: textOrNull(op.entitlement.metadata["railsUserId"]),
      };
    case "organization_create":
    case "membership_revoke":
    case "entitlement_revoke":
    case "entitlement_expire":
      return { userId: null, railsUserId: null };
    default:
      // Doesn't compile when a new kind of op doesn't say above whom it writes for.
      return op satisfies never;
  }
}

/** The grant or seat an op writes. Null for an account or an organization. */
export function opRow(
  op: DeltaOp,
): { readonly table: "entitlement" | "membership"; readonly id: string } | null {
  if ("entitlementId" in op) return { table: "entitlement", id: op.entitlementId };
  if ("entitlement" in op) return { table: "entitlement", id: op.entitlement.id };
  if ("membershipId" in op) return { table: "membership", id: op.membershipId };
  if ("membership" in op) return { table: "membership", id: op.membership.id };
  return null;
}

/** The export as if these people weren't in it. Their teams stay, with everybody else. */
export function withoutPeople(
  railsExport: RailsAccessExport,
  railsUserIds: ReadonlySet<string>,
): RailsAccessExport {
  if (railsUserIds.size === 0) return railsExport;
  const kept = <T extends { readonly railsUserId: string }>(lines: readonly T[]) =>
    lines.filter((line) => !railsUserIds.has(line.railsUserId));
  return {
    ...railsExport,
    users: kept(railsExport.users),
    roleGrants: kept(railsExport.roleGrants),
    basicGrants: kept(railsExport.basicGrants),
    subscriptions: railsExport.subscriptions.map((sub) =>
      sub.members.some((member) => railsUserIds.has(member.railsUserId))
        ? Object.assign({}, sub, { members: kept(sub.members) })
        : sub,
    ),
    purchases: kept(railsExport.purchases),
    proHolders: kept(railsExport.proHolders),
    backingGrants: kept(railsExport.backingGrants),
  };
}

/**
 * People `pnpm old-team:member` put on an old team or took off one. Rails doesn't know
 * of it, so the export says the opposite. Somebody the export shows as deleted in Rails
 * isn't kept: Rails grants them nothing, and neither does the import.
 */
export function changedByHandPeople(
  railsExport: Pick<RailsAccessExport, "users" | "orphanRailsUserIds">,
  snapshot: Pick<CbSnapshot, "users" | "memberships" | "exportEmailKeys">,
): ReadonlySet<string> {
  const marked = snapshot.memberships.filter((row) => changedByHand(row.fields));
  if (marked.length === 0) return new Set();
  const accounts = new Set(marked.map((row) => row.userId));
  const named = new Set(marked.map((row) => row.fields["legacyRailsUserId"]));
  const linked = snapshot.users.flatMap((user) =>
    accounts.has(user.id) ? [user.legacyRailsUserId] : [],
  );
  // The export has a line only for people Rails still gives something, so somebody who has
  // nothing but this team can be missing from it. Their row or their account names them.
  const everybody = new Set([
    ...railsExport.users.map((user) => user.railsUserId),
    ...[...named, ...linked].filter((id) => typeof id === "string"),
  ]);
  const theirs = [...ownAccounts(accountsOf(railsExport, snapshot, everybody), snapshot)].flatMap(
    ([railsUserId, userIds]) =>
      named.has(railsUserId) || [...userIds].some((userId) => accounts.has(userId))
        ? [railsUserId]
        : [],
  );
  const orphans = new Set(railsExport.orphanRailsUserIds);
  return new Set(theirs.filter((railsUserId) => !orphans.has(railsUserId)));
}

/** Everybody the import leaves as they are, with every row and seat they have. */
export const heldPeople = (
  railsExport: Pick<RailsAccessExport, "users" | "orphanRailsUserIds">,
  snapshot: Pick<CbSnapshot, "users" | "memberships" | "exportEmailKeys" | "blocked">,
): ReadonlySet<string> =>
  new Set([...snapshot.blocked.railsUserIds, ...changedByHandPeople(railsExport, snapshot)]);

/** Identity outcomes a person must resolve: they fail the gate. */
export function identityConflicts(identities: ReadonlyMap<string, IdentityOutcome>) {
  let duplicateEmail = 0;
  let emailOwnedByOtherRailsUser = 0;
  let emailUpdateHeld = 0;
  for (const outcome of identities.values()) {
    if (outcome.kind === "matched" && outcome.emailHeld) emailUpdateHeld++;
    if (outcome.kind !== "unresolved") continue;
    if (outcome.reason === "duplicate_rails_email") duplicateEmail++;
    if (outcome.reason === "email_owned_by_other_rails_user") emailOwnedByOtherRailsUser++;
  }
  return {
    duplicateEmail,
    emailOwnedByOtherRailsUser,
    emailUpdateHeld,
    total: duplicateEmail + emailOwnedByOtherRailsUser + emailUpdateHeld,
  };
}

function resolvedUserId(identities: ReadonlyMap<string, IdentityOutcome>, railsUserId: string) {
  const outcome = identities.get(railsUserId);
  return outcome && outcome.kind !== "unresolved" ? outcome.userId : null;
}

// ---------------------------------------------------------------------------
// Expected projection

export interface PolicyCounts {
  bulkPlaylistPurchases: number;
  countryRestrictedPlaylistPurchases: number;
  membersWithoutMemberRole: number;
  subscriptionsWithoutAccount: number;
  purchasesWithoutSellable: number;
  /** Purchases from another Skill Recordings site sharing Rails; never granted. */
  otherTenantPurchases: number;
  unresolvedGrantRows: number;
  /** Projected backed-`pro` and bare-active rows per source type (each alarms on growth). */
  backingGrants: Record<GatedSourceType, number>;
}

export interface ExpectedProjection {
  readonly entitlements: Map<string, ExpectedEntitlement>;
  readonly memberships: Map<string, ExpectedMembership>;
  readonly organizations: Map<string, NewOrganization>;
  readonly policy: PolicyCounts;
  /** The team's own row of each plan Rails shows no paid time on. */
  readonly unpaidTeamIds: ReadonlySet<string>;
}

function roleEntitlement(grant: RailsRoleGrant, userId: string): ExpectedEntitlement {
  const key = `rails_user_role:${grant.roleName}:${grant.railsUserId}`;
  const lifetime = grant.roleName === "lifetime_subscriber" || grant.roleName === "VIP";
  return {
    id: projectionIds.entitlement(key),
    entitlementType: lifetime ? LIFETIME_TYPE : STAFF_TYPE,
    userId,
    organizationId: null,
    organizationMembershipId: null,
    sourceType: ROLE_SOURCE_TYPE,
    sourceId: `${grant.roleName}:${grant.railsUserId}`,
    metadata: {
      idempotencyKey: key,
      source: "special_role",
      roleName: grant.roleName,
      railsUserId: grant.railsUserId,
      accessReason:
        grant.roleName === "lifetime_subscriber" ? "lifetime_subscriber_role" : "special_role",
    },
    expiresAt: null,
    createdAt: null,
  };
}

function basicEntitlement(grant: RailsBasicGrant, userId: string): ExpectedEntitlement {
  const key = `${BASIC_SOURCE_TYPE}:${grant.railsUserId}`;
  return {
    id: projectionIds.entitlement(key),
    entitlementType: BASIC_ENTITLEMENT_TYPE,
    userId,
    organizationId: null,
    organizationMembershipId: null,
    sourceType: BASIC_SOURCE_TYPE,
    sourceId: grant.railsUserId,
    metadata: {
      idempotencyKey: key,
      source: "legacy_basic_role",
      roleName: "basic",
      railsUserId: grant.railsUserId,
      accessReason: "legacy_basic_role",
      accessLaw: BASIC_ACCESS_LAW,
      identityRolePreserved: false,
      defaultGrant: true,
    },
    expiresAt: null,
    createdAt: null,
  };
}

function backingKey(grant: Pick<RailsBackingGrant, "source" | "railsSourceId" | "railsUserId">) {
  return `${BACKING_SOURCE_TYPES[grant.source]}:${grant.railsSourceId}:${grant.railsUserId}`;
}

const accountSeatKey = (planId: string, membershipId: string) =>
  `rails_account_subscription:${planId}:membership:${membershipId}:${ALL_ACCESS_TYPE}`;
const memberMembershipId = (railsAccountId: string, member: RailsSubscriptionMember) =>
  member.railsAccountUserId
    ? projectionIds.membership(member.railsAccountUserId)
    : projectionIds.roleMembership(railsAccountId, member.railsUserId);

/** The CourseBuilder row id of a managed team member's grant. */
export function managedRowId(
  grant: Pick<RailsBackingGrant, "railsSourceId" | "railsUserId">,
): string {
  return projectionIds.entitlement(backingKey({ source: "managed_subscription", ...grant }));
}

/** The CourseBuilder row id of a legacy subscription's grant. */
export function legacyEntitlementId(
  grant: Pick<RailsBackingGrant, "railsSourceId" | "railsUserId">,
): string {
  return projectionIds.entitlement(
    backingKey({
      source: "legacy_subscription",
      railsSourceId: grant.railsSourceId,
      railsUserId: grant.railsUserId,
    }),
  );
}

/** An account grant ending this soon after the export does not replace a live legacy grant. */
export const COVER_MARGIN_MS = 86_400_000;

/** Why a legacy subscription is not covered by the account grant beside it. */
export type LegacyAccountReviewReason =
  | "no_stripe_customer"
  | "different_customer"
  | "shared_customer"
  | "different_subscription"
  | "account_plan_ended"
  | "several_running_plans"
  | "handed_over"
  | "no_seat"
  | "account_plan_not_paid"
  | "ends_within_a_day";

/** A legacy subscription the plan leaves alone, or does not give, for a person to look at. */
export interface LegacyAccountReview {
  readonly railsSourceId: string;
  readonly railsUserId: string;
  readonly reason: LegacyAccountReviewReason;
  /**
   * `kept`: the row is live and stays. `granted`: no live row, and the plan
   * gives it. `not_given`: no live row, and a person has to check Stripe first.
   * `given_by_name`: checked, and named with `--give-legacy-grant`.
   */
  readonly row: "kept" | "granted" | "not_given" | "given_by_name";
  /** The account subscription the record names, or else every running one of that customer. */
  readonly railsAccountSubscriptionIds: readonly string[];
  /** What the checker has to look at besides the account plan the reason is about. */
  readonly alsoCheck: readonly LegacyAlsoCheck[];
}

/**
 * `names_another_subscription`: the record names a Stripe subscription that is
 * none of the customer's account plans, so they may pay for that one.
 * `coursebuilder_team`: CourseBuilder owns the account's team, so what Rails
 * says about its plan can be old.
 */
export type LegacyAlsoCheck = "names_another_subscription" | "coursebuilder_team";

/** A legacy subscription whose plan the person's account grant already pays for. */
export interface CoveredLegacyGrant {
  readonly entitlementId: string;
  readonly railsSourceId: string;
  readonly railsUserId: string;
  readonly railsAccountSubscriptionId: string;
  readonly accountGrantEndsAt: string;
}

/**
 * A legacy row in CourseBuilder: there and open, closed because an account
 * grant paid for the same plan, closed for another reason, or never made.
 */
export type LegacyRowState = "live" | "covered" | "closed" | "none";

export function legacyRowState(
  rows: readonly { readonly deletedAt: string | null; readonly metadata: JsonRecord }[],
): LegacyRowState {
  if (rows.length === 0) return "none";
  if (rows.some((row) => row.deletedAt === null)) return "live";
  return rows.some((row) => row.metadata["revokedReason"] === COVERED_BY_ACCOUNT_GRANT)
    ? "covered"
    : "closed";
}

/** How the not-given list and `--give-legacy-grant` name a legacy grant. */
export function legacyGrantName(grant: {
  readonly railsSourceId: string;
  readonly railsUserId: string;
}): string {
  return `${grant.railsSourceId}:${grant.railsUserId}`;
}

/** CourseBuilder's side of the account-grant match. */
export interface LegacyCoverContext {
  readonly rowState: (entitlementId: string) => LegacyRowState;
  /** Teams CourseBuilder owns: the import does not write their account grants. */
  readonly handedOver: CbSnapshot["handedOver"];
  /** `legacyGrantName`s a person checked in Stripe: these people pay through the old plan. */
  readonly give?: ReadonlySet<string>;
  /**
   * When this person's own access from the plan ends after this import, for a plan
   * whose date isn't Rails' to give (`writer-plans.ts`). Null: they have none.
   * Undefined: ask Rails.
   */
  readonly accountPlanEnd?: (planId: string, railsUserId: string) => string | null | undefined;
}

/**
 * One access grant per plan. Rails can hold the same plan twice: an old legacy
 * subscription and an account subscription on the same Stripe customer. The
 * legacy grant has no end date, so it would keep Pro open after a cancel.
 *
 * It is covered, and not granted, only when that customer has exactly one
 * running account subscription, the person holds a seat on it, and that seat
 * gives access now. A live legacy row also needs the account grant to last
 * more than `COVER_MARGIN_MS`, so nobody loses access on the day it goes.
 *
 * A live row that isn't covered is always kept. Without a live row, two cases
 * are not given until a person has checked Stripe, because the grant would
 * never end: a row that was closed as covered, whatever the match says now;
 * and a customer whose account subscription ended or isn't paid.
 */
export function splitLegacyByAccountGrant(
  railsExport: Pick<
    RailsAccessExport,
    | "backingGrants"
    | "proHolders"
    | "roleGrants"
    | "basicGrants"
    | "subscriptions"
    | "orphanRailsUserIds"
  >,
  nowMs: number,
  context: LegacyCoverContext,
) {
  const proEligible = railsProEligible(railsExport);
  const orphans = new Set(railsExport.orphanRailsUserIds);
  const adoptedOrganizations = new Set(context.handedOver.map((team) => team.organizationId));
  const adoptedSources = new Set(context.handedOver.map((team) => team.sourceId));
  const running = new Map<string, RailsSubscription[]>();
  /** Seats by Rails user: whether any of their accounts stores a Stripe customer. */
  const seatHasCustomer = new Map<string, boolean>();
  for (const sub of railsExport.subscriptions) {
    if (sub.railsAccountId !== null) {
      running.set(sub.railsAccountId, [...(running.get(sub.railsAccountId) ?? []), sub]);
    }
    for (const member of sub.members) {
      if (!member.hasMemberRole) continue;
      const before = seatHasCustomer.get(member.railsUserId) ?? false;
      seatHasCustomer.set(member.railsUserId, before || sub.stripeCustomerIdPresent);
    }
  }
  const rest: RailsBackingGrant[] = [];
  /** Named by a person: granted even when the period end looks stale. */
  const given: RailsBackingGrant[] = [];
  const covered: { readonly entry: CoveredLegacyGrant; readonly grant: RailsBackingGrant }[] = [];
  const review: LegacyAccountReview[] = [];
  for (const grant of railsExport.backingGrants) {
    const match = grant.accountMatch;
    if (
      grant.source !== "legacy_subscription" ||
      !match ||
      !proEligible.has(grant.railsUserId) ||
      orphans.has(grant.railsUserId)
    ) {
      rest.push(grant);
      continue;
    }
    const entitlementId = projectionIds.entitlement(backingKey(grant));
    const row = context.rowState(entitlementId);
    // Every running plan of that Stripe customer, on any account.
    const plans = match.railsAccountIds.flatMap((id) => running.get(id) ?? []);
    const plan = plans.length === 1 ? plans[0] : undefined;
    const writerEnd = (sub: RailsSubscription) =>
      context.accountPlanEnd?.(sub.railsAccountSubscriptionId, grant.railsUserId);
    const givesAccessNow = (sub: RailsSubscription) => {
      const end = writerEnd(sub);
      return end === undefined ? subscriptionPaidThrough(sub, nowMs) : end !== null;
    };
    const planWriterEnd = plan === undefined ? null : writerEnd(plan);
    const endsAt =
      planWriterEnd === undefined ? railsTimestampToIso(plan?.currentPeriodEnd) : planWriterEnd;
    const seatCustomer = seatHasCustomer.get(grant.railsUserId);
    const onRecord = match.railsAccountIds.length > 0 && match.accountSubscriptionOnRecord;
    const reason = ((): LegacyAccountReviewReason | null => {
      if (!onRecord) {
        return match.stripeCustomerIdPresent && seatCustomer !== false
          ? "different_customer"
          : "no_stripe_customer";
      }
      // The old record names one of the customer's account subscriptions: that
      // one decides whether the plan still runs and is paid.
      const named =
        match.railsAccountSubscriptionId === null
          ? plans
          : plans.filter(
              (sub) => sub.railsAccountSubscriptionId === match.railsAccountSubscriptionId,
            );
      if (named.length === 0) return "account_plan_ended";
      if (!named.some(givesAccessNow)) return "account_plan_not_paid";
      if (match.railsAccountIds.length > 1) return "shared_customer";
      if (plan === undefined) return "several_running_plans";
      // A stored id that is no account subscription of theirs is a plan of its own.
      if (match.stripeSubscriptionIdPresent && match.railsAccountSubscriptionId === null) {
        return "different_subscription";
      }
      if (
        adoptedSources.has(plan.railsAccountSubscriptionId) ||
        adoptedOrganizations.has(projectionIds.organization(plan.railsAccountId ?? ""))
      ) {
        return "handed_over";
      }
      const seated = plan.members.some(
        (member) => member.hasMemberRole && member.railsUserId === grant.railsUserId,
      );
      if (!seated) return "no_seat";
      const lastsPastMargin = endsAt !== null && Date.parse(endsAt) > nowMs + COVER_MARGIN_MS;
      return row === "live" && !lastsPastMargin ? "ends_within_a_day" : null;
    })();
    if (reason === null && plan !== undefined && endsAt !== null) {
      covered.push({
        grant,
        entry: {
          entitlementId,
          railsSourceId: grant.railsSourceId,
          railsUserId: grant.railsUserId,
          railsAccountSubscriptionId: plan.railsAccountSubscriptionId,
          accountGrantEndsAt: endsAt,
        },
      });
      continue;
    }
    const ownSubscription =
      match.stripeSubscriptionIdPresent && match.railsAccountSubscriptionId === null;
    const accountSubscriptionIds =
      match.railsAccountSubscriptionId === null
        ? plans.map((sub) => sub.railsAccountSubscriptionId).toSorted()
        : [match.railsAccountSubscriptionId];
    const ownedTeam =
      match.railsAccountIds.some((id) =>
        adoptedOrganizations.has(projectionIds.organization(id)),
      ) || accountSubscriptionIds.some((id) => adoptedSources.has(id));
    const list = (outcome: LegacyAccountReview["row"]) => {
      if (reason === null) return;
      review.push({
        railsSourceId: grant.railsSourceId,
        railsUserId: grant.railsUserId,
        reason,
        row: outcome,
        railsAccountSubscriptionIds: accountSubscriptionIds,
        alsoCheck: [
          ...(ownSubscription ? (["names_another_subscription"] as const) : []),
          ...(ownedTeam ? (["coursebuilder_team"] as const) : []),
        ],
      });
    };
    const withheld =
      row === "covered" ||
      (row !== "live" && (reason === "account_plan_ended" || reason === "account_plan_not_paid"));
    // Named and already given: still the person's decision, so a resume and the
    // check after the apply agree with the plan.
    if ((withheld || row === "live") && context.give?.has(legacyGrantName(grant))) {
      list(row === "live" ? "kept" : "given_by_name");
      given.push(grant);
      continue;
    }
    if (withheld) {
      list("not_given");
      continue;
    }
    // A plan of its own is worth a look only beside a seat on another plan.
    if (onRecord || seatCustomer !== undefined) list(row === "live" ? "kept" : "granted");
    rest.push(grant);
  }
  return { rest, given, covered, review };
}

/** Days past its period end after which a legacy subscription is held, not granted. */
export const DEFAULT_LEGACY_STALE_DAYS = 45;

/** A legacy subscription held because Stripe stopped renewing it (or never dated it). */
export interface HeldLegacySubscription {
  readonly railsSourceId: string;
  readonly railsUserId: string;
  readonly currentPeriodEnd: string | null;
  readonly reason: "period_end_stale" | "no_period_end" | "no_subscription" | "cancelled";
}

/** An existing managed grant that takes its unpaid team's last paid-to date as its end. */
export interface EndedManagedGrant extends HeldLegacySubscription {
  readonly entitlementId: string;
  readonly expiresAt: string;
}

/** A managed grant whose paid-to date is too late to store, so it would never end. */
export type EndlessManagedGrant = Pick<
  EndedManagedGrant,
  "railsSourceId" | "railsUserId" | "currentPeriodEnd" | "entitlementId"
>;

/** A managed grant and its end. `in_grace`: past the paid-to day, inside the days after it. */
export type ManagedEnd = Omit<EndedManagedGrant, "reason"> & {
  readonly reason: HeldLegacySubscription["reason"] | "paid" | "in_grace";
};

/**
 * Days a managed team that hasn't cancelled keeps access after its paid-to day.
 * Only an import moves the end forward when the team pays, and imports are run
 * by hand. Rails doesn't cut a late team off either, so a renewal we haven't
 * imported yet must not cost paying members their access.
 */
export const MANAGED_GRACE_DAYS = 30;

/**
 * When a managed team's grants end: after its paid-to day, plus the grace
 * unless the team cancelled. Rails stores that date without a time, and the
 * whole day counts, in UTC. Null when there is no usable date.
 */
export function managedAccessEnd(
  grant: Pick<RailsBackingGrant, "currentPeriodEnd" | "heldReason">,
): string | null {
  const iso = railsTimestampToIso(grant.currentPeriodEnd);
  if (iso === null) return null;
  const days = 1 + (grant.heldReason === "cancelled" ? 0 : MANAGED_GRACE_DAYS);
  const startOfDay = Date.parse(`${iso.slice(0, 10)}T00:00:00.000Z`);
  return mysqlExpiryOrNull(new Date(startOfDay + days * 86_400_000).toISOString());
}

/**
 * Rails users whose lessons Rails unlocks as pro today: the global `pro` role,
 * or a role `Ability#lesson_permissions` treats the same (`is_basic?`,
 * `is_instructor?` and the other special roles the export carries).
 */
export function railsProEligible(
  railsExport: Pick<RailsAccessExport, "proHolders" | "roleGrants" | "basicGrants">,
): ReadonlySet<string> {
  return new Set([
    ...railsExport.proHolders.map((holder) => holder.railsUserId),
    ...railsExport.roleGrants.map((grant) => grant.railsUserId),
    ...railsExport.basicGrants.map((grant) => grant.railsUserId),
  ]);
}

/**
 * Split backing into what grants, what is held and what only counts. Backing
 * grants only users Rails grants as pro today (`railsProEligible`): it explains
 * the grant and sets its expiry, it never widens it. Backing for anyone else
 * is `withoutPro` (counted, not granted). A pro-eligible legacy subscription
 * whose `currentPeriodEnd` is more than `staleDays` before `nowMs` (or
 * missing) is held: Rails' active scope only checks `cancelled_on` and
 * `willCancelAfterPeriod`, so a subscription Stripe stopped renewing without a
 * cancel still looks active.
 */
export function partitionBackingGrants(
  grants: readonly RailsBackingGrant[],
  proEligible: ReadonlySet<string>,
  nowMs: number,
  staleDays: number = DEFAULT_LEGACY_STALE_DAYS,
) {
  const cutoffMs = nowMs - staleDays * 86_400_000;
  const live: RailsBackingGrant[] = [];
  const held: HeldLegacySubscription[] = [];
  const heldManaged: HeldLegacySubscription[] = [];
  const withoutPro: RailsBackingGrant[] = [];
  for (const grant of grants) {
    if (!proEligible.has(grant.railsUserId)) {
      withoutPro.push(grant);
      continue;
    }
    if (grant.source === "managed_subscription") {
      const end = railsTimestampToIso(grant.currentPeriodEnd);
      const accessEnd = managedAccessEnd(grant);
      const heldReason = grant.heldReason ?? null;
      // Rails calls a team stale the day after its date; here the grace decides.
      const onlyLate = heldReason === null || heldReason === "period_end_stale";
      const inTime = onlyLate && (accessEnd === null || Date.parse(accessEnd) > nowMs);
      const reason =
        end === null
          ? (heldReason ?? "no_period_end")
          : inTime
            ? null
            : (heldReason ?? "period_end_stale");
      if (reason)
        heldManaged.push({
          railsSourceId: grant.railsSourceId,
          railsUserId: grant.railsUserId,
          currentPeriodEnd: end,
          reason,
        });
      else live.push(grant);
      continue;
    }
    if (grant.source !== "legacy_subscription") {
      live.push(grant);
      continue;
    }
    const iso = railsTimestampToIso(grant.currentPeriodEnd);
    const endMs = iso === null ? Number.NaN : Date.parse(iso);
    if (Number.isNaN(endMs) || endMs < cutoffMs) {
      held.push({
        railsSourceId: grant.railsSourceId,
        railsUserId: grant.railsUserId,
        currentPeriodEnd: iso,
        reason: Number.isNaN(endMs) ? "no_period_end" : "period_end_stale",
      });
    } else {
      live.push(grant);
    }
  }
  return { live, held, heldManaged, withoutPro };
}

/**
 * Users the export grants all access without needing `pro`: special roles,
 * `basic`, `account_member` seats, membership purchases and live backing.
 */
export function exportProEquivalent(
  railsExport: Pick<
    RailsAccessExport,
    "roleGrants" | "basicGrants" | "subscriptions" | "purchases"
  >,
  liveBacking: readonly RailsBackingGrant[],
): ReadonlySet<string> {
  return new Set([
    ...railsExport.roleGrants.map((grant) => grant.railsUserId),
    ...railsExport.basicGrants.map((grant) => grant.railsUserId),
    ...railsExport.subscriptions.flatMap((sub) =>
      sub.members.filter((member) => member.hasMemberRole).map((member) => member.railsUserId),
    ),
    ...railsExport.purchases
      .filter((purchase) => purchase.sellableType === "Resource::Membership")
      .map((purchase) => purchase.railsUserId),
    ...liveBacking.map((grant) => grant.railsUserId),
  ]);
}

const byRailsUserId = (a: { railsUserId: string }, b: { railsUserId: string }) =>
  Number(a.railsUserId) - Number(b.railsUserId) || a.railsUserId.localeCompare(b.railsUserId);

function lastSignInMs(holder: RailsProHolder) {
  const iso = railsTimestampToIso(holder.lastSignInOn);
  return iso === null ? Number.NEGATIVE_INFINITY : Date.parse(iso);
}

/** One line per `pro` holder: the one with the latest sign-in, should Rails send two. */
export function latestProHolders(proHolders: readonly RailsProHolder[]): RailsProHolder[] {
  const latest = new Map<string, RailsProHolder>();
  for (const holder of proHolders) {
    const before = latest.get(holder.railsUserId);
    if (before === undefined || lastSignInMs(holder) > lastSignInMs(before)) {
      latest.set(holder.railsUserId, holder);
    }
  }
  return [...latest.values()];
}

/** Which `pro` holders signed in within `activeDays` of `nowMs`. */
export function proHoldersSignedIn(
  proHolders: readonly RailsProHolder[],
  nowMs: number,
  activeDays: number = DEFAULT_BARE_PRO_ACTIVE_DAYS,
): ReadonlyMap<string, boolean> {
  const cutoffMs = nowMs - activeDays * 86_400_000;
  return new Map(
    latestProHolders(proHolders).map((holder) => [
      holder.railsUserId,
      lastSignInMs(holder) >= cutoffMs,
    ]),
  );
}

/**
 * Bare `pro`: Rails holds `pro`, and nothing else in the export grants the
 * user (held stale legacy subscriptions and orphans have their own lists).
 * Split by sign-in: holders who signed in within `activeDays` of `nowMs` are
 * granted (`rails_bare_pro_active`); the rest are held for a person.
 */
export function splitBarePro(
  railsExport: Pick<
    RailsAccessExport,
    "proHolders" | "roleGrants" | "basicGrants" | "subscriptions" | "purchases"
  >,
  liveBacking: readonly RailsBackingGrant[],
  heldRailsUserIds: ReadonlySet<string>,
  nowMs: number,
  activeDays: number = DEFAULT_BARE_PRO_ACTIVE_DAYS,
) {
  const granted = exportProEquivalent(railsExport, liveBacking);
  const seen = new Set<string>();
  const bare = latestProHolders(railsExport.proHolders)
    .filter((holder) => {
      if (seen.has(holder.railsUserId)) return false;
      seen.add(holder.railsUserId);
      return !granted.has(holder.railsUserId) && !heldRailsUserIds.has(holder.railsUserId);
    })
    .toSorted(byRailsUserId);
  const lately = proHoldersSignedIn(bare, nowMs, activeDays);
  return {
    all: bare,
    active: bare.filter((holder) => lately.get(holder.railsUserId) === true),
    held: bare.filter((holder) => lately.get(holder.railsUserId) !== true),
  };
}

const BACKING_ACCESS_LAW = {
  // Gift promises and legacy backing keep their separate approved laws.
  gift: GIFT_ACCESS_LAW,
  managed_subscription: MANAGED_ACCESS_LAW,
  legacy_subscription: "lenient_status_v1",
} as const;

type BackingFacts = Pick<
  RailsBackingGrant,
  "source" | "railsSourceId" | "railsUserId" | "expiresAt" | "currentPeriodEnd" | "heldReason"
>;

/** The approval a managed row's change needs, by its reasons: none for a later end. */
function managedEndReasons(
  change: { readonly reasons: readonly string[] },
  existing: Pick<CbEntitlement, "expiresAt"> | undefined,
): string[] {
  if (!change.reasons.includes("expires_at_earlier")) return [];
  return [existing?.expiresAt ? MANAGED_EARLIER_END : MANAGED_FIRST_END];
}

/** Gifts end on their own clock, managed teams after their paid-to day, legacy subscriptions never. */
function backingEnd(grant: BackingFacts) {
  if (grant.source === "gift") return mysqlExpiryOrNull(railsTimestampToIso(grant.expiresAt));
  return grant.source === "managed_subscription" ? managedAccessEnd(grant) : null;
}

function backingEntitlement(grant: BackingFacts, userId: string): ExpectedEntitlement {
  const sourceType = BACKING_SOURCE_TYPES[grant.source];
  const key = backingKey(grant);
  return {
    id: projectionIds.entitlement(key),
    entitlementType: ALL_ACCESS_TYPE,
    userId,
    organizationId: null,
    organizationMembershipId: null,
    sourceType,
    sourceId: `${grant.railsSourceId}:${grant.railsUserId}`,
    metadata: compact({
      idempotencyKey: key,
      source: `backed_pro_${grant.source}`,
      railsSourceId: grant.railsSourceId,
      railsUserId: grant.railsUserId,
      accessReason: "backed_legacy_pro",
      accessLaw: BACKING_ACCESS_LAW[grant.source],
      // Rails' own date. A managed grant's `expiresAt` can be later: that is grace, not a payment.
      currentPeriodEnd: railsTimestampToIso(grant.currentPeriodEnd) ?? undefined,
    }),
    expiresAt: backingEnd(grant),
    createdAt: null,
  };
}

function membershipRole(member: RailsSubscriptionMember) {
  if (member.hasOwnerRole) return "owner";
  if (member.hasMemberRole) return "member";
  return "user";
}

/** Unknown Rails statuses fail closed; active and past_due share the paid boundary. */
export function subscriptionPaidThrough(sub: RailsSubscription, nowMs: number): boolean {
  const boundary = railsTimestampToIso(sub.currentPeriodEnd);
  return accessGranted(
    strictPaidThroughRule.evaluate({
      status: sub.status === "active" || sub.status === "past_due" ? sub.status : "unpaid",
      paidThroughAt: boundary === null ? null : Date.parse(boundary) / 1000,
      now: nowMs / 1000,
    }),
  );
}

export function buildExpectedProjection(
  railsExport: RailsAccessExport,
  identities: ReadonlyMap<string, IdentityOutcome>,
  bareProActive: readonly RailsProHolder[] = [],
  /** Stale legacy subscription ids behind a bare-active grant, by Rails user id. */
  staleLegacyByUser: ReadonlyMap<string, readonly string[]> = new Map(),
  nowMs: number = Date.parse(railsExport.manifest.exportedAt),
): ExpectedProjection {
  const entitlements = new Map<string, ExpectedEntitlement>();
  const memberships = new Map<string, ExpectedMembership>();
  const organizations = new Map<string, NewOrganization>();
  const policy: PolicyCounts = {
    bulkPlaylistPurchases: 0,
    countryRestrictedPlaylistPurchases: 0,
    membersWithoutMemberRole: 0,
    subscriptionsWithoutAccount: 0,
    purchasesWithoutSellable: 0,
    otherTenantPurchases: 0,
    unresolvedGrantRows: 0,
    backingGrants: {
      rails_gift: 0,
      rails_managed_subscription: 0,
      rails_legacy_subscription: 0,
      rails_bare_pro_active: 0,
    },
  };
  const unpaidTeamIds = new Set<string>();
  const put = (row: ExpectedEntitlement) => entitlements.set(row.id, row);

  for (const grant of railsExport.roleGrants) {
    const userId = resolvedUserId(identities, grant.railsUserId);
    if (userId) put(roleEntitlement(grant, userId));
    else policy.unresolvedGrantRows++;
  }

  for (const grant of railsExport.basicGrants) {
    const userId = resolvedUserId(identities, grant.railsUserId);
    if (userId) put(basicEntitlement(grant, userId));
    else policy.unresolvedGrantRows++;
  }

  for (const sub of railsExport.subscriptions) {
    if (!sub.railsAccountId) {
      policy.subscriptionsWithoutAccount++;
      continue;
    }
    const railsAccountId = sub.railsAccountId;
    const orgId = projectionIds.organization(railsAccountId);
    const createdAt = railsTimestampToIso(sub.createdAt);
    const currentPeriodEnd = railsTimestampToIso(sub.currentPeriodEnd);
    if (!organizations.has(orgId)) {
      organizations.set(orgId, {
        id: orgId,
        name: sub.accountName || `Rails account ${railsAccountId}`,
        fields: compact({
          source: SUBSCRIPTION_SOURCE_TYPE,
          legacyRailsAccountId: railsAccountId,
          legacyRailsAccountGuid: sub.accountGuid ?? undefined,
          legacyRailsAccountSlug: sub.accountSlug ?? undefined,
          stripeCustomerIdPresent: sub.stripeCustomerIdPresent,
        }),
        createdAt,
      });
    }

    const orgKey = `rails_account_subscription:${sub.railsAccountSubscriptionId}:organization:${orgId}:${ALL_ACCESS_TYPE}`;
    const paidThrough = subscriptionPaidThrough(sub, nowMs);
    if (paidThrough && mysqlExpiryOrNull(currentPeriodEnd) === null) {
      throw new Error(
        `Subscription ${sub.railsAccountSubscriptionId} paid boundary exceeds MySQL TIMESTAMP range; refusing an unbounded grant`,
      );
    }
    if (!paidThrough) unpaidTeamIds.add(projectionIds.entitlement(orgKey));
    else
      put({
        id: projectionIds.entitlement(orgKey),
        entitlementType: ALL_ACCESS_TYPE,
        userId: null,
        organizationId: orgId,
        organizationMembershipId: null,
        sourceType: SUBSCRIPTION_SOURCE_TYPE,
        sourceId: sub.railsAccountSubscriptionId,
        metadata: {
          idempotencyKey: orgKey,
          source: "enabled_account_subscription",
          railsAccountSubscriptionId: sub.railsAccountSubscriptionId,
          railsAccountId,
          status: sub.status,
          quantity: sub.quantity,
          accessReason: "enabled_account_subscription",
          accessLaw: SUBSCRIPTION_ACCESS_LAW,
          currentPeriodEnd,
          ownerType: "organization",
        },
        expiresAt: currentPeriodEnd,
        createdAt,
      });

    for (const member of sub.members) {
      const userId = resolvedUserId(identities, member.railsUserId);
      if (!userId) {
        if (member.hasMemberRole) policy.unresolvedGrantRows++;
        continue;
      }
      const membershipId = memberMembershipId(railsAccountId, member);
      memberships.set(membershipId, {
        id: membershipId,
        organizationId: orgId,
        userId,
        invitedById: userId,
        role: membershipRole(member),
        fields: compact({
          source: member.railsAccountUserId ? "rails_account_user" : "rails_scoped_account_role",
          legacyRailsAccountUserId: member.railsAccountUserId ?? undefined,
          legacyRailsAccountId: railsAccountId,
          legacyRailsUserId: member.railsUserId,
          hasAccountMemberRole: member.hasMemberRole,
          hasAccountOwnerRole: member.hasOwnerRole,
        }),
        createdAt: railsTimestampToIso(member.createdAt),
      });
      if (!member.hasMemberRole) {
        policy.membersWithoutMemberRole++;
        continue;
      }
      if (!paidThrough) continue;
      const seatKey = accountSeatKey(sub.railsAccountSubscriptionId, membershipId);
      put({
        id: projectionIds.entitlement(seatKey),
        entitlementType: ALL_ACCESS_TYPE,
        userId,
        organizationId: orgId,
        organizationMembershipId: membershipId,
        sourceType: SUBSCRIPTION_SOURCE_TYPE,
        sourceId: sub.railsAccountSubscriptionId,
        metadata: compact({
          idempotencyKey: seatKey,
          source: "enabled_account_subscription",
          railsAccountSubscriptionId: sub.railsAccountSubscriptionId,
          railsAccountId,
          railsAccountUserId: member.railsAccountUserId ?? undefined,
          railsUserId: member.railsUserId,
          status: sub.status,
          quantity: sub.quantity,
          accessReason: "enabled_account_subscription_membership",
          accessLaw: SUBSCRIPTION_ACCESS_LAW,
          currentPeriodEnd,
          scopedAccountMemberRole: true,
          ownerType: "user",
        }),
        expiresAt: currentPeriodEnd,
        createdAt,
      });
    }
  }

  for (const purchase of railsExport.purchases) {
    if (!isEggheadRailsApplication(purchase.railsApplicationId)) {
      policy.otherTenantPurchases++;
      continue;
    }
    const userId = resolvedUserId(identities, purchase.railsUserId);
    if (!userId) {
      policy.unresolvedGrantRows++;
      continue;
    }
    const sellableType = purchase.sellableType ?? "";
    const sellableId = purchase.sellableId ?? "";
    if (!sellableType || !sellableId) {
      policy.purchasesWithoutSellable++;
      continue;
    }
    const entitlementType =
      sellableType === "Resource::Membership" ? MEMBERSHIP_ACCESS_TYPE : PLAYLIST_ACCESS_TYPE;
    // Rails Lesson.purchased: bulk playlist rows are seat pools, not content grants.
    if (entitlementType === PLAYLIST_ACCESS_TYPE && purchase.bulk) {
      policy.bulkPlaylistPurchases++;
      continue;
    }
    const restrictedToCountry = purchase.restrictedToCountry?.trim() || null;
    if (entitlementType === PLAYLIST_ACCESS_TYPE && restrictedToCountry) {
      policy.countryRestrictedPlaylistPurchases++;
    }
    const key = `rails_sellable_purchase:${purchase.railsSellablePurchaseId}`;
    put({
      id: projectionIds.entitlement(key),
      entitlementType,
      userId,
      organizationId: null,
      organizationMembershipId: null,
      sourceType: PURCHASE_SOURCE_TYPE,
      sourceId: purchase.railsSellablePurchaseId,
      metadata: compact({
        idempotencyKey: key,
        source: "viewable_sellable_purchase",
        railsSellablePurchaseId: purchase.railsSellablePurchaseId,
        railsUserId: purchase.railsUserId,
        productId: projectionIds.product(sellableType, sellableId),
        sellableType,
        sellableId,
        accessReason: "viewable_sellable_purchase",
        bulk: purchase.bulk ? true : undefined,
        restrictedToCountry: restrictedToCountry ?? undefined,
      }),
      expiresAt: mysqlExpiryOrNull(railsTimestampToIso(purchase.expiresAt)),
      createdAt: railsTimestampToIso(purchase.createdAt),
    });
  }

  for (const grant of railsExport.backingGrants) {
    const userId = resolvedUserId(identities, grant.railsUserId);
    if (!userId) {
      policy.unresolvedGrantRows++;
      continue;
    }
    const row = backingEntitlement(grant, userId);
    if (!entitlements.has(row.id)) policy.backingGrants[BACKING_SOURCE_TYPES[grant.source]]++;
    put(row);
  }

  for (const holder of bareProActive) {
    const userId = resolvedUserId(identities, holder.railsUserId);
    if (!userId) {
      policy.unresolvedGrantRows++;
      continue;
    }
    const key = `${BARE_PRO_ACTIVE_SOURCE_TYPE}:${holder.railsUserId}`;
    const row: ExpectedEntitlement = {
      id: projectionIds.entitlement(key),
      entitlementType: ALL_ACCESS_TYPE,
      userId,
      organizationId: null,
      organizationMembershipId: null,
      sourceType: BARE_PRO_ACTIVE_SOURCE_TYPE,
      sourceId: holder.railsUserId,
      metadata: compact({
        idempotencyKey: key,
        source: "bare_pro_recently_active",
        railsUserId: holder.railsUserId,
        staleLegacySubscriptionIds: staleLegacyByUser.get(holder.railsUserId),
        accessReason: "bare_pro_recently_active",
        accessLaw: "lenient_status_v1",
      }),
      expiresAt: null,
      createdAt: null,
    };
    if (!entitlements.has(row.id)) policy.backingGrants[BARE_PRO_ACTIVE_SOURCE_TYPE]++;
    put(row);
  }

  return { entitlements, memberships, organizations, policy, unpaidTeamIds };
}

// ---------------------------------------------------------------------------
// Diff

function timeOf(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== "string") return null;
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function sameValue(expected: unknown, stored: unknown): boolean {
  if ((expected === null || expected === undefined) && (stored === null || stored === undefined)) {
    return true;
  }
  const expectedTime = timeOf(expected);
  const storedTime = timeOf(stored);
  if (expectedTime !== null && storedTime !== null) return expectedTime === storedTime;
  if (typeof expected === "boolean" && typeof stored === "string") {
    return String(expected) === stored;
  }
  if (typeof expected === "number" && typeof stored === "string") {
    return String(expected) === stored;
  }
  return JSON.stringify(expected) === JSON.stringify(stored);
}

/** Keys present in `expected` that differ in `stored`. Extra stored keys are kept and ignored. */
function changedKeys(expected: JsonRecord, stored: JsonRecord) {
  return Object.keys(expected).filter((key) => !sameValue(expected[key], stored[key]));
}

function laterThan(next: unknown, previous: unknown) {
  const nextTime = timeOf(next);
  const previousTime = timeOf(previous);
  return nextTime !== null && (previousTime === null || nextTime > previousTime);
}

function classifyEntitlement(
  expected: ExpectedEntitlement,
  existing: CbEntitlement | undefined,
): {
  kind: "entitlement_grant" | "entitlement_extend" | "entitlement_update";
  reasons: string[];
} | null {
  if (!existing) return { kind: "entitlement_grant", reasons: ["new"] };
  if (existing.deletedAt !== null) return { kind: "entitlement_grant", reasons: ["restored"] };

  const reasons: string[] = [];
  const columns = [
    "entitlementType",
    "userId",
    "organizationId",
    "organizationMembershipId",
    "sourceType",
    "sourceId",
  ] as const;
  for (const column of columns) {
    if (!sameValue(expected[column], existing[column])) reasons.push(`${column}_changed`);
  }

  let extended = false;
  if (!sameValue(expected.expiresAt, existing.expiresAt)) {
    const longer =
      (expected.expiresAt === null && existing.expiresAt !== null) ||
      (existing.expiresAt !== null && laterThan(expected.expiresAt, existing.expiresAt));
    reasons.push(longer ? "expires_at_later" : "expires_at_earlier");
    extended ||= longer;
  }
  for (const key of changedKeys(expected.metadata, existing.metadata)) {
    if (key === "currentPeriodEnd" && laterThan(expected.metadata[key], existing.metadata[key])) {
      reasons.push("current_period_end_later");
      extended = true;
    } else {
      reasons.push(`metadata_${key}_changed`);
    }
  }

  if (reasons.length === 0) return null;
  const onlyExtension = reasons.every(
    (reason) => reason === "expires_at_later" || reason === "current_period_end_later",
  );
  return { kind: extended && onlyExtension ? "entitlement_extend" : "entitlement_update", reasons };
}

/**
 * G2: a held user keeps everything and an orphan loses everything, so one id
 * must never be both. Holding excludes orphans by construction; this refuses
 * to plan if that ever breaks.
 */
export function assertHeldNotOrphaned(
  held: ReadonlySet<string>,
  orphans: ReadonlySet<string>,
): void {
  const both = [...held].filter((id) => orphans.has(id)).toSorted();
  if (both.length > 0) {
    throw new Error(`Rails ids both held and orphaned: ${both.join(", ")}; refusing to plan`);
  }
}

/** The seat flag that grants through organization-level entitlements. */
export function membershipGrants(membership: Pick<CbMembership, "fields">) {
  const flag = membership.fields["hasAccountMemberRole"];
  return flag === true || flag === "true";
}

/**
 * A held seat flag: keep the flag and the role it implies as they are, and
 * still apply every other change Rails made to the membership.
 */
function keepSeatFlag(expected: ExpectedMembership, existing: CbMembership): ExpectedMembership {
  return Object.assign({}, expected, {
    role: existing.role,
    fields: Object.assign({}, expected.fields, {
      hasAccountMemberRole: existing.fields["hasAccountMemberRole"],
    }),
  });
}

function membershipReasons(expected: ExpectedMembership, existing: CbMembership) {
  const reasons: string[] = [];
  if (!sameValue(expected.organizationId, existing.organizationId))
    reasons.push("organization_changed");
  if (!sameValue(expected.userId, existing.userId)) reasons.push("user_changed");
  if (!sameValue(expected.role, existing.role)) reasons.push("role_changed");
  for (const key of changedKeys(expected.fields, existing.fields))
    reasons.push(`fields_${key}_changed`);
  return reasons;
}

export interface DeltaPlan {
  readonly ops: readonly DeltaOp[];
  readonly identities: ReadonlyMap<string, IdentityOutcome>;
  readonly expected: ExpectedProjection;
  readonly skippedGrantless: {
    readonly users: number;
    readonly organizations: number;
    readonly memberships: number;
    readonly sampleRailsUserIds: readonly string[];
    readonly sampleRailsAccountIds: readonly string[];
    readonly sampleRailsAccountUserIds: readonly string[];
  };
  readonly revokeHeldForIdentity: number;
  /** Seat flags kept because the member's Rails identity is unresolved. */
  readonly membershipRevokeHeldForIdentity: number;
  /** Seat flags kept because the organization also holds CourseBuilder-native grants. */
  readonly membershipFlagHeldForNativeOrganization: number;
  /** Membership ids behind that count, for `--held-seat-flag <id>=clear|keep`. */
  readonly heldSeatFlags: readonly HeldSeatFlag[];
  /**
   * Ops withheld because CourseBuilder owns the team (R5): every grant op for an
   * adopted source or organization, and every membership op in an adopted
   * organization (proposed or existing row), and the organization's own create.
   * Adoption closed those grants and cleared those flags on purpose.
   */
  readonly handedOver: {
    readonly teams: number;
    readonly entitlementOps: number;
    readonly membershipOps: number;
    readonly organizationOps: number;
  };
  /** Overrides that matched no held seat flag (stale): they fail the gate. */
  readonly unusedSeatFlagOverrides: readonly string[];
  readonly activeOwnedEntitlements: number;
  /** Rails-sourced memberships whose seat flag currently grants (alarm base). */
  readonly activeRailsSeatFlags: number;
  /** Backing that grants: pro-eligible users, stale legacy subscriptions removed. */
  readonly liveBackingGrants: readonly RailsBackingGrant[];
  /** Backing for users Rails does not grant as pro today: counted, never granted. */
  readonly backingWithoutPro: readonly RailsBackingGrant[];
  /** Bare `pro` (sorted by Rails id): all, granted as recently active, and held. */
  readonly barePro: {
    readonly all: readonly RailsProHolder[];
    readonly staleOnly: readonly RailsProHolder[];
    readonly active: readonly RailsProHolder[];
    readonly kept: readonly RailsProHolder[];
    readonly held: readonly RailsProHolder[];
  };
  /** `--carry-bare-pro`: who is on the list, who gets the grant, and why the others don't. */
  readonly carry: CarryCheck;
  /**
   * The export as this plan reads it: live backing only, and users referenced
   * only by a `pro_holder` line kept only when bare-active. The shadow and
   * identity checks use this, so dormant bare holders are never touched.
   */
  readonly projectedExport: RailsAccessExport;
  /** Legacy subscriptions held as stale: granted nothing, existing rows kept. */
  readonly heldLegacySubscriptions: readonly HeldLegacySubscription[];
  /** Unpaid managed teams with no paid-to date, or no live row to put it on: granted nothing. */
  readonly heldManagedSubscriptions: readonly HeldLegacySubscription[];
  /** Managed rows without a paid-to date, of people something else grants: only the row is kept. */
  readonly keptManagedSubscriptions: readonly HeldLegacySubscription[];
  /** Managed rows this plan gives a first or an earlier end, whether or not their team pays. */
  readonly managedEnds: readonly ManagedEnd[];
  /** Every managed grant of a team that pays or is in the grace, with its end. */
  readonly paidManaged: readonly ManagedEnd[];
  /** Managed grants whose date is too late to store. The gate refuses them. */
  readonly endlessManaged: readonly EndlessManagedGrant[];
  /** Every live row on a team Rails no longer shows as paid, with rows that have their end already. */
  readonly endedManaged: readonly EndedManagedGrant[];
  /** Everyone with a live managed row on such a team, whether or not this plan changes it. */
  readonly endedManagedUserIds: ReadonlySet<string>;
  /** Legacy rows this plan closes because an account grant pays for the same plan. */
  readonly coveredByAccountGrant: readonly CoveredLegacyGrant[];
  /** Every covered legacy subscription, with rows an earlier run closed or never made. */
  readonly coveredLegacy: readonly CoveredLegacyGrant[];
  /** Legacy subscriptions beside an account plan that stay, or are not given. */
  readonly legacyAccountReview: readonly (LegacyAccountReview & {
    /** They hold a live bare `pro` grant, which stays while Rails says `pro`. */
    readonly liveBarePro: boolean;
  })[];
  /** `--give-legacy-grant` names that match no withheld grant: they fail the gate. */
  readonly unusedLegacyGives: readonly string[];
  /** Every pro-eligible stale legacy subscription, before the one-list rule (for reconciliation). */
  readonly staleLegacyAll: readonly HeldLegacySubscription[];
  /** Existing rows kept for a held stale legacy subscription. */
  readonly revokeHeldForStaleLegacy: number;
  /**
   * Rows and seat flags kept because their user is held (bare `pro` or
   * stale-only, outside the window): held means nothing revoked. Organization
   * rows count when a held user holds a granting seat in that organization.
   */
  readonly revokeHeldForHeldUser: number;
  readonly membershipRevokeHeldForHeldUser: number;
  /** Revokes and expiries of rows and seats for orphan Rails users (deleted in Rails). */
  readonly orphanRowsRevoked: number;
  /** Organization rows kept only because a held member's seat holds them (a subset of `heldEntitlementIds`). */
  readonly heldForMemberEntitlementIds: ReadonlySet<string>;
  /** Plans whose date isn't Rails' to give: what the import left alone, and what it wants ruled on. */
  readonly writerPlans: WriterPlanReport;
  /** `projectedExport` without the seats this plan does not give: what the shadow compares. */
  readonly shadowExport: RailsAccessExport;
  /** Entitlement and membership ids kept by a hold; their over-grants are the hold's. */
  readonly heldEntitlementIds: ReadonlySet<string>;
  readonly heldMembershipIds: ReadonlySet<string>;
}

function seatName(planId: string, railsUserId: unknown) {
  return `${planId}:${String(railsUserId)}`;
}

/** A bare `pro` holder who gets no new grant, because a plan of theirs isn't Rails' to date. */
export interface BareProOnWriterPlan {
  readonly railsUserId: string;
  readonly railsAccountSubscriptionIds: readonly string[];
}

export interface WriterPlanReport {
  /** Every grant left differently from what Rails says. */
  readonly differences: readonly PlanDifference[];
  /** Grants Rails would give that are not given. */
  readonly notGiven: readonly ExpectedEntitlement[];
  /** Grants that aren't given, or that end before Rails says they do: Rails' version of each. */
  readonly lessThanRails: readonly ExpectedEntitlement[];
  /** Open rows Rails no longer backs that stay. */
  readonly keptOpenIds: ReadonlySet<string>;
  /** Ended rows that stay, because the writer can only move the end of a row that is there. */
  readonly keptEndedIds: ReadonlySet<string>;
  /** Seats that stay for such a row, because the export doesn't have their team. */
  readonly keptMembershipIds: ReadonlySet<string>;
  /** Rows of a mapped plan this import does close: the seat is gone in Rails, or a person ruled. */
  readonly closed: readonly {
    readonly railsAccountSubscriptionId: string;
    readonly entitlementId: string;
    readonly railsUserId: string | null;
    /** Open, and its person's account is gone in Rails: the plan should be cancelled. */
    readonly openAndDeletedInRails: boolean;
    /** Open, and its person owns the plan but has no seat on it in Rails: they may be the payer. */
    readonly openAndOwner: boolean;
    /** Open, and the same person's grant that takes its place ends sooner. */
    readonly openAndReplacedSooner: boolean;
  }[];
  /** Exhausted plans that neither the export (with an account) nor any row knows. */
  readonly unknownExhausted: readonly string[];
  /** Rails says `pro`, but their plan is the grant writer's: no open-ended bare `pro` for them. */
  readonly barePro: readonly BareProOnWriterPlan[];
  /** `--mapped-plan` names that are neither mapped nor exhausted: they fail the gate. */
  readonly unusedRulings: readonly string[];
}

/**
 * Compute every change that makes CourseBuilder match the Rails export.
 * `nowMs` is the export's clock (manifest `exportedAt`): owned rows Rails dropped
 * only because they expired by then become `entitlement_expire`, not revokes.
 */
export interface HeldSeatFlag {
  readonly membershipId: string;
  readonly userId: string;
  readonly organizationId: string;
  /** null: held (fails the gate through the over-grant); otherwise the person's ruling. */
  readonly ruling: SeatFlagRuling | null;
}

/**
 * A person's ruling on one held seat flag (an org with CourseBuilder-native
 * grants): `clear` removes the seat (the member loses the native grant too);
 * `keep` leaves it and accepts that member's over-grant.
 */
export type SeatFlagRuling = "clear" | "keep";

/**
 * What the delta acts on: backing split into live, held and pro-less; bare
 * `pro` split by sign-in; and the export with users referenced only by
 * `pro_holder` lines dropped unless they are bare-active.
 */
export function deltaScope(
  railsExport: RailsAccessExport,
  nowMs: number,
  options: Pick<
    DeltaPlanOptions,
    "legacyStaleDays" | "bareProActiveDays" | "giveLegacyGrants"
  > = {},
  /**
   * Rails ids with a live `rails_bare_pro_active` row. The sign-in window
   * decides only the first grant: while Rails keeps their `pro` role, the row
   * stays (dormancy after the flip is the new app's business).
   */
  existingBareProActive: ReadonlySet<string> = new Set(),
  cover: LegacyCoverContext = { rowState: () => "none", handedOver: [] },
  /** People on a plan that Rails can't date and that gives no access, with those plans. */
  writerPlanPeople: ReadonlyMap<string, readonly string[]> = new Map(),
  /** People from `--carry-bare-pro` who passed `checkCarried`. */
  carried: ReadonlySet<string> = new Set(),
) {
  const give = options.giveLegacyGrants ?? new Set<string>();
  const legacy = splitLegacyByAccountGrant(railsExport, nowMs, { ...cover, give });
  const parts = partitionBackingGrants(
    legacy.rest,
    railsProEligible(railsExport),
    nowMs,
    options.legacyStaleDays ?? DEFAULT_LEGACY_STALE_DAYS,
  );
  // A person checked the named ones in Stripe, so a stale period end doesn't hold them.
  const backing = { ...parts, live: [...parts.live, ...legacy.given] };
  const grantedAnotherWay = exportProEquivalent(railsExport, backing.live);
  const orphanIds = new Set(railsExport.orphanRailsUserIds);
  // Rails can leave a team switched on after it cancels or stops paying. A
  // member's live row then gets its end, and nothing about that person is held.
  // Without a usable date a live row stays as it is and is listed.
  const undatedManaged = backing.heldManaged.filter(
    (held) =>
      managedAccessEnd({ ...held, heldReason: held.reason }) === null &&
      !orphanIds.has(held.railsUserId) &&
      cover.rowState(managedRowId(held)) === "live",
  );
  // Somebody with nothing but managed teams is held whole for such a row.
  const undatedOnlyIds = new Set(
    undatedManaged.map((held) => held.railsUserId).filter((id) => !grantedAnotherWay.has(id)),
  );
  const endedManaged = backing.heldManaged.flatMap((held): EndedManagedGrant[] => {
    const expiresAt = managedAccessEnd({ ...held, heldReason: held.reason });
    const entitlementId = managedRowId(held);
    return expiresAt === null ||
      orphanIds.has(held.railsUserId) ||
      undatedOnlyIds.has(held.railsUserId) ||
      cover.rowState(entitlementId) !== "live"
      ? []
      : [{ ...held, entitlementId, expiresAt }];
  });
  // A paid-to date past what the database can store would silently mean "no end".
  const endlessManaged = backing.live.flatMap((grant): EndlessManagedGrant[] =>
    grant.source === "managed_subscription" &&
    managedAccessEnd(grant) === null &&
    !orphanIds.has(grant.railsUserId)
      ? [
          {
            railsSourceId: grant.railsSourceId,
            railsUserId: grant.railsUserId,
            currentPeriodEnd: railsTimestampToIso(grant.currentPeriodEnd),
            entitlementId: managedRowId(grant),
          },
        ]
      : [],
  );
  const paidManaged = backing.live.flatMap((grant): ManagedEnd[] => {
    const expiresAt = managedAccessEnd(grant);
    const paidThrough = managedAccessEnd({ ...grant, heldReason: "cancelled" });
    if (grant.source !== "managed_subscription" || expiresAt === null || paidThrough === null)
      return [];
    return [
      {
        railsSourceId: grant.railsSourceId,
        railsUserId: grant.railsUserId,
        currentPeriodEnd: railsTimestampToIso(grant.currentPeriodEnd),
        reason: Date.parse(paidThrough) > nowMs ? "paid" : "in_grace",
        entitlementId: managedRowId(grant),
        expiresAt,
      },
    ];
  });
  const endedManagedIds = new Set(endedManaged.map((ended) => ended.railsUserId));
  // A live managed row without a date still gives access, so that person stays held.
  const isCarried = (railsUserId: string) =>
    carried.has(railsUserId) && !undatedOnlyIds.has(railsUserId);
  const heldManaged = backing.heldManaged.filter(
    (held) =>
      !isCarried(held.railsUserId) &&
      !endedManagedIds.has(held.railsUserId) &&
      !grantedAnotherWay.has(held.railsUserId) &&
      !orphanIds.has(held.railsUserId),
  );
  // A legacy grant that is not given, or a managed grant that ends, must not
  // arrive as a new bare `pro` grant, which has no end date. A live bare `pro`
  // row stays (`kept` below).
  const noBareProIds = new Set([
    ...legacy.review.filter((entry) => entry.row === "not_given").map((entry) => entry.railsUserId),
    ...endedManagedIds,
  ]);
  // A pro holder whose only backing is a stale legacy subscription is bare `pro`
  // with dead billing: the same sign-in window decides.
  const windowed = splitBarePro(
    railsExport,
    backing.live,
    new Set([...orphanIds, ...heldManaged.map((held) => held.railsUserId), ...noBareProIds]),
    nowMs,
    options.bareProActiveDays ?? DEFAULT_BARE_PRO_ACTIVE_DAYS,
  );
  // Nor may their own account plan come back as one after the writer ended it.
  const bareProOnWriterPlan = windowed.active.flatMap((holder): BareProOnWriterPlan[] => {
    const planIds = writerPlanPeople.get(holder.railsUserId);
    return planIds === undefined ||
      existingBareProActive.has(holder.railsUserId) ||
      isCarried(holder.railsUserId)
      ? []
      : [{ railsUserId: holder.railsUserId, railsAccountSubscriptionIds: planIds }];
  });
  const noNewBarePro = new Set(bareProOnWriterPlan.map((holder) => holder.railsUserId));
  const inWindow = windowed.active.filter((holder) => !noNewBarePro.has(holder.railsUserId));
  // A person checked these. The rules above would leave them without anything.
  const seenActive = new Set(inWindow.map((holder) => holder.railsUserId));
  const added = railsExport.proHolders.filter((holder) => {
    if (!isCarried(holder.railsUserId) || seenActive.has(holder.railsUserId)) return false;
    seenActive.add(holder.railsUserId);
    return true;
  });
  const split = { ...windowed, active: [...inWindow, ...added] };
  const staleUsers = new Set(backing.held.map((held) => held.railsUserId));
  const isStaleOnly = (holder: RailsProHolder) => staleUsers.has(holder.railsUserId);
  const activeIds = new Set(split.active.map((holder) => holder.railsUserId));
  const seenKept = new Set<string>();
  const kept = railsExport.proHolders
    .filter((holder) => {
      const id = holder.railsUserId;
      if (heldManaged.some((held) => held.railsUserId === id)) return false;
      if (!existingBareProActive.has(id) || activeIds.has(id) || seenKept.has(id)) return false;
      seenKept.add(id);
      return true;
    })
    .toSorted(byRailsUserId);
  const active = [...split.active, ...kept].toSorted(byRailsUserId);
  const grantedIds = new Set(active.map((holder) => holder.railsUserId));
  const barePro = {
    /** Bare holders without a stale legacy subscription. */
    all: split.all.filter((holder) => !isStaleOnly(holder)),
    /** Holders whose only backing is a stale legacy subscription (granted or held). */
    staleOnly: split.all.filter(isStaleOnly),
    /** Granted: inside the window now, on the carried list, or keeping a row from an earlier run. */
    active,
    /** Outside the window but kept because their row exists and `pro` remains. */
    kept,
    /** Held bare `pro`; stale-only holders are on the stale legacy list instead. */
    held: split.held.filter(
      (holder) => !grantedIds.has(holder.railsUserId) && !isStaleOnly(holder),
    ),
  };
  // One list per person: a stale subscription is held only when its holder has
  // nothing else that grants and is outside the window.
  const staleOnlyIds = new Set(barePro.staleOnly.map((holder) => holder.railsUserId));
  const heldLegacy = backing.held.filter(
    (held) =>
      !grantedIds.has(held.railsUserId) &&
      (staleOnlyIds.has(held.railsUserId) ||
        // Another, stale legacy subscription of theirs still holds its row.
        (noBareProIds.has(held.railsUserId) && !grantedAnotherWay.has(held.railsUserId))),
  );
  const staleByGrantedUser = new Map<string, string[]>();
  for (const held of backing.held) {
    if (!staleOnlyIds.has(held.railsUserId) || !grantedIds.has(held.railsUserId)) continue;
    const list = staleByGrantedUser.get(held.railsUserId) ?? [];
    list.push(held.railsSourceId);
    staleByGrantedUser.set(held.railsUserId, list);
  }
  const grantReferenced = new Set([
    ...railsExport.roleGrants.map((grant) => grant.railsUserId),
    ...railsExport.basicGrants.map((grant) => grant.railsUserId),
    ...railsExport.purchases.map((purchase) => purchase.railsUserId),
    ...backing.live.map((grant) => grant.railsUserId),
    ...railsExport.subscriptions.flatMap((sub) => sub.members.map((member) => member.railsUserId)),
    ...barePro.active.map((holder) => holder.railsUserId),
  ]);
  const proOnly = new Set(
    railsExport.proHolders
      .map((holder) => holder.railsUserId)
      .filter((railsUserId) => !grantReferenced.has(railsUserId)),
  );
  const managedHeldIds = new Set(heldManaged.map((held) => held.railsUserId));
  const projectedExport: RailsAccessExport = {
    ...railsExport,
    // A managed-only hold freezes the user, even if a playlist purchase or
    // non-granting membership would otherwise cause an identity/create op.
    users: railsExport.users.filter(
      (user) => !proOnly.has(user.railsUserId) && !managedHeldIds.has(user.railsUserId),
    ),
    purchases: railsExport.purchases.filter(
      (purchase) => !managedHeldIds.has(purchase.railsUserId),
    ),
    subscriptions: railsExport.subscriptions.map((subscription) =>
      Object.assign({}, subscription, {
        members: subscription.members.filter((member) => !managedHeldIds.has(member.railsUserId)),
      }),
    ),
    backingGrants: backing.live,
  };
  const liveLegacy = new Set(backing.live.map(backingKey));
  const givenNames = new Set(legacy.given.map(legacyGrantName));
  return {
    backing,
    barePro,
    bareProOnWriterPlan,
    heldLegacy,
    heldManaged,
    keptManaged: undatedManaged.filter((held) => !undatedOnlyIds.has(held.railsUserId)),
    paidManaged,
    endlessManaged,
    endedManaged,
    staleByGrantedUser,
    projectedExport,
    covered: legacy.covered,
    unusedLegacyGives: [...give].filter((name) => !givenNames.has(name)).toSorted(),
    // A stale one is on the stale list, or its person is granted another way.
    legacyAccountReview: legacy.review
      .filter(
        (entry) =>
          entry.row === "not_given" ||
          liveLegacy.has(
            backingKey({
              source: "legacy_subscription",
              railsSourceId: entry.railsSourceId,
              railsUserId: entry.railsUserId,
            }),
          ),
      )
      .map((entry) =>
        Object.assign({}, entry, { liveBarePro: existingBareProActive.has(entry.railsUserId) }),
      ),
  };
}

export interface DeltaPlanOptions {
  readonly seatFlagRulings?: ReadonlyMap<string, SeatFlagRuling>;
  /** Default 45 (`DEFAULT_LEGACY_STALE_DAYS`). */
  readonly legacyStaleDays?: number;
  /** Default 365 (`DEFAULT_BARE_PRO_ACTIVE_DAYS`). */
  readonly bareProActiveDays?: number;
  /** Withheld legacy grants a person checked in Stripe, as `legacyGrantName`s. */
  readonly giveLegacyGrants?: ReadonlySet<string>;
  /** Plans Stripe gave up on, and a person's rulings on single plans. */
  readonly writerPlans?: WriterPlanOptions;
  /** `--carry-bare-pro`: a person checked that each should keep Pro. */
  readonly carryBarePro?: CarryList;
  /** Give also those on the list whose only problem is that they didn't sign in lately. */
  readonly carryNotSignedIn?: boolean;
}

/**
 * Who holds a grant on one source: the user, or the team itself, and the Rails
 * person. After a changed account link the same person is another user here.
 */
function holdersOf(
  row: Pick<CbEntitlement, "sourceType" | "sourceId" | "userId" | "metadata">,
): string[] {
  const railsUserId = row.metadata["railsUserId"];
  return [
    JSON.stringify([row.sourceType, row.sourceId, "user", row.userId]),
    ...(typeof railsUserId === "string"
      ? [JSON.stringify([row.sourceType, row.sourceId, "rails", railsUserId])]
      : []),
  ];
}

/** The bridge leaves `organizationId` empty on a new member's grant, and keeps the team here. */
function teamOf(row: CbEntitlement): string | null {
  const bridged = row.metadata["bridgeOrganizationId"];
  return row.organizationId ?? (typeof bridged === "string" ? bridged : null);
}

/** Also without a seat: an owner can have the `pro` role and no seat. */
function membersByTeam(snapshot: CbSnapshot): ReadonlyMap<string | null, readonly CbMembership[]> {
  const membersOf = new Map<string | null, CbMembership[]>();
  for (const membership of snapshot.memberships) {
    const members = membersOf.get(membership.organizationId);
    if (members) members.push(membership);
    else membersOf.set(membership.organizationId, [membership]);
  }
  return membersOf;
}

/**
 * Rails ids of everybody whose `pro` role can come from a plan that isn't Rails'
 * to date, with those plan ids. A plan the export doesn't have: everybody with a
 * grant on it, open or ended, and every member of that team. One it does have: its
 * members, once Stripe gave up or no grant of it is open. A member without the seat
 * role is on no other list.
 */
function peopleOnWriterPlans(
  snapshot: CbSnapshot,
  plans: WriterPlans,
  /** Every plan in the export, also one without an account. */
  subscriptions: ReadonlyMap<string, RailsSubscription>,
  /** The ones with an account. */
  exported: ReadonlyMap<string, RailsSubscription>,
  decidedElsewhere: (row: CbEntitlement) => boolean,
): ReadonlyMap<string, readonly string[]> {
  const railsIdByUser = new Map(
    snapshot.users.map((user) => [user.id, user.legacyRailsUserId] as const),
  );
  const membersOf = membersByTeam(snapshot);
  const people = new Map<string, string[]>();
  const add = (id: string, planId: string) =>
    people.set(id, [...new Set([...(people.get(id) ?? []), planId])].toSorted());
  const openPlans = new Set(
    snapshot.entitlements
      .filter((row) => row.sourceType === SUBSCRIPTION_SOURCE_TYPE && plans.isOpen(row))
      .map((row) => row.sourceId),
  );
  const adoptedPlans = new Set(snapshot.handedOver.map((team) => team.sourceId));
  for (const [planId, sub] of subscriptions) {
    const ended =
      plans.exhausted.has(planId) || (plans.writerWins(planId) && !openPlans.has(planId));
    if (!ended || adoptedPlans.has(planId)) continue;
    for (const member of sub.members) add(member.railsUserId, planId);
  }
  for (const row of snapshot.entitlements) {
    if (
      row.sourceType !== SUBSCRIPTION_SOURCE_TYPE ||
      exported.has(row.sourceId) ||
      // An exhausted plan counts even after its row is closed, so the next run agrees.
      !(
        plans.exhausted.has(row.sourceId) ||
        (row.deletedAt === null && plans.writerWins(row.sourceId))
      ) ||
      decidedElsewhere(row)
    )
      continue;
    const members = row.organizationId === null ? [] : (membersOf.get(row.organizationId) ?? []);
    const ids = [
      row.metadata["railsUserId"],
      row.userId === null ? null : railsIdByUser.get(row.userId),
      ...members.flatMap((member) => [
        member.fields["legacyRailsUserId"],
        railsIdByUser.get(member.userId),
      ]),
    ];
    for (const id of new Set(ids)) {
      if (typeof id === "string") add(id, row.sourceId);
    }
  }
  return people;
}

/**
 * For people on `--carry-bare-pro`: which of their plans aren't over, and which
 * named plans aren't theirs. Every plan counts: each line in the export, with or
 * without a seat, and each plan only a grant knows, open or closed. Rails says
 * nothing about how one of those ended. A grant is theirs by the Rails id on it or by
 * its account, also an account that is linked to nobody and only has their address.
 * So is a grant in a team, by a seat of theirs there, when the export names nobody on the
 * plan: it doesn't have it, or has it without an account or without any members. A closed
 * seat counts too: it can have closed with the plan, and then nothing else says that they
 * were on it. One too many means at most that somebody isn't given the grant.
 */
function carryPlansOf(
  list: CarryList,
  input: {
    readonly snapshot: CbSnapshot;
    readonly plans: WriterPlans;
    readonly subscriptions: ReadonlyMap<string, RailsSubscription>;
    /** The plans in the export with somebody on them, also somebody on the block list. */
    readonly withPeople: ReadonlySet<string>;
    readonly planPeople: ReadonlyMap<string, readonly string[]>;
    /** Every account of theirs here, none of them linked to somebody else. */
    readonly accounts: ReadonlyMap<string, ReadonlySet<string>>;
    readonly nowMs: number;
  },
): (railsUserId: string) => CarryPlans {
  const { snapshot, plans, subscriptions } = input;
  const theirs = new Map<string, Set<string>>();
  const add = (railsUserId: unknown, planId: string) => {
    if (typeof railsUserId !== "string" || !list.has(railsUserId)) return;
    theirs.set(railsUserId, (theirs.get(railsUserId) ?? new Set<string>()).add(planId));
  };
  for (const [planId, sub] of subscriptions) {
    for (const member of sub.members) add(member.railsUserId, planId);
  }
  const railsIdByUser = new Map(snapshot.users.map((user) => [user.id, user.legacyRailsUserId]));
  const byAccount = new Map<string, string[]>();
  for (const [railsUserId, userIds] of input.accounts) {
    for (const userId of userIds) push(byAccount, userId, railsUserId);
  }
  /** By the Rails id on a grant or a seat, or by its account. */
  const addOwner = (named: unknown, userId: string | null, planId: string) => {
    add(named, planId);
    if (userId === null) return;
    add(railsIdByUser.get(userId), planId);
    // Two people can have the address of one account. A name on the row settles whose it is.
    if (typeof named === "string" && /^[1-9]\d*$/.test(named)) return;
    for (const railsUserId of byAccount.get(userId) ?? []) add(railsUserId, planId);
  };
  const membersOf = membersByTeam(snapshot);
  const withGrant = new Set<string>();
  const withOpenGrant = new Set<string>();
  for (const row of snapshot.entitlements) {
    if (row.sourceType !== SUBSCRIPTION_SOURCE_TYPE) continue;
    withGrant.add(row.sourceId);
    if (plans.isOpen(row)) withOpenGrant.add(row.sourceId);
    addOwner(row.metadata["railsUserId"], row.userId, row.sourceId);
    const team = teamOf(row);
    if (team === null || input.withPeople.has(row.sourceId)) continue;
    for (const { fields, userId } of membersOf.get(team) ?? []) {
      addOwner(fields["legacyRailsUserId"], userId, row.sourceId);
    }
  }
  for (const [railsUserId, planIds] of input.planPeople) {
    for (const planId of planIds) add(railsUserId, planId);
  }
  return (railsUserId) => {
    const own = theirs.get(railsUserId) ?? new Set<string>();
    const named = list.get(railsUserId) ?? [];
    const isOver = (planId: string) => {
      const sub = subscriptions.get(planId);
      const end = railsTimestampToIso(sub?.currentPeriodEnd);
      return planIsOver(
        {
          seenCanceled: named.includes(planId),
          railsStatus: sub?.status ?? null,
          endMs: end === null ? Number.NaN : Date.parse(end),
          hasOpenGrant: withOpenGrant.has(planId),
          mapped: plans.mapped.has(planId),
          exhausted: plans.exhausted.has(planId),
        },
        input.nowMs,
      );
    };
    const known = (planId: string) => subscriptions.has(planId) || withGrant.has(planId);
    const others = named.filter((planId) => !own.has(planId));
    return {
      running: [...own].filter((planId) => !isOver(planId)).toSorted(),
      notTheirs: others.filter(known).toSorted(),
      unknown: others.filter((planId) => !known(planId)),
    };
  };
}

/**
 * Plan the import. People on the block list (`snapshot.blocked`) are held, and so is
 * whoever an operator put on an old team or took off one: the plan reads the export as if
 * they weren't in it, and leaves every row and seat they have here as it is.
 */
export function computeDeltaPlan(
  fullExport: RailsAccessExport,
  snapshot: CbSnapshot,
  nowMs: number,
  options: DeltaPlanOptions = {},
): DeltaPlan {
  const blocked = heldPeople(fullExport, snapshot);
  const railsExport = withoutPeople(fullExport, blocked);
  const blockedCbUserIds = new Set(
    [...ownAccounts(accountsOf(fullExport, snapshot, blocked), snapshot).values()].flatMap(
      (userIds) => Array.from(userIds),
    ),
  );
  const isBlocked = (cbUserId: string | null, railsUserId: unknown) =>
    (typeof railsUserId === "string" && blocked.has(railsUserId)) ||
    (cbUserId !== null && blockedCbUserIds.has(cbUserId));
  const existingBareProActive = new Set(
    snapshot.entitlements.flatMap((row) => {
      const railsUserId = row.metadata["railsUserId"];
      return row.sourceType === BARE_PRO_ACTIVE_SOURCE_TYPE &&
        row.deletedAt === null &&
        typeof railsUserId === "string"
        ? [railsUserId]
        : [];
    }),
  );
  const entitlementsById = new Map(snapshot.entitlements.map((row) => [row.id, row]));
  // R5: CourseBuilder owns an adopted team. Checked before every hold, so an
  // adopted team never asks for a seat-flag ruling either.
  const adoptedOrganizations = new Set(snapshot.handedOver.map((team) => team.organizationId));
  const adoptedSources = new Set(snapshot.handedOver.map((team) => team.sourceId));
  const inAdoptedTeam = (
    organizationId: string | null,
    source?: { readonly sourceType: string; readonly sourceId: string },
  ) =>
    (organizationId !== null && adoptedOrganizations.has(organizationId)) ||
    (source?.sourceType === SUBSCRIPTION_SOURCE_TYPE && adoptedSources.has(source.sourceId));
  const orphanRailsUserIds = new Set(railsExport.orphanRailsUserIds);
  const isOrphan = (railsUserId: unknown) =>
    typeof railsUserId === "string" && orphanRailsUserIds.has(railsUserId);
  const subscriptionsById = new Map(
    railsExport.subscriptions.map((sub) => [sub.railsAccountSubscriptionId, sub]),
  );
  const plans = writerPlans(
    snapshot.entitlements,
    SUBSCRIPTION_SOURCE_TYPE,
    snapshot.mappedSourceIds,
    options.writerPlans ?? NO_WRITER_PLAN_OPTIONS,
    nowMs,
  );
  const decidedElsewhere = (row: CbEntitlement | ExpectedEntitlement) =>
    inAdoptedTeam(row.organizationId, row) ||
    isOrphan(row.metadata["railsUserId"]) ||
    isBlocked(row.userId, row.metadata["railsUserId"]);
  // Without an account a plan gives nobody a grant, so the export says nothing about its rows.
  const exportedPlans = new Map(
    [...subscriptionsById].filter(([, sub]) => sub.railsAccountId !== null),
  );
  const openPlanRows = snapshot.entitlements.filter(
    (row) => row.sourceType === SUBSCRIPTION_SOURCE_TYPE && plans.isOpen(row),
  );
  /**
   * When this person's own grant from the plan ends after this import. Never a
   * colleague's or the team's, and no grant this import closes.
   */
  const accountPlanEnd = (planId: string, railsUserId: string): string | null | undefined => {
    const exhausted = plans.exhausted.has(planId);
    if (!exhausted && !plans.writerWins(planId)) return undefined;
    const sub = exportedPlans.get(planId);
    if (!sub?.railsAccountId) return null;
    const accountId = sub.railsAccountId;
    const paid = subscriptionPaidThrough(sub, nowMs);
    const seatIds = new Set(
      sub.members
        .filter((member) => member.hasMemberRole && member.railsUserId === railsUserId)
        .map((member) =>
          projectionIds.entitlement(accountSeatKey(planId, memberMembershipId(accountId, member))),
        ),
    );
    const ownRows = openPlanRows.filter(
      (row) =>
        row.sourceId === planId &&
        row.userId !== null &&
        row.metadata["railsUserId"] === railsUserId &&
        // Under another id it stays only while Rails has no newer grant to replace it.
        ((paid && seatIds.has(row.id)) || (plans.writerWins(planId) && (!paid || exhausted))),
    );
    // One under an older seat id can close while the current seat's is open.
    const own = ownRows.find((row) => seatIds.has(row.id)) ?? ownRows[0];
    // This import gives them a missing grant with the date of the plan's open one.
    if (own === undefined) return paid && !exhausted ? plans.planEnd(planId) : null;
    const railsEnd = railsTimestampToIso(sub.currentPeriodEnd);
    // Exhausted and ruled for Rails: an earlier end in Rails counts.
    return plans.rulings.get(planId) === "rails" &&
      railsEnd !== null &&
      own.expiresAt !== null &&
      Date.parse(railsEnd) < Date.parse(own.expiresAt)
      ? railsEnd
      : own.expiresAt;
  };
  const planPeople = peopleOnWriterPlans(
    snapshot,
    plans,
    subscriptionsById,
    exportedPlans,
    decidedElsewhere,
  );
  const carryList: CarryList = options.carryBarePro ?? new Map();
  const carry = checkCarried({
    listed: carryList.keys(),
    userIds: new Set(fullExport.users.map((user) => user.railsUserId)),
    orphanIds: orphanRailsUserIds,
    blockedIds: new Set(snapshot.blocked.railsUserIds),
    changedByHandIds: changedByHandPeople(fullExport, snapshot),
    signedInLately: proHoldersSignedIn(railsExport.proHolders, nowMs, options.bareProActiveDays),
    plansOf: carryPlansOf(carryList, {
      snapshot,
      plans,
      subscriptions: subscriptionsById,
      withPeople: new Set(
        fullExport.subscriptions
          .filter((sub) => sub.members.length > 0)
          .map((sub) => sub.railsAccountSubscriptionId),
      ),
      planPeople,
      accounts: ownAccounts(accountsOf(railsExport, snapshot, new Set(carryList.keys())), snapshot),
      nowMs,
    }),
    giveNotSignedIn: options.carryNotSignedIn ?? false,
  });
  const scope = deltaScope(
    railsExport,
    nowMs,
    options,
    existingBareProActive,
    {
      rowState: (entitlementId) => {
        const row = entitlementsById.get(entitlementId);
        return legacyRowState(row === undefined ? [] : [row]);
      },
      handedOver: snapshot.handedOver,
      accountPlanEnd,
    },
    planPeople,
    carry.given,
  );
  const { backing, barePro, heldLegacy, heldManaged, staleByGrantedUser, projectedExport } = scope;
  const identities = resolveIdentities(projectedExport, snapshot);
  const railsProjection = buildExpectedProjection(
    projectedExport,
    identities,
    barePro.active,
    staleByGrantedUser,
    nowMs,
  );
  const unpaidSeats = new Set(
    [...exportedPlans.values()]
      .filter((sub) => !subscriptionPaidThrough(sub, nowMs))
      .flatMap((sub) =>
        sub.members
          .filter((member) => member.hasMemberRole)
          .map((member) => seatName(sub.railsAccountSubscriptionId, member.railsUserId)),
      ),
  );
  const dates = writerDates({
    entitlements: railsProjection.entitlements,
    unpaidTeamIds: railsProjection.unpaidTeamIds,
    seatedUnpaid: (row) =>
      row.userId !== null && unpaidSeats.has(seatName(row.sourceId, row.metadata["railsUserId"])),
    subscriptions: exportedPlans,
    railsEnd: (planId) => railsTimestampToIso(subscriptionsById.get(planId)?.currentPeriodEnd),
    rows: snapshot.entitlements,
    sourceType: SUBSCRIPTION_SOURCE_TYPE,
    plans,
    decidedElsewhere,
  });
  const expected: ExpectedProjection = { ...railsProjection, entitlements: dates.entitlements };
  const keptOpenIds = new Set([...dates.kept].flatMap(([id, how]) => (how === "open" ? [id] : [])));
  const keptEndedIds = new Set(
    [...dates.kept].flatMap(([id, how]) => (how === "ended" ? [id] : [])),
  );
  const keptMembershipIds = new Set<string>();
  // Their organization isn't in the export either, so nothing in it says the seats
  // are gone. An ended plan counts too: a late payment would find a team without seats.
  const keptOrganizations = new Set(
    [...dates.kept.keys()].flatMap((id) => {
      const row = entitlementsById.get(id);
      const team = row === undefined ? null : teamOf(row);
      return team !== null && !expected.organizations.has(team) ? [team] : [];
    }),
  );
  const closedOnMappedPlan: WriterPlanReport["closed"][number][] = [];
  /**
   * Rails names the owner. Where it names none, the CourseBuilder team does. If neither
   * does, this person may well be the one paying.
   */
  const ownsWithoutSeat = (row: CbEntitlement, railsUserId: string) => {
    const members = subscriptionsById.get(row.sourceId)?.members ?? [];
    // With a seat, only a row under its older id closes: they get the one under the new id.
    if (members.some((member) => member.railsUserId === railsUserId && member.hasMemberRole)) {
      return false;
    }
    const owners = members.filter((member) => member.hasOwnerRole);
    if (owners.length > 0) return owners.some((member) => member.railsUserId === railsUserId);
    const team = teamOf(row);
    const teamOwners = snapshot.memberships.filter(
      (membership) =>
        team !== null && membership.organizationId === team && membership.role === "owner",
    );
    return (
      teamOwners.length === 0 ||
      teamOwners.some(
        (membership) =>
          membership.userId === row.userId ||
          membership.fields["legacyRailsUserId"] === railsUserId,
      )
    );
  };
  /**
   * Everything this import leaves the same person (or the team itself) on that plan ends sooner.
   * Never true for an ended row: whatever takes its place is open.
   */
  const replacedSooner = (row: CbEntitlement) => {
    const left = [...expected.entitlements.values()].filter(
      (next) =>
        next.sourceType === SUBSCRIPTION_SOURCE_TYPE &&
        next.sourceId === row.sourceId &&
        // The person's Rails account can be linked to another user here by now.
        (next.userId === row.userId ||
          (typeof row.metadata["railsUserId"] === "string" &&
            next.metadata["railsUserId"] === row.metadata["railsUserId"])),
    );
    return (
      left.length > 0 &&
      left.every(
        (next) =>
          next.expiresAt !== null &&
          (row.expiresAt === null || Date.parse(next.expiresAt) < Date.parse(row.expiresAt)),
      )
    );
  };
  const ops: DeltaOp[] = [];
  const unresolvedRailsUserIds = new Set(
    [...identities].filter(([, outcome]) => outcome.kind === "unresolved").map(([id]) => id),
  );
  const heldLegacyRowIds = new Set(
    heldLegacy.map((held) =>
      projectionIds.entitlement(
        `${BACKING_SOURCE_TYPES.legacy_subscription}:${held.railsSourceId}:${held.railsUserId}`,
      ),
    ),
  );
  const heldEntitlementIds = new Set<string>();
  const heldMembershipIds = new Set<string>();
  let revokeHeldForStaleLegacy = 0;
  let orphanRowsRevoked = 0;
  // Held means nothing revoked: a held bare or stale-only holder keeps every
  // row and seat flag they have until a person rules on them.
  const heldRailsUserIds = new Set([
    ...barePro.held.map((holder) => holder.railsUserId),
    ...heldLegacy.map((held) => held.railsUserId),
    ...heldManaged.map((held) => held.railsUserId),
    ...blocked,
  ]);
  const heldCbUserIds = new Set([
    ...blockedCbUserIds,
    ...snapshot.users
      .filter(
        (user) => user.legacyRailsUserId !== null && heldRailsUserIds.has(user.legacyRailsUserId),
      )
      .map((user) => user.id),
  ]);
  const isHeldUser = (cbUserId: string | null, railsUserId: unknown) =>
    (typeof railsUserId === "string" && heldRailsUserIds.has(railsUserId)) ||
    (cbUserId !== null && heldCbUserIds.has(cbUserId));
  // An organization row grants a held member through their seat: keep it too. Not
  // for somebody blocked: the team's own row isn't theirs, and nobody waits for them.
  const heldOrganizations = new Set(
    snapshot.memberships
      .filter(
        (membership) =>
          membership.organizationId !== null &&
          membershipGrants(membership) &&
          isHeldUser(membership.userId, membership.fields["legacyRailsUserId"]) &&
          !isBlocked(membership.userId, membership.fields["legacyRailsUserId"]),
      )
      .map((membership) => membership.organizationId),
  );
  let revokeHeldForHeldUser = 0;
  let membershipRevokeHeldForHeldUser = 0;
  const heldForMemberEntitlementIds = new Set<string>();
  assertHeldNotOrphaned(heldRailsUserIds, orphanRailsUserIds);
  // Organizations that also carry live grants this delta does not own (for
  // example a CourseBuilder Stripe team subscription). Their seat flags gate
  // those grants too, so the delta never clears them.
  const nativeOrganizations = new Set(
    snapshot.entitlements
      .filter(
        (row) =>
          row.deletedAt === null &&
          row.organizationId !== null &&
          !DELTA_OWNED_SOURCE_TYPES.has(row.sourceType),
      )
      .map((row) => row.organizationId),
  );
  // An ended plan alone doesn't keep a seat that gives access to a CourseBuilder plan.
  const openKeptOrganizations = new Set(
    [...keptOpenIds].flatMap((id) => {
      const row = entitlementsById.get(id);
      return row === undefined ? [] : [teamOf(row)];
    }),
  );
  const seatStaysForWriter = (organizationId: string | null) =>
    organizationId !== null &&
    keptOrganizations.has(organizationId) &&
    (openKeptOrganizations.has(organizationId) || !nativeOrganizations.has(organizationId));
  let membershipRevokeHeldForIdentity = 0;
  let membershipFlagHeldForNativeOrganization = 0;
  const rulings = options.seatFlagRulings ?? new Map<string, SeatFlagRuling>();
  const heldSeatFlags: HeldSeatFlag[] = [];
  /** Hold a seat flag unless a person ruled `clear`; true means push the op. */
  const holdSeatFlag = (membership: Pick<CbMembership, "id" | "userId" | "organizationId">) => {
    const ruling = rulings.get(membership.id) ?? null;
    heldSeatFlags.push({
      membershipId: membership.id,
      userId: membership.userId,
      organizationId: membership.organizationId ?? "",
      ruling,
    });
    if (ruling === "clear") return true;
    membershipFlagHeldForNativeOrganization++;
    return false;
  };
  let handedOverEntitlementOps = 0;
  let handedOverMembershipOps = 0;
  let handedOverOrganizationOps = 0;

  for (const [railsUserId, outcome] of identities) {
    if (outcome.kind === "created") {
      ops.push({
        kind: "user_create",
        key: opKey("user_create", outcome.userId),
        railsUserId,
        user: outcome.user,
      });
    } else if (outcome.kind === "linked") {
      ops.push({
        kind: "user_link",
        key: opKey("user_link", outcome.userId),
        userId: outcome.userId,
        railsUserId,
      });
    } else if (outcome.kind === "matched" && outcome.emailUpdate) {
      ops.push({
        kind: "user_email_update",
        key: opKey("user_email_update", outcome.userId),
        userId: outcome.userId,
        railsUserId,
        email: outcome.emailUpdate.to,
        previousEmail: outcome.emailUpdate.from,
      });
    }
  }

  const organizationIds = new Set(snapshot.organizationIds);
  for (const organization of expected.organizations.values()) {
    if (organizationIds.has(organization.id)) continue;
    // r1 B4: withheld, never silently: an adopted marker names an organization that is gone.
    if (adoptedOrganizations.has(organization.id)) {
      handedOverOrganizationOps++;
      continue;
    }
    ops.push({
      kind: "organization_create",
      key: opKey("organization_create", organization.id),
      organization,
    });
  }

  const membershipsById = new Map(snapshot.memberships.map((row) => [row.id, row]));
  for (const membership of expected.memberships.values()) {
    const existing = membershipsById.get(membership.id);
    if (
      inAdoptedTeam(membership.organizationId) ||
      (existing !== undefined && inAdoptedTeam(existing.organizationId))
    ) {
      if (!existing || membershipReasons(membership, existing).length > 0)
        handedOverMembershipOps++;
      continue;
    }
    if (!existing) {
      ops.push({
        kind: "membership_create",
        key: opKey("membership_create", membership.id),
        membership,
        reasons: ["new"],
      });
      continue;
    }
    const clearsFlag = membershipGrants(existing) && !membershipGrants(membership);
    let target = membership;
    if (clearsFlag && isHeldUser(existing.userId, existing.fields["legacyRailsUserId"])) {
      membershipRevokeHeldForHeldUser++;
      heldMembershipIds.add(existing.id);
      target = keepSeatFlag(membership, existing);
    } else if (
      clearsFlag &&
      existing.organizationId &&
      nativeOrganizations.has(existing.organizationId) &&
      !holdSeatFlag(existing)
    ) {
      target = keepSeatFlag(membership, existing);
    }
    const reasons = membershipReasons(target, existing);
    if (reasons.length > 0) {
      ops.push({
        kind: "membership_update",
        key: opKey("membership_update", membership.id),
        membership: target,
        reasons,
      });
    }
  }

  // A Rails-sourced seat flag that Rails no longer backs would keep granting
  // through organization-level entitlements; clear it.
  let activeRailsSeatFlags = 0;
  const railsIdByAccount = new Map(snapshot.users.map((user) => [user.id, user.legacyRailsUserId]));
  for (const membership of snapshot.memberships) {
    const source = membership.fields["source"];
    // Put on the team by an operator. Rails may never have had them, so no hold names them,
    // but the team's grant reaches them all the same. Somebody Rails deleted isn't kept,
    // and a team that is billed here is out of this.
    if (
      source === OLD_TEAM_MEMBER_SOURCE &&
      changedByHand(membership.fields) &&
      membershipGrants(membership) &&
      !inAdoptedTeam(membership.organizationId) &&
      !isOrphan(membership.fields["legacyRailsUserId"]) &&
      !isOrphan(railsIdByAccount.get(membership.userId))
    )
      heldMembershipIds.add(membership.id);
    if (typeof source !== "string" || !RAILS_MEMBERSHIP_SOURCES.has(source)) continue;
    if (!membershipGrants(membership)) continue;
    if (inAdoptedTeam(membership.organizationId)) {
      // An expected row was counted above.
      if (!expected.memberships.has(membership.id)) handedOverMembershipOps++;
      continue;
    }
    activeRailsSeatFlags++;
    // An expected row is handled above as create/update (no double count).
    if (expected.memberships.has(membership.id)) continue;
    const railsUserId = membership.fields["legacyRailsUserId"];
    if (isHeldUser(membership.userId, railsUserId)) {
      membershipRevokeHeldForHeldUser++;
      heldMembershipIds.add(membership.id);
      continue;
    }
    if (typeof railsUserId === "string" && unresolvedRailsUserIds.has(railsUserId)) {
      membershipRevokeHeldForIdentity++;
      continue;
    }
    if (seatStaysForWriter(membership.organizationId) && !isOrphan(railsUserId)) {
      keptMembershipIds.add(membership.id);
      continue;
    }
    if (
      membership.organizationId &&
      nativeOrganizations.has(membership.organizationId) &&
      !holdSeatFlag(membership)
    ) {
      continue;
    }
    // Orphans (a grant line, no user line: deleted in Rails) are revoked:
    // Rails grants a deleted user nothing.
    if (typeof railsUserId === "string" && orphanRailsUserIds.has(railsUserId)) {
      orphanRowsRevoked++;
    }
    ops.push({
      kind: "membership_revoke",
      key: opKey("membership_revoke", membership.id),
      membershipId: membership.id,
    });
  }

  const paidManagedById = new Map(scope.paidManaged.map((paid) => [paid.entitlementId, paid]));
  const managedEnds: ManagedEnd[] = [];
  /** Grants not given because CourseBuilder owns the team: what they would replace stays. */
  const withheld = new Set<string>();
  for (const entitlement of expected.entitlements.values()) {
    const existing = entitlementsById.get(entitlement.id);
    const change = classifyEntitlement(entitlement, existing);
    // r1 B2: the row it would overwrite counts too, so nothing moves out of an adopted team.
    if (
      inAdoptedTeam(entitlement.organizationId, entitlement) ||
      (existing !== undefined && inAdoptedTeam(existing.organizationId, existing))
    ) {
      if (change) handedOverEntitlementOps++;
      for (const holder of holdersOf(entitlement)) withheld.add(holder);
      continue;
    }
    if (change) {
      const paid = paidManagedById.get(entitlement.id);
      const endReasons = paid === undefined ? [] : managedEndReasons(change, existing);
      if (paid !== undefined && endReasons.length > 0) managedEnds.push(paid);
      ops.push({
        kind: change.kind,
        key: opKey(change.kind, entitlement.id),
        entitlement,
        reasons: [
          ...endReasons,
          ...(dates.planDated.has(entitlement.id) ? [PLAN_END] : []),
          ...change.reasons,
        ],
      });
    }
  }

  const endedManagedById = new Map(scope.endedManaged.map((ended) => [ended.entitlementId, ended]));
  const keptManagedRowIds = new Set(scope.keptManaged.map(managedRowId));
  const coveredById = new Map(scope.covered.map(({ entry }) => [entry.entitlementId, entry]));
  const coveredByAccountGrant: CoveredLegacyGrant[] = [];
  let revokeHeldForIdentity = 0;
  let activeOwnedEntitlements = 0;
  for (const row of snapshot.entitlements) {
    if (row.deletedAt !== null || !DELTA_OWNED_SOURCE_TYPES.has(row.sourceType)) continue;
    if (inAdoptedTeam(row.organizationId, row)) {
      // An expected row was counted above.
      if (!expected.entitlements.has(row.id)) handedOverEntitlementOps++;
      continue;
    }
    activeOwnedEntitlements++;
    if (expected.entitlements.has(row.id)) continue;
    if (holdersOf(row).some((holder) => withheld.has(holder))) {
      handedOverEntitlementOps++;
      continue;
    }
    const ended = endedManagedById.get(row.id);
    if (ended !== undefined && row.userId !== null) {
      const entitlement = backingEntitlement(
        { ...ended, source: "managed_subscription", heldReason: ended.reason },
        row.userId,
      );
      const change = classifyEntitlement(entitlement, row);
      // Paid to a later day: Rails' side has no grant for them, so this row is accepted by name.
      if (Date.parse(ended.expiresAt) > nowMs) heldEntitlementIds.add(row.id);
      if (change === null) continue;
      const endReasons = managedEndReasons(change, row);
      if (endReasons.length > 0) managedEnds.push(ended);
      ops.push({
        kind: change.kind,
        key: opKey(change.kind, row.id),
        entitlement,
        reasons: [MANAGED_TEAM_NOT_PAID, ...endReasons, ...change.reasons],
      });
      continue;
    }
    // The grant writer's to end. An ended row stays too: it can still be paid late.
    if (dates.kept.has(row.id)) {
      if (keptOpenIds.has(row.id)) heldEntitlementIds.add(row.id);
      continue;
    }
    if (keptManagedRowIds.has(row.id)) {
      // No paid-to date: the row stays, although something else grants this person.
      heldEntitlementIds.add(row.id);
      continue;
    }
    if (heldLegacyRowIds.has(row.id)) {
      // Held, not revoked: a person rules on stale legacy subscriptions.
      revokeHeldForStaleLegacy++;
      heldEntitlementIds.add(row.id);
      continue;
    }
    const railsUserId = row.metadata["railsUserId"];
    if (isHeldUser(row.userId, railsUserId)) {
      revokeHeldForHeldUser++;
      heldEntitlementIds.add(row.id);
      continue;
    }
    if (row.organizationId !== null && heldOrganizations.has(row.organizationId)) {
      // Kept for a held member's seat; every other member keeps it too.
      revokeHeldForHeldUser++;
      heldEntitlementIds.add(row.id);
      heldForMemberEntitlementIds.add(row.id);
      continue;
    }
    if (typeof railsUserId === "string" && unresolvedRailsUserIds.has(railsUserId)) {
      // Rails still grants this user; we just could not resolve them. Keep the row.
      revokeHeldForIdentity++;
      continue;
    }
    // Expired by the export's clock: Rails dropped it for time, not for a cancel.
    const kind =
      row.expiresAt !== null && Date.parse(row.expiresAt) <= nowMs
        ? "entitlement_expire"
        : "entitlement_revoke";
    if (typeof railsUserId === "string" && orphanRailsUserIds.has(railsUserId)) {
      orphanRowsRevoked++;
    }
    if (row.sourceType === SUBSCRIPTION_SOURCE_TYPE && plans.mapped.has(row.sourceId)) {
      closedOnMappedPlan.push({
        railsAccountSubscriptionId: row.sourceId,
        entitlementId: row.id,
        railsUserId: typeof railsUserId === "string" ? railsUserId : null,
        openAndDeletedInRails: kind === "entitlement_revoke" && isOrphan(railsUserId),
        openAndOwner:
          kind === "entitlement_revoke" &&
          typeof railsUserId === "string" &&
          !isOrphan(railsUserId) &&
          ownsWithoutSeat(row, railsUserId),
        openAndReplacedSooner: replacedSooner(row),
      });
    }
    const coveredRow = kind === "entitlement_revoke" ? coveredById.get(row.id) : undefined;
    if (coveredRow === undefined) {
      ops.push({ kind, key: opKey(kind, row.id), entitlementId: row.id });
      continue;
    }
    coveredByAccountGrant.push(coveredRow);
    ops.push({
      kind,
      key: opKey(kind, row.id),
      entitlementId: row.id,
      reason: COVERED_BY_ACCOUNT_GRANT,
    });
  }

  // Only materialize identities needed by a grant or by surviving live access.
  // Evaluate the final rows: a revoked/expired subscription must not bootstrap
  // seats for people who never had access, even if it was live before this plan.
  const projected = simulateApply(snapshot, ops, new Date(nowMs).toISOString());
  const grantingIds = new Set(
    ops.flatMap((op) => (op.kind === "entitlement_grant" ? [op.entitlement.id] : [])),
  );
  const neededUsers = new Set<string>();
  const neededOrganizations = new Set<string>();
  const neededMemberships = new Set<string>();
  const grantingOrganizations = new Set<string>();
  for (const row of projected.entitlements) {
    if (row.deletedAt !== null) continue;
    const live = row.expiresAt === null || Date.parse(row.expiresAt) > nowMs;
    if (!live && !grantingIds.has(row.id)) continue;
    if (row.userId) neededUsers.add(row.userId);
    if (row.organizationId) neededOrganizations.add(row.organizationId);
    if (row.organizationMembershipId) neededMemberships.add(row.organizationMembershipId);
    // An organization grant reaches only memberships whose seat flag grants.
    if (live && row.organizationId && row.userId === null) {
      grantingOrganizations.add(row.organizationId);
    }
  }
  for (const membership of projected.memberships) {
    if (
      membership.organizationId &&
      membershipGrants(membership) &&
      grantingOrganizations.has(membership.organizationId)
    ) {
      neededMemberships.add(membership.id);
    }
    if (!neededMemberships.has(membership.id)) continue;
    neededUsers.add(membership.userId);
    if (membership.organizationId) neededOrganizations.add(membership.organizationId);
  }
  let skippedOrganizations = 0;
  let skippedMemberships = 0;
  const skippedUsers: string[] = [];
  const skippedAccounts: string[] = [];
  const skippedAccountUsers: string[] = [];
  const retained = ops.filter((op) => {
    if (op.kind === "user_create" && !neededUsers.has(op.user.id)) {
      skippedUsers.push(op.railsUserId);
      return false;
    }
    if (op.kind === "organization_create" && !neededOrganizations.has(op.organization.id)) {
      skippedOrganizations++;
      const railsId = op.organization.fields["legacyRailsAccountId"];
      if (typeof railsId === "string") skippedAccounts.push(railsId);
      return false;
    }
    if (op.kind === "membership_create" && !neededMemberships.has(op.membership.id)) {
      skippedMemberships++;
      const railsId = op.membership.fields["legacyRailsAccountUserId"];
      if (typeof railsId === "string") skippedAccountUsers.push(railsId);
      return false;
    }
    return true;
  });
  const skipped: DeltaPlan["skippedGrantless"] = {
    users: skippedUsers.length,
    organizations: skippedOrganizations,
    memberships: skippedMemberships,
    sampleRailsUserIds: skippedUsers.toSorted().slice(0, 5),
    sampleRailsAccountIds: skippedAccounts.toSorted().slice(0, 5),
    sampleRailsAccountUserIds: skippedAccountUsers.toSorted().slice(0, 5),
  };
  const sorted = retained.toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // A seat that isn't given is no under-grant, unless the plan's open team grant reaches them.
  const openTeamGrants = new Set(
    snapshot.entitlements
      .filter(
        (row) =>
          row.sourceType === SUBSCRIPTION_SOURCE_TYPE && row.userId === null && plans.isOpen(row),
      )
      .map((row) => row.sourceId),
  );
  const seatsNotGiven = new Set(
    dates.notGiven
      .filter((row) => row.userId !== null && !openTeamGrants.has(row.sourceId))
      .map((row) => seatName(row.sourceId, row.metadata["railsUserId"])),
  );
  const shadowExport: RailsAccessExport = {
    ...projectedExport,
    subscriptions: projectedExport.subscriptions.map((sub) =>
      Object.assign({}, sub, {
        members: sub.members.filter(
          (member) =>
            !seatsNotGiven.has(seatName(sub.railsAccountSubscriptionId, member.railsUserId)),
        ),
      }),
    ),
  };
  return {
    ops: sorted,
    skippedGrantless: skipped,
    identities,
    expected,
    revokeHeldForIdentity,
    membershipRevokeHeldForIdentity,
    membershipFlagHeldForNativeOrganization,
    heldSeatFlags,
    handedOver: {
      teams: snapshot.handedOver.length,
      entitlementOps: handedOverEntitlementOps,
      membershipOps: handedOverMembershipOps,
      organizationOps: handedOverOrganizationOps,
    },
    unusedSeatFlagOverrides: [...rulings.keys()].filter(
      (id) => !heldSeatFlags.some((held) => held.membershipId === id),
    ),
    activeOwnedEntitlements,
    activeRailsSeatFlags,
    liveBackingGrants: backing.live,
    backingWithoutPro: backing.withoutPro,
    barePro,
    carry,
    projectedExport,
    heldLegacySubscriptions: heldLegacy,
    heldManagedSubscriptions: heldManaged,
    keptManagedSubscriptions: scope.keptManaged,
    managedEnds,
    paidManaged: scope.paidManaged,
    endlessManaged: scope.endlessManaged,
    endedManaged: scope.endedManaged,
    endedManagedUserIds: new Set(scope.endedManaged.map((ended) => ended.railsUserId)),
    coveredByAccountGrant,
    coveredLegacy: scope.covered.map(({ entry }) => entry),
    unusedLegacyGives: scope.unusedLegacyGives,
    legacyAccountReview: scope.legacyAccountReview,
    staleLegacyAll: backing.held,
    revokeHeldForStaleLegacy,
    revokeHeldForHeldUser,
    membershipRevokeHeldForHeldUser,
    orphanRowsRevoked,
    heldEntitlementIds,
    heldMembershipIds,
    heldForMemberEntitlementIds,
    shadowExport,
    writerPlans: {
      differences: dates.differences,
      notGiven: dates.notGiven,
      lessThanRails: dates.lessThanRails,
      keptOpenIds,
      keptEndedIds,
      keptMembershipIds,
      unknownExhausted: [...plans.exhausted]
        .filter(
          (planId) =>
            !exportedPlans.has(planId) &&
            !snapshot.entitlements.some(
              (row) => row.sourceType === SUBSCRIPTION_SOURCE_TYPE && row.sourceId === planId,
            ),
        )
        .toSorted(),
      closed: closedOnMappedPlan,
      barePro: scope.bareProOnWriterPlan,
      unusedRulings: plans.unusedRulings,
    },
  };
}

/** Identity ops: the identity pass applies only these, then the full plan re-runs. */
export const IDENTITY_OP_KINDS: ReadonlySet<DeltaOpKind> = new Set([
  "user_email_update",
  "user_link",
]);

// ---------------------------------------------------------------------------
// Simulated apply (same semantics as the store's SQL)

/** Upserts clear the delta's own revoke markers (the store uses JSON_REMOVE). */
function withoutKeys(record: JsonRecord, keys: readonly string[]): JsonRecord {
  const result: JsonRecord = { ...record };
  for (const key of keys) delete result[key];
  return result;
}

function mergePatch(stored: JsonRecord, patch: JsonRecord): JsonRecord {
  const result: JsonRecord = { ...stored };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = value;
  }
  return result;
}

export function simulateApply(
  snapshot: CbSnapshot,
  ops: readonly DeltaOp[],
  nowIso: string,
): CbSnapshot {
  const users = new Map(snapshot.users.map((row) => [row.id, row]));
  const organizationIds = new Set(snapshot.organizationIds);
  const memberships = new Map(snapshot.memberships.map((row) => [row.id, row]));
  const entitlements = new Map(snapshot.entitlements.map((row) => [row.id, row]));

  for (const op of ops) {
    switch (op.kind) {
      case "user_create":
        if (!users.has(op.user.id)) {
          users.set(op.user.id, {
            id: op.user.id,
            email: op.user.email,
            legacyRailsUserId: op.railsUserId,
            matchedExportEmails: [],
          });
        }
        break;
      case "user_link": {
        const user = users.get(op.userId);
        if (user && user.legacyRailsUserId === null) {
          users.set(op.userId, { ...user, legacyRailsUserId: op.railsUserId });
        }
        break;
      }
      case "user_email_update": {
        const user = users.get(op.userId);
        if (user) {
          // A fresh read pairs the new email with its export email, and the
          // old email (now free) with nobody.
          users.set(op.userId, { ...user, email: op.email, matchedExportEmails: [op.email] });
        }
        break;
      }
      case "organization_create":
        organizationIds.add(op.organization.id);
        break;
      case "membership_create":
      case "membership_update": {
        const existing = memberships.get(op.membership.id);
        memberships.set(op.membership.id, {
          id: op.membership.id,
          organizationId: op.membership.organizationId,
          userId: op.membership.userId,
          role: op.membership.role,
          fields: withoutKeys(mergePatch(existing?.fields ?? {}, op.membership.fields), [
            "memberRoleClearedBy",
          ]),
        });
        break;
      }
      case "membership_revoke": {
        const existing = memberships.get(op.membershipId);
        if (existing) {
          memberships.set(op.membershipId, {
            ...existing,
            fields: { ...existing.fields, hasAccountMemberRole: false },
          });
        }
        break;
      }
      case "entitlement_grant":
      case "entitlement_extend":
      case "entitlement_update": {
        const existing = entitlements.get(op.entitlement.id);
        const row = op.entitlement;
        entitlements.set(row.id, {
          id: row.id,
          entitlementType: row.entitlementType,
          userId: row.userId,
          organizationId: row.organizationId,
          organizationMembershipId: row.organizationMembershipId,
          sourceType: row.sourceType,
          sourceId: row.sourceId,
          metadata: withoutKeys(mergePatch(existing?.metadata ?? {}, row.metadata), [
            "revokedBy",
            "revokedReason",
          ]),
          expiresAt: row.expiresAt,
          deletedAt: null,
        });
        break;
      }
      case "entitlement_revoke":
      case "entitlement_expire": {
        const existing = entitlements.get(op.entitlementId);
        if (
          existing &&
          existing.deletedAt === null &&
          DELTA_OWNED_SOURCE_TYPES.has(existing.sourceType)
        ) {
          entitlements.set(op.entitlementId, {
            ...existing,
            metadata: { ...existing.metadata, ...revokedStamp(op) },
            deletedAt: nowIso,
          });
        }
        break;
      }
    }
  }

  return {
    users: [...users.values()],
    exportEmailKeys: snapshot.exportEmailKeys,
    organizationIds: [...organizationIds],
    memberships: [...memberships.values()],
    entitlements: [...entitlements.values()],
    handedOver: snapshot.handedOver,
    mappedSourceIds: snapshot.mappedSourceIds,
    movedOffExportEmail: snapshot.movedOffExportEmail,
    blocked: snapshot.blocked,
  };
}
