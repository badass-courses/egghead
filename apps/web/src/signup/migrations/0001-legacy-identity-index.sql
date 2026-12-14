-- OPERATOR APPLIED ONLY, after review, through a PlanetScale deploy request.
-- Never run at deploy or application startup. Additive; no other table changes.
-- No email, name or other PII column: emailHmac is HMAC-SHA256 of the
-- normalised email under EGGHEAD_LEGACY_IDENTITY_HMAC_KEY, a key family
-- separate from erasure suppression. Never use this table for erasure checks,
-- and never use egghead_ErasureSuppression for linking.
-- One email HMAC may map to several Rails users. The key is composite so an
-- ambiguous HMAC is kept, not collapsed; start-time routing sends it to Rails.
-- Runtime needs SELECT only. The loader upserts; it never deletes.
-- ELIGIBILITY: a row counts for routing only if refreshedAt >= startedAt of the
-- newest completed run. Each run stamps refreshedAt with its own startedAt.
-- Rows the last full run did not touch (vanished Rails users, addresses a Rails
-- user changed away from) are kept but ineligible, so they route as no hit and
-- can never link an old address to its former Rails user. Rows re-stamped by a
-- later unfinished run stay eligible, so a partial refresh never hides a user.
-- Vitess-safe: explicit primary keys, no foreign keys or triggers. Lockjaw's
-- deploy request runs the Vitess schema check.
-- PRECONDITION: do not apply before the CB erasure pass has a reviewed policy
-- for egghead_LegacyIdentityIndex (delete an erased person's rows by
-- railsUserId). Until then emailHmac and railsUserId are unmapped identity
-- columns and every erasure pass refuses with a blocker.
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

-- One row per loader run. completedAt is set only after the last batch and a
-- count readback. Routing trusts the index only while the newest completed
-- run is recent (72h; a completedAt over 5 minutes in the future is refused as
-- skew), and takes the eligibility floor from that run's startedAt; a
-- started-but-incomplete run never makes the index look fresh.
-- SINGLE WRITER: a new run refuses to start while another run is open (no
-- completedAt, no abandonedAt) and started within the last 6 hours. An operator
-- marks a dead run with --abandon-run, which stamps abandonedAt; an abandoned
-- run can never complete. Rows themselves are monotonic: an upsert never
-- replaces a row stamped by a newer run, so a resumed older load cannot pull a
-- current row back below the eligibility floor.
CREATE TABLE egghead_LegacyIdentityIndexRun (
  runId VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  inputSha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  rowCount INT UNSIGNED NOT NULL,
  startedAt BIGINT UNSIGNED NOT NULL,
  completedAt BIGINT UNSIGNED NULL,
  abandonedAt BIGINT UNSIGNED NULL,
  PRIMARY KEY (runId),
  KEY legacy_identity_run_completed_at (completedAt)
) ENGINE=InnoDB;
