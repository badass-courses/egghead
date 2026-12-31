import { randomBytes } from "node:crypto";
import { pageStyle } from "../marketing/page-style";

export const headers = {
  "cache-control": "private, no-store",
  "referrer-policy": "strict-origin",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
};
const support = '<a href="mailto:support@egghead.io">support@egghead.io</a>';
const receipts = "You’ll still get receipts, renewal notices and <span>sign-in</span> links.";
type View = "address" | "button" | "saved" | "missing" | "retry-address" | "retry-button";

function content(view: View) {
  if (view === "saved")
    return `<h1>You’ve been unsubscribed from egghead’s newsletters, announcements and offers.</h1>
      <p>${receipts}</p><p>An email that’s already on its way may still arrive. If they keep coming, email ${support} from the address that gets them, and we’ll stop them.</p>
      <div class="after">If this was a mistake, please email ${support}.</div>`;
  if (view === "missing")
    return `<h1>We couldn’t unsubscribe you here.</h1>
    <p>Please email ${support} from the address that gets our emails, and we’ll take it off the list.</p>`;
  const address = view === "address" || view === "retry-address";
  const retry = view.startsWith("retry");
  // The button posts to the opened link. Neither its ID nor any customer
  // data is rendered. Only the separate address path accepts a mailbox.
  return `${
    retry
      ? "<h1>We couldn’t unsubscribe you yet. Please try again.</h1>"
      : `<h1>Do you want to stop our newsletters, announcements and offers?</h1><p>${receipts}</p>`
  }
    <form method="post"${address ? ' action="/api/old-mail/address"' : ""}>
    ${address ? '<label for="email">Enter the email address that gets our emails.</label><input id="email" name="email" type="email" autocomplete="email" required maxlength="254">' : '<input type="hidden" name="stop" value="1">'}
    <button type="submit">${retry ? "Try again" : "Unsubscribe"}</button></form>
    <p>${retry ? `If it keeps failing, please email ${support} from the address that gets our emails, and we’ll do it for you.` : `Questions? Email ${support}.`}</p>`;
}

export function page(view: View, status = 200) {
  const formTarget =
    view === "button" || view === "retry-button" ? "'self' https://egghead.io" : "'self'";
  const nonce = randomBytes(16).toString("base64");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Emails | egghead</title><style nonce="${nonce}">${pageStyle}
    form{display:grid;gap:1rem;justify-items:center;width:100%}
    input[type=email]{width:min(100%,22rem);padding:.75rem;font:inherit;border:1px solid var(--body);background:var(--paper);color:var(--ink);border-radius:.65rem}
    </style></head><body><main><a class="brand" href="https://egghead.io/">egghead</a>
    <article><section>${content(view)}</section></article></main></body></html>`,
    {
      status,
      headers: {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action ${formTarget}; base-uri 'none'; frame-ancestors 'none'`,
      },
    },
  );
}
