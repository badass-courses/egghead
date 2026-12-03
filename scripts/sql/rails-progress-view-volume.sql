-- READ ONLY sizing for the exact per-view lesson export, not logical completions.
-- psql -X "$RAILS_READONLY_DATABASE_URL" -v active_since='2024-11-18' -f scripts/sql/rails-progress-view-volume.sql
-- Use the SAME fixed active_since cutoff as the proposed export. Aggregate only;
-- emits no email, token, ids or customer rows. No export or import is performed.
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
WITH cutoff AS (SELECT :'active_since'::timestamp AS at),
recent_view_users AS (
  SELECT DISTINCT lv.user_id FROM lesson_views lv, cutoff
  WHERE lv.user_id IS NOT NULL AND COALESCE(lv.updated_at, lv.created_at) >= cutoff.at
),
recent_series_users AS (
  SELECT DISTINCT sp.user_id FROM series_progresses sp, cutoff
  WHERE sp.user_id IS NOT NULL AND GREATEST(sp.updated_at, sp.last_lesson_watched_at) >= cutoff.at
),
active_users AS (
  SELECT u.id FROM users u CROSS JOIN cutoff
  LEFT JOIN recent_view_users rv ON rv.user_id = u.id
  LEFT JOIN recent_series_users rs ON rs.user_id = u.id
  WHERE rv.user_id IS NOT NULL OR rs.user_id IS NOT NULL
    OR u.current_sign_in_at >= cutoff.at OR u.last_sign_in_at >= cutoff.at
),
views AS (
  SELECT lv.user_id, lv.lesson_id FROM lesson_views lv
  JOIN active_users au ON au.id = lv.user_id
  JOIN lessons l ON l.id = lv.lesson_id AND lv.lesson_version_id = l.current_lesson_version_id
  WHERE lv.did_complete
)
SELECT count(*) AS exported_completed_view_rows,
       count(DISTINCT (user_id, lesson_id)) AS logical_completed_lessons,
       count(DISTINCT user_id) AS users_with_completed_views
FROM views;
ROLLBACK;
