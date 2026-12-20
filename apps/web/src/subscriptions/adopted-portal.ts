import { z } from "zod";
import { builderPortal } from "./builder-payments";
import type { PortalFlow } from "./pilot";
import type { RenewalSql } from "./renewal/journal";
import { renewalRecipient } from "./renewal/recipient";
import { handoverState } from "./team-contracts";

export type AdoptedPortalInput = {
  userId: string;
  customerId: string;
  subscriptionId: string;
  /** The subscription row's `fields`, which carry the handover record. */
  fields: unknown;
  flow?: PortalFlow;
};

const userRows = z.tuple([
  z.array(z.object({ role: z.string().nullable(), fields: z.unknown() })),
  z.unknown(),
]);

function parsedFields(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Unreadable fields count as banned: fail closed. */
function bannedFields(raw: unknown) {
  const fields = parsedFields(raw);
  if (fields === undefined) return true;
  return (
    typeof fields === "object" &&
    fields !== null &&
    "isBanned" in fields &&
    (fields.isBanned === true || fields.isBanned === "true")
  );
}

/**
 * The portal for the owner of a Rails team CourseBuilder adopted (team seats S5).
 * The adopted customer carries no CourseBuilder membership tag, so the regular
 * portal (membership-v1 metadata only) refuses it. Open it only when this row
 * records an adoption, the renewal resolver names this user as its one owner
 * (the adoption's Rails source, the native owner and the customer row's user),
 * and the user is not banned. The builder then checks the Stripe facts.
 */
export async function adoptedOwnerPortal(
  input: AdoptedPortalInput,
  db: RenewalSql,
  open: typeof builderPortal = builderPortal,
): Promise<string | null> {
  if (handoverState(input.fields) !== "adopted") return null;
  const owner = await renewalRecipient(db, input.subscriptionId, input.customerId);
  if (owner?.userId !== input.userId) return null;
  const users = userRows.parse(
    await db.execute("SELECT role, fields FROM egghead_User WHERE id = ?", [input.userId]),
  )[0];
  const user = users[0];
  if (users.length !== 1 || !user || user.role === "banned" || bannedFields(user.fields))
    return null;
  return open({
    action: "adopted-portal",
    userId: input.userId,
    customerId: input.customerId,
    subscriptionId: input.subscriptionId,
    ...(input.flow ? { flow: input.flow } : {}),
  });
}
