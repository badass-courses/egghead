import assert from "node:assert/strict";
import { test } from "node:test";
import { guardSdkVerificationToken } from "@egghead/core/erasure-verification";
import { createSuppressionCheck, suppressionHmac } from "@egghead/core/erasure-suppression";

void test("generic SDK token creation refuses the stored recipient even if the requested alias is unlisted", async () => {
  const key = "synthetic-sdk-recipient-fixture";
  const requested = "re\u0301sume\u0301@example.test";
  const stored = "résumé@example.test";
  const tombstones = new Set([await suppressionHmac(stored, key)]);
  const check = createSuppressionCheck({
    purpose: "send",
    key: () => key,
    contains: async (hmac) => tombstones.has(hmac),
  });
  let persisted = false;
  const create = guardSdkVerificationToken({
    check,
    lookup: async () => ({ email: stored }),
    operation: async (token: { identifier: string; token: string }) => {
      persisted = true;
      return token;
    },
  });
  await assert.rejects(create({ identifier: requested, token: "synthetic-bearer-token" }), {
    message: "erasure_suppression: verification refused",
  });
  assert.equal(persisted, false);
});
