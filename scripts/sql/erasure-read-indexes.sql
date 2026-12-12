-- Reviewed development-branch/deploy-request input only; never auto-applied.
-- These thirteen secondary indexes do not authorize an erasure or reuse old pins.
ALTER TABLE egghead_Entitlement
  ADD INDEX erasure_membership_idx (organizationMembershipId);

ALTER TABLE egghead_OrganizationMembership
  ADD INDEX erasure_user_idx (userId),
  ADD INDEX erasure_inviter_idx (invitedById);

ALTER TABLE egghead_ContentResourceVersion
  ADD INDEX erasure_creator_idx (createdById);

ALTER TABLE egghead_DeviceAccessToken
  ADD INDEX erasure_membership_idx (organizationMembershipId);

ALTER TABLE egghead_DeviceVerification
  ADD INDEX erasure_verifier_idx (verifiedByUserId);

ALTER TABLE egghead_Invite
  ADD INDEX erasure_user_idx (userId),
  ADD INDEX erasure_inviter_idx (invitedById);

ALTER TABLE egghead_MerchantCharge
  ADD INDEX erasure_user_idx (userId),
  ADD INDEX erasure_customer_idx (merchantCustomerId);

ALTER TABLE egghead_PurchaseUserTransfer
  ADD INDEX erasure_purchase_idx (purchaseId),
  ADD INDEX erasure_source_user_idx (sourceUserId),
  ADD INDEX erasure_target_user_idx (targetUserId);
