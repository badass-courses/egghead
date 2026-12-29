-- Manual DDL only. All times are UTC. Each event names one or more identifiers.
-- An address is a suppressionHmac under EGGHEAD_MARKETING_HMAC_KEY.
-- Copies share the event key and point to the original refusal.
CREATE TABLE egghead_MarketingOptOut (
  id CHAR(36) NOT NULL,
  eventKey CHAR(64) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  identifier VARCHAR(255) NOT NULL,
  source VARCHAR(64) NOT NULL,
  refusedAt DATETIME(3) NOT NULL,
  originalId CHAR(36) NULL,
  endedAt DATETIME(3) NULL,
  endReason VARCHAR(16) NULL,
  endingKey CHAR(64) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY MarketingOptOut_event (eventKey, kind, identifier),
  KEY MarketingOptOut_match (identifier, kind, endedAt),
  KEY MarketingOptOut_original (originalId)
) DEFAULT CHARACTER SET ascii COLLATE ascii_bin;
