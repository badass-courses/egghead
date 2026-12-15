import type { OutboundEmail } from "../coursebuilder/email-delivery";

/** The one transactional email a signed-out start sends. The browser never
 * learns which; none says why it was chosen.
 */
export type SignupStartEmailKind = "continue_checkout" | "sign_in" | "rails_checkout";
/** Start emails plus the welcome sent once a native signup's seat is saved. */
export type SignupEmailKind = SignupStartEmailKind | "welcome";

const COPY: Record<SignupEmailKind, { subject: string; lead: string; action: string }> = {
  continue_checkout: {
    subject: "Continue to your egghead membership",
    lead: "Use this link to continue to checkout for your egghead membership. It works once and expires in 24 hours.",
    action: "Continue to checkout",
  },
  sign_in: {
    subject: "Sign in to egghead",
    lead: "Use this link to sign in to egghead and pick up your membership. It works once and expires in 24 hours.",
    action: "Sign in",
  },
  rails_checkout: {
    subject: "Continue to your egghead membership",
    lead: "Use this link to continue to checkout for your egghead membership.",
    action: "Continue to checkout",
  },
  welcome: {
    subject: "Welcome to egghead",
    lead: "Your egghead membership is ready. Use this link to sign in. It works once and expires in 24 hours. After that, sign in from egghead.io with this email address.",
    action: "Sign in to egghead",
  },
};

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** Plain transactional mail: no tracking, marketing or lifecycle hooks. */
export function signupEmail(input: {
  readonly kind: SignupEmailKind;
  readonly to: string;
  readonly from: string;
  readonly url: string;
}): OutboundEmail {
  const copy = COPY[input.kind];
  const ignore = "If you didn't ask for this, you can ignore this email.";
  return {
    from: input.from,
    to: input.to,
    subject: copy.subject,
    text: `${copy.lead}\n\n${copy.action}: ${input.url}\n\n${ignore}\n`,
    html:
      `<p>${escapeHtml(copy.lead)}</p>` +
      `<p><a href="${escapeHtml(input.url)}">${escapeHtml(copy.action)}</a></p>` +
      `<p>${escapeHtml(ignore)}</p>`,
  };
}
