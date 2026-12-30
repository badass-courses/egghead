-- Manual DDL only. scripts/old-addresses.ts fills it. No personal data.
-- source: an address of the old site, /lessons/<name> or /s/<code>
-- target: the path on this site it leads to now
CREATE TABLE egghead_OldAddress (
  source VARCHAR(191) NOT NULL,
  target VARCHAR(191) NOT NULL,
  PRIMARY KEY (source)
) DEFAULT CHARACTER SET ascii COLLATE ascii_bin;
