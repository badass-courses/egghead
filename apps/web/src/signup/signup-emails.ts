import type { OutboundEmail } from "../coursebuilder/email-delivery";

/** The one transactional email a signed-out start sends. The browser never
 * learns which; none says why it was chosen.
 */
export type SignupLinkEmailKind =
  | "continue_checkout"
  | "sign_in"
  | "rails_checkout"
  | "team_support";
/** A start that meets a paid intent Support is finishing (Sol r2 a3): a plain
 * note with Support's address, and no link or token of any kind.
 */
export type SignupStartEmailKind = SignupLinkEmailKind | "payment_received";
/** An email-scoped team invite's sign-in (team seats slice 4): an existing
 * account gets an ordinary sign-in link back to the invite; a first-time
 * invitee gets a link whose click creates the account and takes the seat. */
export type TeamInviteEmailKind = "team_invite_sign_in" | "team_invite_join";
/** Start emails, the welcome sent once a native signup's seat is saved, and team invite links. */
export type SignupEmailKind = SignupStartEmailKind | "welcome" | TeamInviteEmailKind;

export const SIGNUP_SUPPORT_EMAIL = "support@egghead.io";

const PAYMENT_RECEIVED = {
  subject: "We received your egghead payment",
  lead: "We received your payment for an egghead membership, and Support is setting up your access. You don't need to pay again.",
  contact: `If you have a question, email ${SIGNUP_SUPPORT_EMAIL}.`,
};

const COPY: Record<
  Exclude<SignupEmailKind, "payment_received">,
  { subject: string; lead: string; action: string }
> = {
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
  team_support: {
    subject: "Your egghead team plan",
    lead: "Please contact support before starting a team checkout so we can check your membership.",
    action: "Contact support",
  },
  rails_checkout: {
    subject: "Continue to your egghead membership",
    lead: "Use this link to continue to checkout for your egghead membership.",
    action: "Continue to checkout",
  },
  team_invite_sign_in: {
    subject: "Join your egghead team",
    lead: "Use this link to sign in to egghead and accept your team seat. It works once and expires in 24 hours.",
    action: "Sign in and join your team",
  },
  team_invite_join: {
    subject: "Join your egghead team",
    lead: "Use this link to join your egghead team. It creates your egghead account with this email address. It works once and expires in 24 hours.",
    action: "Join your team",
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

export type SignupEmailInput =
  | {
      readonly kind: Exclude<SignupEmailKind, "payment_received">;
      readonly to: string;
      readonly from: string;
      readonly url: string;
    }
  | { readonly kind: "payment_received"; readonly to: string; readonly from: string };

/** Plain transactional mail: no tracking, marketing or lifecycle hooks. */
export function signupEmail(input: SignupEmailInput): OutboundEmail {
  if (input.kind === "payment_received")
    return {
      from: input.from,
      to: input.to,
      subject: PAYMENT_RECEIVED.subject,
      text: `${PAYMENT_RECEIVED.lead}\n\n${PAYMENT_RECEIVED.contact}\n`,
      html: `<p>${escapeHtml(PAYMENT_RECEIVED.lead)}</p><p>${escapeHtml(PAYMENT_RECEIVED.contact)}</p>`,
    };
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
