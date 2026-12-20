import { returnQuery } from "@egghead/core/content-return";

export function checkoutSessionId(value: unknown): string | null {
  return typeof value === "string" &&
    value.length <= 255 &&
    /^cs_(test_|live_)?[A-Za-z0-9]+$/.test(value)
    ? value
    : null;
}

export function checkoutConfirmation(session: unknown, returnTo: unknown) {
  const id = checkoutSessionId(session);
  return id
    ? "/thanks/subscription?session_id=" + id + returnQuery(returnTo)
    : "/thanks/subscription";
}
