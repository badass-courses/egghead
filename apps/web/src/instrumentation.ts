import { getEggheadRuntime } from "./runtime";
import { alarmMissingSuppressionKey } from "@egghead/core/erasure-suppression";

export function register() {
  // Validate at Next startup, not on the first side-effecting request.
  alarmMissingSuppressionKey({
    runtime: getEggheadRuntime(),
    key: process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
  });
}
