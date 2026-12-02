-- OPERATOR APPLIED ONLY. Additive; never run at deploy or application startup.
-- Runtime: SELECT/INSERT/UPDATE on both tables; no DELETE, reclaim or TTL.
-- No recipient email, customer row or raw provider error text is persisted.
-- Persistent per-subscription mutex row: transaction lock prevents shifted-period
-- races. It is not a lease, and is never deleted or reclaimed.
CREATE TABLE RenewalNoticeSubscription (
  subscriptionId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (subscriptionId)
) ENGINE=InnoDB;

-- Re-run this statement only after verifying the existing table matches this shape.
CREATE TABLE IF NOT EXISTS RenewalNoticeClaim (
  subscriptionId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  periodEnd BIGINT UNSIGNED NOT NULL,
  state ENUM('claimed','sent','erased','disabled','rejected','provider-error','ambiguous') NOT NULL,
  createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (subscriptionId, periodEnd),
  KEY renewal_notice_state (state)
) ENGINE=InnoDB;
