import { z } from "zod";

export type PayerEvidence = "owner" | "not-owner" | "unknown";
export type ImportedPayerRow = {
  userId: string | null;
  organizationId: string | null;
  organizationMembershipId: string | null;
  metadata: unknown;
};
const railsId = z.union([
  z.string().regex(/^[1-9]\d*$/),
  z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .transform((value) => String(value)),
]);
const importedScope = z.object({ railsUserId: railsId, railsAccountId: railsId });
const memberSchema = z.object({
  id: z.string(),
  userId: z.string(),
  organizationId: z.string(),
  fields: z.unknown(),
});
const scopedRoles = z.object({
  legacyRailsUserId: railsId,
  legacyRailsAccountId: railsId,
  hasAccountOwnerRole: z.boolean(),
});
function jsonValue(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    const value: unknown = JSON.parse(raw);
    return value;
  } catch {
    return undefined;
  }
}

/** Import proof, not inferred owner identity. The membership must match this
 * grant's user/org/id AND both Rails scope ids. Missing proof retains the old
 * extension behaviour; an IO failure still rolls back/retries.
 */
export async function readPayerEvidence(
  grant: ImportedPayerRow,
  readMembership: (id: string) => Promise<unknown>,
): Promise<PayerEvidence> {
  const scope = importedScope.safeParse(jsonValue(grant.metadata));
  if (!scope.success || !grant.userId || !grant.organizationId || !grant.organizationMembershipId)
    return "unknown";
  const member = memberSchema.safeParse(await readMembership(grant.organizationMembershipId));
  if (
    !member.success ||
    member.data.id !== grant.organizationMembershipId ||
    member.data.userId !== grant.userId ||
    member.data.organizationId !== grant.organizationId
  )
    return "unknown";
  const roles = scopedRoles.safeParse(jsonValue(member.data.fields));
  if (
    !roles.success ||
    roles.data.legacyRailsUserId !== scope.data.railsUserId ||
    roles.data.legacyRailsAccountId !== scope.data.railsAccountId
  )
    return "unknown";
  return roles.data.hasAccountOwnerRole ? "owner" : "not-owner";
}
