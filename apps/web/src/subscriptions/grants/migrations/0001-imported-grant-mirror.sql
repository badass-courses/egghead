-- OPERATOR APPLIED ONLY, after review. Never execute at runtime or on deploy.
-- CB main: separate stream from stripe-shadow. No Entitlement DDL or data change.
-- Runtime needs no UPDATE/DELETE on these three tables. Claim + receipt + date
-- updates commit in one transaction; an incomplete claim is never committed.
CREATE TABLE GrantEventClaim (
  stripeEventId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  createdAt DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (stripeEventId)
) ENGINE=InnoDB;

CREATE TABLE GrantEventReceipt (
  stripeEventId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  observedAt BIGINT UNSIGNED NOT NULL,
  receipt JSON NOT NULL,
  PRIMARY KEY (stripeEventId),
  KEY grant_receipt_observed_at (observedAt)
) ENGINE=InnoDB;

-- Filled separately after Rails checkout closes and the cutover access top-up.
-- The runtime writer has SELECT only. Map identity is exact, not accent-folded.
CREATE TABLE GrantSubscriptionMap (
  stripeSubscriptionId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sourceId VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (stripeSubscriptionId),
  UNIQUE KEY grant_map_source_id (sourceId)
) ENGINE=InnoDB;
