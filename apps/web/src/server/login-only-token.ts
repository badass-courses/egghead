import { z } from "zod";
import type { VerificationToken } from "@auth/core/adapters";
import { getAuthMysqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";

/** Shared with the canary provider so expiry yields the original issue time. */
export const LOGIN_ONLY_TOKEN_MAX_AGE_SECONDS = 24 * 60 * 60;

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
  // Match Drizzle's UTC timestamp decoding rather than mysql2's process-local
  // Date conversion. Otherwise issue-time comparisons shift with the host TZ.
  const [rows] = await db.execute({ sql: AUTH_QUERY_FINGERPRINTS.tokenByPair, dateStrings: true }, [
    input.identifier,
    input.token,
  ]);
  const tokens = z
    .array(
      z.object({
        identifier: z.string(),
        token: z.string(),
        expires: z
          .string()
          .transform((value) => new Date(`${value.replace(" ", "T")}Z`))
          .pipe(z.date()),
      }),
    )
    .parse(rows);
  const token = tokens[0];
  if (!token || token.identifier !== input.identifier || token.token !== input.token) return null;
  const [result] = await db.execute(AUTH_QUERY_FINGERPRINTS.deleteToken, [
    input.identifier,
    input.token,
  ]);
  return z.object({ affectedRows: z.number() }).parse(result).affectedRows === 1 ? token : null;
}
