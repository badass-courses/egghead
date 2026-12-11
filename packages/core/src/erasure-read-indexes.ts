// Approved fresh-erasure lookup predicates, keyed before the egghead_ prefix.
// Shared data only: no ORM dependency or runtime environment is imported here.
export const ERASURE_READ_INDEXES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  Entitlement: { erasure_membership_idx: "organizationMembershipId" },
  OrganizationMembership: { erasure_user_idx: "userId", erasure_inviter_idx: "invitedById" },
  ContentResourceVersion: { erasure_creator_idx: "createdById" },
  DeviceAccessToken: { erasure_membership_idx: "organizationMembershipId" },
  DeviceVerification: { erasure_verifier_idx: "verifiedByUserId" },
  Invite: { erasure_user_idx: "userId", erasure_inviter_idx: "invitedById" },
  MerchantCharge: { erasure_user_idx: "userId", erasure_customer_idx: "merchantCustomerId" },
  PurchaseUserTransfer: {
    erasure_purchase_idx: "purchaseId",
    erasure_source_user_idx: "sourceUserId",
    erasure_target_user_idx: "targetUserId",
  },
};
