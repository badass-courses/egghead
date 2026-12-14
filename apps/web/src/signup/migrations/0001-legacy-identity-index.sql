-- OPERATOR APPLIED ONLY, after review, through a PlanetScale deploy request.
-- Never run at deploy or application startup. Additive; no other table changes.
-- No email, name or other PII column: emailHmac is HMAC-SHA256 of the
-- normalised email under EGGHEAD_LEGACY_IDENTITY_HMAC_KEY, a key family
-- separate from erasure suppression. Never use this table for erasure checks,
-- and never use egghead_ErasureSuppression for linking.
-- One email HMAC may map to several Rails users. The key is composite so an
-- ambiguous HMAC is kept, not collapsed; start-time routing sends it to Rails.
-- Runtime needs SELECT only. The loader upserts; it never deletes.
-- Vitess-safe: explicit primary key, no foreign keys or triggers.
-- PRECONDITION: do not apply before the CB erasure pass has a reviewed policy
-- for this table (delete an erased person's rows by railsUserId). Until then
-- emailHmac and railsUserId are unmapped identity columns and every erasure
-- pass stops with a blocker.
CREATE TABLE egghead_LegacyIdentityIndex (
  emailHmac CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  railsUserId BIGINT UNSIGNED NOT NULL,
  hasLiveRailsSubscription TINYINT(1) NOT NULL,
  refreshedAt BIGINT UNSIGNED NOT NULL,
  sourceRunId VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (emailHmac, railsUserId),
  KEY legacy_identity_rails_user (railsUserId),
  KEY legacy_identity_refreshed_at (refreshedAt)
) ENGINE=InnoDB;
