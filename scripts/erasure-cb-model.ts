import { contactHash, linkTable } from "../apps/web/src/old-mail/identity";
import { createHash, createHmac } from "node:crypto";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import {
  ERASURE_SENTINEL_USER_ID,
  ERASURE_SENTINEL_EMAIL,
  isErasureSentinelUser,
} from "@egghead/core/erasure-sentinel";
import { extractEmails } from "./erasure-cb-email";
import {
  LEGACY_INDEX_IDENTITY_COLUMNS,
  LEGACY_INDEX_TABLE,
  legacyIndexMarkers,
  legacyIndexRowMatches,
  legacyIndexSubject,
  railsIdOf,
  type LegacyIndexAccess,
} from "./erasure-cb-legacy-index";
import { reviewedUnknownAccount, type ReviewedBlockerException } from "./erasure-cb-exceptions";
import { isGithubLinkWithoutSignIn } from "./erasure-cb-github-link";
import {
  NATIVE_REQUEST_AUTHORITY,
  NATIVE_REQUEST_INELIGIBLE,
  NATIVE_REQUEST_SOURCE,
  isOverWithoutRails,
  railsIdOfFacts,
} from "./erasure-cb-native-request";
import { SHARED_ADDRESS_UNCLEAR, type Neighbour } from "./erasure-cb-shared-address";
import { scrubSubscriptionFields } from "./erasure-cb-subscription-fields";
import {
  NATIVE_SIGNUP_INTENT_TABLE,
  isSignupLinkRowFor,
  identityTokenIdentifiers,
  isSendWindowRow,
} from "../apps/web/src/signup/native-signup-identifiers";
import { isRailsScrubbedEmailOf } from "../apps/web/src/access/blocked-people";
import { date } from "./erasure-cb-date";
import {
  earlierPaymentOnly,
  olderPurchases,
  type EarlierCharge,
  type EarlierPayment,
  type OlderPurchase,
} from "./erasure-cb-earlier-payment";
import { importedOrganizations } from "./erasure-cb-organization";
import { ownImportTimes } from "./erasure-cb-own-import";
import {
  boundRailsId,
  newerAccountHold,
  preAxiomHold,
  type NewerRailsAccount,
  type PreAxiomBinding,
  type PreAxiomHold,
  type AuthoritySource,
} from "./erasure-cb-preaxiom";

const binaryCell = z.object({
  kind: z.literal("binary"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  length: z.number().int().nonnegative(),
});
export const scalar = z.preprocess(
  (value) =>
    Buffer.isBuffer(value)
      ? {
          kind: "binary",
          sha256: createHash("sha256").update(value).digest("hex"),
          length: value.length,
        }
      : value,
  z.union([z.string(), z.number(), z.boolean(), z.null(), binaryCell]),
);
export type Cell = z.infer<typeof scalar>;
export { date };
export type Row = Record<string, Cell>;
export type Snapshot = Record<string, Row[]>;
export type Column = { table: string; column: string; dataType: string; primary: boolean };
export type Change = { table: string; key: Row; before: Row; set: Row | null };
export type Candidate = {
  id: string;
  hmac: string;
  group:
    | "returned"
    | "paid"
    | "delete"
    | "erasure-time-unknown"
    | "held: unresolved coverage"
    | "charged after erasure";
  activity: { any: boolean; noneSinceImport: boolean | null };
  liveSubscriptions: number;
  paidChargesAfterErasure: number;
  paidChargeIdsAfterErasure: string[];
  authorityCommitment: string;
  authoritySource?: AuthoritySource;
  holdReason?: PreAxiomHold | "AUTHORITY_SOURCE_CONFLICT";
  blockers: string[];
  unprovenProfileRows?: string[];
  /** Profiles whose saved choices may be this person's, and nothing settles it. */
  unprovenSavedChoices?: string[];
  changes: Change[];
  /** Erased-Rails-id markers to record (index-key digests); omitted when none. */
  legacyIndexMarkers?: string[];
  /** Other old accounts whose index rows at this address stay; omitted when none. */
  legacyIndexStays?: string[];
  /** Rails ids that have this address today and aren't this person; omitted when none. */
  newerRailsUserIds?: string[];
  /** Only when they'd be `paid` without erasure-cb-earlier-payment.ts. */
  clearedDespiteEarlierPayment?: EarlierPayment;
  /** Progress rows dated after the deletion that only our import wrote; omitted when none. */
  ignoredImportRows?: number;
  /** For the reader only: not part of the commitment. Omitted when none. */
  olderPurchases?: OlderPurchase[];
};
export type StripeEvidence = Map<
  string,
  {
    live: number;
    latest: number;
    recentPaid?: boolean;
    complete?: boolean;
    openDisputes?: number;
    paidChargesAfterErasure?: number;
    paidChargeIdsAfterErasure?: string[];
    returnedChargeIds?: string[];
    /** Paid, not refunded, before the deletion, as far back as the pass asks. */
    earlierCharges?: EarlierCharge[];
    /** Anything paid at or after the deletion, refunded or not. */
    paidSinceErasure?: boolean;
    /** Money on its way: a charge, an invoice or a payment that isn't over. */
    moneyInFlight?: boolean;
    coverageGaps?: string[];
  }
>;
export type Match = { hmac: string; rawEmails: string[] };
export type RailsFacts = {
  // Zod optional boundary fields may be explicitly undefined in parsed v2 evidence.
  preAxiomBindings?: PreAxiomBinding[] | undefined;
  preAxiomReadComplete?: boolean | undefined;
  preAxiomUnresolvedBindings?: number | undefined;
  preAxiomLiveSubscriptions?: number | undefined;
  authoritySource?: Exclude<AuthoritySource, "pre-axiom-binding"> | undefined;
  authorityConflict?: boolean | undefined;
  custodyUnresolvedUpperBound?: boolean | undefined;
  resolvedRailsUserId?: string | null | undefined;
  railsUserCount?: number | undefined;
  loginAtAddress?: boolean | undefined;
  onlyOwnScrambledAddress?: boolean | undefined;
  ownRailsUserId?: string | undefined;
  newerRailsAccounts?: NewerRailsAccount[] | undefined;
  subscriptionIds?: string[];
  importedAt?: string | null;
  erasureAt: string | null;
  firstDeletionStartedAt?: string | null | undefined;
  lastDeletionCompletedAt?: string | null | undefined;
  userCreatedAt: string | null;
  lastSignInAt: string | null;
  previousSignInAt?: string | null | undefined;
  sameSignInIp?: boolean | undefined;
  activityAfterDeletion?: number | undefined;
  customerIds: string[];
  subscriptions: {
    createdAt: string;
    live: boolean;
    stripeId?: string | null | undefined;
    paidUntil?: string | null | undefined;
  }[];
  purchases: {
    createdAt: string;
    unrefunded: boolean;
    selfInitiated?: boolean;
    chargeId?: string | null | undefined;
  }[];
  coverage: "complete" | "partial";
};
export const TOMBSTONE = ERASURE_SENTINEL_USER_ID;

// Explicit reviewed table policies. Unknown identity-bearing tables stop apply.
export const deleteTables = [
  "Account",
  "Session",
  "Profile",
  "UserPrefs",
  "UserRole",
  "UserPermission",
  "CommunicationPreference",
  "ContentContribution",
  "LessonProgress",
  "ResourceProgress",
  "DeviceAccessToken",
  "DeviceVerification",
  "PersonalAccessToken",
  "LegacyFeedToken",
  "Entitlement",
  "QuestionResponse",
  "Comment",
  "VerificationToken",
  "PurchaseUserTransfer",
  "Invite",
  "NativeSignupIntent",
  "MemberEmailChange",
  "MarketingOptOut",
  "MarketingSavedChoice",
  "MarketingDeliveryLink",
] as const;
export const moneyTables = [
  "Purchase",
  "MerchantCustomer",
  "MerchantCharge",
  "MerchantSubscription",
  "Subscription",
  "MerchantEvents",
  "MerchantSession",
] as const;
export const sharedTables = [
  "Organization",
  "OrganizationMembership",
  "OrganizationMembershipRole",
  "ContentResource",
  "ContentResourceVersion",
] as const;
// Owned unprefixed writer state is retained, never passed to the mutation allowlist.
export const retainedWriterPolicies = new Map([
  ["GrantEventClaim", "keyed-claim"],
  ["GrantEventReceipt", "keyed-receipt"],
  ["GrantSubscriptionMap", "provider-source-map"],
  ["GrantEventResolution", "keyed-resolution"],
  ["GrantEventParked", "keyed-parked"],
  ["RenewalNoticeSubscription", "provider-mutex"],
  ["RenewalNoticeClaim", "keyed-claim"],
  ["SubscriptionReceiptClaim", "keyed-claim"],
]);
export const isOwnedTable = (name: string) =>
  name.startsWith("egghead_") || retainedWriterPolicies.has(name);
// The legacy identity index is deleted per subject by Rails id and index-key email
// HMAC (erasure-cb-legacy-index.ts); its run and lock tables hold no identity.
export const policyTables = new Set<string>([
  ...["User", ...deleteTables, ...moneyTables, ...sharedTables].map((s) => `egghead_${s}`),
  LEGACY_INDEX_TABLE,
]);
export const userColumns = new Set([
  "userId",
  "sourceUserId",
  "targetUserId",
  "invitedById",
  "verifiedByUserId",
  "createdById",
  "personalOrganizationUserId",
]);
export const identityColumn = (name: string) =>
  userColumns.has(name) ||
  /email|subscriber|respondent|(?:user|owner|author|customer)_?id|createdBy|inviterId/i.test(name);
const mappedIdentity = new Set([
  ...userColumns,
  "email",
  "inviteEmail",
  "acceptedEmail",
  "organizationMembershipId",
  "createdByOrganizationMembershipId",
  "merchantCustomerId",
  "emailListSubscriberId",
  "respondentKey",
  "legacyRailsUserId",
  "legacyContactId",
  "railsEmailSha256",
  "emailVerified",
]);
// The index's identity columns are mapped on the index table only, never by name elsewhere.
const mappedIdentityColumn = (table: string, column: string) =>
  table === LEGACY_INDEX_TABLE
    ? LEGACY_INDEX_IDENTITY_COLUMNS.has(column)
    : mappedIdentity.has(column);
export function asciiIdentity(email: string): boolean {
  return (
    Array.from(email).every((character) => character.charCodeAt(0) <= 127) &&
    email.toLowerCase() ===
      email.replace(/[A-Z]/g, (s) => String.fromCharCode(s.charCodeAt(0) + 32))
  );
}
const mappedPayload = new Set([
  "email",
  "inviteEmail",
  "acceptedEmail",
  "identifier",
  "fields",
  "payload",
  "metadata",
]);

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  return value;
}
export function sha(value: unknown): string {
  return createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(canonical(value)))
    .digest("hex");
}
export function keyed(value: unknown, key: string): string {
  return createHmac("sha256", key)
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}
const DAY_MS = 86400000;
/** Rails can run a deletion again. Runs further apart may have a return between them.
 * The same ten minutes as deletion_runs_seconds in rails-erasure-cb-evidence.rb, which
 * decides from when Rails counts what the account did. */
