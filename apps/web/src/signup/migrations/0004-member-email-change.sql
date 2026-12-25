-- OPERATOR APPLIED ONLY, after review, through a PlanetScale deploy request.
-- Never run at deploy or application startup. Additive; no other table changes.
-- One row per operator-made change of a member's email: which account the
-- former address belonged to, and how far the change (or its undo) has got.
-- DATA MINIMISATION: no address, name or provider id. Both hashes are the
-- HMAC-SHA256 of the normalised email under
-- EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY, as in egghead_ErasureSuppression.
-- STATES: stripe_pending (database changed, Stripe not yet confirmed), done,
-- undo_pending and undone (the same two steps in reverse).
-- TIME: createdAt is UTC. Writers must store UTC whatever their connection's
-- time zone, because the erasure pass compares it with the time of a request.
-- RETENTION: kept while the account exists.
-- ERASURE: the CB erasure pass deletes a member's rows by userId.
-- COLLATION: userId spells out egghead_User.id's character set and collation.
-- Tables here differ in their defaults, and a plain = across two collations is
-- an error.
-- UNDO: DROP TABLE egghead_MemberEmailChange, while it is empty.
-- Vitess-safe: explicit primary key, no foreign keys or triggers.
CREATE TABLE egghead_MemberEmailChange (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  userId VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL,
  oldHmac CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  newHmac CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  state VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY MemberEmailChange_oldHmac_idx (oldHmac),
  KEY MemberEmailChange_userId_idx (userId)
);
