// An old address and where it leads now are one row in egghead_OldAddress. The site
// and scripts/old-addresses.ts check both with these rules: the script before it
// writes a row, the site again after it reads one.
// A few lessons have a file's name in theirs: "about-next.js~abc12".
const NAME = "[a-z0-9_~-]+(?:\\.[a-z0-9_~-]+)*";
// A name is as long as isLookupableSlug() lets it be. Every code has five or seven.
const OLD_ADDRESS = /^\/(?:(?:lessons|courses|podcasts)\/[a-z0-9_~-]{1,160}|s\/[a-z0-9]{5,7})$/;
// A path here: no other site, query, fragment, escape or "..", and no short link.
const OWN_PATH = new RegExp(`^/(?!s/)(?:${NAME}(?:/${NAME}){0,2})?$`);
const SEARCH_OR_HOME = /^\/(?:q(?:\/|$)|$)/;

export function isOldAddress(value: unknown): value is string {
  return typeof value === "string" && OLD_ADDRESS.test(value);
}

export function isOldAddressTarget(value: unknown): value is string {
  return typeof value === "string" && value.length <= 191 && OWN_PATH.test(value);
}

/** Home or a search stands in for a page that isn't here, so nobody should keep that. */
export function isStandIn(path: string) {
  return SEARCH_OR_HOME.test(path);
}
