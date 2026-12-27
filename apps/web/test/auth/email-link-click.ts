import { createHash } from "node:crypto";
import { Auth } from "@auth/core";
import { mySqlDrizzleAdapter } from "@coursebuilder/adapter-drizzle/mysql";
import { drizzle } from "drizzle-orm/mysql2";
import type { Pool } from "mysql2/promise";
import { createAuthConfig } from "../../src/coursebuilder/auth-config-factory";
import { createErasureSelfService } from "../../src/coursebuilder/erasure-self-service";
import { createMysqlSelfServiceStore } from "../../src/db/erasure-self-service";
import { mysqlTable } from "../../src/db/mysql-table";
import * as schema from "../../src/db/schema";
import { createAuthJsAdapter } from "../../src/server/auth-js-adapter";

const BASE = "https://sign-in.example.test";
const SECRET = "synthetic-sign-in-secret";
const LINK = "synthetic-link-token";

/** A blocked person's own sign-in on one database: the form's block check and
 * link, then the click through the real Auth.js callback. Nothing is sent. */
export function ownSignIn(input: { pool: Pool; email: string; key: string }) {
  const { pool, email, key } = input;
  const service = createErasureSelfService({
    store: createMysqlSelfServiceStore(drizzle(pool, { mode: "default", schema })),
    key: () => key,
    nonce: () => "synthetic-nonce",
    log: () => {},
  });
  return {
    /** What the form does. Answers whether a link would have been sent. */
    askForLink: async () => {
      const prepared = await service.prepare(email);
      if (prepared.kind !== "allowed") return false;
      const expires = new Date(Date.now() + 900_000);
      const token = createHash("sha256")
        .update(LINK + SECRET)
        .digest("hex");
      await prepared.allowance.deliver({ identifier: email, token, expires }, async () => {});
      return true;
    },
    clickLink: async () => {
      const url = new URL("/api/auth/callback/postmark", BASE);
      url.searchParams.set("callbackUrl", `${BASE}/profile`);
      url.searchParams.set("token", LINK);
      url.searchParams.set("email", email);
      return Auth(new Request(url), {
        ...createAuthConfig({
          adapter: createAuthJsAdapter(
            mySqlDrizzleAdapter(drizzle(pool, { mode: "default", schema }), mysqlTable),
          ),
          providers: [
            {
              id: "postmark",
              type: "email",
              name: "Email",
              from: "fixture@example.test",
              maxAge: 900,
              sendVerificationRequest: async () => {},
            },
          ],
          onVerifiedEmailSignIn: (address) => service.complete(address),
          secret: SECRET,
        }),
        basePath: "/api/auth",
      });
    },
  };
}