const DELETION_RUNS_MS = 10 * 60_000;
/** Rails can note a sign-in or two from the browser someone deleted their account in.
 * That isn't a return: no address leads to the account any more, all of it was within
 * a day of the first start, from one IP address, and the account did nothing after the
 * deletion. Its runs were over within ten minutes. The erasure date itself is the start, so that everything
 * else after it counts as activity. Anything missing here still holds. */
function signInFromDeletion(rail: RailsFacts): boolean {
  const signedInAt = date(rail.lastSignInAt);
  const startedAt = date(rail.firstDeletionStartedAt ?? null);
  const completedAt = date(rail.lastDeletionCompletedAt ?? null);
  if (signedInAt === null || startedAt === null || completedAt === null) return false;
  // Rails keeps two times. Null is "only one", undefined is "nobody read it".
  if (rail.previousSignInAt === undefined) return false;
  const previousAt = date(rail.previousSignInAt);
  const dayAfter = startedAt + DAY_MS;
  return (
    rail.onlyOwnScrambledAddress === true &&
    completedAt <= startedAt + DELETION_RUNS_MS &&
    signedInAt <= dayAfter &&
    (previousAt === null || previousAt < startedAt || rail.sameSignInIp === true) &&
    rail.activityAfterDeletion === 0
  );
}
function rows(snapshot: Snapshot, table: string): Row[] {
  return snapshot[`egghead_${table}`] ?? [];
}
function ids(source: Row[]): Set<Cell> {
  return new Set(source.map((row) => row["id"] ?? null));
}
function collectStrings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(collectStrings);
  if (v !== null && typeof v === "object") return Object.values(v).flatMap(collectStrings);
  return [];
}
function strings(value: Cell | undefined): string[] {
  if (typeof value !== "string") return [];
  try {
    const decoded: unknown = JSON.parse(value);
    return collectStrings(decoded);
  } catch {
    return [value];
  }
}
/**
 * Whether the key is there exactly when the list of refusals is. The saved choices are
 * only found through that list, so without it nobody could say whose they are.
 */
export const marketingListFits = (columns: readonly Column[], hasKey: boolean) => {
  const has = (name: string) => columns.some((column) => column.table === `egghead_${name}`);
  return (
    has("MarketingOptOut") === hasKey &&
    (hasKey || (!has("MarketingSavedChoice") && !has("MarketingDeliveryLink")))
  );
};
/** A refusal that somebody got by signing up at its address. It proves no ownership. */
const copied = (row: Row) => row["kind"] === "user" && row["originalId"] !== null;
const marketingProfileKey = (row: Row) => JSON.stringify([row["kind"], row["identifier"]]);

/** Only direct member rows establish profile ownership. Copies neither
 * add an owner nor cancel another member's claim. */
export function marketingProfileOwners(stops: Row[]) {
  const direct = new Map<string, Set<string>>();
  for (const row of stops) {
    if (row["kind"] !== "user" || row["originalId"] !== null) continue;
    const event = z.string().parse(row["eventKey"]);
    const members = direct.get(event) ?? new Set<string>();
    members.add(z.string().parse(row["identifier"]));
    direct.set(event, members);
  }
  const owners = new Map<string, Set<string>>();
  const verified = new Map<string, Set<string>>();
  for (const row of stops) {
    if (row["kind"] !== "contact" && row["kind"] !== "cio") continue;
    const members = direct.get(z.string().parse(row["eventKey"]));
    if (!members) continue;
    const links = row["source"] === "operator-link" ? verified : owners;
    const key = marketingProfileKey(row);
    const linked = links.get(key) ?? new Set<string>();
    for (const member of members) linked.add(member);
    links.set(key, linked);
  }
  return {
    of: (row: Row) =>
      verified.get(marketingProfileKey(row)) ?? owners.get(marketingProfileKey(row)),
    /** Only what an operator checked. It settles a profile that anything else disputes. */
    checked: (row: Row) => verified.get(marketingProfileKey(row)),
  };
}

