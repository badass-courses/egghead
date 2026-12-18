-- OPERATOR APPLIED ONLY. Additive; never run at deploy or application startup.
-- Runtime: SELECT/INSERT/UPDATE on this table through the renewal job's database user
-- (RENEWAL_DATABASE_URL); no DELETE or TTL.
--   GRANT SELECT, INSERT, UPDATE ON SubscriptionReceiptClaim TO <renewal user>;
-- No recipient email, customer row, amount or raw provider error text is persisted.
-- One row per Stripe invoice. Only 'released' (the provider refused the request outright:
-- 401, 403 or 429) is claimed again; any other row means this invoice is never mailed again.
CREATE TABLE IF NOT EXISTS SubscriptionReceiptClaim (
  invoiceId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  state ENUM('claimed','released','sent','erased','disabled','rejected','ambiguous') NOT NULL,
  createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (invoiceId),
  KEY subscription_receipt_state (state)
) ENGINE=InnoDB;
