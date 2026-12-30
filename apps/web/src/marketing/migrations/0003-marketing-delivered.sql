-- Manual DDL only. Keep delivery off and pause erasure plans.
-- Apply before approving the new schema for fresh erasure dry runs.
ALTER TABLE egghead_MarketingOptOut
  ADD COLUMN deliveredAt DATETIME(3) NULL;

-- Verify the nullable UTC timestamp and a zero count before first use.
-- SHOW CREATE TABLE egghead_MarketingOptOut;
-- SELECT COUNT(deliveredAt) AS delivered FROM egghead_MarketingOptOut;
--
-- Roll back only before use, with delivery and erasure stopped.
-- If any timestamp has been recorded, keep the column.
-- Rollback SQL
-- ALTER TABLE egghead_MarketingOptOut DROP COLUMN deliveredAt;
