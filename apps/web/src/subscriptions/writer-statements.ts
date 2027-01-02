import { teamGraceEnabled } from "./write-policy";
import { markerSql } from "../marketing/marker";
import {
  isOldAccountLinkIdentifier,
  isSendWindowIdentifier,
  SEND_WINDOW_PURPOSES,
  SIGNUP_CHECKOUT_TOKEN_NAMESPACE,
} from "../signup/native-signup-identifiers";

// Exact parameterized SQL emitted by the membership Drizzle adapter, reviewed
// against a disposable MySQL rehearsal. Only identical VALUES rows and IN
// placeholder counts may vary. Do not learn new statements in production.
const OLD_ACCOUNT_LINK_HELD =
  "select `expires` from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` = ? and `egghead_VerificationToken`.`token` = ? and `egghead_VerificationToken`.`expires` > ?) limit ? for share";
const membershipStatements = new Set([
  // Paid team orders lock the offer and both provider mappings.
  "select `egghead_MerchantProduct`.`id`, `egghead_MerchantProduct`.`identifier`, `egghead_MerchantPrice`.`identifier`, `egghead_MerchantPrice`.`priceId`, `egghead_MerchantPrice`.`status` from `egghead_MerchantProduct` inner join `egghead_MerchantAccount` on `egghead_MerchantAccount`.`id` = `egghead_MerchantProduct`.`merchantAccountId` inner join `egghead_MerchantPrice` on `egghead_MerchantPrice`.`merchantProductId` = `egghead_MerchantProduct`.`id` where (`egghead_MerchantAccount`.`id` = ? and `egghead_MerchantAccount`.`status` = ? and `egghead_MerchantProduct`.`status` = ? and `egghead_MerchantProduct`.`productId` = ? and `egghead_MerchantProduct`.`identifier` = ? and `egghead_MerchantPrice`.`merchantAccountId` = ? and `egghead_MerchantPrice`.`priceId` = ? and `egghead_MerchantPrice`.`identifier` = ?) limit ? for update",
  "select `id`, `organizationId`, `identifier`, `merchantAccountId` from `egghead_MerchantSession` where `egghead_MerchantSession`.`identifier` = ? limit ? for update",
  "select `id`, `organizationId`, `merchantAccountId`, `status`, `createdAt`, `label`, `identifier`, `merchantCustomerId`, `merchantProductId` from `egghead_MerchantSubscription` where `egghead_MerchantSubscription`.`identifier` = ? limit ? for update",
  "select `egghead_MerchantPrice`.`merchantAccountId` from `egghead_MerchantPrice` inner join `egghead_MerchantProduct` on `egghead_MerchantProduct`.`id` = `egghead_MerchantPrice`.`merchantProductId` where (`egghead_MerchantPrice`.`identifier` = ? and `egghead_MerchantPrice`.`priceId` = ? and `egghead_MerchantProduct`.`productId` = ? and `egghead_MerchantProduct`.`identifier` = ?) limit ? for update",
  "select `id`, `name` from `egghead_Organization` where `egghead_Organization`.`name` = ? limit ? for update",
  "select `id`, `email`, `emailVerified` from `egghead_User` where `egghead_User`.`id` = ? limit ? for update",
  "select `egghead_OrganizationMembership`.`userId`, `egghead_OrganizationMembership`.`invitedById`, `egghead_OrganizationMembership`.`fields`, `egghead_Role`.`name`, `egghead_Role`.`active`, `egghead_Role`.`deletedAt`, `egghead_OrganizationMembershipRole`.`active`, `egghead_OrganizationMembershipRole`.`deletedAt` from `egghead_OrganizationMembership` inner join `egghead_OrganizationMembershipRole` on (`egghead_OrganizationMembershipRole`.`organizationMembershipId` = `egghead_OrganizationMembership`.`id` and `egghead_OrganizationMembershipRole`.`organizationId` = ?) inner join `egghead_Role` on (`egghead_Role`.`id` = `egghead_OrganizationMembershipRole`.`roleId` and `egghead_Role`.`organizationId` = ? and `egghead_Role`.`name` = ?) where `egghead_OrganizationMembership`.`organizationId` = ? limit ? for update",
  "select `organizationId`, `fields` from `egghead_OrganizationMembership` where `egghead_OrganizationMembership`.`userId` = ? limit ? for update",
  "update `egghead_NativeSignupIntent` set `sessionExpiresAt` = ?, `updatedAt` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
  // The guest settle: did the refund tool close this exact attempt?
  "select `id` from `egghead_PaymentResolution` where (`egghead_PaymentResolution`.`attemptId` = ? and `egghead_PaymentResolution`.`outcome` = ?) limit ?",
  // Versioned buyer lock. Every update follows the identity primary-key lock.
  "insert into `egghead_PaymentResolution` (`id`, `attemptId`, `outcome`, `reviewer`, `reason`, `resolvedAt`) values (?, ?, ?, ?, ?, ?)",
  "select `intentId`, `state`, `userId`, `email`, `attempt`, `attemptStartedAt`, `attemptOrder`, `sessionId`, `sessionExpiresAt`, `expiresAt` from `egghead_NativeSignupIntent` where `egghead_NativeSignupIntent`.`identityHmac` = ? for update",
  "insert into `egghead_NativeSignupIntent` (`identityHmac`, `intentId`, `email`, `state`, `attempt`, `attemptStartedAt`, `attemptOrder`, `sessionId`, `sessionExpiresAt`, `userId`, `expiresAt`, `createdAt`, `updatedAt`) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  "update `egghead_NativeSignupIntent` set `email` = ?, `state` = ?, `sessionId` = ?, `expiresAt` = ?, `updatedAt` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
  // Builder returns the actual session expiry on create and resume.
  "update `egghead_NativeSignupIntent` set `email` = ?, `state` = ?, `sessionId` = ?, `sessionExpiresAt` = ?, `expiresAt` = ?, `updatedAt` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
  "begin",
  "commit",
  "delete from `egghead_OrganizationMembership` where `egghead_OrganizationMembership`.`id` in (?)",
  "insert into `egghead_Entitlement` (`id`, `entitlementType`, `userId`, `organizationId`, `organizationMembershipId`, `sourceType`, `sourceId`, `metadata`, `expiresAt`, `createdAt`, `updatedAt`, `deletedAt`) values (?, ?, ?, ?, ?, ?, ?, ?, ?, default, ?, ?) on duplicate key update `entitlementType` = ?, `userId` = VALUES(`egghead_Entitlement`.`userId`), `organizationId` = VALUES(`egghead_Entitlement`.`organizationId`), `organizationMembershipId` = VALUES(`egghead_Entitlement`.`organizationMembershipId`), `sourceType` = ?, `sourceId` = ?, `metadata` = VALUES(`egghead_Entitlement`.`metadata`), `expiresAt` = VALUES(`egghead_Entitlement`.`expiresAt`), `updatedAt` = ?, `deletedAt` = ?",
  "insert into `egghead_MerchantCustomer` (`id`, `organizationId`, `userId`, `merchantAccountId`, `identifier`, `createdAt`, `status`) values (?, default, ?, ?, ?, default, ?)",
  "insert into `egghead_MerchantEvents` (`id`, `merchantAccountId`, `identifier`, `payload`, `createdAt`) values (?, ?, ?, ?, default)",
  "insert into `egghead_MerchantSession` (`id`, `organizationId`, `identifier`, `merchantAccountId`) values (?, ?, ?, ?)",
  "insert into `egghead_MerchantSubscription` (`id`, `organizationId`, `merchantAccountId`, `status`, `createdAt`, `label`, `identifier`, `merchantCustomerId`, `merchantProductId`) values (?, default, ?, default, default, default, ?, ?, ?)",
  "insert into `egghead_OrganizationMembershipRole` (`organizationMembershipId`, `roleId`, `active`, `organizationId`, `createdAt`, `updatedAt`, `deletedAt`) values (?, ?, default, ?, default, default, default) on duplicate key update `active` = ?, `organizationId` = ?, `deletedAt` = ?",
  "insert into `egghead_OrganizationMembership` (`id`, `organizationId`, `role`, `invitedById`, `userId`, `personalOrganizationUserId`, `fields`, `createdAt`) values (?, ?, default, ?, ?, default, default, default) on duplicate key update `organizationId` = ?, `invitedById` = ?, `userId` = ?",
  "insert into `egghead_OrganizationMembership` (`id`, `organizationId`, `role`, `invitedById`, `userId`, `personalOrganizationUserId`, `fields`, `createdAt`) values (?, ?, default, ?, ?, default, default, default) on duplicate key update `userId` = VALUES(`egghead_OrganizationMembership`.`userId`)",
  "insert into `egghead_Organization` (`id`, `name`, `personalOrganizationUserId`, `fields`, `image`, `createdAt`) values (?, ?, default, default, default, default) on duplicate key update `name` = ?",
  "insert into `egghead_Role` (`id`, `organizationId`, `name`, `description`, `active`, `createdAt`, `updatedAt`, `deletedAt`) values (?, ?, ?, default, default, default, default, default) on duplicate key update `active` = ?, `deletedAt` = ?",
  "insert into `egghead_Subscription` (`id`, `organizationId`, `productId`, `createdAt`, `merchantSubscriptionId`, `status`, `fields`) values (?, ?, ?, default, ?, ?, ?) on duplicate key update `id` = `egghead_Subscription`.`id`",
  "rollback",
  "select `egghead_MerchantProduct`.`id`, `egghead_MerchantProduct`.`identifier`, `egghead_MerchantPrice`.`identifier`, `egghead_MerchantPrice`.`priceId`, `egghead_MerchantPrice`.`status` from `egghead_MerchantProduct` inner join `egghead_MerchantAccount` on `egghead_MerchantAccount`.`id` = `egghead_MerchantProduct`.`merchantAccountId` inner join `egghead_MerchantPrice` on `egghead_MerchantPrice`.`merchantProductId` = `egghead_MerchantProduct`.`id` where (`egghead_MerchantAccount`.`id` = ? and `egghead_MerchantAccount`.`status` = ? and `egghead_MerchantProduct`.`status` = ? and `egghead_MerchantProduct`.`productId` = ? and `egghead_MerchantProduct`.`identifier` = ? and `egghead_MerchantPrice`.`merchantAccountId` = ? and `egghead_MerchantPrice`.`priceId` = ? and `egghead_MerchantPrice`.`identifier` = ?) limit ?",
  "select `egghead_MerchantSubscription`.`identifier`, `egghead_MerchantCustomer`.`identifier`, `egghead_Subscription`.`fields` from `egghead_Subscription` inner join `egghead_MerchantSubscription` on `egghead_MerchantSubscription`.`id` = `egghead_Subscription`.`merchantSubscriptionId` left join `egghead_MerchantCustomer` on `egghead_MerchantCustomer`.`id` = CAST(`egghead_MerchantSubscription`.`merchantCustomerId` AS BINARY) where `egghead_Subscription`.`id` = ? limit ?",
  "select `egghead_MerchantSubscription`.`identifier`, `egghead_MerchantCustomer`.`userId`, `egghead_MerchantCustomer`.`identifier` from `egghead_MerchantSubscription` left join `egghead_MerchantCustomer` on `egghead_MerchantCustomer`.`id` = CAST(`egghead_MerchantSubscription`.`merchantCustomerId` AS BINARY) where `egghead_MerchantSubscription`.`id` = ? limit ?",
  "select `egghead_Subscription`.`id`, `egghead_Subscription`.`fields` from `egghead_MerchantSubscription` inner join `egghead_Subscription` on `egghead_Subscription`.`merchantSubscriptionId` = `egghead_MerchantSubscription`.`id` where `egghead_MerchantSubscription`.`identifier` = ? order by `egghead_Subscription`.`createdAt` asc, `egghead_Subscription`.`id` asc limit ?",
  "select `egghead_Subscription`.`id` from `egghead_Subscription` inner join `egghead_MerchantSubscription` on `egghead_MerchantSubscription`.`id` = `egghead_Subscription`.`merchantSubscriptionId` inner join `egghead_MerchantCustomer` on `egghead_MerchantSubscription`.`merchantCustomerId` = CAST(`egghead_MerchantCustomer`.`id` AS BINARY) where `egghead_MerchantCustomer`.`identifier` = ? limit ?",
  "select `egghead_User`.`id`, `egghead_User`.`email` from `egghead_User` inner join `egghead_OrganizationMembership` on `egghead_OrganizationMembership`.`userId` = `egghead_User`.`id` inner join `egghead_Organization` on `egghead_Organization`.`id` = `egghead_OrganizationMembership`.`organizationId` where (`egghead_User`.`id` = ? and `egghead_Organization`.`id` = ? and `egghead_Organization`.`name` = ?) limit ? for update",
  "select `fields` from `egghead_Organization` where `egghead_Organization`.`id` = ? for update",
  "select `fields` from `egghead_Subscription` where `egghead_Subscription`.`id` in (?)",
  "select `hmac` from `egghead_ErasureSuppression` where (`egghead_ErasureSuppression`.`hmac` = ? and `egghead_ErasureSuppression`.`liftedAt` is null) limit ?",
  "select `id` from `egghead_MerchantAccount` where `egghead_MerchantAccount`.`label` in (?) order by `egghead_MerchantAccount`.`id` limit ? for update",
  "select `id` from `egghead_MerchantEvents` where `egghead_MerchantEvents`.`id` = ?",
  "select `id` from `egghead_MerchantEvents` where `egghead_MerchantEvents`.`id` = ? limit ?",
  "select `id` from `egghead_MerchantSubscription` where `egghead_MerchantSubscription`.`id` = ? for update",
  "select `id`, `fields` from `egghead_Subscription` where `egghead_Subscription`.`id` in (?) for update",
  "select `id`, `name`, `personalOrganizationUserId`, `fields`, `image`, `createdAt` from `egghead_Organization` `organization` where `organization`.`name` = ? limit ?",
  "select `id`, `organizationId`, `identifier`, `merchantAccountId` from `egghead_MerchantSession` where `egghead_MerchantSession`.`identifier` = ? limit ?",
  "select `id`, `organizationId`, `merchantAccountId`, `merchantProductId`, `status`, `identifier`, `createdAt`, `priceId` from `egghead_MerchantPrice` where (`egghead_MerchantPrice`.`merchantProductId` = ? and `egghead_MerchantPrice`.`priceId` = ? and `egghead_MerchantPrice`.`status` = ?)",
  "select `id`, `organizationId`, `merchantAccountId`, `productId`, `status`, `identifier`, `createdAt` from `egghead_MerchantProduct` `merchantProduct` where `merchantProduct`.`productId` = ? limit ?",
  "select `id`, `organizationId`, `merchantAccountId`, `status`, `createdAt`, `label`, `identifier`, `merchantCustomerId`, `merchantProductId` from `egghead_MerchantSubscription` where `egghead_MerchantSubscription`.`identifier` = ? limit ?",
  "select `id`, `organizationId`, `name`, `description`, `active`, `createdAt`, `updatedAt`, `deletedAt` from `egghead_Role` `roles` where (`roles`.`organizationId` = ? and `roles`.`name` = ?) limit ?",
  "select `id`, `organizationId`, `name`, `key`, `type`, `fields`, `createdAt`, `status`, `quantityAvailable` from `egghead_Product` where `egghead_Product`.`id` = ?",
  "select `id`, `organizationId`, `productId`, `createdAt`, `merchantSubscriptionId`, `status`, `fields` from `egghead_Subscription` `subscription` where `subscription`.`merchantSubscriptionId` = ? limit ?",
  "select `id`, `organizationId`, `productId`, `createdAt`, `merchantSubscriptionId`, `status`, `fields` from `egghead_Subscription` where `egghead_Subscription`.`id` = ? for update",
  "select `id`, `organizationId`, `status`, `createdAt`, `label`, `identifier` from `egghead_MerchantAccount` `merchantAccount` where (`merchantAccount`.`id` = ? and `merchantAccount`.`status` = ?) limit ?",
  "select `id`, `organizationId`, `userId`, `merchantAccountId`, `identifier`, `createdAt`, `status` from `egghead_MerchantCustomer` `merchantCustomer` where (`merchantCustomer`.`userId` = ? and `merchantCustomer`.`merchantAccountId` = ?) limit ?",
  "select `id`, `organizationId`, `userId`, `merchantAccountId`, `identifier`, `createdAt`, `status` from `egghead_MerchantCustomer` `merchantCustomer` where `merchantCustomer`.`identifier` = ? limit ?",
  "select `id`, `organizationId`, `userId`, `merchantAccountId`, `identifier`, `createdAt`, `status` from `egghead_MerchantCustomer` where `egghead_MerchantCustomer`.`identifier` = ? for update",
  "select `id`, `productId`, `organizationId`, `nickname`, `status`, `unitAmount`, `createdAt`, `fields` from `egghead_Price` where `egghead_Price`.`productId` = ?",
  "select `id`, `userId` from `egghead_OrganizationMembership` where (`egghead_OrganizationMembership`.`organizationId` = ? and `egghead_OrganizationMembership`.`userId` in (?)) order by `egghead_OrganizationMembership`.`createdAt` asc, `egghead_OrganizationMembership`.`id` asc limit ? for update",
  "select `organizationMembershipId` from `egghead_Entitlement` where (`egghead_Entitlement`.`userId` in (?) and `egghead_Entitlement`.`organizationId` = ? and `egghead_Entitlement`.`organizationMembershipId` in (?) and `egghead_Entitlement`.`deletedAt` is null and (`egghead_Entitlement`.`sourceId` <> ? or `egghead_Entitlement`.`sourceType` <> ?)) limit ? for share",
  "select `id`, `organizationId`, `role`, `invitedById`, `userId`, `personalOrganizationUserId`, `fields`, `createdAt`, (select json_array(`id`, `name`, `personalOrganizationUserId`, `fields`, `image`, `createdAt`) from (select * from `egghead_Organization` `organizationMemberships_organization` where `organizationMemberships_organization`.`id` = `organizationMemberships`.`organizationId` limit ?) `organizationMemberships_organization`) as `organization` from `egghead_OrganizationMembership` `organizationMemberships` where (`organizationMemberships`.`organizationId` = ? and `organizationMemberships`.`userId` = ?) limit ?",
  "select `id`, `organizationId`, `role`, `invitedById`, `userId`, `personalOrganizationUserId`, `fields`, `createdAt`, (select json_array(`id`, `name`, `personalOrganizationUserId`, `fields`, `image`, `createdAt`) from (select * from `egghead_Organization` `organizationMemberships_organization` where `organizationMemberships_organization`.`id` = `organizationMemberships`.`organizationId` limit ?) `organizationMemberships_organization`) as `organization` from `egghead_OrganizationMembership` `organizationMemberships` where `organizationMemberships`.`id` = ? limit ?",
  "select `payload` from `egghead_MerchantEvents` where `egghead_MerchantEvents`.`id` = ?",
  'select `id`, `organizationId`, `name`, `key`, `type`, `fields`, `createdAt`, `status`, `quantityAvailable`, (select json_array(`id`, `productId`, `organizationId`, `nickname`, `status`, `unitAmount`, `createdAt`, `fields`) from (select * from `egghead_Price` `products_price` where `products_price`.`productId` = `products`.`id` limit ?) `products_price`) as `price` from `egghead_Product` `products` where (JSON_EXTRACT (`products`.`fields`, "$.slug") = ? or `products`.`id` = ?) limit ?',
  "select `userId`, `createdAt`, `deletedAt`, `expiresAt`, `metadata` from `egghead_Entitlement` where (`egghead_Entitlement`.`sourceId` = ? and `egghead_Entitlement`.`sourceType` = ?) limit ?",
  "update `egghead_Entitlement` set `expiresAt` = ?, `updatedAt` = ?, `deletedAt` = ? where (`egghead_Entitlement`.`sourceId` = ? and `egghead_Entitlement`.`sourceType` = ? and `egghead_Entitlement`.`deletedAt` is null)",
  "update `egghead_MerchantEvents` set `payload` = ? where `egghead_MerchantEvents`.`id` = ?",
  "update `egghead_Organization` set `fields` = ? where `egghead_Organization`.`id` = ?",
  "update `egghead_Subscription` set `fields` = ? where `egghead_Subscription`.`id` = ?",
  "update `egghead_Subscription` set `status` = ?, `fields` = ? where `egghead_Subscription`.`id` = ?",
  // Native signup (CB signup slice 2): the intent row and its signup-checkout:
  // token only. Sign-in links and sessions stay on the auth facade.
  "delete from `egghead_VerificationToken` where `egghead_VerificationToken`.`identifier` = ?",
  "delete from `egghead_VerificationToken` where `egghead_VerificationToken`.`identifier` in (?)",
  "insert into `egghead_VerificationToken` (`identifier`, `token`, `expires`, `createdAt`) values (?, ?, ?, ?)",
  "select `egghead_NativeSignupIntent`.`identityHmac` from `egghead_NativeSignupIntent` inner join `egghead_ErasureSuppression` on (`egghead_ErasureSuppression`.`hmac` = `egghead_NativeSignupIntent`.`identityHmac` and `egghead_ErasureSuppression`.`liftedAt` is null) limit ?",
  "select `identityHmac` from `egghead_NativeSignupIntent` where (`egghead_NativeSignupIntent`.`state` in (?) and `egghead_NativeSignupIntent`.`expiresAt` < ?) limit ?",
  "select `attemptOrder` from `egghead_NativeSignupIntent` where (`egghead_NativeSignupIntent`.`intentId` = ? and `egghead_NativeSignupIntent`.`state` in (?) and (`egghead_NativeSignupIntent`.`state` <> ? or `egghead_NativeSignupIntent`.`userId` is null) and `egghead_NativeSignupIntent`.`expiresAt` > ?) limit ?",
  "update `egghead_NativeSignupIntent` set `attemptOrder` = ?, `updatedAt` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
  "update `egghead_NativeSignupIntent` set `intentId` = ?, `email` = ?, `state` = ?, `attemptOrder` = ?, `expiresAt` = ?, `updatedAt` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
  // Issue, after the refund tool closed this guest's team attempt.
  "update `egghead_NativeSignupIntent` set `intentId` = ?, `email` = ?, `state` = ?, `attemptOrder` = ?, `sessionId` = ?, `sessionExpiresAt` = ?, `expiresAt` = ?, `updatedAt` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
  // M7: the start reads the bound account with the intent.
  "select `intentId`, `attemptOrder`, `state`, `userId` from `egghead_NativeSignupIntent` where `egghead_NativeSignupIntent`.`identityHmac` = ? for update",
  "update `egghead_NativeSignupIntent` set `intentId` = ?, `email` = ?, `state` = ?, `expiresAt` = ?, `updatedAt` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
  // Scheduled retention (sweepNativeSignupIntents): candidates read without
  // locks, then locked by primary key and written with every condition re-checked.
  "delete from `egghead_NativeSignupIntent` where (`egghead_NativeSignupIntent`.`identityHmac` in (?) and `egghead_NativeSignupIntent`.`identityHmac` in (select `hmac` from `egghead_ErasureSuppression` where (`egghead_ErasureSuppression`.`hmac` in (?) and `egghead_ErasureSuppression`.`liftedAt` is null)))",
  "delete from `egghead_NativeSignupIntent` where (`egghead_NativeSignupIntent`.`identityHmac` in (?) and (`egghead_NativeSignupIntent`.`state` in (?) and `egghead_NativeSignupIntent`.`expiresAt` < ?))",
  "select `identityHmac` from `egghead_NativeSignupIntent` where (`egghead_NativeSignupIntent`.`identityHmac` in (?) and `egghead_NativeSignupIntent`.`identityHmac` in (select `hmac` from `egghead_ErasureSuppression` where (`egghead_ErasureSuppression`.`hmac` in (?) and `egghead_ErasureSuppression`.`liftedAt` is null))) for update",
  "select `identityHmac` from `egghead_NativeSignupIntent` where (`egghead_NativeSignupIntent`.`identityHmac` in (?) and (`egghead_NativeSignupIntent`.`state` in (?) and `egghead_NativeSignupIntent`.`expiresAt` < ?) and `egghead_NativeSignupIntent`.`email` is not null) for update",
  "select `identityHmac` from `egghead_NativeSignupIntent` where (`egghead_NativeSignupIntent`.`identityHmac` in (?) and (`egghead_NativeSignupIntent`.`state` in (?) and `egghead_NativeSignupIntent`.`expiresAt` < ?)) for update",
  "select `identityHmac` from `egghead_NativeSignupIntent` where ((`egghead_NativeSignupIntent`.`state` in (?) and `egghead_NativeSignupIntent`.`expiresAt` < ?) and `egghead_NativeSignupIntent`.`email` is not null) limit ?",
  "update `egghead_NativeSignupIntent` set `email` = ?, `updatedAt` = ? where (`egghead_NativeSignupIntent`.`identityHmac` in (?) and (`egghead_NativeSignupIntent`.`state` in (?) and `egghead_NativeSignupIntent`.`expiresAt` < ?) and `egghead_NativeSignupIntent`.`email` is not null) limit ?",
  // Abandoned checkouts (releaseExpiredSignupSessions): the candidates, and the
  // longer life of a paid one. The release itself reuses the click's intent
  // lock and its new-attempt update below (lockSignupLinkIntent,
  // beginSignupCheckoutAttempt).
  "update `egghead_NativeSignupIntent` set `expiresAt` = ?, `updatedAt` = ? where (`egghead_NativeSignupIntent`.`identityHmac` = ? and `egghead_NativeSignupIntent`.`intentId` = ? and `egghead_NativeSignupIntent`.`attempt` = ? and `egghead_NativeSignupIntent`.`state` = ? and `egghead_NativeSignupIntent`.`expiresAt` < ?)",
  "select `identityHmac`, `intentId`, `email`, `state`, `attempt`, `attemptOrder`, `sessionId`, `sessionExpiresAt`, `expiresAt` from `egghead_NativeSignupIntent` where (`egghead_NativeSignupIntent`.`state` in (?) and `egghead_NativeSignupIntent`.`sessionExpiresAt` < ? and (`egghead_NativeSignupIntent`.`expiresAt` > ? or (`egghead_NativeSignupIntent`.`expiresAt` = ? and `egghead_NativeSignupIntent`.`identityHmac` > ?))) order by `egghead_NativeSignupIntent`.`expiresAt` asc, `egghead_NativeSignupIntent`.`identityHmac` asc limit ?",
  // Native signup fulfilment: the intent lock, the buyer's user, the guest
  // customer row, the offer lookup, and the fulfilled or parked intent.
  "insert into `egghead_MerchantCustomer` (`id`, `organizationId`, `userId`, `merchantAccountId`, `identifier`, `createdAt`, `status`) values (?, default, ?, ?, ?, ?, ?)",
  "insert into `egghead_User` (`id`, `name`, `role`, `email`, `fields`, `emailVerified`, `image`, `createdAt`) values (?, default, default, ?, ?, default, default, ?)",
  "select `egghead_MerchantPrice`.`merchantAccountId` from `egghead_MerchantPrice` inner join `egghead_MerchantProduct` on `egghead_MerchantProduct`.`id` = `egghead_MerchantPrice`.`merchantProductId` where (`egghead_MerchantPrice`.`identifier` = ? and `egghead_MerchantPrice`.`priceId` = ? and `egghead_MerchantProduct`.`productId` = ? and `egghead_MerchantProduct`.`identifier` = ?) limit ?",
  "select `id`, `email` from `egghead_User` where `egghead_User`.`email` = ? limit ? for update",
  // Sol r4 pay p6: a duplicate delivery locks its own user by id.
  "select `id`, `email` from `egghead_User` where `egghead_User`.`id` = ? limit ? for update",
  "select `identityHmac`, `attemptOrder`, `state`, `userId`, `sessionId` from `egghead_NativeSignupIntent` where `egghead_NativeSignupIntent`.`intentId` = ? for update",
  "select `id`, `email` from `egghead_User` where `egghead_User`.`email` = ? limit ?",
  // Invitee seat claim: lock the invited address's account and read its ban marks.
  "select `id`, `email`, `role`, `fields` from `egghead_User` where `egghead_User`.`email` = ? limit ? for update",
  "select `userId` from `egghead_MerchantCustomer` where `egghead_MerchantCustomer`.`identifier` = ? for update",
  "update `egghead_NativeSignupIntent` set `email` = ?, `state` = ?, `sessionId` = ?, `userId` = ?, `updatedAt` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
  // Sol r2 pay p5: the intent's identity, read before any park, and the park
  // itself bound to that identity. Sol r3 pay p4: the same read names a
  // fulfilling session's replay. Sol r3 pay p7: a park never restarts a park.
  "select `identityHmac`, `state`, `sessionId`, `userId` from `egghead_NativeSignupIntent` where `egghead_NativeSignupIntent`.`intentId` = ? limit ?",
  // The checkout page's read for a discounted link that lost its offer
  // (quotedLinkLostOffer): no lock, no write.
  "select `identityHmac`, `state`, `userId`, `attemptOrder` from `egghead_NativeSignupIntent` where `egghead_NativeSignupIntent`.`intentId` = ? limit ?",
  // The same click sent again (repeatedSignupClick): no lock, no write.
  "select `identityHmac`, `email`, `state`, `sessionId` from `egghead_NativeSignupIntent` where `egghead_NativeSignupIntent`.`intentId` = ? limit ?",
  "update `egghead_NativeSignupIntent` set `state` = ?, `expiresAt` = ?, `updatedAt` = ? where (`egghead_NativeSignupIntent`.`intentId` = ? and `egghead_NativeSignupIntent`.`identityHmac` = ? and `egghead_NativeSignupIntent`.`state` not in (?))",
  // The continue-to-checkout click: burn the link once, then open or reuse a session.
  "delete from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` = ? and `egghead_VerificationToken`.`token` = ? and `egghead_VerificationToken`.`expires` > ?)",
  // Sol r2 pay: the attempt's pinned order (p2), the record by compare-and-set
  // on attempt and `opening` (p1), and the current-session read after a lost record.
  "insert into `egghead_NativeSignupIntent` (`identityHmac`, `intentId`, `email`, `state`, `attempt`, `attemptStartedAt`, `attemptOrder`, `sessionId`, `sessionExpiresAt`, `userId`, `expiresAt`, `createdAt`, `updatedAt`) values (?, ?, ?, ?, default, default, ?, default, default, default, ?, ?, ?)",
  "select `attempt`, `sessionId` from `egghead_NativeSignupIntent` where (`egghead_NativeSignupIntent`.`identityHmac` = ? and `egghead_NativeSignupIntent`.`intentId` = ? and `egghead_NativeSignupIntent`.`state` = ?)",
  "select `identityHmac`, `email`, `state`, `attempt`, `sessionId`, `sessionExpiresAt`, `expiresAt`, `attemptOrder`, `userId` from `egghead_NativeSignupIntent` where `egghead_NativeSignupIntent`.`intentId` = ? for update",
  // A guest's closed team attempt: the claim starts a fresh individual attempt
  // and clears the team session.
  "update `egghead_NativeSignupIntent` set `state` = ?, `attempt` = ?, `attemptStartedAt` = ?, `attemptOrder` = ?, `sessionId` = ?, `sessionExpiresAt` = ?, `updatedAt` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
  // The link holder's settled team close gives back the offer they hold
  // (reopenGuestOffer), under the intent lock, after the link and suppression reads.
  "update `egghead_NativeSignupIntent` set `email` = ?, `expiresAt` = ?, `updatedAt` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
  "select `hmac` from `egghead_ErasureSuppression` where (`egghead_ErasureSuppression`.`hmac` in (?) and `egghead_ErasureSuppression`.`liftedAt` is null) limit ?",
  // The link holder's team attempt (guestTeamAttemptForLink): the link is read, never spent.
  "select `token`, `expires` from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` = ? and `egghead_VerificationToken`.`token` = ? and `egghead_VerificationToken`.`expires` > ?) limit ?",
  "update `egghead_NativeSignupIntent` set `state` = ?, `attempt` = ?, `attemptStartedAt` = ?, `attemptOrder` = ?, `sessionId` = ?, `sessionExpiresAt` = ?, `updatedAt` = ? where (`egghead_NativeSignupIntent`.`identityHmac` = ? and `egghead_NativeSignupIntent`.`intentId` = ? and `egghead_NativeSignupIntent`.`attempt` = ? and `egghead_NativeSignupIntent`.`state` in (?))",
  // The daily count of team creates stuck past their replay window
  // (countStuckTeamCreates): counts only, no row leaves the query.
  "select COALESCE(SUM(`userId` IS NULL), 0), COALESCE(SUM(`userId` IS NOT NULL), 0) from `egghead_NativeSignupIntent` where (`egghead_NativeSignupIntent`.`state` = ? and (`egghead_NativeSignupIntent`.`attemptStartedAt` is null or `egghead_NativeSignupIntent`.`attemptStartedAt` <= ? or `egghead_NativeSignupIntent`.`sessionExpiresAt` <= ?))",
  // The daily read of team sessions still pay_open past expiry
  // (openTeamSessionsPastExpiry): session ids only, newest first, capped.
  "select `sessionId` from `egghead_NativeSignupIntent` where (`egghead_NativeSignupIntent`.`state` = ? and `egghead_NativeSignupIntent`.`sessionId` is not null and `egghead_NativeSignupIntent`.`sessionExpiresAt` <= ? and `egghead_NativeSignupIntent`.`sessionExpiresAt` > ?) order by `egghead_NativeSignupIntent`.`sessionExpiresAt` desc limit ?",
  // PR 172 H6: the recorded session never shortens the intent's expiry.
  "update `egghead_NativeSignupIntent` set `state` = ?, `sessionId` = ?, `sessionExpiresAt` = ?, `expiresAt` = GREATEST(`egghead_NativeSignupIntent`.`expiresAt`, ?), `updatedAt` = ? where (`egghead_NativeSignupIntent`.`identityHmac` = ? and `egghead_NativeSignupIntent`.`intentId` = ? and `egghead_NativeSignupIntent`.`attempt` = ? and `egghead_NativeSignupIntent`.`state` = ?)",
  "update `egghead_NativeSignupIntent` set `sessionExpiresAt` = ?, `updatedAt` = ? where (`egghead_NativeSignupIntent`.`identityHmac` = ? and `egghead_NativeSignupIntent`.`intentId` = ? and `egghead_NativeSignupIntent`.`attempt` = ? and `egghead_NativeSignupIntent`.`state` = ? and `egghead_NativeSignupIntent`.`sessionExpiresAt` is null)",
  // A restart after fulfilment is a new intent: it clears the old account,
  // attempt and session (Sol r3 data d2).
  "update `egghead_NativeSignupIntent` set `intentId` = ?, `email` = ?, `state` = ?, `attempt` = ?, `attemptStartedAt` = ?, `attemptOrder` = ?, `sessionId` = ?, `sessionExpiresAt` = ?, `userId` = ?, `expiresAt` = ?, `updatedAt` = ? where `egghead_NativeSignupIntent`.`identityHmac` = ?",
  // Slice 1's start-time route reads (signup-route.ts, legacy-identity-index.ts),
  // hand-written and read-only, sent on this primary pool by native signup.
  "SELECT 1 AS present FROM egghead_ErasureSuppression WHERE hmac = ? LIMIT 1",
  // The owner of a blocked address lifts the block with their emailed link
  // (signup/blocked-address.ts). The link's row is held until that commits.
  "select `source`, `createdAt`, `liftedAt`, `reErasedAt` from `egghead_ErasureSuppression` where `egghead_ErasureSuppression`.`hmac` = ? limit ?",
  "select `source`, `createdAt`, `liftedAt`, `reErasedAt` from `egghead_ErasureSuppression` where `egghead_ErasureSuppression`.`hmac` = ? limit ? for update",
  "update `egghead_ErasureSuppression` set `liftedAt` = ?, `liftedSource` = ?, `railsReturnedAt` = ?, `railsReturnedUserId` = ? where (`egghead_ErasureSuppression`.`hmac` = ? and `egghead_ErasureSuppression`.`liftedAt` is null)",
  OLD_ACCOUNT_LINK_HELD,
  "SELECT 1 AS present FROM egghead_ErasureSuppression WHERE hmac = ? AND source <> ? AND liftedAt IS NOT NULL AND (reErasedAt IS NULL OR reErasedAt < liftedAt) LIMIT 1",
  // PR 172 H3: the address comes back so the caller compares it exactly.
  "SELECT email FROM egghead_User WHERE email = ? LIMIT 1",
  "SELECT email FROM egghead_User WHERE legacyRailsUserId = ? LIMIT 1",
  "SELECT CAST(railsUserId AS CHAR) AS railsUserId, hasLiveRailsSubscription FROM egghead_LegacyIdentityIndex AS li WHERE li.emailHmac = ? AND li.sourceRunSeq >= ? ORDER BY li.railsUserId LIMIT 16",
  "SELECT CAST(seq AS CHAR) AS seq, CAST(completedAt AS CHAR) AS completedAt, keyFingerprint FROM egghead_LegacyIdentityIndexRun AS run WHERE run.completedAt IS NOT NULL ORDER BY run.seq DESC LIMIT 1",
  // When that load's export was taken: at a blocked address it must be after the block.
  "SELECT CAST(exportCapturedAt AS CHAR) AS exportCapturedAt FROM egghead_LegacyIdentityIndexRun WHERE seq = ? AND completedAt IS NOT NULL LIMIT 1",
  // An address an operator moved a member off never starts a second account.
  "SELECT 1 AS present FROM egghead_MemberEmailChange WHERE oldHmac = ? AND state IN ('stripe_pending', 'done') LIMIT 1",
  // With the index sealed: who left an address that was opened to somebody else since.
  "SELECT CAST(u.legacyRailsUserId AS CHAR) AS railsUserId, u.email AS email FROM egghead_MemberEmailChange AS c LEFT JOIN egghead_User AS u ON u.id = c.userId WHERE c.oldHmac = ? AND c.state = 'released'",
  // The daily sweep of expired email-limit markers (send-marker-sweep.ts).
  "select `identifier` from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` like ? and `egghead_VerificationToken`.`expires` < ?) limit ?",
  "delete from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` in (?) and `egghead_VerificationToken`.`expires` < ?)",
  // Native signup readiness: MySQL error 1146 means the intent table is not there yet.
  "SELECT 1 AS present FROM egghead_NativeSignupIntent LIMIT 1",
  // A buyer whose payment arrived is never sent to pay again. The session is
  // read too, so Stripe can say whether an open order was paid.
  "SELECT state, sessionId FROM egghead_NativeSignupIntent WHERE identityHmac = ? LIMIT 1",
  // The one load a sealed legacy index names (signup-route.ts). Read-only.
  "SELECT CAST(seq AS CHAR) AS seq, CAST(completedAt AS CHAR) AS completedAt, keyFingerprint FROM egghead_LegacyIdentityIndexRun WHERE runId = ? AND completedAt IS NOT NULL LIMIT 1",
]);

