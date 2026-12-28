import { and, eq, isNull, lte, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { getCourseBuilderSchema } from "@coursebuilder/adapter-drizzle/mysql";
import { mysqlTable } from "../../src/db/mysql-table";

// mySqlDrizzleAdapter constructs this default table set internally. The web
// app's extended User schema is NOT the adapter's projection.
const schema = getCourseBuilderSchema(mysqlTable);
import { erasureSuppression } from "../../src/db/erasure-suppression";

/** Independently compile the pinned adapter's prepared queries. Keep in sync
 * with published identity/auth-storage ports, not the runtime SQL literals.
 * No connection is allocated and no statement is executed here.
 */
export function compileAuthQueryShapes() {
  const db = drizzle.mock({ mode: "default", schema });
  const id = "synthetic";
  const at = new Date("2030-01-01");
  const accountKey = and(
    eq(schema.accounts.providerAccountId, id),
    eq(schema.accounts.provider, "github"),
  );
  const tokenKey = and(
    eq(schema.verificationTokens.identifier, id),
    eq(schema.verificationTokens.token, id),
  );
  return {
    userById: db.select().from(schema.users).where(eq(schema.users.id, id)).toSQL().sql,
    userByEmail: db.select().from(schema.users).where(eq(schema.users.email, id)).toSQL().sql,
    userByAccount: db
      .select()
      .from(schema.accounts)
      .where(accountKey)
      .leftJoin(schema.users, eq(schema.accounts.userId, schema.users.id))
      .toSQL().sql,
    verifyUser: db
      .update(schema.users)
      .set({ id, emailVerified: at })
      .where(eq(schema.users.id, id))
      .toSQL().sql,
    linkAccount: db
      .insert(schema.accounts)
      .values({
        userId: id,
        type: "oauth",
        provider: "github",
        providerAccountId: id,
        refresh_token: null,
        access_token: null,
        oauth_token: null,
        oauth_token_secret: null,
        expires_at: null,
        token_type: null,
        scope: null,
        id_token: null,
        session_state: null,
        refresh_token_expires_in: null,
      })
      .toSQL().sql,
    createSession: db
      .insert(schema.sessions)
      .values({ sessionToken: id, userId: id, expires: at })
      .toSQL().sql,
    sessionByToken: db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.sessionToken, id))
      .toSQL().sql,
    sessionAndUser: db
      .select({ session: schema.sessions, user: schema.users })
      .from(schema.sessions)
      .where(eq(schema.sessions.sessionToken, id))
      .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
      .toSQL().sql,
    refreshSession: db
      .update(schema.sessions)
      .set({ sessionToken: id, expires: at })
      .where(eq(schema.sessions.sessionToken, id))
      .toSQL().sql,
    deleteSession: db.delete(schema.sessions).where(eq(schema.sessions.sessionToken, id)).toSQL()
      .sql,
    createToken: db
      .insert(schema.verificationTokens)
      .values({ identifier: id, token: id, expires: at })
      .toSQL().sql,
    tokenByIdentifier: db
      .select()
      .from(schema.verificationTokens)
      .where(eq(schema.verificationTokens.identifier, id))
      .toSQL().sql,
    tokenByPair: db.select().from(schema.verificationTokens).where(tokenKey).toSQL().sql,
    deleteToken: db.delete(schema.verificationTokens).where(tokenKey).toSQL().sql,
    deleteExpiredToken: db
      .delete(schema.verificationTokens)
      .where(
        and(
          eq(schema.verificationTokens.identifier, id),
          eq(schema.verificationTokens.token, id),
          lte(schema.verificationTokens.expires, at),
        ),
      )
      .toSQL().sql,
    deleteTokenExpiring: db
      .delete(schema.verificationTokens)
      .where(
        and(
          eq(schema.verificationTokens.identifier, id),
          eq(schema.verificationTokens.token, id),
          eq(schema.verificationTokens.expires, at),
        ),
      )
      .toSQL().sql,
    userByIdForUpdate: db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, id))
      .for("update")
      .toSQL().sql,
    renameUser: db.update(schema.users).set({ name: id }).where(eq(schema.users.id, id)).toSQL()
      .sql,
    noteGithubSignIn: db
      .update(schema.users)
      .set({
        fields: sql`json_set(coalesce(${schema.users.fields}, json_object()), '$.githubSignedInAt', ${id})`,
      })
      .where(eq(schema.users.id, id))
      .toSQL().sql,
    noteGithubDisconnected: db
      .update(schema.users)
      .set({
        fields: sql`json_set(coalesce(${schema.users.fields}, json_object()), '$.githubDisconnectedAt', ${id})`,
      })
      .where(eq(schema.users.id, id))
      .toSQL().sql,
    githubLinksByUser: db
      .select({ providerAccountId: schema.accounts.providerAccountId })
      .from(schema.accounts)
      .where(and(eq(schema.accounts.userId, id), sql`${schema.accounts.provider} = 'github'`))
      .toSQL().sql,
    deleteGithubLink: db
      .delete(schema.accounts)
      .where(
        and(
          eq(schema.accounts.userId, id),
          sql`${schema.accounts.provider} = 'github'`,
          eq(schema.accounts.providerAccountId, id),
        ),
      )
      .toSQL().sql,
    deleteOtherSessions: db
      .delete(schema.sessions)
      .where(and(eq(schema.sessions.userId, id), ne(schema.sessions.sessionToken, id)))
      .toSQL().sql,
    suppressionByHash: db
      .select({ hmac: erasureSuppression.hmac })
      .from(erasureSuppression)
      .where(and(eq(erasureSuppression.hmac, id), isNull(erasureSuppression.liftedAt)))
      .limit(1)
      .toSQL().sql,
  };
}
