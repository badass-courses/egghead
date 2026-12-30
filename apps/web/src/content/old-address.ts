import type { RowDataPacket } from "mysql2";
import { cacheLife, cacheTag } from "next/cache";

// The same guarded connector content/public-resource.ts uses. "local" is only its old name.
import { createLocalMysqlConnection } from "../db/local-docker";
import { isOldAddress, isOldAddressTarget } from "../routing/old-address";

/**
 * Where an address of the old site leads now, or null when nobody noted it. The
 * caller has already found no page. So when the list can't be read, the answer is
 * the one it had without a list, never an error.
 */
export async function oldAddressTarget(address: string): Promise<string | null> {
  return isOldAddress(address) ? findOldAddress(address) : null;
}

async function findOldAddress(address: string) {
  "use cache";
  cacheTag("egghead-content");

  try {
    const target = await targetInList(address);
    if (target) {
      cacheLife("hours");
      return target;
    }
  } catch {
    // Never the error's text, which names the database's inside.
    console.warn("[egghead-content] warning=old-address-unread");
  }
  // No row, or no list: asked again after a minute, and gone after five.
  cacheLife({ stale: 60, revalidate: 60, expire: 300 });
  return null;
}

async function targetInList(address: string) {
  const connection = await createLocalMysqlConnection();
  try {
    const [rows] = await connection.execute<RowDataPacket[]>(
      "SELECT target FROM egghead_OldAddress WHERE source = ?",
      [address],
    );
    const target: unknown = rows[0]?.["target"];
    return isOldAddressTarget(target) ? target : null;
  } finally {
    // What was found is good, even when closing fails.
    await connection.end().catch(() => {});
  }
}
