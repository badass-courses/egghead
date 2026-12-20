import { contentReturnPath } from "@egghead/core/content-return";
import { membershipLogin } from "../subscriptions/individual-pricing";
import { checkoutConfirmation } from "../subscriptions/confirmation-path";

// Account links and app-generated checkout continuations have their own
// narrow contracts. None of these paths is itself a content return target.
export function safeCallbackPath(value: unknown): string {
  if (typeof value !== "string" || value.length > 1024) return "/";
  if (contentReturnPath(value) || membershipLogin(value)) return value;
  if (["/profile", "/profile/progress", "/team", "/courses"].includes(value)) return value;
  if (/^\/team\/invite\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/.test(value)) return value;
  if (value.startsWith("/thanks/subscription?")) {
    const query = new URLSearchParams(value.split("?")[1]);
    if (value === checkoutConfirmation(query.get("session_id"), query.get("returnTo")))
      return value;
  }
  return "/";
}
