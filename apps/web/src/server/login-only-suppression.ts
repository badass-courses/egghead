import { createSuppressionCheck } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { isLoginOnlyCanary, requireConstrainedAuth } from "../coursebuilder/login-only-canary";
import { getAuthMysqlPool, type AuthSqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";

// The canary's separate auth pool pins production connections to @primary.
// Never consult the content pool or cache an absence across requests.
export function createLoginOnlySuppressionCheck(client: Pick<AuthSqlPool, "query">) {
  return createSuppressionCheck({
    purpose: "access",
    key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    contains: async (hmac) => {
      // Numeric binary LIMIT parameters are refused by MySQL 8.4; use text protocol.
      const [rows] = await client.query(AUTH_QUERY_FINGERPRINTS.suppressionByHash, [hmac, 1]);
      return z.array(z.object({ hmac: z.string() })).parse(rows).length > 0;
    },
  });
}

export async function isLoginOnlySuppressed(email: string) {
  requireConstrainedAuth();
  if (!isLoginOnlyCanary()) throw new Error("Login-only suppression capability is disabled");
  return createLoginOnlySuppressionCheck(getAuthMysqlPool("request"))(email);
}
