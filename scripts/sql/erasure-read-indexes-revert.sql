-- Separate reviewed index-only reversal; never auto-applied.
ALTER TABLE egghead_Entitlement
  DROP INDEX erasure_membership_idx;

ALTER TABLE egghead_OrganizationMembership
  DROP INDEX erasure_user_idx,
  DROP INDEX erasure_inviter_idx;

ALTER TABLE egghead_ContentResourceVersion
  DROP INDEX erasure_creator_idx;

ALTER TABLE egghead_DeviceAccessToken
  DROP INDEX erasure_membership_idx;

ALTER TABLE egghead_DeviceVerification
  DROP INDEX erasure_verifier_idx;

ALTER TABLE egghead_Invite
  DROP INDEX erasure_user_idx,
  DROP INDEX erasure_inviter_idx;

ALTER TABLE egghead_MerchantCharge
  DROP INDEX erasure_user_idx,
  DROP INDEX erasure_customer_idx;

ALTER TABLE egghead_PurchaseUserTransfer
  DROP INDEX erasure_purchase_idx,
  DROP INDEX erasure_source_user_idx,
  DROP INDEX erasure_target_user_idx;
