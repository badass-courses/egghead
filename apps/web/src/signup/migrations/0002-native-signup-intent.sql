-- OPERATOR APPLIED ONLY, after review, through a PlanetScale deploy request.
-- Never run at deploy or application startup. Additive; no other table changes.
-- Required only while EGGHEAD_NATIVE_SIGNUP_ENABLED=1. With the table absent,
-- a signed-out start routes to Rails (fail closed); main is otherwise unchanged.
-- One row per buyer identity: a guest who asked for an account at checkout.
-- identityHmac is HMAC-SHA256 of the normalised email under
-- EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY (the erasure key, never the legacy
-- index key), so this table cannot be joined to Rails identities. It is the
-- lock anchor: start, click and fulfilment take SELECT ... FOR UPDATE on it.
-- DATA MINIMISATION: email is held only while needed. It is nulled when the
-- intent is fulfilled, when a parked intent is resolved, and when an
-- unfulfilled intent expires. Fulfilment reads the email from Stripe.
-- RETENTION: started/session_open rows whose expiresAt is more than 7 days
-- past are deleted by the reviewed signup statement at the next start or
-- fulfilment. No cron.
-- ERASURE: the CB erasure pass deletes a subject's rows by identityHmac (the
-- suppression HMAC it already holds) and by userId; an erased email found in
-- the email column is a mapped hit. Its sign-in tokens live in
-- egghead_VerificationToken under identifiers signup-checkout:<identityHmac>
-- and signup-link:<identityHmac>, read by primary-key prefix.
-- Vitess-safe: explicit primary key, no foreign keys or triggers.
CREATE TABLE egghead_NativeSignupIntent (
  identityHmac CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  intentId CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  email VARCHAR(255) NULL,
  state VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt INT UNSIGNED NOT NULL DEFAULT 0,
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
