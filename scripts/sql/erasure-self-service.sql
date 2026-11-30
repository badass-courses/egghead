-- Manual upgrade ONLY for a table created from the original PR 88 DDL.
-- If creating the table fresh, use erasure-suppression.sql instead, not both.
-- Apply only after inspecting columns on the approved target. No build/deploy DDL.
ALTER TABLE egghead_ErasureSuppression
  ADD COLUMN liftedAt timestamp(3) NULL,
  ADD COLUMN liftedSource varchar(64) NULL,
  ADD COLUMN selfSignInRequestedAt timestamp(3) NULL,
  ADD COLUMN selfSignInExpiresAt timestamp(3) NULL,
  ADD COLUMN selfSignInNonce varchar(64) NULL,
  ADD COLUMN selfSignInTokenHash varchar(255) NULL;
