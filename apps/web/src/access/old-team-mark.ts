// What `pnpm old-team:member` leaves on a membership row it changed. Rails knows
// nothing of that change, so the access import would take it back. It leaves
// everybody with this mark alone instead: `heldPeople` in rails-access-delta.ts.
//
// No database here: the command writes the mark, the import's store reads the rows.
import { z } from "zod";

/** The key in `egghead_OrganizationMembership.fields`. */
export const OLD_TEAM_MARK = "oldTeamChange";

/** The `source` of a membership row the command made. The import made all the others. */
export const OLD_TEAM_MEMBER_SOURCE = "old_team_member";

export const oldTeamMarkSchema = z.strictObject({
  state: z.enum(["added", "removed"]),
  at: z.iso.datetime(),
  /** The approved plan that did it. */
  planSha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** The desk's case. */
  supportReference: z.string(),
});
export type OldTeamMark = z.infer<typeof oldTeamMarkSchema>;

/** Any mark counts here, also one nobody can read: leaving somebody alone is the safe side. */
export const changedByHand = (fields: Readonly<Record<string, unknown>>) =>
  (fields[OLD_TEAM_MARK] ?? null) !== null;
