-- OPERATOR APPLIED ONLY, after review, through a PlanetScale deploy request.
-- Never run at deploy or application startup. Additive; no other table changes.
-- No email, name or other PII column: emailHmac is HMAC-SHA256 of the
-- normalised email under EGGHEAD_LEGACY_IDENTITY_HMAC_KEY, a key family
-- separate from erasure suppression. Never use this table for erasure checks,
-- and never use egghead_ErasureSuppression for linking.
-- One email HMAC may map to several Rails users. The key is composite so an
-- ambiguous HMAC is kept, not collapsed; start-time routing sends it to Rails.
-- Runtime needs SELECT only. The loader upserts; it never deletes. It also
-- reads egghead_ErasureSuppression (SELECT ... FOR SHARE) to withhold erased
-- addresses; only the CB erasure pass deletes index rows.
-- ELIGIBILITY: ordering comes from the database, never a loader clock. Each
-- run gets seq (AUTO_INCREMENT) at start, and every row it writes stores that
-- run's seq in sourceRunSeq. A row counts for routing only if sourceRunSeq >=
-- seq of the newest completed run (newest by seq). Rows the last full run did
-- not touch (vanished Rails users, addresses a Rails user changed away from)
-- are kept but ineligible, so they route as no hit and can never link an old
-- address to its former Rails user. Rows re-stamped by a later unfinished run
-- stay eligible, so a partial refresh never hides a user. refreshedAt is the
-- writing run's startedAt, kept for information only; nothing orders by it.
-- Vitess-safe: explicit primary keys, no foreign keys or triggers. Lockjaw's
-- deploy request runs the Vitess schema check.
-- ERASURE: the CB erasure pass deletes an erased subject's rows by railsUserId
-- and by emailHmac under the index key (scripts/erasure-cb-legacy-index.ts).
-- Once these tables exist, every erasure pass needs
-- EGGHEAD_LEGACY_IDENTITY_HMAC_KEY (even with no rows: it writes markers) and
-- refuses without it.
CREATE TABLE egghead_LegacyIdentityIndex (
  emailHmac CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  railsUserId BIGINT UNSIGNED NOT NULL,
  hasLiveRailsSubscription TINYINT(1) NOT NULL,
  refreshedAt BIGINT UNSIGNED NOT NULL,
  sourceRunId VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sourceRunSeq BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (emailHmac, railsUserId),
  KEY legacy_identity_rails_user (railsUserId),
  KEY legacy_identity_source_run_seq (sourceRunSeq)
) ENGINE=InnoDB;

-- One row per loader run. completedAt is set only after the last batch and a
-- count readback. Routing trusts the index only while the newest completed run
-- (by seq) is recent: completedAt within 72h, and not over 5 minutes in the
-- future (skew). A started-but-incomplete run never makes the index look fresh.
-- MONOTONIC: a run completes only if no completed run has a higher seq, so the
-- eligibility floor never moves backwards. A batch refuses if its run is
-- abandoned or superseded, and an upsert never replaces a row written by a
-- higher seq. An operator marks a dead run with --abandon-run (abandonedAt);
-- an abandoned run can never write or complete again.
-- KEY FINGERPRINT: HMAC-SHA256 of the fixed label
-- "egghead-legacy-identity-index:v1" under the index key, hex. Not reversible
-- and not an email digest. A loader can only extend or complete a run started
-- under its own key, and routing treats a newest run loaded under another key
-- as no index, so a key mismatch never sends a live Rails subscriber to cb_new.
CREATE TABLE egghead_LegacyIdentityIndexRun (
  runId VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  inputSha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  rowCount INT UNSIGNED NOT NULL,
  startedAt BIGINT UNSIGNED NOT NULL,
  startedDbAt DATETIME(3) NOT NULL,
  completedAt BIGINT UNSIGNED NULL,
  abandonedAt BIGINT UNSIGNED NULL,
  keyFingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  -- Capture time of the run's export (ms, from its Lockjaw manifest). A run
  -- writes only while it is later than the last recorded erasure.
  exportCapturedAt BIGINT UNSIGNED NULL,
  seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  PRIMARY KEY (runId),
  UNIQUE KEY legacy_identity_run_seq (seq),
  KEY legacy_identity_run_completed_at (completedAt)
) ENGINE=InnoDB;

-- SINGLE WRITER: one row, id = 1. Starting, completing and abandoning a run,
-- and every upsert batch, each take SELECT ... FOR UPDATE on it first: a plain
-- row lock, correct at READ COMMITTED and REPEATABLE READ alike, with no
-- reliance on gap locks. Under it, a new run refuses while another run is open
-- (no completedAt, no abandonedAt) and started within the last 6 hours by the
-- database clock: startedDbAt is UTC_TIMESTAMP(3) at insert and is compared
-- with UTC_TIMESTAMP(3), never with a loader clock. No data, no identity.
-- suppressionKeyFingerprint: HMAC-SHA256 under the erasure SUPPRESSION key of
-- a fixed label (no data). NULL until the CB erasure pass, whose key is proven
-- by the Rails evidence it opens, records it under this lock; every loader
-- batch refuses unless its own suppression key has the same fingerprint, so a
-- wrong key can never silently miss the erasure tombstones. The erasure pass
-- records it in each apply transaction, or once, deleting nothing, with its
-- record-index-suppression-key command.
-- lastErasureAppliedAt (ms, database clock) and lastErasureRunSha256 (the
-- apply's pinned receipt SHA, or the Rails evidence SHA for the record
-- command): stamped by every erasure apply transaction and by the first key
-- record. A loader run refuses any export captured before it (plus the skew
-- bound), so a stale export can never restore an erased person, including
-- people erased before this DDL existed.
CREATE TABLE egghead_LegacyIdentityIndexLock (
  id TINYINT UNSIGNED NOT NULL,
  suppressionKeyFingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  lastErasureAppliedAt BIGINT UNSIGNED NULL,
  lastErasureRunSha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB;

INSERT INTO egghead_LegacyIdentityIndexLock (id) VALUES (1);

-- ERASED RAILS ID MARKERS: one row per Rails user id the CB erasure pass has
-- erased. railsIdHmac is HMAC-SHA256 under the INDEX key of the fixed label
-- "egghead-legacy-identity-erasure:rails-user-id:" plus the decimal id: never
-- the raw id, never an email digest. keyFingerprint names the key generation.
-- The erasure pass inserts markers in its apply transaction under the loader
-- lock; every loader batch, under the same lock, withholds rows whose Rails id
-- has a marker, and refuses if any marker is of another key generation.
-- Markers are retained (like egghead_ErasureSuppression), never deleted by
-- erasure. A key rotation re-digests every marker under the new key first
-- (loader --rotate-markers), proving each old marker was matched.
CREATE TABLE egghead_LegacyIdentityErasure (
  railsIdHmac CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  keyFingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (railsIdHmac),
  KEY legacy_identity_erasure_key (keyFingerprint)
) ENGINE=InnoDB;
