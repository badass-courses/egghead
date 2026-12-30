import { randomUUID } from "node:crypto";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { eq } from "drizzle-orm";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { users } from "../db/schema";
import { copyAtSignup } from "../marketing/copy";
import type { SignupRoute } from "../signup/signup-route";
import { ensurePersonalOrganizationIn } from "./personal-organization";
import type { Transaction } from "./store";

export type AccountDeps = {
  readonly isSuppressed: (transaction: Transaction, emailNormalized: string) => Promise<boolean>;
  readonly newUserId: () => string;
  readonly now: () => Date;
};

/** CourseBuilder's ban marks, as the access bridge reads them
 * (access-bridge-new-paid-store.ts): the role, or `fields.isBanned`. */
function bannedUser(row: { role: string | null; fields: unknown }) {
  if (row.role === "banned") return true;
  if (typeof row.fields !== "object" || row.fields === null) return false;
  const flag: unknown = Reflect.get(row.fields, "isBanned");
  return flag === true || flag === "true" || flag === 1 || flag === "1";
}

/**
 * The id of the account at an address, made now when it has none. For somebody who has just
 * proved that they read its mail, and only with the route decided for it.
 *
 * An account found under the lock is used, never a second one, and only when its stored
 * address is exactly this one: one the email column merely folds onto it (case, accents) is
 * refused, because login-only sign-in refuses a non-canonical stored address and nobody
 * could sign in to it. A banned account is refused too. Suppression and the erasure sentinel
 * are checked again after the identity is bound.
 *
 * Null is a refusal. A new account may be written by then, so the caller has to roll the
 * transaction back.
 */
export async function accountAtAddress(
  transaction: Transaction,
  {
    email,
    route,
  }: { readonly email: string; readonly route: Exclude<SignupRoute, { kind: "rails" }> },
  deps: AccountDeps,
): Promise<string | null> {
  const [existing] = await transaction
    .select({ id: users.id, email: users.email, role: users.role, fields: users.fields })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)
    .for("update");
  if (existing && (existing.email !== email || bannedUser(existing))) return null;
  let userId: string;
  if (existing) userId = existing.id;
  // The account the route saw is gone: use nobody rather than recreate it.
  else if (route.kind === "existing_cb_account") return null;
  else {
    userId = deps.newUserId();
    await transaction.insert(users).values({
      id: userId,
      email,
      fields: route.kind === "cb_link" ? { legacyRailsUserId: route.railsUserId } : {},
      createdAt: deps.now(),
    });
    await ensurePersonalOrganizationIn(transaction, { id: userId, email });
  }
  if (isErasureSentinelUser({ id: userId, email }) || (await deps.isSuppressed(transaction, email)))
    return null;
  if (!existing) await copyAtSignup(transaction, userId, email);
  return userId;
}

export const runtimeAccountDeps: AccountDeps = {
  isSuppressed: (transaction, email) => runtimeSuppressionCheck("access", transaction)(email),
  newUserId: () => randomUUID(),
  now: () => new Date(),
};
