import type { EmailConfig } from "@auth/core/providers/email";
import { PostPurchaseLoginEmail } from "@coursebuilder/email-templates/emails/post-purchase-login";
import { render } from "@react-email/components";
import PostmarkProvider from "next-auth/providers/postmark";

import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { getCourseBuilderAdapter } from "../db/adapter";
import { isReadOnlyBeta } from "../runtime";
import { formatMagicSignInLink, sendEmail } from "./email-delivery";
import { SELF_SIGN_IN_ALLOWANCE_MS, type SelfServiceAllowance } from "./erasure-self-service";
import { bindSelfServiceVerification } from "./self-service-verification";

const EGGHEAD_SIGN_IN_SUBJECT = "Log in to egghead";
const SUPPRESSED_EMAIL_API_KEY = "email-delivery-suppressed";

type PostmarkEmailProviderOptions = { apiKey: string | undefined; from: string };
type VerificationAuthorization =
  | { kind: "strict" }
  | { kind: "self_service"; allowance: SelfServiceAllowance; secret: string };

export function createPostmarkEmailProvider(
  { apiKey, from }: PostmarkEmailProviderOptions,
  authorization: VerificationAuthorization = { kind: "strict" },
) {
  // The self-service branch is private to the capability-bound callback below.
  // No public endpoint, global provider or server-email helper gets that closure.
  const deliver: EmailConfig["sendVerificationRequest"] = async ({ identifier, url }) => {
    if (isReadOnlyBeta()) throw new Error("Beta sign-in is disabled");
    const check =
      authorization.kind === "strict" ? runtimeSuppressionCheck("send") : async () => false;
    if (await check(identifier)) return;
    const adapter = getCourseBuilderAdapter();
    const user =
      process.env["CREATE_USER_ON_LOGIN"] === "false"
        ? await adapter.getUserByEmail?.(identifier)
        : await adapter.findOrCreateUser(identifier);
    if (!user) return;
    const { host } = new URL(url);
    const email = PostPurchaseLoginEmail({
      email: identifier,
      host,
      previewText: EGGHEAD_SIGN_IN_SUBJECT,
      siteName: "egghead",
      url,
    });
    const [htmlBody, textBody] = await Promise.all([
      render(email),
      render(email, { plainText: true }),
    ]);
    const result = await sendEmail(
      { from, to: identifier, subject: EGGHEAD_SIGN_IN_SUBJECT, text: textBody, html: htmlBody },
      { apiKey, isSuppressed: check },
    );
    if (result.status === "suppressed") console.info(formatMagicSignInLink(url));
  };
  return PostmarkProvider({
    apiKey: apiKey ?? SUPPRESSED_EMAIL_API_KEY,
    from,
    ...(authorization.kind === "self_service" ? { maxAge: SELF_SIGN_IN_ALLOWANCE_MS / 1000 } : {}),
    sendVerificationRequest:
      authorization.kind === "strict"
        ? deliver
        : bindSelfServiceVerification({
            allowance: authorization.allowance,
            secret: authorization.secret,
            deliver,
          }),
  });
}
