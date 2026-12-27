import { z } from "zod";
import { handoverRecordSchema, handoverState } from "../team-contracts";
import type { RenewalSql } from "./journal";

export type RenewalRecipient = {
  userId: string;
  legacyUserId: string | null;
  email: string;
  firstName: string | null;
};
const fields = z.record(z.string(), z.unknown());
function jsonFields(raw: unknown) {
  return fields.parse(typeof raw === "string" ? JSON.parse(raw) : (raw ?? {}));
}
const userRow = z.object({
  userId: z.string().nullable(),
  email: z.string().nullable(),
  name: z.string().nullable(),
  userFields: z.unknown(),
});
const importedRow = userRow.extend({
  sourceId: z.string(),
  grantId: z.string().nullable(),
  organizationId: z.string().nullable(),
  membershipFields: z.unknown(),
});
const nativeRow = userRow.extend({
  subscriptionFields: z.unknown(),
  merchantCustomerId: z.string().nullable(),
  customerRowId: z.string().nullable(),
  customerId: z.string().nullable(),
  customerUserId: z.string().nullable(),
});
function recipient(row: z.infer<typeof userRow>): RenewalRecipient | null {
  if (!row.userId || !row.email || !z.email().safeParse(row.email).success) return null;
  const user = jsonFields(row.userFields);
  if (user["isBanned"] === true) return null;
  const legacy = user["legacyRailsUserId"];
  return {
    userId: row.userId,
    email: row.email,
    legacyUserId: typeof legacy === "string" && /^[1-9]\d*$/.test(legacy) ? legacy : null,
    // Rails aliases name to raw first_name: preserve blank/whitespace and all words.
    firstName: row.name,
  };
}

/** Resolve both chains. Imported scoped owner evidence beats neither a native owner
 * nor vice versa: both present must agree. Never use Stripe billing email.
 *
 * Imported evidence counts only while a live imported grant exists. A team
 * handover keeps the map row and closes every imported grant, so an adopted
 * subscription's imported rows carry no grant at all; then the native owner
 * answers, but only when the native row records that adoption (an `adopted`
 * handover for the same Rails `sourceId`). Anything else is nobody.
 */