export function statementTemplate(sql: string) {
  return sql
    .replaceAll(/ in \(\?(?:, \?){1,99}\)/g, " in (?)")
    .replace(
      / values (\((?:\?|default)(?:, (?:\?|default))*\))(?:, \1){1,99}(?= on duplicate key update )/,
      " values $1",
    );
}

const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const copyMarketing = `INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,originalId)
      SELECT UUID(),a.eventKey,'user',?,a.source,a.refusedAt,a.id
      FROM egghead_MarketingOptOut a
      LEFT JOIN egghead_MarketingOptOut u ON u.eventKey=a.eventKey AND u.kind='user'
      LEFT JOIN (SELECT BINARY userId AS owner, MAX(createdAt) AS moved
        FROM egghead_MemberEmailChange WHERE oldHmac=? AND state='released' GROUP BY BINARY userId) c
        ON c.owner=BINARY u.identifier AND u.identifier<>? AND c.moved<=a.refusedAt
      WHERE a.kind='address' AND a.identifier=? AND a.endedAt IS NULL
      GROUP BY a.id,a.eventKey,a.source,a.refusedAt HAVING COUNT(u.id)=COUNT(c.owner)`;

export function allowedMembershipStatement(sql: string) {
  if (sql === copyMarketing || sql === markerSql)
    return process.env["EGGHEAD_MARKETING_OPT_OUT"] === "true";
  if (sql.length > 16_384) return false;
  if (
    sql.includes("`egghead_TeamSeatHistory`") &&
    teamGraceEnabled() &&
    (sql.replace(/(\(default, \?, \?, \?, \?, \?, \?\))(?:, \1){1,99}$/, "$1") ===
      "insert into `egghead_TeamSeatHistory` (`id`, `subscriptionId`, `userId`, `joinedAt`, `removedAt`, `removedBy`, `reason`) values (default, ?, ?, ?, ?, ?, ?)" ||
      sql ===
        "select `id` from `egghead_TeamSeatHistory` where (`egghead_TeamSeatHistory`.`subscriptionId` = ? and `egghead_TeamSeatHistory`.`userId` = ?) order by `egghead_TeamSeatHistory`.`id` desc limit ? for update")
  )
    return true;
  return membershipStatements.has(statementTemplate(sql));
}

