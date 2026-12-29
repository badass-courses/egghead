-- Rails (Postgres) → what a deletion still has to know once Rails is off.
--
-- READ ONLY. Runs inside a READ ONLY transaction and writes nothing to Rails.
-- Steps and handling: docs/runbooks/erasure-kept-file.md. The output has every old
-- member's address: private, and destroyed once the kept file is made from it.
--
--   psql -X "$RAILS_READONLY_DATABASE_URL" \
--     -f scripts/sql/rails-kept-file.sql -o "$PRIVATE/rails-kept.jsonl"
--
-- Output: JSONL in UTF-8. One line that says when, one line per Rails account that has
-- an address, one with only the id of each that Rails deleted, then one last line of
-- counts, so a file that was cut short is refused:
--
--   {"kind":"meta","format":"egghead-rails-kept-export/v1","takenAt":"…Z"}
--   {"kind":"person","id":"1","email":"…","contacts":["…"],"createdAt":"…Z",
--    "lastSignInAt":"…Z","customerIds":["cus_…"],"plans":[…],"purchases":[…]}
--   {"kind":"deleted","id":"2"}
--   {"kind":"counts","people":1,"scrambled":1,"withoutAddress":0,"users":2,"plans":0,"purchases":0}
--
--   plans      createdAt, the Stripe subscription if it has one, whether Rails calls
--              it running, and until when it is paid. A date means the end of that day.
--   purchases  a claimed gift counts as bought by somebody else, as Rails doesn't say
--              who paid. Only the member's own purchases have a charge.
--
-- The same facts as scripts/rails-erasure-cb-evidence.rb reads for one address. Three
-- things differ: a plan says until when it is paid, an old plan that only copies an
-- account's plan at Stripe doesn't run, and an old opt-out doesn't make an address
-- somebody's. Whoever Rails deleted has only a scrambled address left, and
-- that is never written.

\set QUIET on
\set ON_ERROR_STOP on
\encoding UTF8
\pset format unaligned
\pset tuples_only on
\pset pager off

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- A copy can lag behind the primary, and nothing in it says so.
DO $$
BEGIN
  IF pg_is_in_recovery() THEN
    RAISE EXCEPTION 'This is a copy of the database. Run the export on the primary.';
  END IF;
END
$$;

