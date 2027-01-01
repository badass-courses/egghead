-- The stops that the hourly recovery no longer tries: still open, and older than
-- seven days. It only reads. Oldest first, as many as may be sent again in a day.
-- Use this instead of a search of your own. Imported refusals look open, too,
-- but there is nothing to send for them. Keep it in step with delivery-recovery.ts.
SELECT refusal.id, refusal.refusedAt
FROM egghead_MarketingOptOut AS refusal
WHERE refusal.refusedAt < UTC_TIMESTAMP(3) - INTERVAL 7 DAY
  -- Neither source below existed before. Without this limit the query reads every
  -- older import first, and can run into the time limit of the database.
  AND refusal.refusedAt >= '2026-12-01'
  -- To go on after the last row of a list, fill in both of its values:
  -- AND (refusal.refusedAt, refusal.id) > ('last refusedAt', 'last id')
  AND refusal.originalId IS NULL
  AND refusal.endedAt IS NULL
  AND refusal.deliveredAt IS NULL
  AND (
    (refusal.source = 'mail-page' AND refusal.kind IN ('user', 'contact'))
    OR (
      -- A report can have several rows. The first stands for all of them.
      refusal.source = 'customerio-webhook'
      AND NOT EXISTS (
        SELECT 1 FROM egghead_MarketingOptOut AS prior
        WHERE prior.eventKey = refusal.eventKey
          AND prior.source = refusal.source
          AND prior.originalId IS NULL
          AND prior.endedAt IS NULL
          AND prior.id < refusal.id
      )
      -- One with only an address cannot be sent again. The full comparison finds it.
      AND EXISTS (
        SELECT 1 FROM egghead_MarketingOptOut AS target
        WHERE target.eventKey = refusal.eventKey
          AND target.originalId IS NULL
          AND target.kind IN ('user', 'contact', 'cio')
      )
    )
  )
ORDER BY refusal.refusedAt, refusal.id
LIMIT 250;
