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
-- Fail loudly after IF NOT EXISTS rather than accepting an older table shape.
-- The invalid JSON branch is evaluated only on mismatch. No procedure or write
-- is used for verification. Read back this assertion on the deployed target.
SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ CASE WHEN COUNT(*) = 7 AND SUM(
    (BINARY TABLE_NAME = 'GrantEventParked' AND BINARY COLUMN_NAME = 'stripeEventId' AND BINARY COLUMN_TYPE = 'varchar(255)' AND IS_NULLABLE = 'NO' AND CHARACTER_SET_NAME = 'ascii' AND COLLATION_NAME = 'ascii_bin' AND COLUMN_KEY = 'PRI' AND COLUMN_DEFAULT IS NULL AND EXTRA = '')
    OR (BINARY TABLE_NAME = 'GrantEventParked' AND BINARY COLUMN_NAME = 'parkedAt' AND BINARY COLUMN_TYPE = 'bigint unsigned' AND IS_NULLABLE = 'NO' AND CHARACTER_SET_NAME IS NULL AND COLLATION_NAME IS NULL AND COLUMN_KEY = '' AND COLUMN_DEFAULT IS NULL AND EXTRA = '')
    OR (BINARY TABLE_NAME = 'GrantEventParked' AND BINARY COLUMN_NAME = 'reason' AND BINARY COLUMN_TYPE = 'varchar(64)' AND IS_NULLABLE = 'NO' AND CHARACTER_SET_NAME = 'ascii' AND COLLATION_NAME = 'ascii_bin' AND COLUMN_KEY = '' AND COLUMN_DEFAULT IS NULL AND EXTRA = '')
    OR (BINARY TABLE_NAME = 'GrantEventResolution' AND BINARY COLUMN_NAME = 'stripeEventId' AND BINARY COLUMN_TYPE = 'varchar(255)' AND IS_NULLABLE = 'NO' AND CHARACTER_SET_NAME = 'ascii' AND COLLATION_NAME = 'ascii_bin' AND COLUMN_KEY = 'PRI' AND COLUMN_DEFAULT IS NULL AND EXTRA = '')
    OR (BINARY TABLE_NAME = 'GrantEventResolution' AND BINARY COLUMN_NAME = 'resolvedAt' AND BINARY COLUMN_TYPE = 'bigint unsigned' AND IS_NULLABLE = 'NO' AND CHARACTER_SET_NAME IS NULL AND COLLATION_NAME IS NULL AND COLUMN_KEY = '' AND COLUMN_DEFAULT IS NULL AND EXTRA = '')
    OR (BINARY TABLE_NAME = 'GrantEventResolution' AND BINARY COLUMN_NAME = 'operator' AND BINARY COLUMN_TYPE = 'varchar(64)' AND IS_NULLABLE = 'NO' AND CHARACTER_SET_NAME = 'ascii' AND COLLATION_NAME = 'ascii_bin' AND COLUMN_KEY = '' AND COLUMN_DEFAULT IS NULL AND EXTRA = '')
    OR (BINARY TABLE_NAME = 'GrantEventResolution' AND BINARY COLUMN_NAME = 'receipt' AND BINARY COLUMN_TYPE = 'json' AND IS_NULLABLE = 'NO' AND CHARACTER_SET_NAME IS NULL AND COLLATION_NAME IS NULL AND COLUMN_KEY = '' AND COLUMN_DEFAULT IS NULL AND EXTRA = '')
) = 7 THEN 1 ELSE JSON_EXTRACT(CONCAT('grant_schema_missing:', DATABASE()), '$') END AS grant_schema_verified
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND BINARY TABLE_NAME IN ('GrantEventParked', 'GrantEventResolution');
-- Check engines separately: Vitess cannot plan correlated metadata subqueries.
SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ CASE WHEN COUNT(*) = 2 AND SUM(
    (BINARY TABLE_NAME = 'GrantEventParked' AND BINARY ENGINE = 'InnoDB')
    OR (BINARY TABLE_NAME = 'GrantEventResolution' AND BINARY ENGINE = 'InnoDB')
) = 2 THEN 1 ELSE JSON_EXTRACT(CONCAT('grant_schema_missing:', DATABASE()), '$') END AS grant_schema_engines_verified
FROM information_schema.TABLES
WHERE TABLE_SCHEMA = DATABASE() AND BINARY TABLE_NAME IN ('GrantEventParked', 'GrantEventResolution');