SELECT json_build_object(
  'kind', 'meta',
  'format', 'egghead-rails-kept-export/v1',
  'takenAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text;

WITH owned AS (
  -- A role on every account of the kind has no resource_id.
  SELECT DISTINCT ur.user_id, a.id AS account_id, a.stripe_customer_id
  FROM users_roles ur
  JOIN roles r ON r.id = ur.role_id
  JOIN accounts a ON r.resource_id IS NULL OR r.resource_id = a.id
  WHERE r.name = 'account_owner' AND r.resource_type = 'Account'
),
customers AS (
  SELECT c.user_id, json_agg(DISTINCT c.customer_id) AS list
  FROM (
    -- Some versions of the users table have the column, and some don't.
    SELECT u.id AS user_id, to_jsonb(u) ->> 'stripe_customer_id' AS customer_id FROM users u
    UNION ALL
    SELECT s.user_id, s.stripe_id FROM subscriptions s
    UNION ALL
    SELECT o.user_id, o.stripe_customer_id FROM owned o
  ) c
  WHERE c.customer_id ~ '^cus_[A-Za-z0-9]+$'
  GROUP BY c.user_id
),
-- Until which days their accounts' plans at Stripe are paid.
at_stripe AS (
  SELECT DISTINCT o.user_id,
    (to_timestamp(p.current_period_end) AT TIME ZONE 'UTC')::date AS paid_until
  FROM owned o
  JOIN account_subscriptions p ON p.account_id = o.account_id
  WHERE p.stripe_subscription_id ~ '^sub_[A-Za-z0-9]+$'
),
plan_rows AS (
  SELECT s.user_id, 0 AS kind, s.id::bigint AS id, s.created_at,
    s.stripe_subscription_id AS stripe_id,
    s.cancelled_on IS NULL AND COALESCE(s.state, '') <> 'canceled'
      -- Without a subscription of its own it only copies the other: Stripe answers for
      -- both, and the copy holds nobody once that one ends.
      AND (a.user_id IS NULL OR COALESCE(s.stripe_subscription_id, '') ~ '^sub_[A-Za-z0-9]+$')
      AS running,
    -- GREATEST leaves out what is null.
    GREATEST(s."currentPeriodEnd"::timestamp + interval '1 day', s.expires_on) AS paid_until
  FROM subscriptions s
  LEFT JOIN at_stripe a ON a.user_id = s.user_id
    AND a.paid_until = GREATEST(s."currentPeriodEnd", s.expires_on::date)
  UNION ALL
  SELECT o.user_id, 1, p.id, p.created_at, p.stripe_subscription_id,
    COALESCE(p.status, '') NOT IN ('canceled', 'cancelled', 'incomplete_expired'),
    to_timestamp(p.current_period_end) AT TIME ZONE 'UTC'
  FROM owned o
  JOIN account_subscriptions p ON p.account_id = o.account_id
),
plans AS (
  SELECT user_id, json_agg(json_build_object(
    'createdAt', to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'stripeId', CASE WHEN stripe_id ~ '^sub_[A-Za-z0-9]+$' THEN stripe_id END,
    'running', running,
    'paidUntil', to_char(paid_until, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  ) ORDER BY kind, id) AS list
  FROM plan_rows
  GROUP BY user_id
),
purchase_rows AS (
  SELECT p.user_id, 0 AS kind, p.id, p.created_at,
    p.purchase_state IS DISTINCT FROM 'refunded' AS unrefunded, true AS own, p.stripe_id
  FROM sellable_purchases p
  UNION ALL
  SELECT g.user_id, 1, g.id, g.created_at, true, false, NULL
  FROM gifts g
),
purchases AS (
  SELECT user_id, json_agg(json_build_object(
    'createdAt', to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'unrefunded', unrefunded,
    'own', own,
    'chargeId', CASE WHEN stripe_id ~ '^(ch|py)_[A-Za-z0-9]+$' THEN stripe_id END
  ) ORDER BY kind, id) AS list
  FROM purchase_rows
  GROUP BY user_id
),
contact_emails AS (
  SELECT user_id, json_agg(DISTINCT email) AS list
  FROM contacts
  WHERE email ~ '@'
  GROUP BY user_id
)
SELECT json_build_object(
  'kind', 'person',
  'id', u.id::text,
  'email', u.email,
  'contacts', COALESCE(ce.list, '[]'),
  'createdAt', to_char(u.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'lastSignInAt', to_char(
    GREATEST(u.current_sign_in_at, u.last_sign_in_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  ),
  'customerIds', COALESCE(cu.list, '[]'),
  'plans', COALESCE(pl.list, '[]'),
  'purchases', COALESCE(pu.list, '[]')
)::text
FROM users u
LEFT JOIN contact_emails ce ON ce.user_id = u.id
LEFT JOIN customers cu ON cu.user_id = u.id
LEFT JOIN plans pl ON pl.user_id = u.id
LEFT JOIN purchases pu ON pu.user_id = u.id
WHERE u.email ~ '@' AND u.email !~ '^user_[0-9]+_[0-9a-f]{8}@example\.com$'
ORDER BY u.id;

SELECT json_build_object('kind', 'deleted', 'id', u.id::text)::text
FROM users u
WHERE u.email ~ '^user_[0-9]+_[0-9a-f]{8}@example\.com$'
ORDER BY u.id;

WITH people AS (
  SELECT id FROM users
  WHERE email ~ '@' AND email !~ '^user_[0-9]+_[0-9a-f]{8}@example\.com$'
),
owned AS (
  SELECT DISTINCT ur.user_id, a.id AS account_id
  FROM users_roles ur
  JOIN roles r ON r.id = ur.role_id
  JOIN accounts a ON r.resource_id IS NULL OR r.resource_id = a.id
  WHERE r.name = 'account_owner' AND r.resource_type = 'Account'
)
SELECT json_build_object(
  'kind', 'counts',
  'people', (SELECT count(*) FROM people),
  'scrambled', (
    SELECT count(*) FROM users WHERE email ~ '^user_[0-9]+_[0-9a-f]{8}@example\.com$'
  ),
  'withoutAddress', (SELECT count(*) FROM users WHERE email IS NULL OR email !~ '@'),
  'users', (SELECT count(*) FROM users),
  'plans', (
    SELECT count(*) FROM subscriptions s JOIN people p ON p.id = s.user_id
  ) + (
    SELECT count(*) FROM owned o
    JOIN people p ON p.id = o.user_id
    JOIN account_subscriptions a ON a.account_id = o.account_id
  ),
  'purchases', (
    SELECT count(*) FROM sellable_purchases s JOIN people p ON p.id = s.user_id
  ) + (SELECT count(*) FROM gifts g JOIN people p ON p.id = g.user_id)
)::text;

ROLLBACK;
