import { MEMBERSHIP_APEX } from "@egghead/core/membership-offer";

type Environment = Readonly<Record<string, string | undefined>>;

export function isMembershipApex(env: Environment = process.env) {
  return env["EGGHEAD_RUNTIME"] === "production" && env["NEXT_PUBLIC_APP_URL"] === MEMBERSHIP_APEX;
}

/** Keep existing-user storage and suppression active even when sales, the
 * membership writer or native signup are paused. Beta has a separate policy.
 */
export function loginOnlyRequested(env: Environment) {
  return isMembershipApex(env) || env["EGGHEAD_LOGIN_ONLY_CANARY"] === "1";
}
