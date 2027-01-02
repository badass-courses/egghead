/** Pages that show something about the person who is signed in. The browser doesn't keep a
 * copy, so going back after signing out asks the server again. A new page like that belongs
 * here and renders `NotKept` (app/not-kept.tsx), for who came to it by a link of the site.
 * test/content/personal-pages.test.ts finds the ones that are missing. */
export const PERSONAL_PAGES = [
  "/profile",
  "/profile/progress",
  "/team",
  "/invoices",
  "/thanks/subscription",
  "/signin/link",
];

/** Personal only for somebody signed in. A visitor's browser may keep these, so that coming
 * back from the checkout finds the page as they left it. */
export const PERSONAL_WHEN_SIGNED_IN = ["/pricing"];

/** The session cookie: `__Secure-` on https, and `.0` for the first part when it's so long
 * that Auth.js splits it. */
export const SESSION_COOKIES = ["__Secure-authjs.session-token", "authjs.session-token"].flatMap(
  (name) => [name, `${name}.0`],
);

/** The header rules for next.config.ts. All conditions of one rule must hold, so each cookie
 * name has its own. */
export function personalPageHeaders() {
  const headers = [{ key: "Cache-Control", value: "private, no-store" }];
  return [
    ...PERSONAL_PAGES.map((source) => ({ source, headers })),
    ...PERSONAL_WHEN_SIGNED_IN.flatMap((source) =>
      SESSION_COOKIES.map((key) => ({
        source,
        has: [{ type: "cookie" as const, key }],
        headers,
      })),
    ),
  ];
}
