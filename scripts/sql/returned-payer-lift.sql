-- Custody-reviewed DDL only; never executed by the app or lift CLI.
-- Deploy columns/audit before running returned:lift or confirmed erasure loaders.
ALTER TABLE egghead_ErasureSuppression
  ADD COLUMN railsReturnedAt timestamp(3) NULL,
  ADD COLUMN railsReturnedUserId varchar(191) NULL,
  ADD COLUMN reErasedAt timestamp(3) NULL;

CREATE TABLE egghead_ErasureSuppressionAudit (
  id varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  hmac varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  action varchar(32) NOT NULL,
  authorityKind varchar(32) NOT NULL,
  at timestamp(3) NOT NULL,
  planSha256 varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  proofSha256 varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  beforeState json NOT NULL,
  afterState json NOT NULL,
  INDEX erasure_audit_subject (hmac, at)
) ENGINE=InnoDB;
