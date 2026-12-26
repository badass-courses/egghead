import type { Row } from "./erasure-cb-model";

/** The link itself. The user import and the links tool write only these. */
const LINK = new Set(["userId", "type", "provider", "providerAccountId"]);
/** What a sign-in brings along. GitHub always sends an access token. */
const SIGN_IN = [
  "access_token",
  "refresh_token",
  "id_token",
  "oauth_token",
  "oauth_token_secret",
  "token_type",
  "scope",
  "expires_at",
  "refresh_token_expires_in",
  "session_state",
];

/**
 * A GitHub link of this user that no sign-in made, so its missing date doesn't
 * matter. Making a link by signing in with or connecting GitHub needs the access
 * token first and stores it with the row. A column that wasn't read, or one we
 * don't know that holds something, proves nothing: then it isn't one.
 *
 * It says nothing about whether somebody signed in through it: that writes
 * nothing to the link. The time in the user's `fields` shows that
 * (`storeGithubSession`), and the model reads it like every other date there.
 */
export function isGithubLinkWithoutSignIn(row: Row, userId: string): boolean {
  return (
    row["userId"] === userId &&
    row["provider"] === "github" &&
    row["type"] === "oauth" &&
    SIGN_IN.every((column) => row[column] === null) &&
    Object.entries(row).every(([column, value]) => LINK.has(column) || value === null)
  );
}
