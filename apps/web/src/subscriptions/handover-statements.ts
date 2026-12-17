// The team handover writer's exact-match allowlist (team-seats S5, review r1 R6).
// Only `handover-store.ts` uses this writer (`getHandoverDatabase`). The
// preview's reads are plain selects (no lock, no write). Every
// mutation names explicit ids that the same transaction selected FOR UPDATE and
// validated first; there is no update by source or other predicate. Captured
// from the driver against a disposable MySQL rehearsal; do not learn new
// statements in production.
import { statementTemplate } from "./writer-statements";
import type { StatementPolicy } from "./writer-connection";

/** Read-only, for the writer tests. */
export const HANDOVER_STATEMENTS: readonly string[] = [
  "begin",
  "commit",
  "rollback",
  "SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ? FOR UPDATE",
  "insert into `egghead_Entitlement` (`id`, `entitlementType`, `userId`, `organizationId`, `organizationMembershipId`, `sourceType`, `sourceId`, `metadata`, `expiresAt`, `createdAt`, `updatedAt`, `deletedAt`) values (?, ?, ?, ?, ?, ?, ?, ?, ?, default, ?, ?)",
  "insert into `egghead_MerchantCustomer` (`id`, `organizationId`, `userId`, `merchantAccountId`, `identifier`, `createdAt`, `status`) values (?, default, ?, ?, ?, ?, ?)",
  "insert into `egghead_MerchantSubscription` (`id`, `organizationId`, `merchantAccountId`, `status`, `createdAt`, `label`, `identifier`, `merchantCustomerId`, `merchantProductId`) values (?, default, ?, default, default, default, ?, ?, ?)",
  "insert into `egghead_Subscription` (`id`, `organizationId`, `productId`, `createdAt`, `merchantSubscriptionId`, `status`, `fields`) values (?, ?, ?, default, ?, ?, ?)",
  "select `id` from `egghead_Entitlement` where (`egghead_Entitlement`.`organizationId` = ? and `egghead_Entitlement`.`deletedAt` is null) order by `egghead_Entitlement`.`id` limit ? for update",
  "select `id`, `entitlementType`, `userId`, `organizationId`, `organizationMembershipId`, `createdAt`, `expiresAt` from `egghead_Entitlement` where (`egghead_Entitlement`.`sourceType` = ? and `egghead_Entitlement`.`sourceId` = ? and `egghead_Entitlement`.`deletedAt` is null) order by `egghead_Entitlement`.`id` limit ? for update",
  "select `id`, `merchantAccountId` from `egghead_MerchantProduct` where (`egghead_MerchantProduct`.`productId` = ? and `egghead_MerchantProduct`.`status` = ?) limit ?",
  "select `id`, `merchantCustomerId`, `merchantProductId` from `egghead_MerchantSubscription` where `egghead_MerchantSubscription`.`identifier` = ? limit ? for update",
  "select `id`, `organizationId` from `egghead_Entitlement` where (`egghead_Entitlement`.`sourceType` = ? and `egghead_Entitlement`.`sourceId` = ? and `egghead_Entitlement`.`deletedAt` is null) order by `egghead_Entitlement`.`id` limit ? for update",
  "select `id`, `organizationId`, `userId`, JSON_TYPE(`fields`) from `egghead_OrganizationMembership` where `egghead_OrganizationMembership`.`id` in (?) order by `egghead_OrganizationMembership`.`id` for update",
  "select `id`, `productId`, `organizationId`, `fields` from `egghead_Subscription` where `egghead_Subscription`.`merchantSubscriptionId` = ? limit ? for update",
  "select `id`, `userId` from `egghead_MerchantCustomer` where `egghead_MerchantCustomer`.`identifier` = ? limit ? for update",
  "select `id`, `userId`, `fields` from `egghead_OrganizationMembership` where `egghead_OrganizationMembership`.`organizationId` = ? order by `egghead_OrganizationMembership`.`id` limit ? for update",
  // PR 189 M1 r1: the roster's Rails ids, from the users' own rows.
  "select `id`, `legacyRailsUserId` from `egghead_User` where `egghead_User`.`id` in (?) order by `egghead_User`.`id` for update",
  "select `id`, `userId`, `organizationId`, `entitlementType`, `sourceType`, `sourceId` from `egghead_Entitlement` where `egghead_Entitlement`.`id` in (?) order by `egghead_Entitlement`.`id` for update",
  "select `id`, `userId`, `sourceType`, `sourceId`, `organizationId`, `deletedAt` from `egghead_Entitlement` where `egghead_Entitlement`.`id` in (?) order by `egghead_Entitlement`.`id` for update",
  "select `identifier`, `userId` from `egghead_MerchantCustomer` where `egghead_MerchantCustomer`.`id` = ? limit ? for update",
  "update `egghead_Entitlement` set `expiresAt` = ?, `updatedAt` = ?, `deletedAt` = ? where `egghead_Entitlement`.`id` in (?)",
  "update `egghead_Entitlement` set `organizationMembershipId` = ?, `metadata` = ?, `expiresAt` = ?, `updatedAt` = ?, `deletedAt` = ? where `egghead_Entitlement`.`id` = ?",
  "update `egghead_Entitlement` set `updatedAt` = ?, `deletedAt` = ? where `egghead_Entitlement`.`id` in (?)",
  "update `egghead_OrganizationMembership` set `fields` = JSON_SET(COALESCE(`egghead_OrganizationMembership`.`fields`, JSON_OBJECT()), '$.hasAccountMemberRole', CAST('false' AS JSON)) where `egghead_OrganizationMembership`.`id` in (?)",
  "update `egghead_OrganizationMembership` set `fields` = JSON_SET(COALESCE(`egghead_OrganizationMembership`.`fields`, JSON_OBJECT()), '$.hasAccountMemberRole', CAST('true' AS JSON)) where `egghead_OrganizationMembership`.`id` in (?)",
  "update `egghead_Subscription` set `fields` = ? where `egghead_Subscription`.`id` = ?",
  "update `egghead_Subscription` set `organizationId` = ?, `status` = ?, `fields` = ? where `egghead_Subscription`.`id` = ?",
  // previewHandover (s5 runner): the same reads, select-only, with no lock.
  "SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ?",
  "select `id`, `merchantCustomerId`, `merchantProductId` from `egghead_MerchantSubscription` where `egghead_MerchantSubscription`.`identifier` = ? limit ?",
  "select `id`, `productId`, `organizationId`, `fields` from `egghead_Subscription` where `egghead_Subscription`.`merchantSubscriptionId` = ? limit ?",
  "select `identifier`, `userId` from `egghead_MerchantCustomer` where `egghead_MerchantCustomer`.`id` = ? limit ?",
  "select `id`, `entitlementType`, `userId`, `organizationId`, `organizationMembershipId`, `createdAt`, `expiresAt` from `egghead_Entitlement` where (`egghead_Entitlement`.`sourceType` = ? and `egghead_Entitlement`.`sourceId` = ? and `egghead_Entitlement`.`deletedAt` is null) order by `egghead_Entitlement`.`id` limit ?",
  "select `id`, `userId`, `fields` from `egghead_OrganizationMembership` where `egghead_OrganizationMembership`.`organizationId` = ? order by `egghead_OrganizationMembership`.`id` limit ?",
  "select `id`, `legacyRailsUserId` from `egghead_User` where `egghead_User`.`id` in (?) order by `egghead_User`.`id`",
  "select `id` from `egghead_Entitlement` where (`egghead_Entitlement`.`organizationId` = ? and `egghead_Entitlement`.`deletedAt` is null) order by `egghead_Entitlement`.`id` limit ?",
  "select `id`, `userId` from `egghead_MerchantCustomer` where `egghead_MerchantCustomer`.`identifier` = ? limit ?",
  "select `id`, `userId`, `organizationId`, `entitlementType`, `sourceType`, `sourceId` from `egghead_Entitlement` where `egghead_Entitlement`.`id` in (?) order by `egghead_Entitlement`.`id`",
  // The runner's reader check (S5 runner): which account this writer is, never a write.
  "SELECT CURRENT_USER() AS user",
];
const handoverStatements = new Set(HANDOVER_STATEMENTS);

export const HANDOVER_WRITER: StatementPolicy = {
  statement: (sql) => sql.length <= 16_384 && handoverStatements.has(statementTemplate(sql)),
  // No statement on this writer carries a namespaced token bind.
  binds: () => true,
};
