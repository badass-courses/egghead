// The organizations our Rails import made, one for each Rails account.
//
// The import never marks one as personal, so the pass used to hold everyone who
// belongs to one. Two shapes are safe to handle, and only with the import's own
// marks on both rows, or on the membership those of `pnpm old-team:member`:
//
//   - "alone": the person is its only member and nothing is owned or still open
//     on it. Their membership goes, and its name is cleared.
//   - "shared": other people are in it, and every record of this person's role
//     says they don't own it. Only this person's membership goes. The
//     organization and everyone else stay.
//
// Anything else holds the person, as before.
import { OLD_TEAM_MEMBER_SOURCE } from "../apps/web/src/access/old-team-mark";
import { date } from "./erasure-cb-date";
import type { Row, Snapshot } from "./erasure-cb-model";
import { jsonObject } from "./erasure-cb-preaxiom";

const MEMBERSHIP_SOURCES = new Set<unknown>(["rails_account_user", "rails_scoped_account_role"]);

/** The roles the import gives someone who doesn't own the account. */
const OTHER_ROLES = new Set<unknown>(["member", "user"]);

/** Where a plan or a purchase of the organization's own would be. */
const OWNED_BY_ORGANIZATION = [
  "Subscription",
  "MerchantSubscription",
  "Purchase",
  "MerchantCustomer",
  "MerchantCharge",
] as const;

/** Tables to read by organization before calling one "alone". */
export const organizationLinks = ["Entitlement", ...OWNED_BY_ORGANIZATION].map(
  (name) => `egghead_${name}`,
);

export const isImportedOrganization = (row: Row): boolean =>
  jsonObject(row["fields"])?.["source"] === "rails_account_subscription" &&
  (row["personalOrganizationUserId"] ?? null) === null;

export function importedOrganizations(input: {
  id: string;
  railsUserId: string | null;
  snapshot: Snapshot;
  asOf: number;
}): Map<string, "alone" | "shared"> {
  const { id, railsUserId, snapshot, asOf } = input;
  const rows = (name: string) => snapshot[`egghead_${name}`] ?? [];
  const open = (grant: Row) =>
    (grant["deletedAt"] ?? null) === null &&
    // No end, or one we can't read, is open.
    (date(grant["expiresAt"]) ?? Infinity) > asOf;
  const settled = new Map<string, "alone" | "shared">();
  for (const organization of rows("Organization").filter(isImportedOrganization)) {
    const organizationId = organization["id"];
    const accountId = jsonObject(organization["fields"])?.["legacyRailsAccountId"];
    if (typeof organizationId !== "string" || typeof accountId !== "string" || !accountId) continue;
    const members = rows("OrganizationMembership").filter(
      (row) => row["organizationId"] === organizationId,
    );
    const own = members.filter((row) => row["userId"] === id);
    if (own.length !== 1) continue;
    const membership = own.at(0);
    if (!membership) continue;
    const marks = jsonObject(membership["fields"]);
    const named = marks?.["legacyRailsUserId"];
    // Whoever we put on the team ourselves may never have had an account in Rails.
    const isTheirs =
      marks?.["source"] === OLD_TEAM_MEMBER_SOURCE
        ? (named ?? railsUserId) === railsUserId
        : railsUserId !== null &&
          MEMBERSHIP_SOURCES.has(marks?.["source"]) &&
          named === railsUserId;
    if (
      !marks ||
      !isTheirs ||
      marks["legacyRailsAccountId"] !== accountId ||
      (membership["personalOrganizationUserId"] ?? null) !== null
    )
      continue;
    const ofMembership = (row: Row) => row["organizationMembershipId"] === membership["id"];
    // An open seat counts even if it names nobody, or somebody else.
    if (rows("Entitlement").some((row) => ofMembership(row) && open(row))) continue;
    const grants = rows("Entitlement").filter((row) => row["organizationId"] === organizationId);
    const others = members.filter((row) => row["userId"] !== id);
    if (!others.length) {
      if (
        !grants.some(open) &&
        !OWNED_BY_ORGANIZATION.some((name) =>
          rows(name).some((row) => row["organizationId"] === organizationId),
        )
      )
        settled.set(organizationId, "alone");
    } else if (
      // The import always writes both. A missing or odd one proves nothing, and it
      // never writes a separate role, so somebody else gave this person that one.
      OTHER_ROLES.has(membership["role"]) &&
      marks["hasAccountOwnerRole"] === false &&
      !rows("OrganizationMembershipRole").some(ofMembership) &&
      !grants.some((row) => row["userId"] === id && open(row)) &&
      // Someone else's row that names this person would have to change with them.
      !others.some((row) => row["invitedById"] === id)
    )
      settled.set(organizationId, "shared");
  }
  return settled;
}