// PR 172 L9: on this writer, egghead_VerificationToken holds native signup's
// checkout tokens, and the daily sweep deletes expired email-limit markers. Each
// statement names which binds are identifiers. Every one must be
// `signup-checkout:` plus 64 lowercase hex, exactly, and in the sweep's two
// statements a limit's own purpose: `<purpose>:%` to find them, `<purpose>:` plus
// 64 lowercase hex to delete them.
const SIGNUP_CHECKOUT_IDENTIFIER = new RegExp(`^${SIGNUP_CHECKOUT_TOKEN_NAMESPACE}[0-9a-f]{64}$`);
const MARKER_PATTERN = new RegExp(`^(?:${SEND_WINDOW_PURPOSES.join("|")}):%$`);
const markerIdentifierBinds = new Map<
  string,
  { readonly allows: (value: unknown) => boolean; readonly count: (binds: number) => number }
>([
  [
    "select `identifier` from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` like ? and `egghead_VerificationToken`.`expires` < ?) limit ?",
    {
      allows: (value) => typeof value === "string" && MARKER_PATTERN.test(value),
      count: () => 1,
    },
  ],
  [
    "delete from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` in (?) and `egghead_VerificationToken`.`expires` < ?)",
    { allows: isSendWindowIdentifier, count: (binds) => binds - 1 },
  ],
]);
const tokenIdentifierBinds = new Map<string, (count: number) => readonly number[]>([
  [
    "delete from `egghead_VerificationToken` where `egghead_VerificationToken`.`identifier` = ?",
    () => [0],
  ],
  [
    "delete from `egghead_VerificationToken` where `egghead_VerificationToken`.`identifier` in (?)",
    (count) => Array.from({ length: count }, (_, index) => index),
  ],
  [
    "insert into `egghead_VerificationToken` (`identifier`, `token`, `expires`, `createdAt`) values (?, ?, ?, ?)",
    () => [0],
  ],
  [
    "delete from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` = ? and `egghead_VerificationToken`.`token` = ? and `egghead_VerificationToken`.`expires` > ?)",
    () => [0],
  ],
  [
    "select `token`, `expires` from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` = ? and `egghead_VerificationToken`.`token` = ? and `egghead_VerificationToken`.`expires` > ?) limit ?",
    () => [0],
  ],
]);

/** The statement's binds, for an allowed statement. False when a token
 * statement names any identifier outside the checkout namespace, or a sweep one
 * anything but an email limit's marker.
 */
export function allowedMembershipBinds(sql: string, values: readonly unknown[]) {
  if (sql === markerSql) return values.length === 0;
  if (sql === copyMarketing) {
    const [id, former, sameId, address] = values;
    return (
      values.length === 4 &&
      typeof id === "string" &&
      /^[!-?A-~]{1,255}$/.test(id) &&
      id === sameId &&
      digest(former) &&
      digest(address)
    );
  }
  const template = statementTemplate(sql);
  if (template === OLD_ACCOUNT_LINK_HELD) return isOldAccountLinkIdentifier(values[0]);
  const marker = markerIdentifierBinds.get(template);
  if (marker) {
    const named = values.slice(0, marker.count(values.length));
    return named.length > 0 && named.every((value) => marker.allows(value));
  }
  const identifiers = tokenIdentifierBinds.get(template);
  if (!identifiers) return true;
  return identifiers(values.length).every((index) => {
    const value = values[index];
    return typeof value === "string" && SIGNUP_CHECKOUT_IDENTIFIER.test(value);
  });
}
