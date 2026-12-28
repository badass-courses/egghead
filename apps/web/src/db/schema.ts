import { getCourseBuilderSchema } from "@coursebuilder/adapter-drizzle/mysql";

import { withLifecycleIndexes } from "./lifecycle-indexes";
import { mysqlTable } from "./mysql-table";
import { getEggheadUsersSchema } from "./users";

export const eggheadCourseBuilderSchema = getCourseBuilderSchema(withLifecycleIndexes(mysqlTable), {
  getUsersSchema: getEggheadUsersSchema,
});

export const {
  accounts,
  accountsRelations,
  profiles,
  profilesRelations,
  permissions,
  permissionsRelations,
  rolePermissions,
  rolePermissionsRelations,
  roles,
  rolesRelations,
  sessions,
  sessionsRelations,
  userPermissions,
  userPermissionsRelations,
  userRoles,
  userRolesRelations,
  verificationTokens,
  communicationChannel,
  communicationPreferenceTypes,
  communicationPreferences,
  communicationPreferencesRelations,
  contentContributions,
  contentContributionRelations,
  contentResource,
  contentResourceRelations,
  contentResourceVersion,
  contentResourceVersionRelations,
  contentResourceResource,
  contentResourceResourceRelations,
  contributionTypes,
  contributionTypesRelations,
  resourceProgress,
  contentResourceTag,
  contentResourceTagRelations,
  tag,
  tagRelations,
  tagTag,
  tagTagRelations,
  deviceVerifications,
  deviceVerificationRelations,
  deviceAccessToken,
  deviceAccessTokenRelations,
  organization,
  organizationRelations,
  organizationMemberships,
  organizationMembershipRelations,
  organizationMembershipRoles,
  organizationMembershipRolesRelations,
  coupon,
  couponRelations,
  merchantAccount,
  merchantCharge,
  merchantChargeRelations,
  merchantEvents,
  merchantEventsRelations,
  merchantCoupon,
  merchantCustomer,
  merchantPrice,
  merchantProduct,
  merchantSession,
  merchantSubscription,
  merchantSubscriptionRelations,
  prices,
  products,
  productRelations,
  purchases,
  purchaseRelations,
  purchaseUserTransfer,
  purchaseUserTransferRelations,
  contentResourceProduct,
  contentResourceProductRelations,
  entitlements,
  entitlementsRelations,
  entitlementTypes,
  subscription,
  subscriptionRelations,
} = eggheadCourseBuilderSchema;

export { legacyFeedTokens } from "./legacy-feed-tokens";
export { invites } from "./invites";
export { memberEmailChanges } from "./member-email-changes";
export { nativeSignupIntents, paymentResolutions } from "./native-signup-intents";

export const users = eggheadCourseBuilderSchema.users;
export const usersRelations = eggheadCourseBuilderSchema.usersRelations;
