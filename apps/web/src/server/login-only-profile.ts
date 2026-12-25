import { z } from "zod";

import { requireConstrainedAuth } from "../coursebuilder/login-only-canary";
import { getAuthMysqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { authTransaction } from "../db/auth-transaction";
import { ownerScopedNameUpdate } from "../profile/contracts";

const memberRows = z.array(z.object({ id: z.string(), name: z.string().nullable() }));

/** Save the signed-in member's display name on the auth login, because the
 * content login only reads. The name is read back before the commit, so this
 * returns only when it is the one stored, and otherwise throws.
 */
export async function saveMemberName(input: Parameters<typeof ownerScopedNameUpdate>[0]) {
  requireConstrainedAuth();
  const { userId, name } = ownerScopedNameUpdate(input);
  await authTransaction(async (connection) => {
    await connection.execute(AUTH_QUERY_FINGERPRINTS.renameUser, [name, userId]);
    const [rows] = await connection.execute(AUTH_QUERY_FINGERPRINTS.userById, [userId]);
    if (memberRows.parse(rows).find((member) => member.id === userId)?.name !== name)
      throw new Error("The display name was not stored");
  }, getAuthMysqlPool("request"));
}
