import type { AdapterSession } from "@auth/core/adapters";
import { z } from "zod";

import { hasDisconnectedGithub } from "../coursebuilder/github-disconnected";
import { requireConstrainedAuth } from "../coursebuilder/login-only-canary";
import { getAuthMysqlPool, type AuthSqlConnection } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { authTransaction } from "../db/auth-transaction";
import { requireProfileOwner } from "../profile/contracts";
import { mapInOrder } from "../subscriptions/grants/in-order";

const memberRows = z.array(z.object({ id: z.string(), fields: z.unknown() }));
const linkRows = z.array(z.object({ providerAccountId: z.string() }));

async function readMember(connection: AuthSqlConnection, sql: string, userId: string) {
  const [rows] = await connection.execute(sql, [userId]);
  return memberRows.parse(rows).find((member) => member.id === userId);
}

/** Store a GitHub sign-in's session unless its member has disconnected GitHub.
 * Both this and a Disconnect lock the member's row first, so one waits for the
 * other: a Disconnect that finishes first is seen here, and one that finishes
 * second ends the session stored here. If the callback ends before the commit
 * starts, nothing is stored.
 *
 * The time goes on the member as well. The session is all a GitHub sign-in
 * leaves otherwise, and signing out deletes it. The erasure pass reads the time
 * to see that a deleted person came back (scripts/erasure-cb-github-link.ts).
 * If `fields` held something other than an object, MySQL would store no time and
 * raise no error. Then `legacyRailsUserId`, which MySQL reads from `fields`, is
 * empty too, and the pass holds a link of someone without one.
 */
export async function storeGithubSession(session: AdapterSession, callback: AbortSignal) {
  requireConstrainedAuth();
  return authTransaction(async (connection) => {
    const member = await readMember(
      connection,
      AUTH_QUERY_FINGERPRINTS.userByIdForUpdate,
      session.userId,
    );
    if (!member || hasDisconnectedGithub(member))
      throw new Error("GitHub sign-in reached a member it may not sign in");
    await connection.execute(AUTH_QUERY_FINGERPRINTS.createSession, [
      session.sessionToken,
      session.userId,
      session.expires,
    ]);
    await connection.execute(AUTH_QUERY_FINGERPRINTS.noteGithubSignIn, [
      new Date().toISOString(),
      session.userId,
    ]);
    callback.throwIfAborted();
    return session;
  }, getAuthMysqlPool("request"));
}

/** Turn GitHub sign-in off for the signed-in member: leave the note, delete
 * their stored links, and end every session but this browser's. A session does
 * not say how it began, so ending the others is the only way to be sure none
 * came from GitHub. All of it happens, or none. If the database's answer to the
 * commit is lost, this fails although it was stored; asking again is safe.
 */
export async function disconnectMemberGithub(input: {
  actorUserId: string | null;
  profileUserId: string;
  emailSignInAvailable: boolean;
  /** This browser's session, which stays. */
  sessionToken: string;
}): Promise<{ status: "disconnected" } | { status: "last-sign-in-method" }> {
  requireConstrainedAuth();
  const userId = requireProfileOwner(input.actorUserId, input.profileUserId);
  if (!input.emailSignInAvailable) return { status: "last-sign-in-method" };
  await authTransaction(async (connection) => {
    await connection.execute(AUTH_QUERY_FINGERPRINTS.noteGithubDisconnected, [
      new Date().toISOString(),
      userId,
    ]);
    const member = await readMember(connection, AUTH_QUERY_FINGERPRINTS.userById, userId);
    if (!member || !hasDisconnectedGithub(member))
      throw new Error("The GitHub disconnect was not stored");
    const [links] = await connection.execute(AUTH_QUERY_FINGERPRINTS.githubLinksByUser, [userId]);
    await mapInOrder(linkRows.parse(links), (link) =>
      connection.execute(AUTH_QUERY_FINGERPRINTS.deleteGithubLink, [
        userId,
        link.providerAccountId,
      ]),
    );
    await connection.execute(AUTH_QUERY_FINGERPRINTS.deleteOtherSessions, [
      userId,
      input.sessionToken,
    ]);
  }, getAuthMysqlPool("request"));
  return { status: "disconnected" };
}
