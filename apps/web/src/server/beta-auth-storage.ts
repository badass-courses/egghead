import { emailLimit } from "../coursebuilder/send-window";
import {
  deferLoginOnlyNotSent,
  deferLoginOnlyToken,
} from "../coursebuilder/login-only-deferred-work";
import {
  reportSignInEmailNotSent,
  type SignInEmailNotSent,
} from "../coursebuilder/sign-in-email-not-sent";
import { isSafeSignInEmail } from "@egghead/core/email-identity";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { isLoginOnlySuppressed, createLoginOnlySuppressionCheck } from "./login-only-suppression";
import { getAuthMysqlPool } from "../db/auth-database";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";
import { runningGithubCallback } from "../coursebuilder/github-callback";
import { hasDisconnectedGithub } from "../coursebuilder/github-disconnected";
import { requireConstrainedAuth } from "../coursebuilder/login-only-canary";
import {
  getAuthCourseBuilderAdapter,
  getAuthUserForLoginOnlyEligibility,
  createLoginOnlyEligibilityLookup,
} from "../db/adapter";
import { storeGithubSession } from "./login-only-github";
import { consumeLoginOnlyToken, createLoginOnlyToken } from "./login-only-token";
import { createAuthJsAdapter } from "./auth-js-adapter";
import { createBetaAuthAdapter } from "./beta-auth-adapter";

function loginOnlyAdapter() {
  return createAuthJsAdapter(getAuthCourseBuilderAdapter());
}

type EligibilityReader = {
  isSuppressed: typeof isLoginOnlySuppressed;
  getUserByEmail: typeof getAuthUserForLoginOnlyEligibility;
};
const requestReader: EligibilityReader = {
  isSuppressed: (email) => isLoginOnlySuppressed(email),
  getUserByEmail: (email) => getAuthUserForLoginOnlyEligibility(email),
};

type EligibleUser = NonNullable<Awaited<ReturnType<EligibilityReader["getUserByEmail"]>>>;
/** `refusal` is missing when a read failed: that has its own line, and no reason. */
type Eligibility = { user: EligibleUser } | { user: null; refusal?: SignInEmailNotSent };

async function eligibility(
  email: string,
  reader: EligibilityReader,
  boundUserId?: string,
): Promise<Eligibility> {
  requireConstrainedAuth();
  let failed = false;
  async function read<T>(operation: () => Promise<T>): Promise<T | null> {
    try {
      return await operation();
    } catch {
      failed = true;
      return null;
    }
  }
  // Never short-circuit this sequence, even on suppression or transport errors.
  // Missing identities repeat the requested address for the second check.
  const requestedSuppressed = await read(() => reader.isSuppressed(email));
  const user = await read(() => reader.getUserByEmail(email));
  const returnedSuppressed = await read(() => reader.isSuppressed(user?.email ?? email));
  if (failed) console.error("[auth] Login-only identity lookup failed");
  if (failed) return { user: null };
  if (requestedSuppressed || returnedSuppressed) return { user: null, refusal: "blocked" };
  if (
    !user ||
    normalizeSuppressionEmail(email) !== normalizeSuppressionEmail(user.email) ||
    (boundUserId !== undefined && user.id !== boundUserId)
  )
    return { user: null, refusal: "no_account" };
  return { user };
}

async function eligibleUser(...request: Parameters<typeof eligibility>) {
  return (await eligibility(...request)).user;
}

const sameEmail = (left: string, right: string) =>
  normalizeSuppressionEmail(left) === normalizeSuppressionEmail(right);

async function linkedGithubUser(providerAccountId: string) {
  const adapter = loginOnlyAdapter();
  if (!adapter.getUserByAccount) throw new Error("Auth account lookup is unavailable");
  return adapter.getUserByAccount({ provider: "github", providerAccountId });
}

/** The stored address of the one existing member a GitHub account may sign in
 * as. A linked GitHub id decides alone; only without a link do the verified
 * addresses count, and then exactly one member must hold them. Any suppressed
 * address refuses, linked or not, and so does a member who disconnected GitHub.
 * Every refusal is the same null; a failed read
 * throws. Reads run one at a time, so a long address list never fills the pool
 * that email sign-in shares.
 */
async function findGithubMember(github: { id: string; emails: readonly string[] }) {
  requireConstrainedAuth();
  // Without it, nothing would hold the session to the member chosen here.
  const callback = runningGithubCallback();
  if (!callback) throw new Error("GitHub sign-in ran outside its callback");
  const linked = await linkedGithubUser(github.id);
  const found = await github.emails.reduce(
    async (previous, email) => {
      const { suppressed, members } = await previous;
      const refused = await isLoginOnlySuppressed(email);
      // The database matches look-alikes, so an unsafe address is never looked up.
      const user = isSafeSignInEmail(email)
        ? await getAuthUserForLoginOnlyEligibility(normalizeSuppressionEmail(email))
        : null;
      if (user && sameEmail(user.email, email)) members.set(user.id, user);
      return { suppressed: suppressed || refused, members };
    },
    Promise.resolve({
      suppressed: false,
      members: new Map<string, { id: string; email: string }>(),
    }),
  );
  const candidates = linked ? [linked] : [...found.members.values()];
  const [member] = candidates;
  if (!member || candidates.length > 1) return null;
  const { id, email } = member;
  const refused = (await isLoginOnlySuppressed(email)) || hasDisconnectedGithub(member);
  if (found.suppressed || refused || isErasureSentinelUser({ id, email })) return null;
  // Auth.js gets only the address, so the session is held to this id as well.
  callback.memberId = id;
  return email;
}

/** Built inside the deferred task, never selected through a context cache.
 * All suppression/identity/token operations close over this explicit client.
 */
