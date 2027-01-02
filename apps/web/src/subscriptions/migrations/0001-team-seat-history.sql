CREATE TABLE IF NOT EXISTS egghead_TeamSeatHistory (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  subscriptionId VARCHAR(191) NOT NULL,
  userId VARCHAR(191) NOT NULL,
  joinedAt BIGINT NOT NULL,
  removedAt BIGINT NOT NULL,
  removedBy VARCHAR(191) NULL,
  reason ENUM('owner','reduction','expired') NOT NULL,
  INDEX team_member (subscriptionId,userId,id)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
