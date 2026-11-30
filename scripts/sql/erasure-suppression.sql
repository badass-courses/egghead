-- Manual DDL only. Do not apply during build or deploy.
CREATE TABLE egghead_ErasureSuppression (
  hmac varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source varchar(64) NOT NULL,
  createdAt timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (hmac)
);
