-- Run with the login of MARKETING_LIST_DATABASE_URL before a switch goes on.
-- It changes nothing: every condition matches no row, and it ends in a rollback.
-- The first SELECT must show one row, the marker. Any error means "not ready".
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN;
SELECT id FROM egghead_MarketingOptOut WHERE id = 'marketing-key-v1' FOR SHARE;
SELECT id FROM egghead_MarketingOptOut WHERE id = 'no such row' FOR UPDATE;
SELECT id FROM egghead_User WHERE id = 'no such member' FOR UPDATE;
SELECT hmac FROM egghead_ErasureSuppression WHERE hmac = 'no such address' FOR SHARE;
SELECT id FROM egghead_MemberEmailChange WHERE id = 'no such change' FOR UPDATE;
UPDATE egghead_MarketingOptOut SET endedAt = NULL WHERE id = 'no such row';
INSERT INTO egghead_MarketingOptOut (id, eventKey, kind, identifier, source, refusedAt)
  SELECT id, eventKey, kind, identifier, source, refusedAt
  FROM egghead_MarketingOptOut WHERE id = 'no such row';
INSERT INTO egghead_MarketingSavedChoice (cioId, choices, readAt, refusalId)
  SELECT cioId, choices, readAt, refusalId
  FROM egghead_MarketingSavedChoice WHERE cioId = 'no such profile';
ROLLBACK;
