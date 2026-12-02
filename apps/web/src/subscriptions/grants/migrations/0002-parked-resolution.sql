-- Small transactional parking index. Health never scans receipt JSON.
CREATE TABLE IF NOT EXISTS GrantEventParked (
  stripeEventId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  parkedAt BIGINT UNSIGNED NOT NULL,
  reason VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL
) ENGINE=InnoDB;

-- Append-only operator/automatic configuration recovery resolution.
-- The original claim and parked receipt stay immutable.
-- Apply explicitly before enabling the writer's parked health/reconciliation surface.
CREATE TABLE IF NOT EXISTS GrantEventResolution (
  stripeEventId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  resolvedAt BIGINT UNSIGNED NOT NULL,
  operator VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  receipt JSON NOT NULL
) ENGINE=InnoDB;
