import { PRO_PRODUCT } from "@egghead/core/membership-offer";
import {
  OWNER_GENERATION_METADATA_KEY,
  OWNER_METADATA_KEY,
  OWNER_TIMELINE_METADATA_KEY,
  parseTimeline,
} from "@egghead/core/owner-timeline";
import { z } from "zod";
import { TEAM_INVITE_KEY_FIELD } from "../apps/web/src/subscriptions/team-contracts";
import type { Cell } from "./erasure-cb-model";

// Reviewed field-level scrub for `egghead_Subscription.fields` (Piston,
// 3n4r7yccaduor). CourseBuilder's checkout writes
// `{ ownerId, seats, membershipKind, membershipState }`, and `membershipState`
// carries user ids in `ownerId`, `assignments[].userId` and
// `reduction.retainedUserIds`. The generic money scrub accepts only flat
// identity keys, so without this every CourseBuilder subscriber held.
//
// The subject's ids go: owner ids become the erasure sentinel, and the
// subject's own seat and retained entries are removed. So is a team's invite key:
// it names nobody, and no invitation may outlive its owner. The plan shape (seats,
// kind, status, period, revision) stays as an accounting record. Any other
// user's id holds as shared ownership, so a team with members is never
// silently scrubbed, and any key outside this schema holds for review.
//
// Two records that name nobody stay whole, if they have exactly the shape known
// here: what a team bought, and whose customer a deleted Stripe customer was.
// `handover` is left out on purpose. It names everybody who was on the team when it
// moved, and it's the only way to give the team back. See the runbook.

export type SubscriptionFieldsScrub =
  | { readonly kind: "unchanged" }
  | { readonly kind: "scrubbed"; readonly value: string }
  | { readonly kind: "hold"; readonly reason: string };

const UNREVIEWED = "unreviewed financial metadata: egghead_Subscription";
const SHARED = "shared money ownership: egghead_Subscription";

/** A hold; its message is the value-free blocker code. */
class Hold extends Error {}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).some((key) => !keys.includes(key)))
    throw new Hold(UNREVIEWED);
  return value;
}

function expect(ok: boolean): void {
  if (!ok) throw new Hold(UNREVIEWED);
}

const isCount = (value: unknown) => typeof value === "number" && Number.isFinite(value);
const isOptionalCount = (value: unknown) => value === undefined || isCount(value);
const isNullableCount = (value: unknown) => value === null || isCount(value);
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** What a team bought: `receipt` in team-fulfillment.ts. Another version of it holds. */
const teamReceipt = z.strictObject({
  version: z.literal(1),
  paidThrough: z.int().positive(),
  origin: z.enum(["guest", "signed"]),
  attempt: z.string().regex(/^[0-9a-f]{64}$/),
  quote: z.strictObject({
    version: z.literal(1),
    site: z.literal("egghead.io"),
    mode: z.enum(["test", "live"]),
    product: z.literal(PRO_PRODUCT),
    localPrice: z.string().regex(new RegExp(`^${PRO_PRODUCT}-(monthly|quarterly|annual)$`)),
    pinnedPrice: z.string().regex(/^price_[a-zA-Z0-9]+$/),
    interval: z.enum(["monthly", "quarterly", "annual"]),
    country: z.string().regex(/^[A-Z]{2}$/),
    currency: z.literal("usd"),
    quantity: z.int().positive(),
    unitCents: z.int().nonnegative(),
    totalCents: z.int().nonnegative(),
    discount: z.literal("none"),
  }),
});
/** Who owned a customer deleted in Stripe, for its late events. Empty without a marker. */
const deletedCustomer = z.strictObject({
  [OWNER_METADATA_KEY]: z.enum(["rails", "cb"]).optional(),
  [OWNER_TIMELINE_METADATA_KEY]: z
    .string()
    .refine((value) => parseTimeline(value) !== null)
    .optional(),
  [OWNER_GENERATION_METADATA_KEY]: z
    .string()
    .regex(/^\d{1,15}$/)
    .optional(),
});
const KEPT = new Map<string, z.ZodType>([
  ["teamCheckout", teamReceipt],
  ["teamActivated", z.literal(true)],
  // The name is from deleted-customers.ts. Importing it would bring the writer's database along.
  ["deletedStripeCustomerMarker", deletedCustomer],
]);

/** An owner id: the subject's becomes the sentinel; anyone else's holds. */
function owner(value: unknown, subject: string, sentinel: string): string {
  if (!isId(value)) throw new Hold(UNREVIEWED);
  if (value === subject) return sentinel;
  if (value === sentinel) return value;
  throw new Hold(SHARED);
}

/** A list of user ids: the subject's are removed; anyone else's holds. */
function withoutSubject<T>(items: readonly T[], idOf: (item: T) => string, subject: string): T[] {
  const kept = items.filter((item) => idOf(item) !== subject);
  if (kept.length) throw new Hold(SHARED);
  return kept;
}

