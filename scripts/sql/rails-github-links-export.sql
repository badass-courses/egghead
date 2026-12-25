-- Rails (Postgres) → which Rails accounts have a GitHub account linked.
--
-- READ ONLY. Runs inside a READ ONLY transaction and writes nothing to Rails.
-- Steps and handling: docs/runbooks/github-links.md. The output is private.
--
--   psql -X "$RAILS_READONLY_DATABASE_URL" \
--     -f scripts/sql/rails-github-links-export.sql -o "$PRIVATE/rails.jsonl"
--
-- Output: JSONL, one line per Rails account with GitHub linked, then one last
-- line that counts them, so a file that was cut short is refused:
--
--   {"id":"1","github":"100","emailSha256":"…","pro":true,"recent":false,"banned":false}
--   {"rows":1,"takenAt":"…Z"}
--
--   emailSha256  the stored address, lower case, so the file holds no address;
--                null if Rails has none. Postgres has no \v escape: it reads
--                E'\v' as the letter v, so the vertical tab is \x0B.
--   recent       signed in to the existing site within the last year

\set QUIET on
\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\pset pager off

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

SELECT json_build_object(
  'id', u.id::text,
  'github', u.uid,
  'emailSha256', encode(sha256(convert_to(lower(btrim(u.email, E' \t\n\x0B\f\r')), 'UTF8')), 'hex'),
  'pro', EXISTS (
    SELECT 1
    FROM users_roles ur
    JOIN roles r ON r.id = ur.role_id
    WHERE ur.user_id = u.id AND r.name = 'pro'
  ),
  'recent', COALESCE(
    GREATEST(u.current_sign_in_at, u.last_sign_in_at)
      > (now() AT TIME ZONE 'UTC') - interval '1 year',
    false
  ),
  'banned', COALESCE(u.is_banned, false)
)::text
FROM users u
WHERE u.provider = 'github' AND u.uid <> ''
ORDER BY u.id;

SELECT json_build_object(
  'rows', count(*),
  'takenAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text
FROM users u
WHERE u.provider = 'github' AND u.uid <> '';

ROLLBACK;
