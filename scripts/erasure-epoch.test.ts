import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSuppressionCheck,
  isImportIdentitySuppressed,
  suppressionHmac,
  suppressionSnapshotContains,
} from "@egghead/core/erasure-suppression";

const KEY = "synthetic-import-epoch-key";
const EMAIL = "epoch-fixture@example.test";
const LIFT = "2026-11-01T00:00:00.000Z";
const AFTER = "2026-11-01T00:00:01.000Z";

void test("a lift permits only source records created strictly afterwards, never prior history", async () => {
  const hmac = await suppressionHmac(EMAIL, KEY);
  const contains = suppressionSnapshotContains([{ hmac, liftedAt: LIFT }]);
  const check = createSuppressionCheck({ purpose: "import", key: () => KEY, contains });
  await Promise.all(
    [
      undefined,
      null,
      "2026-10-31T23:59:59Z",
      LIFT,
      "not-a-time",
      "2026-02-30T00:00:00Z",
      "2026-11-01T24:00:00Z",
    ].map(async (created) => assert.equal(await check(EMAIL, created), true)),
  );
  assert.equal(await check(EMAIL, AFTER), false);
  assert.equal(await check(EMAIL, "2026-11-01 00:00:00.000001"), false);
  assert.equal(await check(EMAIL, new Date(AFTER)), false);
  assert.equal(await check("clean-fixture@example.test"), false);
});

void test("active or unproved tombstones block even future source records; a missing key never permits import", async () => {
  const hmac = await suppressionHmac(EMAIL, KEY);
  await Promise.all(
    [null, "invalid", new Date(Number.NaN)].map(async (liftedAt) => {
      const contains = suppressionSnapshotContains([{ hmac, liftedAt }]);
      assert.equal(await contains(hmac, AFTER), true);
      const check = createSuppressionCheck({ purpose: "import", key: () => undefined, contains });
      assert.equal(await check("clean-fixture@example.test", AFTER), true);
    }),
  );
});

void test("an epoch snapshot is owned by one run and cannot change when the source row or Date mutates", async () => {
  const hmac = await suppressionHmac(EMAIL, KEY);
  const row: { hmac: string; liftedAt: string | Date | null } = { hmac, liftedAt: null };
  const beforeLift = suppressionSnapshotContains([row]);
  row.liftedAt = new Date(LIFT);
  const afterLift = suppressionSnapshotContains([row]);
  row.liftedAt.setUTCFullYear(2030);
  assert.equal(await beforeLift(hmac, AFTER), true);
  assert.equal(await afterLift(hmac, AFTER), false);
  assert.equal(await suppressionSnapshotContains([row])(hmac, AFTER), true);
});

void test("identity preflight sees active tombstones but marketing never inherits a source timestamp", async () => {
  const hmac = await suppressionHmac(EMAIL, KEY);
  const rows = [{ hmac, liftedAt: LIFT }];
  assert.equal(await suppressionSnapshotContains(rows, "identity")(hmac), false);
  assert.equal(
    await suppressionSnapshotContains([{ hmac, liftedAt: null }], "identity")(hmac),
    true,
  );
  const marketing = createSuppressionCheck({
    purpose: "marketing",
    key: () => KEY,
    contains: suppressionSnapshotContains(rows),
  });
  assert.equal(await marketing(EMAIL, AFTER), true);
});

void test("a post-lift import record must prove BOTH source and matched-target epochs", async () => {
  const source = await suppressionHmac(EMAIL, KEY);
  const target = await suppressionHmac("matched-epoch@example.test", KEY);
  const contains = suppressionSnapshotContains([
    { hmac: source, liftedAt: LIFT },
    { hmac: target, liftedAt: "2026-11-02T00:00:00Z" },
  ]);
  const check = createSuppressionCheck({ purpose: "import", key: () => KEY, contains });
  const identities = [{ email: EMAIL }, { hmac: target, contains }];
  assert.equal(
    await isImportIdentitySuppressed({ identities, check, sourceCreatedAt: AFTER }),
    true,
  );
  assert.equal(
    await isImportIdentitySuppressed({
      identities,
      check,
      sourceCreatedAt: "2026-11-03T00:00:00Z",
    }),
    false,
  );
});
