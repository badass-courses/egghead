import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { requireAuthSecret } from "../coursebuilder/auth-secret";

const teamInvitePayloadSchema = z.object({
  email: z
    .string()
    .trim()
    .email()
    .max(255)
    .transform((email) => email.toLowerCase())
    .optional(),
  subscriptionId: z.string().min(1).max(191),
  /** The team's invite key when this was made (`teamInviteKey`). */
  key: z.string().min(1).max(64).nullable().default(null),
});

export type TeamInvitePayload = z.infer<typeof teamInvitePayloadSchema>;

function signPayload(encodedPayload: string) {
  return createHmac("sha256", requireAuthSecret()).update(encodedPayload).digest("base64url");
}

export function createTeamInviteToken(subscriptionId: string, key: string | null, email?: string) {
  const payload = teamInvitePayloadSchema.parse({ email, subscriptionId, key });
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");

  return `${encodedPayload}.${signPayload(encodedPayload)}`;
}

export function verifyTeamInviteToken(token: string): TeamInvitePayload | null {
  const [encodedPayload, signature, extraPart] = token.split(".");
  if (!encodedPayload || !signature || extraPart !== undefined) return null;

  const expectedSignature = Buffer.from(signPayload(encodedPayload));
  const receivedSignature = Buffer.from(signature);
  if (
    expectedSignature.length !== receivedSignature.length ||
    !timingSafeEqual(expectedSignature, receivedSignature)
  ) {
    return null;
  }

  try {
    return teamInvitePayloadSchema.parse(
      JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")),
    );
  } catch {
    return null;
  }
}

// Rails team invite links carry the account's `team_invite_id`, a bare UUID
// (Postgres gen_random_uuid). CourseBuilder tokens are always
// `<payload>.<signature>`, so the two shapes never overlap. CourseBuilder can't
// accept a Rails invite: the seat lives in a Rails-owned team.
const RAILS_TEAM_INVITE_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRailsTeamInviteToken(token: string) {
  return RAILS_TEAM_INVITE_TOKEN.test(token);
}

export function teamInviteMatchesEmail(payload: TeamInvitePayload, email: string) {
  return payload.email === undefined || payload.email === email.trim().toLowerCase();
}
