import { createHash } from "node:crypto";
import type { EmailConfig } from "@auth/core/providers/email";
import type { SelfServiceAllowance } from "./erasure-self-service";

/** This capability exists only in one own-form Auth.js instance. The ordinary
 * provider and global adapter never consult address-wide allowance state.
 * Both concurrent Auth.js callbacks must agree on the exact persisted token.
 */
export function bindSelfServiceVerification(input: {
  allowance: SelfServiceAllowance;
  secret: string;
  deliver: EmailConfig["sendVerificationRequest"];
}): EmailConfig["sendVerificationRequest"] {
  return (params) => {
    const result = input.allowance.deliver(
      {
        identifier: params.identifier,
        token: createHash("sha256")
          .update(`${params.token}${params.provider.secret ?? input.secret}`)
          .digest("hex"),
        expires: params.expires,
      },
      async () => {
        await input.deliver(params);
      },
    );
    // Auth.js awaits token hashing before attaching this promise to Promise.all.
    // Handle an early rejection immediately, while returning the ORIGINAL
    // rejecting promise so Auth.js still reports the failure and sends nothing.
    void result.catch(() => undefined);
    return result;
  };
}
