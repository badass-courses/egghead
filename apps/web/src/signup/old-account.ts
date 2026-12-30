import { createHash } from "node:crypto";
import { decode, encode } from "next-auth/jwt";
import { z } from "zod";
import { requireAuthSecret } from "../coursebuilder/auth-secret";
import { sendEmail } from "../coursebuilder/email-delivery";
import { EmailUnansweredError } from "../coursebuilder/email-failure";
import { signInEmail } from "../coursebuilder/email-provider";
import { runSpareLoginOnlyDeferredWork } from "../coursebuilder/login-only-deferred-queue";
import { emailLimit } from "../coursebuilder/send-window";
import { getAuthMysqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { getEnv } from "../env";
import { mintLoginOnlyTokenForOldAccount, oldAccountLinkWorks } from "../server/login-only-token";
import { accountAtAddress, runtimeAccountDeps } from "../subscriptions/account-at-address";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import { sendWindowIdentifier } from "./native-signup-identifiers";
import { retryIdentityWrite } from "./native-signup-intent-store";
import { hasHeldPayment, signupIdentityHmac } from "./native-signup-runtime";
import { parseSealedAddress } from "./sealed-address";
import { SIGNIN_LINK_TTL_MS, signInLinkNext } from "./signin-link";
import { runtimeSignInOrigin } from "./signin-origin";
import { mysqlSignupRouteReaders, resolveMembershipIdentity } from "./signup-route";
import { isAsciiEmail } from "./stored-email";

// Its switch is oldAccountsBack in signin-link.ts, and whoever calls this has asked it. This
// module reads the member database, so it's loaded only when it's needed.

/** What became of one request, or of one press of the button. A closed list. A request that
 * wasn't for an old account has no line here, and a press that failed has the sign-in
 * link's own (SIGNIN_LINK_FAILURE). */
type OldAccountOutcome =
  | "sent"
  /** This address had three within a day. */
  | "limit"
  /** The site sent as many as it may in a day. */
  | "site_limit"
  /** Members' sign-in links come first, so nobody looked whether there's an old account. */
  | "busy"
  /** Something couldn't be read, saved or sent. */
  | "failed"
  /** The button was pressed and the account made, once for each account. */
  | "came_back";

export const OLD_ACCOUNT_EVENT = "auth.old_account";

/** Without the address, a hash of it or an id. */
function report(outcome: OldAccountOutcome) {
  const line = JSON.stringify({ event: OLD_ACCOUNT_EVENT, outcome });
  try {
    if (outcome === "site_limit" || outcome === "failed") console.warn(line);
    else console.info(line);
  } catch {
    // Best effort.
  }
}

/** The link carries its address, because we store only a hash of it. It's sealed, so
 * neither the link nor a copy of it tells anybody the address. */
const SEAL_SALT = "egghead-old-account-link";
const sealedAddress = z.object({ email: z.string() });

const seal = (email: string) =>
  encode({
    token: { email },
    secret: requireAuthSecret(),
    salt: SEAL_SALT,
    maxAge: SIGNIN_LINK_TTL_MS / 1000,
  });

/** Null for anything we didn't seal ourselves, or that is over. */
async function unseal(sealed: string) {
  try {
    const token = await decode({ token: sealed, secret: requireAuthSecret(), salt: SEAL_SALT });
    return sealedAddress.parse(token).email;
  } catch {
    return null;
  }
}

/** The row behind a link. The deletion pass finds it by the address's hash, and what the
 * row holds can't make a link. */
const linkRow = (identityHmac: string, sealed: string) => ({
  identifier: sendWindowIdentifier("old-account-link", identityHmac),
  token: createHash("sha256").update(sealed).digest("hex"),
});

/** Who is at this address: decided as for a buyer, and asked again at the button. */
async function identity(email: string) {
  const sql = getMembershipSqlClient();
  const route = await resolveMembershipIdentity(
    { emailNormalized: email, now: Date.now() },
    mysqlSignupRouteReaders(sql),
  );
  if (route.kind !== "cb_link") return route;
  // They've paid, and Support or a retry is still finishing it. That makes their account.
  return (await hasHeldPayment(sql, await signupIdentityHmac(email))) ? null : route;
}

async function sendLink(email: string, next: unknown): Promise<OldAccountOutcome | null> {
  const route = await identity(email);
  if (route?.kind !== "cb_link") return null;
  const client = getAuthMysqlPool("deferred-token");
  // Compared as the column does: an address that differs from an account's only in capitals
  // or accents can't have one of its own, so the button could only refuse it.
  const [taken] = await client.execute(AUTH_QUERY_FINGERPRINTS.userByEmail, [email]);
  if (z.array(z.unknown()).parse(taken).length > 0) return null;
  const limit = emailLimit(client);
  try {
    const now = new Date();
    const counted = await limit.oldAccount(email, now);
    if (counted !== "reserved") return counted;
    const sealed = await seal(email);
    const row = linkRow(await signupIdentityHmac(email), sealed);
    await client.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      row.identifier,
      row.token,
      new Date(now.getTime() + SIGNIN_LINK_TTL_MS),
    ]);
    const url = new URL("/signin/link", await runtimeSignInOrigin());
    url.searchParams.set("next", signInLinkNext(next));
    // Behind the `#`, which the browser keeps to itself: our request log keeps the rest.
    url.hash = `a=${sealed}`;
    const from = getEnv("POSTMARK_FROM_EMAIL") ?? "egghead <no-reply@egghead.local>";
    // Delivery reads the block list again, right before it sends. Postmark keeps its hold on
    // an address that bounced: anybody can type one here, so this is no reason to lift it.
    const { status } = await sendEmail(await signInEmail({ to: email, from, url: url.href }), {
      apiKey: getEnv("POSTMARK_API_KEY"),
    });
    if (status === "sent") return "sent";
    await limit.giveBack();
    return null;
  } catch (error) {
    // After no answer the email may have gone, so it still counts.
    if (!(error instanceof EmailUnansweredError)) await limit.giveBack();
    throw error;
  }
}