export function createDeferredLoginOnlyStorage() {
  const client = getAuthMysqlPool("deferred-token");
  const reader: EligibilityReader = {
    isSuppressed: createLoginOnlySuppressionCheck(client),
    getUserByEmail: createLoginOnlyEligibilityLookup(client),
  };
  const limit = emailLimit(client);
  return {
    isSuppressed: reader.isSuppressed,
    getUserByEmail: (email: string) => eligibleUser(email, reader),
    persist: async (token: Parameters<typeof createLoginOnlyToken>[0], userId: string) => {
      // Runs after the response, so a reason can be logged at once.
      const member = await eligibility(token.identifier, reader, userId);
      if (!member.user) {
        if (member.refusal) reportSignInEmailNotSent(member.refusal);
        return false;
      }
      // Only a member's address is ever counted. Past the limit no link is made.
      if (!(await limit.allow("signin", token.identifier, new Date()))) {
        reportSignInEmailNotSent("limit");
        return false;
      }
      try {
        await createLoginOnlyToken(token, userId, client);
      } catch (error) {
        await limit.giveBack();
        throw error;
      }
      return true;
    },
    /** The email certainly didn't go, so it doesn't count. */
    giveBackEmail: limit.giveBack,
    /** Today's one lift of Postmark's hold on this address. */
    liftHold: (email: string) => limit.liftHold(email),
  };
}
export type DeferredLoginOnlyStorage = ReturnType<typeof createDeferredLoginOnlyStorage>;

/** Existing users only: Auth.js may set emailVerified on first sign-in and
 * write session/token rows. No user creation, link row or other user mutation.
 */
export function getLoginOnlyAuthStorage() {
  const adapter = createBetaAuthAdapter(loginOnlyAdapter, {
    assertConfigured: requireConstrainedAuth,
    isSuppressed: isLoginOnlySuppressed,
  });

  return {
    ...adapter,
    // Auth.js performs this lookup before the request callback. A refusal is
    // null, not an exception revealing suppression through a different page.
    getUserByEmail: (email: string) => eligibleUser(email, requestReader),
    findGithubMember,
    // Auth.js reads the link itself, before and after its `signIn` callback.
    // An erased or suppressed owner reads as no link, never as an exception.
    async getUserByAccount(account: { provider: string; providerAccountId: string }) {
      requireConstrainedAuth();
      if (account.provider !== "github") return null;
      const user = await linkedGithubUser(account.providerAccountId);
      if (!user || isErasureSentinelUser(user)) return null;
      return (await isLoginOnlySuppressed(user.email)) ? null : user;
    },
    async createVerificationToken(
      token: Parameters<NonNullable<typeof adapter.createVerificationToken>>[0],
    ) {
      const member = await eligibility(token.identifier, requestReader);
      if (!member.user) {
        if (member.refusal) deferLoginOnlyNotSent(member.refusal, token.identifier);
        return token;
      }
      const userId = member.user.id;
      deferLoginOnlyToken((deferred) => deferred.persist(token, userId));
      return token;
    },
    async useVerificationToken(token: Parameters<typeof consumeLoginOnlyToken>[0]) {
      requireConstrainedAuth();
      // Burn the exact pair BEFORE eligibility checks, even when it is refused
      // now. Only a successful one-row DELETE can ever reach a session.
      const claimed = await consumeLoginOnlyToken(token);
      return claimed && (await eligibleUser(token.identifier, requestReader, claimed.userId))
        ? claimed
        : null;
    },
    async createUser() {
      throw new Error("Login-only registration is closed");
    },
    // Auth.js looks a GitHub member up again after `findGithubMember` chose one.
    // If a link or address changed in between, or that member has disconnected
    // GitHub since, no session is stored. Nor is one stored, or an old one ended,
    // once the callback itself has ended.
    //
    // Auth.js never sees the session a GitHub callback replaces, so it is ended
    // here: that browser can no longer use it. The new one is stored first, and
    // stands even if the old row then stays until it expires. One small window
    // remains. If the callback ends while the old session is being deleted, the
    // delete can still finish, but the new cookie never arrives. That browser is
    // then signed out, and signing in again fixes it.
    async createSession(session: Parameters<NonNullable<typeof adapter.createSession>>[0]) {
      if (!adapter.createSession) throw new Error("Auth session storage is unavailable");
      const github = runningGithubCallback();
      if (github && github.memberId !== session.userId)
        throw new Error("GitHub sign-in reached a member it did not choose");
      if (!github) return adapter.createSession(session);
      github.signal.throwIfAborted();
      // Refuses a member erased or suppressed since, as every other session does.
      if (!(await adapter.getUser?.(session.userId))) throw new Error("Auth user not found");
      github.signal.throwIfAborted();
      const created = await storeGithubSession(session, github.signal);
      try {
        if (github.replacedSession && !github.signal.aborted)
          await adapter.deleteSession?.(github.replacedSession);
      } catch {
        console.error("[auth] GitHub sign-in could not end the replaced session");
      }
      return created;
    },
    // Auth.js links a GitHub account it matched by email. Nothing is written:
    // the next sign-in matches the same verified address again.
    async linkAccount() {
      requireConstrainedAuth();
    },
  };
}

/** Shared by Auth.js and its mail provider so neither bypasses strict identity checks. */
export function getBetaAuthStorage() {
  return createBetaAuthAdapter(
    () => createAuthJsAdapter(getAuthCourseBuilderAdapter(), { fixedAccountInsert: true }),
    {
      assertConfigured: () => {
        if (!isBetaAuthEnabled()) throw new Error("Beta auth writer is disabled");
        requireBetaAuthSuppressionKey();
      },
      isSuppressed: runtimeSuppressionCheck("access"),
    },
  );
}
