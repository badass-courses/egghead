// Teams handed over to CourseBuilder (team-seats S5, ADR-0001 open item 9, R5).
//
// Adoption writes a marker into the CourseBuilder subscription row's
// `fields.handover`: `{ state, sourceId, organizationId, ... }`, where sourceId
// is the Rails account subscription id and organizationId the imported team's
// organization. While the state is "adopted", CourseBuilder owns that team's
// access: the Rails access import must not re-grant its closed imported grants,
// reset its member flags or touch its memberships. A "released" marker hands the
// team back, and the import owns it again.
//
// This module only reads the marker. A marker that does not parse refuses the
// import (fail closed): guessing wrong reopens Rails access beside
// CourseBuilder's.
import { z } from "zod";

export interface HandedOverTeam {
  /** The Rails account subscription id (the imported grants' sourceId). */
  readonly sourceId: string;
  /** The imported team's organization id. */
  readonly organizationId: string;
}

const marker = z.object({
  state: z.enum(["adopted", "released"]),
  sourceId: z.string().min(1),
  organizationId: z.string().min(1),
});

const withMarker = z.object({ handover: z.unknown().optional() });

/** Value-free: names no team, user or id. */
export class HandoverMarkerError extends Error {
  override readonly name = "HandoverMarkerError";
}

/**
 * The team a CourseBuilder subscription row holds as adopted, or null when it
 * carries no marker or a released one. Throws HandoverMarkerError on a marker
 * that does not parse or, in any state, names another organization than the row.
 */
export function adoptedTeam(
  fields: unknown,
  rowOrganizationId: string | null,
): HandedOverTeam | null {
  const parsed = typeof fields === "string" ? parseJson(fields) : fields;
  if (parsed === null || parsed === undefined) return null;
  const outer = withMarker.safeParse(parsed);
  if (!outer.success) throw new HandoverMarkerError("Subscription fields are not an object");
  if (outer.data.handover === undefined) return null;
  const handover = marker.safeParse(outer.data.handover);
  if (!handover.success) throw new HandoverMarkerError("Handover marker does not parse");
  // r1 B3: bound for every state. A released marker on the wrong row is not "absent".
  if (handover.data.organizationId !== rowOrganizationId)
    throw new HandoverMarkerError("Handover marker names another organization than its row");
  if (handover.data.state !== "adopted") return null;
  return { sourceId: handover.data.sourceId, organizationId: handover.data.organizationId };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new HandoverMarkerError("Subscription fields are not JSON");
  }
}
