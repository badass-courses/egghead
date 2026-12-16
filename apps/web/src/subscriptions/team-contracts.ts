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

/** A Rails team handed back to Rails (team-seats S5): Rails runs it again. */
const releasedHandover = z.object({ handover: z.object({ state: z.literal("released") }) });

/**
 * A row handed back to Rails (S5 review r2 F-a). Reconcile and every seat
 * command treat it as not CourseBuilder's under the row lock, whatever the
 * Stripe marker says; only a new adoption (`adoptHandedOver`) takes it back.
 */
export function isHandedBack(fields: unknown) {
  return releasedHandover.safeParse(fields).success;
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