export async function buildPlan(input: {
  marketingKey?: string | undefined;
  snapshot: Snapshot;
  columns: Column[];
  key: string;
  asOf: number;
  stripe: StripeEvidence;
  matches?: Map<string, Match>;
  rails: Map<string, RailsFacts>;
  findings?: Map<string, string[]>;
  reviewedBlockerExceptions?: readonly ReviewedBlockerException[];
  payloadMatches?: readonly { hmac: string; table: string; key: Row }[];
  /** The custody decision for the legacy identity index; required when the table exists. */
  legacyIndex?: LegacyIndexAccess;
  /** By account id: the other old accounts at their address. Any other row there holds them. */
  neighbours?: ReadonlyMap<string, readonly Neighbour[]>;
  /** Rails ids that aren't whoever's has the address now: they moved away or are deleted. */
  leftRailsIds?: ReadonlySet<string>;
  /** Hashes of addresses somebody left, and nothing says any more who. */
  leftByNobodyKnown?: ReadonlySet<string>;
}): Promise<{ candidates: Candidate[]; blockers: string[] }> {
  const { snapshot, columns, key, asOf, stripe } = input;
  const blockers: string[] = [];
  if (
    [...input.rails.values()].some(
      (facts) =>
        facts.preAxiomBindings !== undefined &&
        facts.erasureAt === null &&
        facts.preAxiomReadComplete !== true,
    )
  )
    blockers.push("PRE_AXIOM_PARTIAL_READ");
  for (const table of ["egghead_User", "egghead_ErasureSuppression"]) {
    if (!snapshot[table]) throw new Error("required erasure source table missing");
  }
  for (const column of columns.filter((entry) => entry.table.startsWith("egghead_"))) {
    if (
      identityColumn(column.column) &&
      (!policyTables.has(column.table) || !mappedIdentityColumn(column.table, column.column)) &&
      column.table !== "egghead_ErasureSuppression"
    ) {
      blockers.push(`unmapped identity column: ${column.table}.${column.column}`);
    }
  }
  // Never skip the index silently: with the table present and no keyed custody
  // decision, every candidate holds.
  if (
    columns.some((column) => column.table === LEGACY_INDEX_TABLE) &&
    input.legacyIndex?.kind !== "keyed"
  )
    blockers.push("LEGACY_INDEX_ACCESS_UNRESOLVED");
  const tombstones = new Set<string>();
  for (const row of rows(snapshot, "ErasureSuppression")) {
    if (row["liftedAt"] !== null) continue;
    const hmac = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(row["hmac"]);
    // Load time is metadata only. It is never an erasure-time substitute.
    tombstones.add(hmac);
  }
  const emails = new Set(
    Object.values(snapshot).flatMap((source) =>
      source.flatMap((row) =>
        Object.values(row)
          .flatMap(strings)
          .flatMap(extractEmails)
          .filter((s) => s.includes("@"))
          .map(normalizeSuppressionEmail),
      ),
    ),
  );
  for (const user of rows(snapshot, "User"))
    if (typeof user["email"] === "string") emails.add(normalizeSuppressionEmail(user["email"]));
  const digestCache = new Map(
    await Promise.all(
      [...emails]
        .filter(Boolean)
        .map(async (email) => [email, await suppressionHmac(email, key)] as const),
    ),
  );
  const digest = (email: string) => digestCache.get(normalizeSuppressionEmail(email)) ?? "";
  const addressByBlock = new Map<string, string>();
  const marketingKey = input.marketingKey;
  if (marketingKey) {
    await Promise.all(
      [...digestCache].map(async ([address, hash]) => {
        if (tombstones.has(hash))
          addressByBlock.set(hash, await suppressionHmac(address, marketingKey));
      }),
    );
  }
  const candidates: Candidate[] = [];
  const primaryByTable = new Map(
    [...new Set(columns.map((column) => column.table))].map((table) => [
      table,
      columns
        .filter((column) => column.table === table && column.primary)
        .map((column) => column.column),
    ]),
  );
  const indexedRows = new Map(
    Object.entries(snapshot).map(([table, source]) => [
      table,
      new Map(
        source.map((row) => [
          JSON.stringify((primaryByTable.get(table) ?? []).map((column) => row[column] ?? null)),
          row,
        ]),
      ),
    ]),
  );
  const subjects = input.matches
    ? [...input.matches.keys()]
    : rows(snapshot, "User").map((user) => z.string().parse(user["id"]));
  // Each subject's index selectors, digested under the index key before the loop.
  const legacyIndex = input.legacyIndex;
  const indexSubjects = new Map(
    legacyIndex?.kind === "keyed"
      ? await Promise.all(
          subjects.map(async (id) => {
            const user = rows(snapshot, "User").find((row) => row["id"] === id);
            const match = input.matches?.get(id);
            const email = typeof user?.["email"] === "string" ? user["email"] : "";
            const rail = input.rails.get(match?.hmac ?? digest(email));
            const subject = await legacyIndexSubject(legacyIndex, {
              user,
              rawEmails: match?.rawEmails ?? [],
              rail,
              neighbours: input.neighbours?.get(id) ?? [],
            });
            const markers = await legacyIndexMarkers(legacyIndex, subject);
            return [id, { subject, markers }] as const;
          }),
        )
      : [],
  );
  for (const id of subjects) {
    const user = rows(snapshot, "User").find((row) => row["id"] === id);
    const email = typeof user?.["email"] === "string" ? user["email"] : "";
    const match = input.matches?.get(id);
    const hmac = match?.hmac ?? digest(email);
    const rail = input.rails.get(hmac);
    if (!tombstones.has(hmac)) continue;
    const erasedAt = date(rail?.erasureAt);
    const timeUnknown = erasedAt === null;
    // A CourseBuilder-native subject: its reviewed request stands in for the
    // erasure time (erasure-cb-native-request.ts). Its own purchases, sessions
    // and tokens from before the request are its life, not a return.
    const native = rail?.authoritySource === NATIVE_REQUEST_AUTHORITY;
    const reviewedAccount = reviewedUnknownAccount({
      entries: input.reviewedBlockerExceptions ?? [],
      subject: keyed(id, key).slice(0, 16),
      erasedAt,
      asOf,
    });
    const afterErasure = (timestamp: number | null) =>
      timestamp !== null && erasedAt !== null && timestamp > erasedAt;
    const candidate: Candidate = {
      id,
      hmac,
      group: "delete",
      activity: { any: false, noneSinceImport: true },
      liveSubscriptions: 0,
      paidChargesAfterErasure: 0,
      paidChargeIdsAfterErasure: [],
      authorityCommitment: keyed(
        {
          erasureAt: rail?.erasureAt ?? null,
          importedAt: rail?.importedAt ?? null,
          ...(native ? { source: NATIVE_REQUEST_AUTHORITY } : {}),
        },
        key,
      ),
      blockers: [...(input.findings?.get(hmac) ?? [])],
      changes: [],
      ...(timeUnknown
        ? {}
        : { authoritySource: rail?.authoritySource ?? "axiom-completed-deletion-start" }),
    };
    if (!user || !email) {
      candidate.blockers.push(!user ? "USER_ROW_MISSING" : "USER_EMAIL_MISSING");
      candidate.group = "held: unresolved coverage";
      candidates.push(candidate);
      continue;
    }
    if (isErasureSentinelUser({ id, email }))
      candidate.blockers.push("RESERVED_SENTINEL_SUBJECT_REQUIRES_REVIEW");
    if ([email, ...(match?.rawEmails ?? [])].some((raw) => !asciiIdentity(raw)))
      candidate.blockers.push("NON_ASCII_IDENTITY");
    const memberships = rows(snapshot, "OrganizationMembership").filter((r) => r["userId"] === id);
    const membershipIds = ids(memberships);
    const organizations = rows(snapshot, "Organization").filter(
      (r) => r["personalOrganizationUserId"] === id,
    );
    const organizationIds = ids(organizations);
    const imported = importedOrganizations({
      id,
      railsUserId: boundRailsId(user),
      snapshot,
      asOf,
    });
    // Only this person's own rows in it, never somebody else's that names them.
    const leavable = (table: string, row: Row) =>
      row["userId"] === id &&
      typeof row["organizationId"] === "string" &&
      imported.has(row["organizationId"]) &&
      (table === "egghead_OrganizationMembership" || table === "egghead_Entitlement");
    const customers = rows(snapshot, "MerchantCustomer").filter((r) => r["userId"] === id);
    const customerIds = ids(customers);
    const charges = rows(snapshot, "MerchantCharge").filter(
      (r) => r["userId"] === id || customerIds.has(r["merchantCustomerId"] ?? null),
    );
    const chargeIds = ids(charges);
    const merchantSubscriptions = rows(snapshot, "MerchantSubscription").filter((r) =>
      customerIds.has(r["merchantCustomerId"] ?? null),
    );
    const subscriptionIds = ids(merchantSubscriptions);
    const purchases = rows(snapshot, "Purchase").filter(
      (r) =>
        r["userId"] === id ||
        membershipIds.has(r["organizationMembershipId"] ?? null) ||
        chargeIds.has(r["merchantChargeId"] ?? null),
    );
    const relatedMemberships = rows(snapshot, "OrganizationMembership").filter(
      (row) => row["userId"] === id || row["invitedById"] === id,
    );
    for (const row of [...relatedMemberships, ...purchases]) {
      const orgId = row["organizationId"];
      if (
        orgId !== null &&
        orgId !== undefined &&
        !(relatedMemberships.includes(row) && leavable("egghead_OrganizationMembership", row)) &&
        !rows(snapshot, "Organization").some(
          (org) => org["id"] === orgId && org["personalOrganizationUserId"] === id,
        )
      )
        candidate.blockers.push("NON_PERSONAL_ORGANIZATION");
      if (row["bulkCouponId"]) candidate.blockers.push("BULK_PURCHASE_REQUIRES_REVIEW");
    }
    const purchaseIds = ids(purchases);
    const subscriptions = rows(snapshot, "Subscription").filter((r) =>
      subscriptionIds.has(r["merchantSubscriptionId"] ?? null),
    );
    const merchantSessionIds = new Set(purchases.map((r) => r["merchantSessionId"] ?? null));
    const providerIds = new Set(
      [...customers, ...charges, ...merchantSubscriptions].flatMap((r) =>
        typeof r["identifier"] === "string" ? [r["identifier"]] : [],
      ),
    );
    const owns = (r: Row) =>
      Object.entries(r).some(
        ([column, value]) =>
          (userColumns.has(column) && value === id) ||
          ((column === "organizationMembershipId" ||
            column === "createdByOrganizationMembershipId") &&
            membershipIds.has(value)),
      );
    const selected = new Map<string, Row[]>();
    for (const table of policyTables) selected.set(table, (snapshot[table] ?? []).filter(owns));
    selected.set("egghead_User", [user]);
    selected.set("egghead_MerchantCustomer", customers);
    selected.set("egghead_MerchantCharge", charges);
    selected.set("egghead_MerchantSubscription", merchantSubscriptions);
    selected.set("egghead_Subscription", subscriptions);
    selected.set("egghead_Purchase", purchases);
    selected.set(
      "egghead_MerchantSession",
      rows(snapshot, "MerchantSession").filter((r) => merchantSessionIds.has(r["id"] ?? null)),
    );
    selected.set("egghead_Organization", [
      ...organizations,
      ...rows(snapshot, "Organization").filter(
        (row) => typeof row["id"] === "string" && imported.get(row["id"]) === "alone",
      ),
    ]);
    selected.set(
      "egghead_OrganizationMembership",
      rows(snapshot, "OrganizationMembership").filter(owns),
    );
    selected.set(
      "egghead_OrganizationMembershipRole",
      rows(snapshot, "OrganizationMembershipRole").filter((r) =>
        membershipIds.has(r["organizationMembershipId"] ?? null),
      ),
    );
    selected.set(
      "egghead_PurchaseUserTransfer",
      rows(snapshot, "PurchaseUserTransfer").filter(
        (r) => owns(r) || purchaseIds.has(r["purchaseId"] ?? null),
      ),
    );
    // The subject's index rows: by Rails id or by email HMAC under the index key.
    // What becomes of another old account at the address: erasure-cb-shared-address.ts.
    const indexSubject = indexSubjects.get(id)?.subject;
    const indexMarkers = indexSubjects.get(id)?.markers ?? [];
    if (indexMarkers.length) candidate.legacyIndexMarkers = indexMarkers;
    if (indexSubject) {
      selected.set(
        LEGACY_INDEX_TABLE,
        (snapshot[LEGACY_INDEX_TABLE] ?? []).filter((row) =>
          legacyIndexRowMatches(row, indexSubject),
        ),
      );
      const neighbours = input.neighbours?.get(id) ?? [];
      for (const { hold } of neighbours) if (hold) candidate.blockers.push(hold);
      const known = new Set([
        ...indexSubject.railsUserIds,
        ...neighbours.map(({ railsUserId }) => railsUserId),
      ]);
      const others = (snapshot[LEGACY_INDEX_TABLE] ?? []).filter(
        (row) =>
          typeof row["emailHmac"] === "string" &&
          indexSubject.emailHmacs.includes(row["emailHmac"]),
      );
      if (others.some((row) => !known.has(railsIdOf(row))))
        candidate.blockers.push(SHARED_ADDRESS_UNCLEAR);
      const stays = indexSubject.stays.filter((railsUserId) =>
        others.some((row) => railsIdOf(row) === railsUserId),
      );
      if (stays.length) candidate.legacyIndexStays = stays;
    }
    // The suppression row of a native request came from one, too. Its user has the
    // Rails id its facts are about, or none if Rails never knew them. Anything else
    // holds. Don't look at `rail?.erasureAt` here: an accepted request always
    // brings its own, so every native request would hold.
    const railsUserId = rail?.resolvedRailsUserId ?? null;
    if (
      native &&
      (!rows(snapshot, "ErasureSuppression").some(
        (row) =>
          row["hmac"] === hmac &&
          row["liftedAt"] === null &&
          row["source"] === NATIVE_REQUEST_SOURCE,
      ) ||
        (user["legacyRailsUserId"] ?? null) !== railsUserId ||
        boundRailsId(user) !== railsUserId ||
        // With the index table present, only a keyed read says who else is at the
        // address; with no table there is no row.
        (columns.some((column) => column.table === LEGACY_INDEX_TABLE) && !indexSubject)) &&
      !candidate.blockers.includes(NATIVE_REQUEST_INELIGIBLE)
    )
      candidate.blockers.push(NATIVE_REQUEST_INELIGIBLE);
    // Native signup: the intent row and the checkout token are keyed by this
    // subject's suppression HMAC, or the intent is linked by userId under
    // another HMAC, whose checkout token goes too (Sol r1 data-3). Send-window
    // markers go with either. A sign-in link row holds the user id as its token.
    const intents = (snapshot[NATIVE_SIGNUP_INTENT_TABLE] ?? []).filter(
      (r) => owns(r) || r["identityHmac"] === hmac,
    );
    selected.set(NATIVE_SIGNUP_INTENT_TABLE, intents);
    const tokenIdentifiers = new Set(
      [hmac, ...intents.map((r) => r["identityHmac"])]
        .filter((value) => typeof value === "string")
        .flatMap(identityTokenIdentifiers),
    );
    selected.set("egghead_VerificationToken", [
      ...(selected.get("egghead_VerificationToken") ?? []),
      ...rows(snapshot, "VerificationToken").filter(
        (r) =>
          !owns(r) &&
          ((typeof r["identifier"] === "string" && tokenIdentifiers.has(r["identifier"])) ||
            isSignupLinkRowFor(r, id)),
      ),
    ]);
    for (const hit of input.payloadMatches ?? []) {
      if (hit.hmac !== hmac || retainedWriterPolicies.has(hit.table)) continue;
      if (!policyTables.has(hit.table)) {
        candidate.blockers.push(`unmapped identity payload: ${hit.table}`);
        continue;
      }
      const row = indexedRows
        .get(hit.table)
        ?.get(
          JSON.stringify(
            (primaryByTable.get(hit.table) ?? []).map((column) => hit.key[column] ?? null),
          ),
        );
      const current = selected.get(hit.table) ?? [];
      if (row && !current.includes(row)) current.push(row);
      selected.set(hit.table, current);
    }
    const marketing = "egghead_MarketingOptOut";
    const stops = (snapshot[marketing] ?? []).filter((row) => row["kind"] !== "key");
    const savedChoices = "egghead_MarketingSavedChoice";
    const choices = snapshot[savedChoices] ?? [];
    const keepHashes = new Set<Row>();
    if (marketingKey) {
      const verified = addressByBlock.get(hmac);
      // The same event ties an original to all its copies. Only the exact
      // block just read under lock can take the place of an address refusal.
      const matched = stops.filter(
        (r) =>
          (r["kind"] === "user" && r["identifier"] === id) ||
          (verified && r["kind"] === "address" && r["identifier"] === verified),
      );
      // A signup copy cannot claim a direct member's other addresses.
      const direct = new Set(
        stops
          .filter((r) => r["kind"] === "user" && r["originalId"] === null)
          .map((r) => r["eventKey"]),
      );
      const ownEvents = new Set(
        matched
          .filter(
            (r) => r["kind"] === "user" && (r["originalId"] === null || !direct.has(r["eventKey"])),
          )
          .map((r) => r["eventKey"]),
      );
      const events = new Set(matched.map((r) => r["eventKey"]));
      const otherMembers = new Set(
        stops
          .filter((r) => r["kind"] === "user" && r["identifier"] !== id)
          .map((r) => r["eventKey"]),
      );
      const owners = marketingProfileOwners(stops);
      // A shortcut can be discarded on weaker evidence than a refusal. Never
      // turn its contact or address into proof for a stop or a saved choice.
      const shortcuts = snapshot[linkTable] ?? [];
      if (shortcuts.length) {
        const addresses = new Set([
          hmac,
          ...rows(snapshot, "MemberEmailChange")
            .filter((r) => r["userId"] === id)
            .map((r) => r["oldHmac"]),
        ]);
        const mine = new Set<string>();
        const theirs = new Set<string>();
        for (const member of rows(snapshot, "User")) {
          const legacy = member["legacyContactId"];
          if (typeof legacy === "string" && legacy)
            (member["id"] === id ? mine : theirs).add(contactHash(marketingKey, legacy));
        }
        for (const row of stops) {
          if (row["kind"] !== "contact" || typeof row["identifier"] !== "string") continue;
          const who = owners.of(row);
          const hash = contactHash(marketingKey, row["identifier"]);
          if (who?.has(id)) mine.add(hash);
          else if (who?.size === 1) theirs.add(hash);
        }
        for (const row of shortcuts) {
          const hash = row["contactHash"];
          if (typeof hash === "string" && addresses.has(row["blockHash"])) mine.add(hash);
        }
        selected.set(
          linkTable,
          shortcuts.filter((row) => {
            const hash = row["contactHash"];
            return typeof hash === "string"
              ? mine.has(hash) && !theirs.has(hash)
              : addresses.has(row["blockHash"]);
          }),
        );
      }
      // Follow every occurrence of a profile tied to this person. A copy
      // made at signup alone says nothing about who owns a profile.
      for (const row of stops) if (owners.of(row)?.has(id)) events.add(row["eventKey"]);
      const unproven: string[] = [];
      selected.set(
        marketing,
        stops.filter((row) => {
          if (row["kind"] === "user") return row["identifier"] === id;
          if (row["kind"] === "address") {
            if (verified && verified === row["identifier"]) return true;
            // A shared profile or mailbox gives no claim on another member's address.
            if (
              ownEvents.has(row["eventKey"]) ||
              (events.has(row["eventKey"]) && !otherMembers.has(row["eventKey"]))
            ) {
              keepHashes.add(row);
              return true;
            }
            return false;
          }
          if (!events.has(row["eventKey"])) return false;
          const linked = owners.of(row);
          if (linked?.size === 1) return linked.has(id);
          unproven.push(z.string().parse(row["id"]));
          return false;
        }),
      );
      if (unproven.length) candidate.blockers.push("MARKETING_PROFILE_OWNERSHIP_UNPROVEN");
      candidate.unprovenProfileRows = unproven.toSorted();
      // The choices a profile had before we stopped its mail. They name no person: only the
      // refusal they were saved for and the profile say whose they are. Either is enough,
      // unless the other one is somebody else's or nobody knows whose.
      const own = new Set(selected.get(marketing));
      // A mailbox can have been several members'. With another member in the event, only a
      // refusal of their own says whose it is: not the mailbox's, not a copy that somebody
      // got by signing up with it, and not a profile, which can have come in for either.
      // A mailbox's refusal that has ended isn't copied any more, so nothing would name
      // the member who had it.
      const sure = (row: Row) =>
        own.has(row) &&
        ((row["kind"] === "user" && !copied(row)) || !otherMembers.has(row["eventKey"])) &&
        (row["kind"] !== "address" || row["endedAt"] === null);
      const copiedFrom = new Set([...own].filter(copied).map((row) => row["originalId"]));
      const maybe = (row: Row) =>
        own.has(row) ||
        copiedFrom.has(row["id"] ?? null) ||
        ((copied(row) || row["kind"] === "contact" || row["kind"] === "cio") &&
          events.has(row["eventKey"]));
      const unclear: string[] = [];
      selected.set(
        savedChoices,
        choices.filter((row) => {
          const profile = { kind: "cio", identifier: row["cioId"] ?? null };
          const checked = owners.checked(profile);
          if (checked && !checked.has(id)) return false;
          if (checked?.size === 1) return true;
          const about = stops.filter(
            (stop) =>
              stop["id"] === row["refusalId"] ||
              (stop["kind"] === "cio" && stop["identifier"] === row["cioId"]),
          );
          if (!checked && !about.some(maybe)) return false;
          if (!checked && about.every(sure)) return true;
          unclear.push(z.string().parse(row["cioId"]));
          return false;
        }),
      );
      if (unclear.length) candidate.blockers.push("MARKETING_SAVED_CHOICE_UNPROVEN");
      candidate.unprovenSavedChoices = unclear.toSorted();
    } else if (stops.length || choices.length)
      candidate.blockers.push("MARKETING_LIST_UNAVAILABLE");
    const sessions = rows(snapshot, "Session").filter(owns);
    // Session has no createdAt, so an extant session is unprovable historical
    // activity: preserve. A native subject's own sessions are deleted with it.
    let returned = !native && sessions.length > 0;
    // Nobody asked for this one: Rails had deleted them before they came here. So nobody
    // can have signed in, and somebody who did is using the account.
    const goneBeforeImport = native && isRailsScrubbedEmailOf(email, boundRailsId(user) ?? "");
    if (
      goneBeforeImport &&
      ["Session", "Account", "PersonalAccessToken", "DeviceAccessToken"].some((table) =>
        rows(snapshot, table).some(owns),
      )
    )
      returned = true;
    const userCreated = date(user["createdAt"]);
    if (!timeUnknown && userCreated === null) candidate.blockers.push("missing user creation date");
    if (afterErasure(userCreated)) returned = true;
    let ignoredImportRows = 0;
    for (const table of [
      "LessonProgress",
      "ResourceProgress",
      "PersonalAccessToken",
      "DeviceAccessToken",
      "DeviceVerification",
      "VerificationToken",
      "Account",
    ]) {
      for (const row of selected.get(`egghead_${table}`) ?? []) {
        // Someone else typing the address must not hold an erasure.
        if (table === "VerificationToken" && isSendWindowRow(row)) continue;
        const ownImport = table === "ResourceProgress" ? ownImportTimes(row) : [];
        if (ownImport.some((name) => afterErasure(date(row[name])))) ignoredImportRows++;
        for (const name of [
          "createdAt",
          "updatedAt",
          "completedAt",
          "verifiedAt",
          "lastUsedAt",
          "expires",
        ]) {
          // A future expiry (a session or token) is not activity after a request.
          if (native && name === "expires") continue;
          // Our import's own times. When the person finished it still counts.
          if (ownImport.some((own) => own === name)) continue;
          const timestamp = date(row[name]);
          if (afterErasure(timestamp)) returned = true;
        }
        if (
          table === "Account" &&
          erasedAt !== null &&
          date(row["createdAt"]) === null &&
          !reviewedAccount &&
          !(boundRailsId(user) !== null && isGithubLinkWithoutSignIn(row, id, erasedAt))
        )
          candidate.blockers.push("OAUTH_ACCOUNT_CREATION_UNKNOWN");
      }
    }
    if (ignoredImportRows) candidate.ignoredImportRows = ignoredImportRows;
    // Identity-bearing JSON may include last sign-in dates or imported timestamps.
    for (const [name, value] of Object.entries(user)) {
      if (/sign.?in|login|emailVerified/i.test(name) && value !== null) {
        const timestamp = date(value);
        if (timestamp === null) candidate.blockers.push("uninterpreted sign-in evidence");
        else if (afterErasure(timestamp)) returned = true;
      }
    }
    for (const value of strings(user["fields"])) {
      const timestamp = date(value);
      if (afterErasure(timestamp)) returned = true;
    }
    for (const row of [...subscriptions, ...merchantSubscriptions]) {
      const created = date(row["createdAt"]);
      if (!timeUnknown && created === null) candidate.blockers.push("missing financial event date");
      else if (afterErasure(created)) returned = true;
    }
    const stripeState = stripe.get(id);
    if (!timeUnknown && (!stripeState || stripeState.complete === false))
      candidate.blockers.push("Stripe evidence missing");
    candidate.blockers.push(...(stripeState?.coverageGaps ?? []));
    const selfInitiatedPurchase = (purchase: Row) =>
      purchase["userId"] === id &&
      afterErasure(date(purchase["createdAt"])) &&
      Number(purchase["totalAmount"]) > 0 &&
      purchase["status"] === "Valid" &&
      rows(snapshot, "MerchantSession").some(
        (session) =>
          session["id"] === purchase["merchantSessionId"] &&
          typeof session["identifier"] === "string" &&
          session["identifier"].startsWith("cs_"),
      ) &&
      !charges.some(
        (charge) =>
          charge["id"] === purchase["merchantChargeId"] && charge["merchantSubscriptionId"],
      );
    const returnedSubscriptionPurchase = (purchase: Row) =>
      charges.some(
        (charge) =>
          charge["id"] === purchase["merchantChargeId"] &&
          typeof charge["identifier"] === "string" &&
          stripeState?.returnedChargeIds?.includes(charge["identifier"]),
      );
    const selfPurchase =
      purchases.some(selfInitiatedPurchase) ||
      rail?.purchases.some(
        (purchase) => purchase.selfInitiated && afterErasure(date(purchase.createdAt)),
      ) === true;
    if (
      !selfPurchase &&
      !stripeState?.paidChargesAfterErasure &&
      (purchases.some(
        (purchase) =>
          afterErasure(date(purchase["createdAt"])) && !returnedSubscriptionPurchase(purchase),
      ) ||
        rail?.purchases.some((purchase) => afterErasure(date(purchase.createdAt))))
    )
      candidate.blockers.push("PURCHASE_ORIGIN_UNRESOLVED");
    candidate.liveSubscriptions = stripeState?.live ?? 0;
    candidate.paidChargesAfterErasure = stripeState?.paidChargesAfterErasure ?? 0;
    candidate.paidChargeIdsAfterErasure = stripeState?.paidChargeIdsAfterErasure ?? [];
    if (afterErasure(stripeState?.latest ?? null)) returned = true;
    const recent = purchases.some(
      (r) =>
        !selfInitiatedPurchase(r) &&
        !returnedSubscriptionPurchase(r) &&
        r["status"] !== "Refunded" &&
        (date(r["createdAt"]) ?? asOf) >= asOf - 365 * 86400000,
    );
    if (rail && afterErasure(date(rail.lastSignInAt)) && !signInFromDeletion(rail)) returned = true;
    // A browser or an app that was still signed in needs no new sign-in.
    if ((rail?.activityAfterDeletion ?? 0) > 0) returned = true;
    // A request has no deletion in Rails to count from. Rails either never knew this
    // person, or its last sign-in (above) says whether they came back.
    if (!native && !timeUnknown && rail?.activityAfterDeletion === undefined)
      candidate.blockers.push("RAILS_ACTIVITY_NOT_READ");
    if (
      rail?.subscriptions.some((s) => afterErasure(date(s.createdAt))) ||
      rail?.purchases.some((p) => p.selfInitiated && afterErasure(date(p.createdAt)))
    )
      returned = true;
    const railsRecent = rail?.purchases.some(
      (p) =>
        !(p.selfInitiated && afterErasure(date(p.createdAt))) &&
        p.unrefunded &&
        (date(p.createdAt) ?? asOf) >= asOf - 365 * 86400000,
    );
    const activityRows = [
      "Account",
      "Session",
      "LessonProgress",
      "ResourceProgress",
      "Purchase",
      "Subscription",
      "MerchantSubscription",
      "MerchantCharge",
      "DeviceAccessToken",
      "DeviceVerification",
      "PersonalAccessToken",
      "VerificationToken",
    ].flatMap((table) => selected.get(`egghead_${table}`) ?? []);
    const activityDates = activityRows
      .flatMap((row) =>
        ["createdAt", "updatedAt", "completedAt", "verifiedAt", "lastUsedAt"].map((column) =>
          date(row[column]),
        ),
      )
      .filter((value) => value !== null);
    const importedAt = date(rail?.importedAt);
    const signedIn = Object.entries(user).some(
      ([name, value]) => /sign.?in|login|emailVerified/i.test(name) && value !== null,
    );
    candidate.activity = {
      any: activityRows.length > 0 || signedIn,
      noneSinceImport:
        activityRows.length === 0 && !signedIn
          ? true
          : importedAt !== null && activityDates.length > 0 && !sessions.length
            ? Math.max(...activityDates) <= importedAt
            : null,
    };
    // Preserve the existing safety classification independently of whether a
    // time authority exists. A new authority may fill only the missing authority,
    // never erase an already established money, return or coverage hold.
    // A native subject's own money before its request is kept as accounting
    // records, so only a live subscription (Stripe's or CourseBuilder's row)
    // holds it as paid. Support cancels first.
    const cbLive = subscriptions.some((row) => {
      const status = row["status"];
      return (
        typeof status === "string" &&
        ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"].includes(status)
      );
    });
    const livePlan =
      candidate.liveSubscriptions > 0 ||
      rail?.subscriptions.some(
        (plan) =>
          plan.live &&
          !(
            goneBeforeImport &&
            isOverWithoutRails(plan, {
              asOf,
              noneRunsAtStripe: stripeState?.complete === true && stripeState.live === 0,
              askedAtStripe: rail.subscriptionIds ?? [],
            })
          ),
      );
    // Money on its way holds like a payment, also for somebody who never paid before.
    // Only a clear yes does: for most people nobody looks further than their charges.
    const paidRecently =
      railsRecent || recent || stripeState?.recentPaid || stripeState?.moneyInFlight === true;
    // It answers for the payments alone, never for a live plan.
    const earlierPayment = paidRecently
      ? earlierPaymentOnly({
          erasedAt,
          asOf,
          rails: rail,
          stripe: stripeState,
          purchases,
          charges,
          subscriptions,
        })
      : null;
    const paid = native ? livePlan || cbLive : livePlan || (paidRecently && !earlierPayment);
    const older = olderPurchases({ asOf, rails: rail, purchases, charges });
    if (older.length) candidate.olderPurchases = older;
    const reviewedGroup =
      candidate.paidChargesAfterErasure > 0
        ? "charged after erasure"
        : paid
          ? "paid"
          : selfPurchase || returned
            ? "returned"
            : "delete";
    candidate.group = timeUnknown ? "erasure-time-unknown" : reviewedGroup;
    if (earlierPayment && candidate.group === "delete")
      candidate.clearedDespiteEarlierPayment = earlierPayment;
    // Scan email columns using the same HMAC, never SQL collation/equality. JSON strings are
    // matched exactly to known IDs/emails, not substrings or LIKE. Unmapped matches stop apply.
    for (const [table, source] of Object.entries(snapshot)) {
      if (!isOwnedTable(table) || table === "egghead_ErasureSuppression" || table === marketing)
        continue;
      if (retainedWriterPolicies.has(table)) {
        if (
          source.some((row) =>
            Object.values(row)
              .flatMap(strings)
              .some(
                (value) =>
                  value === id ||
                  extractEmails(value).some((extracted) => digest(extracted) === hmac),
              ),
          )
        )
          candidate.blockers.push(`RETAINED_WRITER_PERSONAL_DATA:${table}`);
        continue;
      }
      const jsonColumns = new Set(
        columns.filter((c) => c.table === table && c.dataType === "json").map((c) => c.column),
      );
      for (const row of source) {
        let hit = false;
        for (const [name, value] of Object.entries(row)) {
          if (
            typeof value === "string" &&
            (columns.some(
              (c) =>
                c.table === table && c.column === name && /char|text|json|enum/.test(c.dataType),
            ) ||
              jsonColumns.has(name))
          ) {
            for (const str of strings(value)) {
              if (
                str === id ||
                providerIds.has(str) ||
                (str.includes("@") && digest(str) === hmac)
              ) {
                hit = true;
                if (!mappedPayload.has(name) && str.includes("@") && digest(str) === hmac)
                  candidate.blockers.push(`unmapped payload column: ${table}.${name}`);
              }
            }
          }
        }
        if (!hit) continue;
        if (!policyTables.has(table)) {
          candidate.blockers.push(`unmapped identity payload: ${table}`);
          continue;
        }
        const list = selected.get(table) ?? [];
        if (!list.includes(row)) list.push(row);
        selected.set(table, list);
      }
    }
    for (const [table, source] of selected) {
      for (const row of source) {
        const primary = columns.filter((c) => c.table === table && c.primary).map((c) => c.column);
        const keyRow: Row = {};
        for (const column of primary) keyRow[column] = row[column] ?? null;
        if (!primary.length || Object.values(keyRow).includes(null)) {
          candidate.blockers.push(`missing primary key: ${table}`);
          continue;
        }
        const relatedOrg = row["organizationId"];
        if (
          relatedOrg !== null &&
          relatedOrg !== undefined &&
          !leavable(table, row) &&
          !rows(snapshot, "Organization").some(
            (org) => org["id"] === relatedOrg && org["personalOrganizationUserId"] === id,
          )
        )
          candidate.blockers.push("NON_PERSONAL_ORGANIZATION");
        // An address without its own verified block keeps only an independent refusal.
        let set: Row | null =
          marketingKey && keepHashes.has(row)
            ? {
                originalId: null,
                endingKey: null,
                eventKey: keyed(["detached", row["id"]], marketingKey),
              }
            : null;
        if (
          typeof row["userId"] === "string" &&
          row["userId"] !== id &&
          row["userId"] !== TOMBSTONE &&
          !["egghead_Invite", "egghead_OrganizationMembership"].includes(table)
        )
          candidate.blockers.push("OTHER_USER_RECORD_REQUIRES_REVIEW");
        if (table === "egghead_ContentContribution")
          candidate.blockers.push("seller/authorship contribution requires individual review");
        if (table === "egghead_User" && row["id"] !== id)
          candidate.blockers.push("another user identity copy requires review");
        if (moneyTables.some((s) => table === `egghead_${s}`)) {
          set = {};
          for (const column of Object.keys(row)) {
            // Reviewed field-level scrub (erasure-cb-subscription-fields.ts).
            if (table === "egghead_Subscription" && column === "fields") {
              const scrub = scrubSubscriptionFields(row[column], id, TOMBSTONE);
              if (scrub.kind === "hold") candidate.blockers.push(scrub.reason);
              set[column] = scrub.kind === "scrubbed" ? scrub.value : (row[column] ?? null);
              continue;
            }
            if (column === "label") set[column] = TOMBSTONE;
            if (column === "userId") set[column] = table === "egghead_Purchase" ? null : TOMBSTONE;
            if (
              column === "organizationMembershipId" ||
              column === "organizationId" ||
              column === "ip_address" ||
              /email/i.test(column)
            )
              set[column] = null;
            if (["fields", "payload", "metadata"].includes(column)) {
              set[column] = "{}";
              if (typeof row[column] === "string") {
                let decoded: unknown;
                try {
                  decoded = JSON.parse(row[column]);
                } catch {
                  candidate.blockers.push(`MALFORMED_JSON:${table}.${column}`);
                }
                const parsed = z.record(z.string(), scalar).safeParse(decoded);
                const identityKeys = new Set([
                  "email",
                  "name",
                  "firstName",
                  "lastName",
                  "userId",
                  "ownerId",
                  "legacyRailsUserId",
                  "legacyContactId",
                  "stripeCustomerId",
                  "ip_address",
                ]);
                if (!parsed.success || Object.keys(parsed.data).some((k) => !identityKeys.has(k)))
                  candidate.blockers.push(`unreviewed financial metadata: ${table}`);
                else if ("stripeCustomerId" in parsed.data)
                  set[column] = JSON.stringify({
                    stripeCustomerId: parsed.data["stripeCustomerId"],
                  });
              }
            }
          }
          if (table === "egghead_MerchantEvents")
            candidate.blockers.push(
              "provider event financial payload needs reviewed field-level scrubbing",
            );
          // Keep cus_, charge, subscription and checkout-session lineage for refunds/disputes.
          // Never detach another buyer's shared purchase/charge/customer.
          if (
            typeof row["userId"] === "string" &&
            row["userId"] !== id &&
            row["userId"] !== TOMBSTONE
          )
            candidate.blockers.push(`shared money ownership: ${table}`);
        } else if (
          table === "egghead_ContentResource" ||
          table === "egghead_ContentResourceVersion"
        ) {
          set = { createdById: TOMBSTONE };
          if ("createdByOrganizationMembershipId" in row)
            set["createdByOrganizationMembershipId"] = null;
          if (row["createdById"] !== id)
            candidate.blockers.push(`shared content ownership: ${table}`);
          // Authored fields may carry PII; retaining authorship is a separate reviewed case.
          candidate.blockers.push("authored content requires individual review");
        } else if (table === "egghead_Organization") {
          set = { personalOrganizationUserId: null, name: TOMBSTONE, fields: "{}" };
          if ("image" in row) set["image"] = null;
          if (
            row["personalOrganizationUserId"] !== id &&
            !(typeof row["id"] === "string" && imported.get(row["id"]) === "alone")
          )
            candidate.blockers.push("shared organization identity copy");
          if (
            rows(snapshot, "OrganizationMembership").some(
              (r) => organizationIds.has(r["organizationId"] ?? null) && r["userId"] !== id,
            )
          )
            candidate.blockers.push("shared personal organization");
        } else if (table === "egghead_OrganizationMembership" && row["userId"] !== id) {
          set = { invitedById: TOMBSTONE };
          if (row["invitedById"] !== id) candidate.blockers.push("shared membership identity copy");
        } else if (table === "egghead_Invite") {
          set = {};
          if (row["userId"] === id) set["userId"] = null;
          if (row["invitedById"] === id) set["invitedById"] = TOMBSTONE;
          if (
            typeof row["inviteEmail"] === "string" &&
            extractEmails(row["inviteEmail"]).some((extracted) => digest(extracted) === hmac)
          )
            set["inviteEmail"] = ERASURE_SENTINEL_EMAIL;
          if (
            typeof row["acceptedEmail"] === "string" &&
            extractEmails(row["acceptedEmail"]).some((extracted) => digest(extracted) === hmac)
          )
            set["acceptedEmail"] = null;
        } else if (table === "egghead_PurchaseUserTransfer") {
          set = {};
          if (row["sourceUserId"] === id) set["sourceUserId"] = TOMBSTONE;
          if (row["targetUserId"] === id) set["targetUserId"] = null;
        }
        // Retained payloads not explicitly scrubbed require field-level review.
        if (set !== null)
          for (const column of ["fields", "payload", "metadata"]) {
            if (
              column in row &&
              !(column in set) &&
              row[column] !== null &&
              row[column] !== "{}" &&
              row[column] !== ""
            )
              candidate.blockers.push(`RETAINED_PAYLOAD_REQUIRES_REVIEW:${table}.${column}`);
          }
        if (set !== null)
          set = Object.fromEntries(
            Object.entries(set).filter(([column, value]) => row[column] !== value),
          );
        if (set !== null && Object.keys(set).length === 0) continue;
        if (
          set === null &&
          deleteTables.some((name) => table === `egghead_${name}`) &&
          row["userId"] === null &&
          // A guest signup intent is owned by the subject's suppression HMAC, not a user id.
          !(table === NATIVE_SIGNUP_INTENT_TABLE && row["identityHmac"] === hmac)
        ) {
          candidate.blockers.push("OWNERSHIP_UNPROVEN");
          continue;
        }
        candidate.changes.push({ table, key: keyRow, before: row, set });
      }
    }
    // Rails deleted somebody who had moved off this address, or may have: a move is on
    // record and no longer whose. Whoever has it now didn't ask for that, and evidence
    // without bindings wouldn't say so below.
    const deletedInRails = railsIdOfFacts(rail);
    if (
      !native &&
      (deletedInRails === null || boundRailsId(user) !== deletedInRails) &&
      (input.leftByNobodyKnown?.has(hmac) ||
        (deletedInRails !== null && input.leftRailsIds?.has(deletedInRails)))
    ) {
      candidate.blockers.push("RAILS_ACCOUNT_LEFT_ADDRESS");
      if (reviewedGroup === "delete") candidate.group = "held: unresolved coverage";
    }
    const bindingConflict =
      rail?.resolvedRailsUserId &&
      boundRailsId(user) &&
      rail.resolvedRailsUserId !== boundRailsId(user);
    if (rail?.newerRailsAccounts)
      candidate.newerRailsUserIds = rail.newerRailsAccounts.map((row) => row.railsUserId);
    if (
      rail?.authorityConflict ||
      candidate.blockers.includes("AUTHORITY_SOURCE_CONFLICT") ||
      new Set(rail?.preAxiomBindings?.map((binding) => binding.railsUserId)).size > 1 ||
      bindingConflict
    ) {
      candidate.holdReason = "AUTHORITY_SOURCE_CONFLICT";
      candidate.blockers.push("AUTHORITY_SOURCE_CONFLICT");
      candidate.group = timeUnknown ? "erasure-time-unknown" : "held: unresolved coverage";
    } else if ((rail?.preAxiomUnresolvedBindings ?? 0) > 0) {
      candidate.holdReason = "binding_unclear";
      candidate.group = timeUnknown ? "erasure-time-unknown" : "held: unresolved coverage";
      candidate.blockers.push("binding_unclear");
    } else if (rail?.custodyUnresolvedUpperBound) {
      candidate.holdReason = "custody_unresolved_upper_bound";
      candidate.group = "erasure-time-unknown";
    } else if (!native && !timeUnknown && rail?.newerRailsAccounts) {
      const reason = newerAccountHold({
        user,
        rails: rail,
        selected,
        stripe: stripeState,
        paidOnlyBefore: earlierPayment !== null,
      });
      if (reason) {
        candidate.holdReason = reason;
        candidate.blockers.push(reason);
        // A paid or returned person is held already and keeps that group.
        if (reviewedGroup === "delete") candidate.group = "held: unresolved coverage";
      }
    } else if (
      // A native subject's own rules above say which Rails id it has, if any.
      !native &&
      !timeUnknown &&
      rail?.preAxiomBindings !== undefined &&
      (!rail.resolvedRailsUserId || !boundRailsId(user))
    ) {
      candidate.holdReason = "binding_unclear";
      candidate.blockers.push("binding_unclear");
      candidate.group = "held: unresolved coverage";
    } else if (timeUnknown) {
      const reason = preAxiomHold({
        user,
        rails: rail,
        selected,
        stripe: stripeState,
        importedOrganizations: imported,
      });
      if (reason) candidate.holdReason = reason;
      else if (reviewedGroup !== "delete") {
        candidate.holdReason = reviewedGroup === "returned" ? "returned" : "paid";
      } else if (
        candidate.group === "erasure-time-unknown" &&
        !candidate.blockers.length &&
        !blockers.length
      ) {
        candidate.authoritySource = "pre-axiom-binding";
        candidate.group = "delete";
        candidate.authorityCommitment = keyed(
          {
            source: candidate.authoritySource,
            bindings: rail?.preAxiomBindings,
            railsUserId: boundRailsId(user),
          },
          key,
        );
      }
    }
    candidate.changes = candidate.changes.toSorted(
      (a, b) => a.table.localeCompare(b.table) || sha(a.key).localeCompare(sha(b.key)),
    );
    candidates.push(candidate);
  }
  return resolveHolds({ candidates, blockers });
}