export async function renewalRecipient(
  db: RenewalSql,
  subscriptionId: string,
  stripeCustomerId: string,
): Promise<RenewalRecipient | null> {
  // The plain comparisons find the grants by index (source_idx); the BINARY ones
  // then decide by bytes. BINARY alone reads every egghead grant for one plan.
  const imported = z.tuple([z.array(importedRow), z.unknown()]).parse(
    await db.execute(
      `SELECT map.sourceId, g.id AS grantId, u.id AS userId, u.email, u.name, u.fields AS userFields,
       g.organizationId, m.fields AS membershipFields
     FROM GrantSubscriptionMap map
     LEFT JOIN egghead_Entitlement g ON g.sourceType = 'rails_account_subscription'
       AND g.sourceId = CONVERT(map.sourceId USING utf8mb4) COLLATE utf8mb4_0900_ai_ci
       AND BINARY g.sourceId = BINARY map.sourceId
       AND BINARY g.sourceType = 'rails_account_subscription'
       AND g.entitlementType = 'egghead_all_access_subscription'
       AND g.deletedAt IS NULL AND g.organizationMembershipId IS NULL
     LEFT JOIN egghead_OrganizationMembership m ON m.organizationId = g.organizationId
     LEFT JOIN egghead_User u ON u.id = COALESCE(g.userId, m.userId)
     WHERE map.stripeSubscriptionId = ?`,
      [subscriptionId],
    ),
  )[0];
  const owners: RenewalRecipient[] = [];
  if (
    new Set(imported.map((row) => row.sourceId)).size > 1 ||
    new Set(imported.map((row) => row.organizationId)).size > 1
  )
    return null;
  // Every imported grant closed: the import says nothing, only an adoption record can.
  const importClosed = imported.length > 0 && imported.every((row) => row.grantId === null);
  for (const row of importClosed ? [] : imported) {
    if (row.organizationId !== null) {
      const membership = jsonFields(row.membershipFields);
      if (membership["hasAccountOwnerRole"] !== true) continue;
      const owner = recipient(row);
      if (!owner?.legacyUserId || membership["legacyRailsUserId"] !== owner.legacyUserId)
        return null;
      owners.push(owner);
    } else {
      const owner = recipient(row);
      if (!owner?.legacyUserId) return null;
      owners.push(owner);
    }
  }
  const unique = new Map(owners.map((owner) => [owner.userId, owner]));
  const importedOwner = unique.size === 1 ? ([...unique.values()][0] ?? null) : null;
  if (imported.length > 0 && !importClosed && !importedOwner) return null;

  // ownerId lives in Subscription.fields in published adapter-drizzle 3.1.3,
  // not a top-level column. Checkout/reconcile write this existing contract.
  // Production's MerchantCustomer is utf8mb4_0900_ai_ci and MerchantSubscription
  // utf8mb4_unicode_ci: join on the customer's collation, then bytes (status.ts).
  // A bare `=` across them is an error.
  const native = z.tuple([z.array(nativeRow), z.unknown()]).parse(
    await db.execute(
      `SELECT u.id AS userId, u.email, u.name, u.fields AS userFields,
       s.fields AS subscriptionFields, ms.merchantCustomerId, mc.id AS customerRowId,
       mc.identifier AS customerId, mc.userId AS customerUserId
     FROM egghead_Subscription s
     JOIN egghead_MerchantSubscription ms ON ms.id = s.merchantSubscriptionId
     LEFT JOIN egghead_MerchantCustomer mc ON mc.id = ms.merchantCustomerId COLLATE utf8mb4_0900_ai_ci
       AND mc.id = CAST(ms.merchantCustomerId AS BINARY)
     LEFT JOIN egghead_User u ON u.id = JSON_UNQUOTE(JSON_EXTRACT(s.fields, '$.ownerId'))
     WHERE ms.identifier = ?
       AND (JSON_EXTRACT(s.fields, '$.ownerId') IS NOT NULL
         OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(s.fields, '$.source')), '') <> 'rails_account_subscription')`,
      [subscriptionId],
    ),
  )[0];
  if (native.length > 1) return null;
  const row = native[0];
  let nativeOwner: RenewalRecipient | null = null;
  if (row) {
    // A named merchant customer the byte-exact join cannot find (a collation-equal,
    // byte-different key) would skip the customer checks below: nobody.
    if (row.merchantCustomerId !== null && row.customerRowId === null) return null;
    nativeOwner = recipient(row);
    if (!nativeOwner) return null;
    const stored = jsonFields(row.subscriptionFields);
    if (stored["ownerId"] !== nativeOwner.userId) return null;
    if (
      stored["membershipState"] !== undefined &&
      jsonFields(stored["membershipState"])["ownerId"] !== nativeOwner.userId
    )
      return null;
    if (
      (row.customerId !== null && row.customerId !== stripeCustomerId) ||
      (row.customerUserId !== null && row.customerUserId !== nativeOwner.userId)
    )
      return null;
    // Any handover record decides: only an adoption of this map's Rails sourceId
    // makes the native owner the recipient. Released means Rails sends its own
    // notice; an unreadable record, no map row or another sourceId is nobody.
    if (importClosed || handoverState(stored) !== "none") {
      const handover = handoverRecordSchema.safeParse(stored["handover"]);
      if (
        !handover.success ||
        handover.data.state !== "adopted" ||
        imported[0] === undefined ||
        handover.data.sourceId !== imported[0].sourceId
      )
        return null;
    }
  } else if (importClosed) return null;
  if (importedOwner && nativeOwner && importedOwner.userId !== nativeOwner.userId) return null;
  return nativeOwner ?? importedOwner;
}
