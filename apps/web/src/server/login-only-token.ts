import { createHash } from "node:crypto";
import { isLoginOnlyDeferredExecution } from "../coursebuilder/login-only-deferred-work";
import { z } from "zod";
import type { VerificationToken } from "@auth/core/adapters";
import type { PoolConnection } from "mysql2/promise";
import { getAuthMysqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { parseBetaAuthEmail } from "../coursebuilder/beta-auth-email-identity";

const tokenRows = z.array(
  z.object({
    identifier: z.string(),
    token: z.string(),
    // Match Drizzle's UTC decoding independently of the process timezone.
    expires: z
      .string()
      .transform((value) => new Date(`${value.replace(" ", "T")}Z`))
      .pipe(z.date()),
  }),
);

/** Not an email: a hash and user id add no new email/PII to the token table. */
function bindingIdentifier(input: { identifier: string; token: string }) {
  return `login-only-user:${createHash("sha256")
    .update(JSON.stringify([input.identifier, input.token]))
    .digest("hex")}`;
}

async function tokenTransaction<T>(
  operation: (connection: PoolConnection) => Promise<T>,
  purpose: "request" | "deferred-token" = "request",
) {
  const connection = await getAuthMysqlPool(purpose).getConnection();
  try {
    await connection.beginTransaction();
    const result = await operation(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/** Two existing-table rows, same expiry and prepared INSERT, one atomic write.
 * The ordinary pair is Auth.js's email/hash; its non-email sibling holds the
 * issuing CB user id. No schema change or dependence on app/DB clock agreement.
 */
export async function createLoginOnlyToken(token: VerificationToken, userId: string) {
  if (!isLoginOnlyDeferredExecution()) throw new Error("Token issuance requires deferred work");
  if (!parseBetaAuthEmail(token.identifier).success || !userId)
    throw new Error("Invalid token binding");
  await tokenTransaction(async (connection) => {
    await connection.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      token.identifier,
      token.token,
      token.expires,
    ]);
    await connection.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      bindingIdentifier(token),
      userId,
      token.expires,
    ]);
  }, "deferred-token");
  return token;
}

/** Burn the exact pair and its binding atomically BEFORE current eligibility.
 * Concurrent readers may see the row, but only the successful DELETE wins.
 * Legacy/unbound tokens are consumed and refused. The published adapter's
 * repeated-click policy is unchanged outside the login-only canary.
 */
export async function consumeLoginOnlyToken(input: {
  identifier: string;
  token: string;
}): Promise<(VerificationToken & { userId: string }) | null> {
  const email = parseBetaAuthEmail(input.identifier);
  // A binding row is never a sign-in token, even at the direct adapter seam.
  if (!email.success || email.data !== input.identifier) return null;
  return tokenTransaction(async (connection) => {
    const [rows] = await connection.execute(
      { sql: AUTH_QUERY_FINGERPRINTS.tokenByPair, dateStrings: true },
      [input.identifier, input.token],
    );
    const token = tokenRows.parse(rows)[0];
    if (!token || token.identifier !== input.identifier || token.token !== input.token) return null;
    const [result] = await connection.execute(AUTH_QUERY_FINGERPRINTS.deleteToken, [
      input.identifier,
      input.token,
    ]);
    if (z.object({ affectedRows: z.number() }).parse(result).affectedRows !== 1) return null;
    const identifier = bindingIdentifier(input);
    const [bindings] = await connection.execute(
      { sql: AUTH_QUERY_FINGERPRINTS.tokenByIdentifier, dateStrings: true },
      [identifier],
    );
    const bound = tokenRows.parse(bindings);
    await Promise.all(
      bound.map((binding) =>
        connection.execute(AUTH_QUERY_FINGERPRINTS.deleteToken, [identifier, binding.token]),
      ),
    );
    const binding = bound.length === 1 ? bound[0] : undefined;
    return binding?.identifier === identifier && binding.token
      ? { ...token, userId: binding.token }
      : null;
  });
}
