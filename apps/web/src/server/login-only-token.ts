import { z } from "zod";
import type { VerificationToken } from "@auth/core/adapters";
import { getAuthMysqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";

/** The published adapter deliberately permits repeated clicks for 90 seconds.
 * The login-only fence instead claims one existing token by its exact pair.
 * Concurrent readers may see the row, but only the successful DELETE wins.
 * These are existing constrained SQL capabilities, not a new writer surface.
 */
export async function consumeLoginOnlyToken(input: {
  identifier: string;
  token: string;
}): Promise<VerificationToken | null> {
  const db = getAuthMysqlPool();
  const [rows] = await db.execute(AUTH_QUERY_FINGERPRINTS.tokenByPair, [
    input.identifier,
    input.token,
  ]);
  const tokens = z
    .array(z.object({ identifier: z.string(), token: z.string(), expires: z.coerce.date() }))
    .parse(rows);
  const token = tokens[0];
  if (!token || token.identifier !== input.identifier || token.token !== input.token) return null;
  const [result] = await db.execute(AUTH_QUERY_FINGERPRINTS.deleteToken, [
    input.identifier,
    input.token,
  ]);
  return z.object({ affectedRows: z.number() }).parse(result).affectedRows === 1 ? token : null;
}
