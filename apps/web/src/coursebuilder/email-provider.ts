import type { EmailConfig } from "@auth/core/providers/email";
import { PostPurchaseLoginEmail } from "@coursebuilder/email-templates/emails/post-purchase-login";
import { render } from "@react-email/components";
import PostmarkProvider from "next-auth/providers/postmark";

import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { getAuthCourseBuilderAdapter } from "../db/adapter";
import { getBetaAuthStorage, getLoginOnlyAuthStorage } from "../server/beta-auth-storage";
import { isLoginOnlyCanary, requireConstrainedAuth } from "./login-only-canary";
import { isLoginOnlySuppressed } from "../server/login-only-suppression";
import { normalizeBetaAuthEmail } from "./beta-auth-email-identity";
import { isAuthEnabled, isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "./auth-capability";
import { getEnv } from "../env";
import { formatMagicSignInLink, isEmailDeliveryEnabled } from "./email-delivery";
import { SELF_SIGN_IN_ALLOWANCE_MS, type SelfServiceAllowance } from "./erasure-self-service";
import { bindSelfServiceVerification } from "./self-service-verification";

const EGGHEAD_SIGN_IN_SUBJECT = "Log in to egghead";
const SUPPRESSED_EMAIL_API_KEY = "email-delivery-suppressed";

type PostmarkEmailProviderOptions = { apiKey: string | undefined; from: string };
type VerificationAuthorization =
  | { kind: "strict" }
  | { kind: "self_service"; allowance: SelfServiceAllowance; secret: string };

async function hasSignInIdentity(identifier: string, betaAuth: boolean) {
  if (isLoginOnlyCanary()) {
    return Boolean(await getLoginOnlyAuthStorage().getUserByEmail?.(identifier));
  }
  if (!betaAuth) {
    const adapter = getAuthCourseBuilderAdapter();
    const user =
      process.env["CREATE_USER_ON_LOGIN"] === "false"
        ? await adapter.getUserByEmail?.(identifier)
        : await adapter.findOrCreateUser(identifier);
    return Boolean(user);
  }
  const adapter = getBetaAuthStorage();
  if (!adapter.getUserByEmail) throw new Error("Auth identity storage is unavailable");
  return Boolean(await adapter.getUserByEmail(identifier));
}

export function createPostmarkEmailProvider(
  { apiKey, from }: PostmarkEmailProviderOptions,
  authorization: VerificationAuthorization = { kind: "strict" },
) {
  // The self-service branch is private to the capability-bound callback below.
  // No public endpoint, global provider or server-email helper gets that closure.
  async function sendSignInEmail(identifier: string, url: string) {
    if (!isAuthEnabled()) return;
    requireBetaAuthSuppressionKey();
    if (isLoginOnlyCanary()) requireConstrainedAuth();
    const betaAuth = isBetaAuthEnabled();
    if (betaAuth && !isEmailDeliveryEnabled(getEnv("SEND_EMAILS"))) return;
    const check = isLoginOnlyCanary()
      ? isLoginOnlySuppressed
      : betaAuth || authorization.kind === "strict"
        ? runtimeSuppressionCheck("access")
        : async () => false;
    if (await check(identifier)) return;
    // The private nonce allowance is itself the identity capability, including
    // approved re-registration. Ordinary/beta/canary links still need storage.
    if (
      (authorization.kind === "strict" || betaAuth || isLoginOnlyCanary()) &&
      !(await hasSignInIdentity(identifier, betaAuth))
    )
      return;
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
    // Rendering/token issuance is not permission to deliver later. Re-read the
    // applicable ledger immediately before the external transport.
    if (await check(identifier)) return;
    if (!isEmailDeliveryEnabled(getEnv("SEND_EMAILS"))) {
      if (isLoginOnlyCanary()) throw new Error("Login-only email delivery is disabled");
      console.info(formatMagicSignInLink(url));
      return;
    }
    if (!apiKey) throw new Error("SEND_EMAILS=true requires POSTMARK_API_KEY");
    const response = await fetch("https://api.postmarkapp.com/email", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Postmark-Server-Token": apiKey,
      },
      body: JSON.stringify({
        From: from,
        To: identifier,
        Subject: EGGHEAD_SIGN_IN_SUBJECT,
        TextBody: textBody,
        HtmlBody: htmlBody,
        MessageStream: "outbound",
      }),
    });
    if (!response.ok) throw new Error(`Postmark request failed with status ${response.status}`);
  }
  const deliver: EmailConfig["sendVerificationRequest"] = ({ identifier, url }) =>
    sendSignInEmail(identifier, url);
  const strictDeliver: EmailConfig["sendVerificationRequest"] = async (request) => {
    if (!isLoginOnlyCanary()) return deliver(request);
    requireConstrainedAuth();
    try {
      await deliver(request);
    } catch {
      // Generic acknowledgment is not a delivered-mail receipt. Operators must
      // hold the flip on this fixed signal; never attach provider/private data.
      console.error("[auth] Login-only email delivery failed");
    }
  };
  return PostmarkProvider({
    apiKey: apiKey ?? SUPPRESSED_EMAIL_API_KEY,
    from,
    ...(isBetaAuthEnabled() || isLoginOnlyCanary()
      ? { normalizeIdentifier: normalizeBetaAuthEmail }
      : {}),
    ...(authorization.kind === "self_service" ? { maxAge: SELF_SIGN_IN_ALLOWANCE_MS / 1000 } : {}),
    sendVerificationRequest:
      authorization.kind === "strict"
        ? strictDeliver
        : bindSelfServiceVerification({
            allowance: authorization.allowance,
            secret: authorization.secret,
            deliver,
          }),
  });
}
