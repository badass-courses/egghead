-- Operator applied only before enabling manual resolution. Insert-only audit.
-- Use opaque staff and reason codes. No email, identity hash or Stripe payload.
CREATE TABLE egghead_PaymentResolution (
  id CHAR(36) NOT NULL PRIMARY KEY,
  attemptId CHAR(36) NOT NULL,
  outcome VARCHAR(32) NOT NULL,
  reviewer VARCHAR(80) NOT NULL,
  reason VARCHAR(120) NOT NULL,
  resolvedAt DATETIME(3) NOT NULL,
  KEY PaymentResolution_attemptId_idx (attemptId)
);
