// One membership row of a team Rails bills, as the handover reads it. The store's
// adoption and the runner's facts both use it, so they judge the same people.
import { z } from "zod";
import { changedByHand, OLD_TEAM_MARK, oldTeamMarkSchema } from "../access/old-team-mark";
import type { ImportedMembership } from "./handover-adoption";

const fieldsSchema = z
  .object({
    hasAccountOwnerRole: z.boolean().optional(),
    hasAccountMemberRole: z.boolean().optional(),
  })
  .passthrough();

/** Roles or a mark nobody can read leave `roles` null, and the team holds. */
export function membershipFacts(row: {
  readonly id: string;
  readonly userId: string | null;
  readonly fields: unknown;
}): ImportedMembership {
  const fields = fieldsSchema.safeParse(row.fields ?? {});
  const who = { id: row.id, userId: row.userId || null };
  if (!fields.success) return { ...who, roles: null, change: null };
  const { data } = fields;
  const roles = {
    owner: data.hasAccountOwnerRole === true,
    member: data.hasAccountMemberRole === true,
  };
  if (!changedByHand(data)) return { ...who, roles, change: null };
  const mark = oldTeamMarkSchema.safeParse(data[OLD_TEAM_MARK]);
  if (!mark.success) return { ...who, roles: null, change: null };
  return { ...who, roles, change: { state: mark.data.state, at: Date.parse(mark.data.at) } };
}
