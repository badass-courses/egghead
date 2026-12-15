-- OPERATOR APPLIED ONLY, after review, through a PlanetScale deploy request.
-- Never run at deploy or application startup. Additive; no other table changes.
-- Required before EGGHEAD_NATIVE_SIGNUP_ENABLED=1 takes new signups. With the
-- table absent, a signed-out start routes to Rails (fail closed); main is
-- otherwise unchanged. Once rows exist the obligations outlive the flag: keep
-- the table, and the native-signup-retention job, after the flag goes off, so
-- paid sessions still fulfil and every row still ages out and is erased.
-- One row per buyer identity: a guest who asked for an account at checkout.
-- identityHmac is HMAC-SHA256 of the normalised email under
-- EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY (the erasure key, never the legacy
-- index key), so this table cannot be joined to Rails identities. It is the
-- lock anchor: start, click and fulfilment take SELECT ... FOR UPDATE on it.
-- DATA MINIMISATION: email is held only while needed. It is nulled when the
-- intent is fulfilled and when an unfulfilled intent expires. Parking sets
-- expiresAt to 30 days after the park, so a parked intent's email goes then.
-- Fulfilment reads the email from Stripe.
-- RETENTION: the scheduled native-signup-retention function (daily, on
-- egghead-web) runs the reviewed statements in batches until done: rows lose
-- the email at expiresAt (fulfilled rows have none left) and every state
-- (started, opening, session_open, parked, fulfilled) is deleted 7 days
-- later; a row whose identity has an unlifted suppression
-- row is deleted at once. Never inside a buyer's start or fulfilment.
-- ERASURE: the CB erasure pass deletes a subject's rows by identityHmac (the
-- suppression HMAC it already holds) and by userId; an erased email found in
-- the email column is a mapped hit. Its tokens live in
-- egghead_VerificationToken: the checkout link under
-- signup-checkout:<identityHmac>, and the welcome sign-in link under
-- signup-link:<SHA-256 of the link secret>, found by its token (the user id).
-- Vitess-safe: explicit primary key, no foreign keys or triggers.
CREATE TABLE egghead_NativeSignupIntent (
  identityHmac CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  intentId CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  email VARCHAR(255) NULL,
  state VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt INT UNSIGNED NOT NULL DEFAULT 0,
  attemptStartedAt DATETIME(3) NULL,
  attemptOrder VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NULL,
  sessionId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  sessionExpiresAt DATETIME(3) NULL,
  userId VARCHAR(255) NULL,
  expiresAt DATETIME(3) NOT NULL,
  createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (identityHmac),
  UNIQUE KEY NativeSignupIntent_intentId_key (intentId),
  KEY NativeSignupIntent_sessionId_idx (sessionId),
  KEY NativeSignupIntent_userId_idx (userId),
  KEY NativeSignupIntent_state_expiresAt_idx (state, expiresAt)
);