/**
 * Somebody asked for a sign-in link with an address that has no account here. If it had a
 * free one on the old site and nothing speaks against it, they get the ordinary sign-in
 * email. Its link leads to the page with the button, and only the button makes the account.
 *
 * Runs after the response, so the page and its timing are the same for everybody, and only
 * while no member's link is being sent. Anything that goes wrong means no email. Never
 * throws.
 */
export async function sendOldAccountLink(input: {
  readonly email: string;
  /** Where they wanted to go after signing in. */
  readonly next: unknown;
  readonly latestStartAt: number;
}): Promise<void> {
  let outcome: OldAccountOutcome | null = "busy";
  try {
    if (!isAsciiEmail(input.email)) return;
    await runSpareLoginOnlyDeferredWork(async () => {
      outcome = await sendLink(input.email, input.next);
    }, input.latestStartAt);
  } catch {
    // Without the cause: it could name the address.
    outcome = "failed";
  }
  if (outcome) report(outcome);
}

class Refused extends Error {}

/** One transaction: the account with its old number, or nothing at all. */
async function bringBack(email: string) {
  const route = await identity(email);
  if (!route || (route.kind !== "cb_link" && route.kind !== "existing_cb_account")) return null;
  // Another press can make the account after we asked who is here. Then ours finds it, and
  // only the one that made it knows this id.
  const newId = runtimeAccountDeps.newUserId();
  try {
    const id = await getMembershipDatabase().transaction(async (transaction) => {
      const deps = { ...runtimeAccountDeps, newUserId: () => newId };
      const userId = await accountAtAddress(transaction, { email, route }, deps);
      if (!userId) throw new Refused();
      return userId;
    });
    return { id, made: id === newId };
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }
}

/**
 * The button on that link. Nothing about an address is read before the link has proved
 * right. The account is made first and the link used up after it, so until then a failure
 * leaves the link working. After that only the sign-in itself is left. If that fails, the
 * account is there, and the ordinary sign-in email works for it. Pressed twice at once, both
 * use the one account the address can have, and only one signs in.
 *
 * Null is a refusal. A failed read or write throws.
 */
export async function openOldAccount(value: unknown, now: Date) {
  const sealed = parseSealedAddress(value);
  const email = sealed && (await unseal(sealed));
  if (!sealed || !email) return null;
  const link = linkRow(await signupIdentityHmac(email), sealed);
  if (!(await oldAccountLinkWorks(link, now))) return null;
  // When another press wrote first, this one tries again and finds the account that made.
  const account = await retryIdentityWrite(() => bringBack(email));
  if (!account) return null;
  // Counted here, whoever signs in: of two presses at once, that can be the other one.
  if (account.made) report("came_back");
  return mintLoginOnlyTokenForOldAccount(link, { id: account.id, email }, now);
}