export function resolveHolds(plan: { candidates: Candidate[]; blockers: string[] }): {
  candidates: Candidate[];
  blockers: string[];
} {
  const { candidates, blockers } = plan;
  const hashes = new Map<string, Candidate[]>();
  const owners = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const same = hashes.get(candidate.hmac) ?? [];
    same.push(candidate);
    hashes.set(candidate.hmac, same);
    for (const change of candidate.changes) {
      const key = sha({ table: change.table, key: change.key });
      const current = owners.get(key) ?? [];
      current.push(candidate);
      owners.set(key, current);
    }
  }
  for (const same of hashes.values())
    if (same.length > 1)
      for (const candidate of same) candidate.blockers.push("SHARED_TOMBSTONE_HMAC");
  for (const same of owners.values())
    if (same.length > 1 && same.some((candidate) => candidate.group === "delete"))
      for (const candidate of same) candidate.blockers.push("overlapping target rows");
  for (const candidate of candidates) {
    candidate.blockers = [...new Set([...candidate.blockers, ...blockers])].toSorted();
    if (
      candidate.blockers.includes("SHARED_TOMBSTONE_HMAC") ||
      candidate.blockers.includes("CHECKOUT_ORIGIN_CONFLICT") ||
      candidate.blockers.includes("STRIPE_ID_UNRESOLVED") ||
      (candidate.group === "delete" && candidate.blockers.length)
    )
      candidate.group = "held: unresolved coverage";
  }
  return {
    candidates: candidates.toSorted(
      (a, b) => a.hmac.localeCompare(b.hmac) || a.id.localeCompare(b.id),
    ),
    // Global coverage failures remain visible, not an always-empty receipt field.
    blockers: [...new Set(blockers)].toSorted(),
  };
}

