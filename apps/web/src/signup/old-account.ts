import { createHash } from "node:crypto";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { eq } from "drizzle-orm";
import { decode, encode } from "next-auth/jwt";
import { z } from "zod";
import { requireAuthSecret } from "../coursebuilder/auth-secret";
import { sendEmail, sendReturnEmail } from "../coursebuilder/email-delivery";
import { EmailUnansweredError } from "../coursebuilder/email-failure";
import { signInEmail } from "../coursebuilder/email-provider";
import {
  runBoundedLoginOnlyDeferredWork,
  runSpareLoginOnlyDeferredWork,
} from "../coursebuilder/login-only-deferred-queue";
import { emailLimit } from "../coursebuilder/send-window";
import { getAuthMysqlPool, type AuthSqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { users } from "../db/schema";
import { getEnv } from "../env";
import { mintLoginOnlyTokenForOldAccount, oldAccountLinkWorks } from "../server/login-only-token";
import { accountAtAddress, runtimeAccountDeps } from "../subscriptions/account-at-address";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import type { Transaction } from "../subscriptions/store";
import { holdLink, liftableBlock, liftBlock, type OldAccount } from "./blocked-address";
import { exportIsAfterBlock, legacyIdentityIndexReader } from "./legacy-identity-index";
import { sendWindowIdentifier } from "./native-signup-identifiers";
import { retryIdentityWrite } from "./native-signup-intent-store";
import { hasHeldPayment, signupIdentityHmac } from "./native-signup-runtime";
import type { BlockedReturn } from "./native-signup-start";
import { parseSealedAddress } from "./sealed-address";
import {
  blockedPeopleBack,
  oldAccountsBack,
  SIGNIN_LINK_TTL_MS,
  signInLinkNext,
} from "./signin-link";
import { runtimeSignInOrigin } from "./signin-origin";
import {
  mysqlSignupRouteReaders,
  oldAccountsAt,
  resolveMembershipIdentity,
  routeBehindBlock,
  type SignupRoute,
} from "./signup-route";
import { isAsciiEmail } from "./stored-email";

// Its switches are oldAccountsBack and blockedPeopleBack in signin-link.ts, and whoever sends
// a link from here has asked the one that it's for. The button asks again. This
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
/** The same outcomes, for an address that was blocked. */
export const BLOCKED_ADDRESS_EVENT = "auth.blocked_address";

/** Without the address, a hash of it or an id. */
function report(
  outcome: OldAccountOutcome,
  event: typeof OLD_ACCOUNT_EVENT | typeof BLOCKED_ADDRESS_EVENT = OLD_ACCOUNT_EVENT,
) {
  const line = JSON.stringify({ event, outcome });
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
const sealedAddress = z.object({
  email: z.string(),
  /** Only when the address was blocked: which block it lifts (blocked-address.ts). */
  block: z.string().optional(),
  /** From somebody who wants to buy, so it may also make a first account. */
  buying: z.literal(true).optional(),
});
type SealedAddress = z.infer<typeof sealedAddress>;

const seal = (address: SealedAddress) =>
  encode({
    token: address,
    secret: requireAuthSecret(),
    salt: SEAL_SALT,
    maxAge: SIGNIN_LINK_TTL_MS / 1000,
  });

/** Null for anything we didn't seal ourselves, or that is over. */
async function unseal(sealed: string) {
  try {
    const token = await decode({ token: sealed, secret: requireAuthSecret(), salt: SEAL_SALT });
    return sealedAddress.parse(token);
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
  return route.kind === "cb_link" && (await waitsForSupport(email)) ? null : route;
}

/** Save the row behind a new link, and the address that the email gets. */
async function makeLink(
  client: Pick<AuthSqlPool, "execute">,
  address: SealedAddress,
  next: unknown,
  now: Date,
) {
  const sealed = await seal(address);
  const row = linkRow(await signupIdentityHmac(address.email), sealed);
  await client.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
    row.identifier,
    row.token,
    new Date(now.getTime() + SIGNIN_LINK_TTL_MS),
  ]);
  const url = new URL("/signin/link", await runtimeSignInOrigin());
  url.searchParams.set("next", signInLinkNext(next));
  // Behind the `#`, which the browser keeps to itself: our request log keeps the rest.
  url.hash = `a=${sealed}`;
  return url.href;
}

const sender = () => getEnv("POSTMARK_FROM_EMAIL") ?? "egghead <no-reply@egghead.local>";

/** Count this email, make its link and send it. A failure before it went doesn't count. */
async function sendCounted(
  client: Pick<AuthSqlPool, "execute" | "within">,
  address: SealedAddress,
  next: unknown,
  /** Whether it counts for the whole site as well (send-window.ts). */
  everyone: boolean,
): Promise<OldAccountOutcome | null> {
  const limit = emailLimit(client);
  try {
    const now = new Date();
    const counted = await limit.oldAccount(address.email, now, everyone);
    if (counted !== "reserved") return counted;
    const url = await makeLink(client, address, next, now);
    const email = await signInEmail({ to: address.email, from: sender(), url });
    // Delivery reads the block list again, right before it sends. Postmark keeps its hold on
    // an address that bounced: anybody can type one here, so this is no reason to lift it.
    const send = address.block === undefined ? sendEmail : sendReturnEmail;
    const { status } = await send(email, { apiKey: getEnv("POSTMARK_API_KEY") });
    if (status === "sent") return "sent";
    await limit.giveBack();
    return null;
  } catch (error) {
    // After no answer the email may have gone, so it still counts.
    if (!(error instanceof EmailUnansweredError)) await limit.giveBack();
    throw error;
  }
}

async function sendLink(email: string, next: unknown): Promise<OldAccountOutcome | null> {
  const route = await identity(email);
  if (route?.kind !== "cb_link") return null;
  const client = getAuthMysqlPool("deferred-token");
  // Compared as the column does: an address that differs from an account's only in capitals
  // or accents can't have one of its own, so the button could only refuse it.
  const [taken] = await client.execute(AUTH_QUERY_FINGERPRINTS.userByEmail, [email]);
  if (z.array(z.unknown()).parse(taken).length > 0) return null;
  return sendCounted(client, { email }, next, true);
}

const oldNumber = z.object({
  legacyRailsUserId: z.union([z.string(), z.number()]).transform(String),
});
/** The old site's number on an account here, or null when it has none. */
const oldNumberOf = (fields: unknown) =>
  oldNumber.safeParse(fields).data?.legacyRailsUserId ?? null;

type Listed = { readonly ids: ReadonlySet<string>; readonly capturedAt: number | null };
/** The old accounts that the old site's last list has at an address, and when that list was
 * taken. Null when there is no list to go by. */
async function listedAt(
  ...[at, readers]: Parameters<typeof oldAccountsAt>
): Promise<Listed | null> {
  const found = await oldAccountsAt(at, readers);
  if (!found) return null;
  const index = legacyIdentityIndexReader(getMembershipSqlClient());
  return { ids: found.ids, capturedAt: await index.capturedAt(found.runSeq) };
}

type BehindBlock =
  /** Nothing here for whoever asks: not blocked, never to be contacted, or the account at
   * the address, here or on the old site, can be what is left of the deleted one. */
  | null
  | {
      readonly block: string;
      /** They have an account here that the old site lists as theirs today. */
      readonly member: boolean;
      /** Where the address would lead if it weren't blocked. */
      readonly route: SignupRoute;
    };

/** What a blocked address leads to once its owner lifts the block. Only reads, and never a
 * permission: the button decides again, under locks. */
async function behindBlock(
  client: Pick<AuthSqlPool, "execute">,
  email: string,
): Promise<BehindBlock> {
  const block = await liftableBlock(getMembershipDatabase(), await signupIdentityHmac(email));
  if (!block) return null;
  const readers = mysqlSignupRouteReaders(getMembershipSqlClient());
  const at = { emailNormalized: email, now: Date.now() };
  // The column folds capitals and accents, and only an account with exactly this address
  // can sign in.
  const [found] = await client.execute(AUTH_QUERY_FINGERPRINTS.userByEmail, [email]);
  const [user, ...others] = z
    .array(z.object({ email: z.string(), fields: z.unknown() }))
    .parse(found);
  const route = await routeBehindBlock(at, readers);
  const old = user ? oldNumberOf(user.fields) : null;
  if (user && (others.length || user.email !== email || old === null)) return null;
  if (user || route.kind === "cb_link") {
    const listed = await listedAt(at, readers);
    if (!listed || !exportIsAfterBlock(listed.capturedAt, block.at)) return null;
    if (old !== null && !listed.ids.has(old)) return null;
  }
  return { block: block.mark, member: user !== undefined, route };
}

async function sendBlockedLink(email: string, next: unknown): Promise<OldAccountOutcome | null> {
  const client = getAuthMysqlPool("deferred-token");
  const found = await behindBlock(client, email);
  // Without an account here or on the old site they are a stranger, and get what one gets.
  if (!found || (!found.member && found.route.kind !== "cb_link")) return null;
  if (!found.member && (await waitsForSupport(email))) return null;
  return sendCounted(client, { email, block: found.block }, next, !found.member);
}

/** They've paid, and Support or a retry is still finishing it. That makes their account. */
const waitsForSupport = async (email: string) =>
  hasHeldPayment(getMembershipSqlClient(), await signupIdentityHmac(email));

/**
 * The same for somebody with a blocked address who wants to buy. Their link also makes a
 * first account when they have none anywhere, and leads back to the plan. Whoever we
 * couldn't sell to without the block is held for the same reason. `limit` is the start's
 * own, so an email that didn't go gives this one back too.
 */
export async function blockedBuyerReturn(
  email: string,
  next: string,
  now: Date,
  { client, limit }: { client: AuthSqlPool; limit: ReturnType<typeof emailLimit> },
): Promise<BlockedReturn | null> {
  const found = await behindBlock(client, email);
  if (!found) return null;
  const { block, member, route } = found;
  if (!member && route.kind === "rails") return { kind: "held", reason: route.reason };
  const counted = await limit.oldAccount(email, now, false);
  if (counted !== "reserved") {
    report(counted, BLOCKED_ADDRESS_EVENT);
    return null;
  }
  const url = await makeLink(client, { email, block, buying: true }, next, now);
  // The start sends it next, and has an alarm of its own when that fails.
  report("sent", BLOCKED_ADDRESS_EVENT);
  return { kind: "link", url };
}

type LinkRequest = {
  readonly email: string;
  /** Where they wanted to go after signing in. */
  readonly next: unknown;
  readonly latestStartAt: number;
};

/**
 * Somebody asked for a sign-in link with an address that has no account here. If it had a
 * free one on the old site and nothing speaks against it, they get the ordinary sign-in
 * email. Its link leads to the page with the button, and only the button makes the account.
 *
 * Runs after the response, so the page and its timing are the same for everybody, and only
 * while no member's link is being sent. Anything that goes wrong means no email. Never
 * throws.
 */
export async function sendOldAccountLink(input: LinkRequest): Promise<void> {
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

/**
 * The same for an address that is blocked because an earlier account of theirs was deleted.
 * If it has an account here or on the old site today, they get the ordinary sign-in email,
 * and only its button lifts the block. It waits in line with the members' emails. Never
 * throws.
 */
export async function sendBlockedAddressLink(input: LinkRequest): Promise<void> {
  let outcome: OldAccountOutcome | null = null;
  try {
    // As typed: lowercasing turns some letters outside ASCII into one of these.
    if (!isAsciiEmail(input.email)) return;
    const email = normalizeSuppressionEmail(input.email);
    await runBoundedLoginOnlyDeferredWork(async () => {
      outcome = await sendBlockedLink(email, input.next);
    }, input.latestStartAt);
  } catch {
    outcome = "failed";
  }
  if (outcome) report(outcome, BLOCKED_ADDRESS_EVENT);
}

class Refused extends Error {}

type Link = ReturnType<typeof linkRow>;

/** The end of the transaction below, with the account found or made and its row locked. It
 * answers whether the block still stands. */
async function liftFor(
  tx: Transaction,
  input: {
    readonly email: string;
    readonly block: string;
    readonly link: Link;
    readonly newId: string;
    readonly listed: Listed | null;
  },
) {
  const { email, block, link, newId, listed } = input;
  const [user] = await tx
    .select({ id: users.id, email: users.email, role: users.role, fields: users.fields })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)
    .for("update");
  if (!user) return null;
  const old = oldNumberOf(user.fields);
  let account: "first" | OldAccount | null = null;
  if (old === null) account = user.id === newId ? "first" : null;
  else if (listed?.ids.has(old))
    account = { railsUserId: old, capturedAt: listed.capturedAt, only: listed.ids.size === 1 };
  const now = new Date();
  if (!(await holdLink(tx, link, now))) return null;
  return liftBlock(tx, {
    hmac: await signupIdentityHmac(email),
    mark: block,
    account,
    now,
  });
}

/** One transaction: the block lifted and the account behind it, or nothing at all. */
async function bringBackBlocked(
  { email, block, buying }: SealedAddress & { block: string },
  link: Link,
  newId: string,
) {
  const readers = mysqlSignupRouteReaders(getMembershipSqlClient());
  const at = { emailNormalized: email, now: Date.now() };
  const listed = await listedAt(at, readers);
  const route = await routeBehindBlock(at, readers);
  const makes = route.kind === "cb_link" || (route.kind === "cb_new" && buying === true);
  if (makes && (await waitsForSupport(email))) return null;
  try {
    return await getMembershipDatabase().transaction(async (transaction) => {
      let lifted = false;
      const deps = {
        ...runtimeAccountDeps,
        newUserId: () => newId,
        isSuppressed: async (tx: Transaction) => {
          const answer = await liftFor(tx, { email, block, link, newId, listed });
          lifted = answer === "lifted";
          return answer === null;
        },
      };
      const account = {
        email,
        route: makes ? route : ({ kind: "existing_cb_account" } as const),
      };
      const id = await accountAtAddress(transaction, account, deps);
      if (!id) throw new Refused();
      return { id, made: lifted };
    });
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }
}

/** One transaction: the account with its old number, or nothing at all. */
async function bringBack(email: string, newId: string) {
  const route = await identity(email);
  if (!route || (route.kind !== "cb_link" && route.kind !== "existing_cb_account")) return null;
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
 * A link that was made for a blocked address lifts the block in the same transaction as the
 * account. No other link does.
 *
 * Null is a refusal. A failed read or write throws.
 */
export async function openOldAccount(value: unknown, now: Date) {
  const sealed = parseSealedAddress(value);
  const address = sealed && (await unseal(sealed));
  if (!sealed || !address) return null;
  const { email, block } = address;
  if (!(block === undefined ? oldAccountsBack() : blockedPeopleBack())) return null;
  const link = linkRow(await signupIdentityHmac(email), sealed);
  if (!(await oldAccountLinkWorks(link, now))) return null;
  // When another press wrote first, this one tries again and finds the account that made.
  // Only the press that made it knows this id, in every one of its tries.
  const newId = runtimeAccountDeps.newUserId();
  const account = await retryIdentityWrite(() =>
    block === undefined
      ? bringBack(email, newId)
      : bringBackBlocked({ ...address, block }, link, newId),
  );
  if (!account) return null;
  // Counted here, whoever signs in: of two presses at once, that can be the other one.
  if (account.made)
    report("came_back", block === undefined ? OLD_ACCOUNT_EVENT : BLOCKED_ADDRESS_EVENT);
  return mintLoginOnlyTokenForOldAccount(link, { id: account.id, email }, now);
}
