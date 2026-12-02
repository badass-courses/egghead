\t on
\pset pager off
BEGIN READ ONLY;
SET LOCAL statement_timeout = '45s';
WITH notice_days AS (
  SELECT day::date AS notice_day
  FROM generate_series(DATE '2026-11-02', DATE '2026-12-01', INTERVAL '1 day') AS day
)
SELECT json_build_object('noticeDay', d.notice_day::text, 'eligibleCount', (
  SELECT COUNT(*) FROM account_subscriptions s
  WHERE s.interval = 'year'
    AND s.status IN ('trialing','active','past_due')
    AND s.cancel_at_period_end = FALSE
    AND s.current_period_end BETWEEN
      EXTRACT(EPOCH FROM (d.notice_day + INTERVAL '15 days') AT TIME ZONE 'America/Chicago')
      AND EXTRACT(EPOCH FROM ((d.notice_day + INTERVAL '16 days') AT TIME ZONE 'America/Chicago')) - 1
))
FROM notice_days d ORDER BY d.notice_day;
COMMIT;
