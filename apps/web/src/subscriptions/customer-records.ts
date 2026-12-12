import { eq } from "drizzle-orm";
import { getEggheadDatabase } from "../db/adapter";
import { merchantCustomer } from "../db/schema";

/** Workshop charges/purchases and native subscriptions reference this stored
 * merchant customer. A current foreign subscription does not erase that record.
 */
export async function hasEggheadCustomerRecord(
  stripeCustomerId: string,
  db = getEggheadDatabase(),
) {
  const [row] = await db
    .select({ id: merchantCustomer.id })
    .from(merchantCustomer)
    .where(eq(merchantCustomer.identifier, stripeCustomerId))
    .limit(1);
  return Boolean(row);
}
