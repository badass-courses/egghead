-- Draft only. Manual deployment after erasure support and separate approval.
-- UTC. All delivery shortcuts expire together on 2028-07-01.
CREATE TABLE egghead_MarketingDeliveryLink (
  deliveryHash CHAR(64) NOT NULL,
  blockHash CHAR(64) NOT NULL,
  addressHash CHAR(64) NOT NULL,
  contactHash CHAR(64) NULL,
  sealedContact VARCHAR(128) NULL,
  sameAddress TINYINT UNSIGNED NOT NULL,
  PRIMARY KEY (deliveryHash),
  KEY MarketingDeliveryLink_block (blockHash),
  KEY MarketingDeliveryLink_contact (contactHash)
) DEFAULT CHARACTER SET ascii COLLATE ascii_bin;
