import { customFetch } from "@auth/core";
import GithubProvider, { type GitHubEmail, type GitHubProfile } from "@auth/core/providers/github";
import { isSafeSignInEmail, signInEmailRefusal } from "@egghead/core/email-identity";

import { githubFetch } from "./github-callback";
import { reportSignInEmailRefused } from "./sign-in-email-refusal";

const GITHUB_API_BASE_URL = "https://api.github.com";

type GithubProviderOptions = {
  clientId: string;
  clientSecret: string;
  normalizeIdentifier?: (email: string) => string;
  /**
   * Existing-member sign-in: a `state` check next to PKCE, a time limit on
   * every GitHub request, and a failed email request fails the sign-in
   * instead of counting as "no verified email".
   */
  loginOnly?: boolean;
};

function isGithubEmail(value: unknown): value is GitHubEmail {
  if (typeof value !== "object" || value === null) return false;

  return (
    "email" in value &&
    typeof value.email === "string" &&
    "primary" in value &&
    typeof value.primary === "boolean" &&
    "verified" in value &&
    typeof value.verified === "boolean"
  );
}

/**
 * Pick the email Auth.js may use for this GitHub identity.
 *
 * GitHub lets an account hold unverified addresses, and the stock Auth.js
 * provider falls back to the primary address without checking `verified`.
 * Only a verified address is returned here, so an unverified address can
 * never be used to create an account. The address comes back trimmed and
 * lowercased, so a case-only difference can't create a second user.
 */
export function selectVerifiedGithubEmail(
  profileEmail: string | null | undefined,
  emails: readonly GitHubEmail[],
  normalizeIdentifier: (email: string) => string = normalizeEmail,
): string | null {
  // A look-alike address would link by email under the accent-insensitive
  // collation; it is never a usable identity here.
  const verified = emails.filter((email) => email.verified && isSafeSignInEmail(email.email));
  const normalizedProfileEmail = profileEmail ? normalizeIdentifier(profileEmail) : null;

  if (normalizedProfileEmail) {
    const match = verified.find(
      (email) => normalizeIdentifier(email.email) === normalizedProfileEmail,
    );
    if (match) return normalizeIdentifier(match.email);
  }

  const primary = verified.find((email) => email.primary);
  return primary ? normalizeIdentifier(primary.email) : null;
}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

/** OAuth scope the provider needs: profile plus the `/user/emails` list. */
export const GITHUB_OAUTH_SCOPE = "read:user user:email";

/** `/login` error code for a GitHub sign-in with no verified email. */
export const GITHUB_EMAIL_UNVERIFIED_ERROR = "GithubEmailUnverified";

function githubRequest(url: string, accessToken: string | undefined, limited = false) {
  if (!accessToken) throw new Error("GitHub sign-in returned no access token");

  const init = {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": "authjs",
    },
  };
  return limited ? githubFetch(url, init) : fetch(url, init);
}

/**
 * The verified addresses GitHub reports for this token. A failed or malformed
 * response counts as "no verified email", which refuses the sign-in with a
 * clear message instead of an error.
 */
async function fetchGithubEmails(accessToken: string | undefined): Promise<GitHubEmail[]> {
  try {
    const response = await githubRequest(`${GITHUB_API_BASE_URL}/user/emails`, accessToken);
    if (!response.ok) return [];
    const emails: unknown = await response.json();
    return Array.isArray(emails) ? emails.filter(isGithubEmail) : [];
  } catch {
    return [];
  }
}

/** As above, but GitHub being down is an error, never "no verified email". */
async function requireGithubEmails(accessToken: string | undefined): Promise<GitHubEmail[]> {
  const url = `${GITHUB_API_BASE_URL}/user/emails`;
  const response = await githubRequest(url, accessToken, true);
  if (!response.ok) throw new Error("GitHub email request failed");
  const emails: unknown = await response.json();
  if (!Array.isArray(emails)) throw new Error("GitHub returned an invalid email list");
  return emails.filter(isGithubEmail);
}

function isGithubProfile(value: unknown): value is GitHubProfile {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "number" &&
    "login" in value &&
    typeof value.login === "string"
  );
}

/**
 * GitHub sign-in for egghead.
 *
 * Email account linking is on by design (Joel, 2026-11-18: "a github account
 * with the same email is same person"). A GitHub sign-in first matches the
 * `(github, GitHub user id)` account row, then links to an existing user with
 * the same email. That rule holds only for an address GitHub has verified, so
 * this provider never hands Auth.js an unverified address. With no verified
 * address the profile email is null, and `createAuthConfig`'s `signIn`
 * callback sends the user to `/login?error=GithubEmailUnverified`.
 */
export function createGithubProvider({
  clientId,
  clientSecret,
  normalizeIdentifier,
  loginOnly = false,
}: GithubProviderOptions) {
  return GithubProvider({
    clientId,
    clientSecret,
    allowDangerousEmailAccountLinking: true,
    authorization: { params: { scope: GITHUB_OAUTH_SCOPE } },
    // Auth.js makes the token request itself, through this fetch.
    ...(loginOnly ? { checks: ["pkce", "state"], [customFetch]: githubFetch } : {}),
    userinfo: {
      url: `${GITHUB_API_BASE_URL}/user`,
      async request({ tokens }: { tokens: { access_token?: string } }) {
        const response = await githubRequest(
          `${GITHUB_API_BASE_URL}/user`,
          tokens.access_token,
          loginOnly,
        );
        if (!response.ok) {
          throw new Error(`GitHub user request failed with status ${response.status}`);
        }
        const profile: unknown = await response.json();
        if (!isGithubProfile(profile)) throw new Error("GitHub returned an invalid user profile");

        const emails = await (loginOnly ? requireGithubEmails : fetchGithubEmails)(
          tokens.access_token,
        );
        // A verified look-alike is dropped by selectVerifiedGithubEmail; say so.
        for (const { email, verified } of emails) {
          const refusal = verified ? signInEmailRefusal(email) : null;
          if (refusal) reportSignInEmailRefused("github", refusal);
        }

        return {
          ...profile,
          email: selectVerifiedGithubEmail(profile.email, emails, normalizeIdentifier),
        };
      },
    },
  });
}
