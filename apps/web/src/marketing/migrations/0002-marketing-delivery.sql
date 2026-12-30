-- Manual DDL only. Submit both statements in one reviewed schema change.
-- Pause erasure plans until the new schema is verified and the erasure
-- tool covers it. Keep delivery and confirmation off. All times are UTC.
-- Store only the profile's explicit topic and channel settings in choices.
-- refusalId points to the opt-out row. Erasure looks up choices by that id.
CREATE TABLE egghead_MarketingSavedChoice (
  cioId VARCHAR(255) NOT NULL,
  choices JSON NOT NULL,
  readAt DATETIME(3) NOT NULL,
  refusalId CHAR(36) NOT NULL,
  PRIMARY KEY (cioId),
  KEY MarketingSavedChoice_refusal (refusalId)
) DEFAULT CHARACTER SET ascii COLLATE ascii_bin;

ALTER TABLE egghead_MarketingOptOut
  ADD COLUMN endConfirmedAt DATETIME(3) NULL,
  ADD INDEX MarketingOptOut_refused (refusedAt, id),
  ADD INDEX MarketingOptOut_ended (endedAt, id);

-- Check both definitions against the statements above, including column
-- order in each index. The new table and confirmation count start empty.
-- SHOW CREATE TABLE egghead_MarketingSavedChoice;
-- SHOW CREATE TABLE egghead_MarketingOptOut;
-- SELECT COUNT(*) AS saved FROM egghead_MarketingSavedChoice;
-- SELECT COUNT(endConfirmedAt) AS confirmed FROM egghead_MarketingOptOut;
--
-- Roll back only before use. Stop writers and erasure first. Verify both
-- counts are still zero. If either has data, keep the schema and stop.
-- Rollback SQL
-- ALTER TABLE egghead_MarketingOptOut
--   DROP INDEX MarketingOptOut_ended,
--   DROP INDEX MarketingOptOut_refused,
--   DROP COLUMN endConfirmedAt;
-- DROP TABLE egghead_MarketingSavedChoice;
