import type { MySql2Database, MySql2DrizzleConfig } from "drizzle-orm/mysql2";
import type { AuthSqlPool } from "./auth-database";

export type AuthDrizzleTransport = AuthSqlPool;

// The installed driver's constructor types demand every mysql2 event/raw-handle
// API, although this app's constrained, non-streaming Drizzle adapter uses only
// query/execute. Accept our allowlisted transport without pretending it exposes
// mysql2's raw pool/connection objects. Streaming remains intentionally absent;
// transaction SQL is already outside the Drizzle query capability.
declare module "drizzle-orm/mysql2" {
  export function drizzle<TSchema extends Record<string, unknown> = Record<string, never>>(
    client: AuthSqlPool,
    config: MySql2DrizzleConfig<TSchema>,
  ): MySql2Database<TSchema> & { $client: AuthSqlPool };
}
