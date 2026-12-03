import { setLogger } from "@coursebuilder/utils/logger";
import { createEmailSafeLogger } from "@egghead/core/erasure-suppression";

// Use the published SDK's logging port, never global console interception.
export const privacyLogger = createEmailSafeLogger(
  () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
);
setLogger({ ...privacyLogger, info: privacyLogger.debug }, true);
