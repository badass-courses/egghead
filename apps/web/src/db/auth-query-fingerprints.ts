/** Reviewed prepared SQL from @coursebuilder/adapter-drizzle@3.1.3 and
 * drizzle-orm@0.36.0, not a SQL parser. Identifiers and placeholders are exact.
 * test/auth/auth-query-shapes.ts independently compiles the published schema;
 * its equality test must fail on drift, before a dependency upgrade ships.
 */
export const AUTH_QUERY_FINGERPRINTS = {
  userById:
    "select `id`, `name`, `role`, `email`, `fields`, `emailVerified`, `image`, `createdAt` from `egghead_User` where `egghead_User`.`id` = ?",
  userByEmail:
    "select `id`, `name`, `role`, `email`, `fields`, `emailVerified`, `image`, `createdAt` from `egghead_User` where `egghead_User`.`email` = ?",
  userByAccount:
    "select `egghead_Account`.`userId`, `egghead_Account`.`type`, `egghead_Account`.`provider`, `egghead_Account`.`providerAccountId`, `egghead_Account`.`refresh_token`, `egghead_Account`.`access_token`, `egghead_Account`.`oauth_token`, `egghead_Account`.`oauth_token_secret`, `egghead_Account`.`expires_at`, `egghead_Account`.`token_type`, `egghead_Account`.`scope`, `egghead_Account`.`id_token`, `egghead_Account`.`session_state`, `egghead_Account`.`refresh_token_expires_in`, `egghead_User`.`id`, `egghead_User`.`name`, `egghead_User`.`role`, `egghead_User`.`email`, `egghead_User`.`fields`, `egghead_User`.`emailVerified`, `egghead_User`.`image`, `egghead_User`.`createdAt` from `egghead_Account` left join `egghead_User` on `egghead_Account`.`userId` = `egghead_User`.`id` where (`egghead_Account`.`providerAccountId` = ? and `egghead_Account`.`provider` = ?)",
  verifyUser:
    "update `egghead_User` set `id` = ?, `emailVerified` = ? where `egghead_User`.`id` = ?",
  linkAccount:
    "insert into `egghead_Account` (`userId`, `type`, `provider`, `providerAccountId`, `refresh_token`, `access_token`, `oauth_token`, `oauth_token_secret`, `expires_at`, `token_type`, `scope`, `id_token`, `session_state`, `refresh_token_expires_in`) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  createSession:
    "insert into `egghead_Session` (`sessionToken`, `userId`, `expires`) values (?, ?, ?)",
  sessionByToken:
    "select `sessionToken`, `userId`, `expires` from `egghead_Session` where `egghead_Session`.`sessionToken` = ?",
  sessionAndUser:
    "select `egghead_Session`.`sessionToken`, `egghead_Session`.`userId`, `egghead_Session`.`expires`, `egghead_User`.`id`, `egghead_User`.`name`, `egghead_User`.`role`, `egghead_User`.`email`, `egghead_User`.`fields`, `egghead_User`.`emailVerified`, `egghead_User`.`image`, `egghead_User`.`createdAt` from `egghead_Session` inner join `egghead_User` on `egghead_User`.`id` = `egghead_Session`.`userId` where `egghead_Session`.`sessionToken` = ?",
  refreshSession:
    "update `egghead_Session` set `sessionToken` = ?, `expires` = ? where `egghead_Session`.`sessionToken` = ?",
  deleteSession: "delete from `egghead_Session` where `egghead_Session`.`sessionToken` = ?",
  createToken:
    "insert into `egghead_VerificationToken` (`identifier`, `token`, `expires`, `createdAt`) values (?, ?, ?, default)",
  tokenByIdentifier:
    "select `identifier`, `token`, `expires`, `createdAt` from `egghead_VerificationToken` where `egghead_VerificationToken`.`identifier` = ?",
  tokenByPair:
    "select `identifier`, `token`, `expires`, `createdAt` from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` = ? and `egghead_VerificationToken`.`token` = ?)",
  deleteToken:
    "delete from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` = ? and `egghead_VerificationToken`.`token` = ?)",
  /** Not an adapter statement: the invitee send window replaces only an
   * expired marker, so a concurrent renewal can never delete a fresh one. */
  deleteExpiredToken:
    "delete from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` = ? and `egghead_VerificationToken`.`token` = ? and `egghead_VerificationToken`.`expires` <= ?)",
  /** Not an adapter statement: gives back one send marker, and only the one with
   * exactly this expiry, so a newer one in the same slot stays. */
  deleteTokenExpiring:
    "delete from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` = ? and `egghead_VerificationToken`.`token` = ? and `egghead_VerificationToken`.`expires` = ?)",
  /** GitHub sign-in and Disconnect only: the member's row, locked. */
  userByIdForUpdate:
    "select `id`, `name`, `role`, `email`, `fields`, `emailVerified`, `image`, `createdAt` from `egghead_User` where `egghead_User`.`id` = ? for update",
  /** The profile page's display name, and no other column. */
  renameUser: "update `egghead_User` set `name` = ? where `egghead_User`.`id` = ?",
  /** GitHub sign-in only. It sets this one key and keeps every other. */
  noteGithubSignIn:
    "update `egghead_User` set `fields` = json_set(coalesce(`egghead_User`.`fields`, json_object()), '$.githubSignedInAt', ?) where `egghead_User`.`id` = ?",
  /** Disconnect only. It sets this one key and keeps every other. */
  noteGithubDisconnected:
    "update `egghead_User` set `fields` = json_set(coalesce(`egghead_User`.`fields`, json_object()), '$.githubDisconnectedAt', ?) where `egghead_User`.`id` = ?",
  githubLinksByUser:
    "select `providerAccountId` from `egghead_Account` where (`egghead_Account`.`userId` = ? and `egghead_Account`.`provider` = 'github')",
  deleteGithubLink:
    "delete from `egghead_Account` where (`egghead_Account`.`userId` = ? and `egghead_Account`.`provider` = 'github' and `egghead_Account`.`providerAccountId` = ?)",
  deleteOtherSessions:
    "delete from `egghead_Session` where (`egghead_Session`.`userId` = ? and `egghead_Session`.`sessionToken` <> ?)",
  suppressionByHash:
    "select `hmac` from `egghead_ErasureSuppression` where (`egghead_ErasureSuppression`.`hmac` = ? and `egghead_ErasureSuppression`.`liftedAt` is null) limit ?",
} as const;

/** Only layout whitespace is interchangeable. Never fold identifiers, replace
 * values, remove comments or normalize SQL structure into an approved shape.
 */
export function authQueryFingerprint(sql: string) {
  return sql.trim().replace(/\s+/g, " ");
}