export function mergePlans(
  plans: Awaited<ReturnType<typeof buildPlan>>[],
): Awaited<ReturnType<typeof buildPlan>> {
  return resolveHolds({
    candidates: plans.flatMap((plan) => plan.candidates),
    blockers: plans.flatMap((plan) => plan.blockers),
  });
}

/** This person's email changes that stopped partway. The pass deletes the rows,
 * and a Stripe customer can still have the other address. */
const unfinishedEmailChanges = (candidate: Candidate) =>
  candidate.group === "delete"
    ? candidate.changes.filter(
        ({ table, before }) =>
          table === "egghead_MemberEmailChange" &&
          (before["state"] === "stripe_pending" || before["state"] === "undo_pending"),
      ).length
    : 0;

/** What the reviewed receipt fixes about a person. */
export function candidateCommitment(candidate: Candidate, key: string): string {
  return keyed(committed(candidate), key);
}
const committed = ({ olderPurchases: _shownOnly, ...rest }: Candidate) => rest;
/** The receipt names days. The commitment has the exact time. */
const day = (at: string) => at.slice(0, 10);

export function publicReceipt(input: {
  plan: Awaited<ReturnType<typeof buildPlan>>;
  key: string;
  source: string;
  schema: string;
  asOf: number;
}) {
  const { plan, key } = input;
  const groups = {
    returned: 0,
    paid: 0,
    delete: 0,
    "erasure-time-unknown": 0,
    "held: unresolved coverage": 0,
    "charged after erasure": 0,
  };
  const coverageCodes = new Map<string, number>();
  for (const candidate of plan.candidates) {
    const codes = new Set(
      candidate.blockers.map((reason) =>
        (reason.split(":")[0] ?? reason)
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, "_")
          .replace(/^_|_$/g, ""),
      ),
    );
    for (const code of codes) coverageCodes.set(code, (coverageCodes.get(code) ?? 0) + 1);
  }
  const tables: Record<string, { delete: number; anonymize: number }> = {};
  for (const candidate of plan.candidates) {
    groups[candidate.group]++;
    if (candidate.group !== "delete") continue;
    for (const change of candidate.changes) {
      const counts = tables[change.table] ?? { delete: 0, anonymize: 0 };
      counts[change.set === null ? "delete" : "anonymize"]++;
      tables[change.table] = counts;
    }
  }
  return {
    version: 1,
    mode: "dry-run",
    asOf: new Date(input.asOf).toISOString(),
    source: input.source,
    schema: input.schema,
    expectedDeleteCount: groups.delete,
    matched: plan.candidates.length,
    groups,
    unknownTimeActivity: {
      anyCbActivity: plan.candidates.filter(
        (c) => c.group === "erasure-time-unknown" && c.activity.any,
      ).length,
      noneSinceImport: plan.candidates.filter(
        (c) => c.group === "erasure-time-unknown" && c.activity.noneSinceImport === true,
      ).length,
      importBoundaryOrActivityTimeUnknown: plan.candidates.filter(
        (c) => c.group === "erasure-time-unknown" && c.activity.noneSinceImport === null,
      ).length,
    },
    authoritySources: Object.fromEntries(
      [
        ...new Set(
          plan.candidates.flatMap((candidate) =>
            candidate.authoritySource ? [candidate.authoritySource] : [],
          ),
        ),
      ]
        .toSorted()
        .map((source) => [
          source,
          plan.candidates.filter((candidate) => candidate.authoritySource === source).length,
        ]),
    ),
    holdReasons: Object.fromEntries(
      [
        ...new Set(
          plan.candidates.flatMap((candidate) =>
            candidate.holdReason ? [candidate.holdReason] : [],
          ),
        ),
      ]
        .toSorted()
        .map((reason) => [
          reason,
          plan.candidates.filter((candidate) => candidate.holdReason === reason).length,
        ]),
    ),
    blockerCounts: Object.fromEntries(
      [...coverageCodes].toSorted(
        ([a, countA], [b, countB]) => countB - countA || a.localeCompare(b),
      ),
    ),
    paidChargesAfterErasure: new Set(
      plan.candidates.flatMap((candidate) => candidate.paidChargeIdsAfterErasure),
    ).size,
    legacyIndexMarkers: plan.candidates
      .filter((candidate) => candidate.group === "delete")
      .reduce((sum, candidate) => sum + (candidate.legacyIndexMarkers?.length ?? 0), 0),
    legacyIndexStays: plan.candidates
      .filter((candidate) => candidate.group === "delete")
      .reduce((sum, candidate) => sum + (candidate.legacyIndexStays?.length ?? 0), 0),
    newerRailsAccounts: plan.candidates.reduce(
      (sum, c) => sum + (c.newerRailsUserIds?.length ?? 0),
      0,
    ),
    unfinishedEmailChanges: plan.candidates.reduce((sum, c) => sum + unfinishedEmailChanges(c), 0),
    liveSubscriptions: plan.candidates.reduce((sum, c) => sum + c.liveSubscriptions, 0),
    blockers: plan.blockers,
    tables,
    targets: plan.candidates.map((c) => ({
      subject: keyed(c.id, key).slice(0, 16),
      prefix: c.hmac.slice(0, 16),
      group: c.group,
      liveSubscriptions: c.liveSubscriptions,
      paidChargesAfterErasure: c.paidChargesAfterErasure,
      blockers: [...new Set(c.blockers)].toSorted(),
      legacyIndexMarkers: c.group === "delete" ? (c.legacyIndexMarkers?.length ?? 0) : 0,
      legacyIndexStays: c.group === "delete" ? (c.legacyIndexStays?.length ?? 0) : 0,
      newerRailsAccounts: c.newerRailsUserIds?.length ?? 0,
      unfinishedEmailChanges: unfinishedEmailChanges(c),
      tables: Object.fromEntries(
        c.group === "delete"
          ? [...new Set(c.changes.map((change) => change.table))].toSorted().map((table) => [
              table,
              {
                delete: c.changes.filter((change) => change.table === table && change.set === null)
                  .length,
                anonymize: c.changes.filter(
                  (change) => change.table === table && change.set !== null,
                ).length,
              },
            ])
          : [],
      ),
      ...(c.group === "delete" && c.clearedDespiteEarlierPayment
        ? {
            clearedDespiteEarlierPayment: {
              deletedOn: day(c.clearedDespiteEarlierPayment.deletedAt),
              deletionSource: c.clearedDespiteEarlierPayment.deletionSource,
              lastPaymentOn: day(c.clearedDespiteEarlierPayment.lastPaymentAt),
              kinds: c.clearedDespiteEarlierPayment.kinds,
            },
          }
        : {}),
      ...(c.ignoredImportRows ? { ignoredImportRows: c.ignoredImportRows } : {}),
      ...(c.olderPurchases
        ? {
            olderPurchases: c.olderPurchases.map(({ at, kind, from }) => ({
              on: day(at),
              kind,
              from,
            })),
          }
        : {}),
      commitment: candidateCommitment(c, key),
    })),
    commitment: keyed(
      {
        deletes: plan.candidates.filter((c) => c.group === "delete").map(committed),
        blockers: plan.blockers,
      },
      key,
    ),
  };
}
