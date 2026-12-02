import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { readStripe } from "./erasure-cb-stripe";
import { openPlan, sealPlan } from "./erasure-cb-pass";
import { sha } from "./erasure-cb-model";

const key = "synthetic-contract-key";
void test("Stripe reader is GET-only, paginates and follows changed-email CB customer links", async () => {
  const hmac = await suppressionHmac("erase@example.invalid", key);
  let alerts = 0;
  const calls: string[] = [];
  const reader = mock.method(
    globalThis,
    "fetch",
    async (raw: string | URL | Request, init?: RequestInit) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      assert.equal(url.origin, "https://api.stripe.com");
      assert.equal(init?.method, "GET");
      assert.equal(init.redirect, "error");
      calls.push(`${url.pathname}?${url.searchParams}`);
      if (url.pathname === "/v1/customers") {
        if (url.searchParams.has("starting_after"))
          return Response.json({
            data: [{ id: "cus_unrelated", email: "other@example.invalid" }],
            has_more: false,
          });
        return Response.json({
          data: [{ id: "cus_email", email: " ERASE@EXAMPLE.INVALID " }],
          has_more: true,
        });
      }
      assert.equal(url.pathname, "/v1/subscriptions");
      const customerId = url.searchParams.get("customer");
      if (customerId === "cus_changed")
        return Response.json({
          data: [
            { id: "sub_old_email", created: 100, status: "active", current_period_start: 200 },
          ],
          has_more: false,
        });
      assert.equal(customerId, "cus_email");
      if (url.searchParams.has("starting_after"))
        return Response.json({
          data: [{ id: "sub_closed", created: 300, status: "canceled", canceled_at: 400 }],
          has_more: false,
        });
      return Response.json({
        data: [{ id: "sub_trial", created: 250, status: "trialing" }],
        has_more: true,
      });
    },
  );
  try {
    const evidence = await readStripe({
      key: "synthetic-api-key",
      hmacKey: key,
      targets: new Set([hmac]),
      linkedCustomers: new Map([["cus_changed", new Set([hmac])]]),
      onLive: () => {
        alerts++;
      },
    });
    assert.deepEqual(evidence.get(hmac), { live: 2, latest: 400000 });
    assert.equal(alerts, 2);
    assert.equal(calls.length, 5);
    assert.equal(
      calls.some((s) => s.includes("cus_unrelated") && s.includes("subscriptions")),
      false,
    );
  } finally {
    reader.mock.restore();
  }
});

void test("Stripe failure refuses instead of treating billing state as empty", async () => {
  const reader = mock.method(globalThis, "fetch", () =>
    Promise.resolve(new Response("private provider detail", { status: 403 })),
  );
  try {
    await assert.rejects(
      readStripe({
        key: "synthetic-api-key",
        hmacKey: key,
        targets: new Set(),
        linkedCustomers: new Map(),
        onLive: () => assert.fail("unexpected live alert"),
      }),
      (error: unknown) => error instanceof Error && error.message === "Stripe read failed",
    );
  } finally {
    reader.mock.restore();
  }
});

void test("receipt hashes are standard file SHA-256 and sealed target plans authenticate", () => {
  assert.equal(sha("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const payload = { targets: [{ id: "synthetic-id", hmac: "synthetic-hmac", group: "delete" }] };
  const bytes = sealPlan(payload, key);
  assert.deepEqual(openPlan(bytes, key), payload);
  assert.equal(bytes.includes("synthetic-id"), false);
  assert.throws(() => openPlan(bytes.replace(/ciphertext":"./, 'ciphertext":"!'), key));
});
