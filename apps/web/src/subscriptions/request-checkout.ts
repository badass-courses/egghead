import { connection } from "next/server";
import { subscriptionCheckoutReady } from "./configuration";

/** Cache Components must cross the request boundary before reading the sales switch. */
export async function subscriptionCheckoutAtRequest() {
  await connection();
  return subscriptionCheckoutReady();
}
