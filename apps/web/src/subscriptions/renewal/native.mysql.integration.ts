// Shares the fixture schema created by mysql.integration.ts in its fresh disposable DB.
// Run explicitly after that suite, never against a shared or production schema.
import { test } from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import { renewalRecipient } from "./recipient";

const raw = process.env["RENEWAL_MYSQL_TEST_URL"];
if (!raw) throw new Error("Explicit disposable MySQL URL required");
const url = new URL(raw);
if (
  url.protocol !== "mysql:" ||
  !["127.0.0.1", "localhost"].includes(url.hostname) ||
  !url.pathname.endsWith("_test")
)
  throw new Error("Fresh local *_test database required");
void test("real native owner joins and dual-chain agreement", async () => {
  const db = await mysql.createConnection({ uri: raw, timezone: "Z" });
  try {
    await db.execute(
      "INSERT INTO egghead_User VALUES ('native_owner','native@example.invalid','Native Owner', '{}')",
    );
    await db.execute(
      "INSERT INTO egghead_MerchantCustomer VALUES ('native_mc','cus_native_synthetic','native_owner')",
    );
    await db.execute(
      "INSERT INTO egghead_MerchantSubscription VALUES ('native_ms','sub_native_synthetic','native_mc')",
    );
    await db.execute(
      "INSERT INTO egghead_Subscription VALUES ('native_subscription','native_ms',?)",
      [JSON.stringify({ ownerId: "native_owner", membershipState: { ownerId: "native_owner" } })],
    );
    const owner = await renewalRecipient(db, "sub_native_synthetic", "cus_native_synthetic");
    assert.equal(owner?.userId, "native_owner");
    assert.equal(owner?.legacyUserId, null);
    assert.equal(await renewalRecipient(db, "sub_native_synthetic", "cus_other"), null);
    await db.execute("UPDATE egghead_MerchantCustomer SET userId = 'seat' WHERE id = 'native_mc'");
    assert.equal(await renewalRecipient(db, "sub_native_synthetic", "cus_native_synthetic"), null);
    await db.execute(
      "UPDATE egghead_MerchantCustomer SET userId = 'native_owner' WHERE id = 'native_mc'",
    );
    // Existing imported chain's owner is 'owner', not native_owner.
    await db.execute("INSERT INTO GrantSubscriptionMap VALUES ('sub_native_synthetic','18')");
    await db.execute(
      "INSERT INTO egghead_Entitlement VALUES ('native_dual_grant','18','rails_account_subscription','egghead_all_access_subscription',NULL,NULL,'owner',NULL)",
    );
    assert.equal(await renewalRecipient(db, "sub_native_synthetic", "cus_native_synthetic"), null);
    await db.execute(
      "UPDATE egghead_Subscription SET fields = ? WHERE id = 'native_subscription'",
      [JSON.stringify({ ownerId: "owner" })],
    );
    await db.execute("UPDATE egghead_MerchantCustomer SET userId = 'owner' WHERE id = 'native_mc'");
    assert.equal(
      (await renewalRecipient(db, "sub_native_synthetic", "cus_native_synthetic"))?.userId,
      "owner",
    );
  } finally {
    await db.end();
  }
});

void test("a merchant customer key equal only under collation folding resolves to nobody (PR 194 r2)", async () => {
  const db = await mysql.createConnection({ uri: raw, timezone: "Z" });
  try {
    await db.execute(
      "INSERT INTO egghead_User VALUES ('case_owner','case@example.invalid','Case Owner', '{}')",
    );
    // 0900_ai_ci folds case, so a bare collation join would find this customer;
    // the byte-exact join does not, and the customer checks must not be skipped.
    await db.execute(
      "INSERT INTO egghead_MerchantCustomer VALUES ('native_mc_case','cus_case_synthetic','case_owner')",
    );
    await db.execute(
      "INSERT INTO egghead_MerchantSubscription VALUES ('case_ms','sub_case_synthetic','NATIVE_MC_CASE')",
    );
    await db.execute("INSERT INTO egghead_Subscription VALUES ('case_subscription','case_ms',?)", [
      JSON.stringify({ ownerId: "case_owner" }),
    ]);
    assert.equal(await renewalRecipient(db, "sub_case_synthetic", "cus_case_synthetic"), null);
    // Control: the byte-equal key resolves.
    await db.execute(
      "UPDATE egghead_MerchantSubscription SET merchantCustomerId = 'native_mc_case' WHERE id = 'case_ms'",
    );
    assert.equal(
      (await renewalRecipient(db, "sub_case_synthetic", "cus_case_synthetic"))?.userId,
      "case_owner",
    );
  } finally {
    await db.end();
  }
});