function membershipState(value: unknown, subject: string, sentinel: string): Json {
  const state = record(value, [
    "ownerId",
    "kind",
    "seats",
    "status",
    "currentPeriodEnd",
    "assignments",
    "revision",
    "reduction",
  ]);
  expect(
    (state["kind"] === undefined || typeof state["kind"] === "string") &&
      isOptionalCount(state["seats"]) &&
      (state["status"] === undefined || typeof state["status"] === "string") &&
      (state["currentPeriodEnd"] === undefined || isNullableCount(state["currentPeriodEnd"])),
  );
  const out: Record<string, Json> = {};
  for (const [key, field] of Object.entries(state)) {
    if (key === "ownerId") out[key] = owner(field, subject, sentinel);
    else if (key === "assignments") {
      if (!Array.isArray(field)) throw new Hold(UNREVIEWED);
      const assignments = field.map((item) => {
        const assignment = record(item, ["userId", "assignedAt"]);
        const userId = assignment["userId"];
        expect(isId(userId) && isCount(assignment["assignedAt"]));
        return { userId: String(userId), assignedAt: Number(assignment["assignedAt"]) };
      });
      out[key] = withoutSubject(assignments, (assignment) => assignment.userId, subject);
    } else if (key === "revision") {
      if (field === null) out[key] = null;
      else {
        const revision = record(field, ["id", "createdAt", "observedAt", "kind"]);
        expect(
          typeof revision["id"] === "string" &&
            isCount(revision["createdAt"]) &&
            isCount(revision["observedAt"]) &&
            typeof revision["kind"] === "string",
        );
        out[key] = {
          id: String(revision["id"]),
          createdAt: Number(revision["createdAt"]),
          observedAt: Number(revision["observedAt"]),
          kind: String(revision["kind"]),
        };
      }
    } else if (key === "reduction") {
      if (field === null) out[key] = null;
      else {
        const reduction = record(field, ["seats", "retainedUserIds", "savedAt", "periodEnd"]);
        const retained = reduction["retainedUserIds"];
        expect(
          isCount(reduction["seats"]) &&
            Array.isArray(retained) &&
            retained.every(isId) &&
            isOptionalCount(reduction["savedAt"]) &&
            (reduction["periodEnd"] === undefined || isNullableCount(reduction["periodEnd"])),
        );
        const reduced: Record<string, Json> = {};
        for (const [name, part] of Object.entries(reduction)) {
          if (name === "retainedUserIds" && Array.isArray(part))
            reduced[name] = withoutSubject(part.filter(isId), (id) => id, subject);
          else if (typeof part === "number" || part === null) reduced[name] = part;
        }
        out[key] = reduced;
      }
    } else if (typeof field === "string" || typeof field === "number" || field === null)
      out[key] = field;
    else throw new Hold(UNREVIEWED);
  }
  return out;
}

/**
 * Plans the scrub of one `egghead_Subscription.fields` value for `subject`.
 * `unchanged` keeps the stored text, so a repeat plans no write.
 */
export function scrubSubscriptionFields(
  raw: Cell | undefined,
  subject: string,
  sentinel: string,
): SubscriptionFieldsScrub {
  if (raw === null || raw === undefined || raw === "" || raw === "{}") return { kind: "unchanged" };
  if (typeof raw !== "string") return { kind: "hold", reason: UNREVIEWED };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "hold", reason: UNREVIEWED };
  }
  try {
    const fields = record(parsed, [
      "ownerId",
      "seats",
      "membershipKind",
      "membershipState",
      TEAM_INVITE_KEY_FIELD,
      ...KEPT.keys(),
    ]);
    expect(
      isOptionalCount(fields["seats"]) &&
        (fields["membershipKind"] === undefined || typeof fields["membershipKind"] === "string"),
    );
    const out: Record<string, Json> = {};
    for (const [key, field] of Object.entries(fields)) {
      const kept = KEPT.get(key);
      if (kept) {
        expect(kept.safeParse(field).success);
        out[key] = z.json().parse(field);
      } else if (key === TEAM_INVITE_KEY_FIELD) expect(isId(field));
      else if (key === "ownerId") out[key] = owner(field, subject, sentinel);
      else if (key === "membershipState") out[key] = membershipState(field, subject, sentinel);
      else if (typeof field === "string" || typeof field === "number") out[key] = field;
      else throw new Hold(UNREVIEWED);
    }
    const value = JSON.stringify(out);
    return value === JSON.stringify(parsed) ? { kind: "unchanged" } : { kind: "scrubbed", value };
  } catch (error) {
    if (error instanceof Hold) return { kind: "hold", reason: error.message };
    throw error;
  }
}
