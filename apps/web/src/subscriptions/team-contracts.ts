import { z } from "zod";

export const MIN_TEAM_SEATS = 2;
export const MAX_TEAM_SEATS = 100;

export const subscriptionCheckoutQuantitySchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(MAX_TEAM_SEATS);

export const teamSubscriptionFieldsSchema = z.object({
  ownerId: z.string().min(1),
  membershipKind: z.enum(["individual", "team"]).optional(),
  seats: z.coerce.number().int().min(1).max(MAX_TEAM_SEATS),
});

export type TeamSubscriptionFields = z.infer<typeof teamSubscriptionFieldsSchema>;

/**
 * `fields.teamInviteKey`: an invitation carries the key its team had when it was made, and only
 * works while the team still has that one. The seat writer makes a new key when somebody leaves
 * the team or the owner asks for a new link. So do a change of the team's administrator, and a
 * handover of a team that was handed back. A team without a key goes with an invitation without
 * one.
 */
export const TEAM_INVITE_KEY_FIELD = "teamInviteKey";

export function teamInviteKey(fields: unknown): string | null {
  const key = z.object({ [TEAM_INVITE_KEY_FIELD]: z.unknown() }).safeParse(fields).data?.[
    TEAM_INVITE_KEY_FIELD
  ];
  if (key === undefined) return null;
  // Only the seat writer sets it. Anything but a text matches no earlier invitation.
  return typeof key === "string" ? key : "unreadable";
}

const recordId = z.string().min(1).max(191);

/**
 * The handover record adoption writes into `fields.handover` (team-seats S5).
 * The one schema the handover store and the subscription store both read.
 */
const distinctIds = (rows: readonly { readonly id: string }[]) =>
  new Set(rows.map((row) => row.id)).size === rows.length;

export const handoverRecordSchema = z
  .object({
    state: z.enum(["adopted", "released"]),
    source: z.literal("rails_account_subscription"),
    sourceId: z.string().regex(/^[1-9]\d*$/),
    organizationId: recordId,
    adoptedAt: z.number().int().nonnegative(),
    releasedAt: z.number().int().nonnegative().nullable(),
    closedGrants: z
      .array(z.object({ id: recordId, userId: recordId.nullable() }))
      .max(MAX_TEAM_SEATS * 4),
    clearedMemberships: z
      .array(z.object({ id: recordId, userId: recordId }))
      .max(MAX_TEAM_SEATS * 4),
  })
  // S5 r4 B1: only a record adoption can write. It closes exactly one organization
  // grant (userId null) and names each row once; anything else (empty lists
  // included, which a handback would read as "close CourseBuilder's grants and
  // reopen nothing") is malformed.
  .refine(
    (record) =>
      record.closedGrants.filter((grant) => grant.userId === null).length === 1 &&
      distinctIds(record.closedGrants) &&
      distinctIds(record.clearedMemberships),
  );

const withHandover = z.object({ handover: z.unknown() });

/**
 * Where a row stands with a handover: no `handover` key (`none`), a record
 * that decodes (`adopted` or `released`), or a `handover` key that does not
 * decode as a full record (`malformed`, S5 review r3 B1).
 */
export function handoverState(fields: unknown): "none" | "adopted" | "released" | "malformed" {
  const outer = withHandover.safeParse(fields);
  if (!outer.success || outer.data.handover === undefined) return "none";
  const record = handoverRecordSchema.safeParse(outer.data.handover);
  return record.success ? record.data.state : "malformed";
}

/**
 * A row handed back to Rails (S5 review r2 F-a), or one whose handover record
 * does not decode (r3 B1: fail closed). Reconcile and every seat command treat
 * it as not CourseBuilder's under the row lock, whatever the Stripe marker
 * says; only a new adoption (`adoptHandedOver`) takes a released row back.
 */
export function isHandedBack(fields: unknown) {
  const state = handoverState(fields);
  return state === "released" || state === "malformed";
}

export function isTeamSubscription(fields: unknown) {
  const parsedFields = teamSubscriptionFieldsSchema.safeParse(fields);
  return (
    parsedFields.success &&
    !isHandedBack(fields) &&
    (parsedFields.data.membershipKind === "team" ||
      (!parsedFields.data.membershipKind && parsedFields.data.seats >= MIN_TEAM_SEATS))
  );
}
