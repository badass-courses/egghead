// Drives the real Stripe webhook route `POST` as it is wired: main's workshop
// bypass and relay, then the deletion seam, then the CourseBuilder handler.
// External CourseBuilder/Inngest calls, Stripe reads and deletion persistence are
// fixtures; the real route and tenant/dispatch logic decide what reaches them.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mock, test } from "node:test";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { z } from "zod";
import { completedSubscriptionCheckout } from "./subscription-checkout-fixture";
import { EGGHEAD_STRIPE_CATALOGUE } from "../apps/web/src/subscriptions/shadow/catalogue";

// Node tests, like Vitest, replace only Next's server-only marker. The real
// free-mode predicate still runs; production keeps the poisoned client import.
const appRequire = createRequire(new URL("../apps/web/package.json", import.meta.url));
mock.module(appRequire.resolve("server-only"), { namedExports: {} });

const forwarded: Array<{ path: string; body: string }> = [];
const sent: unknown[] = [];
let courseBuilderStatus = 200;
mock.module(new URL("../apps/web/src/coursebuilder/config.ts", import.meta.url).href, {
  namedExports: {
    handlers: {
      GET: async () => new Response("coursebuilder get"),
      POST: async (request: Request) => {
        // CourseBuilder reads the original body; it must still be unread here.
        forwarded.push({ path: new URL(request.url).pathname, body: await request.text() });
        return Response.json({ handledBy: "coursebuilder" }, { status: courseBuilderStatus });
      },
    },
  },
});
mock.module(new URL("../apps/web/src/inngest/client.ts", import.meta.url).href, {
  namedExports: {
    inngest: {
      send: async (event: unknown) => {
        sent.push(event);
        return { ids: ["synthetic"] };
      },
    },
  },
});

// Only the Stripe customer read is replaced: routing runs #47's real marker and
// routing rule against this customer metadata.
let customerMetadata: Record<string, string> = { egghead_owner_timeline: "cb@0" };
let markerReadFails = false;
let deletionRecorded = false;
let customerHasLocalRecord = false;
const outcomeReceipts = new Set<string>();
const { checkoutFailureSession, reportPaidCheckoutWithoutAccess } =
  await import("../apps/web/src/subscriptions/alerts");
const claimReceipt = async (kind: string, key: string) => {
  const id = `${kind}:${key}`;
  if (outcomeReceipts.has(id)) return false;
  outcomeReceipts.add(id);
  return true;
};
mock.module(new URL("../apps/web/src/subscriptions/checkout-receipts.ts", import.meta.url).href, {
  namedExports: {
    claimCheckoutReceipt: claimReceipt,
    hasCheckoutReceipt: async (kind: string, key: string) => outcomeReceipts.has(`${kind}:${key}`),
    reportCheckoutFailure: async (event: unknown, reason: string) => {
      const id = checkoutFailureSession(event);
      if (id && (await claimReceipt("access-alarm", id)))
        reportPaidCheckoutWithoutAccess(event, reason);
    },
  },
});
mock.module(new URL("../apps/web/src/subscriptions/customer-records.ts", import.meta.url).href, {
  namedExports: {
    hasEggheadCustomerRecord: async () => customerHasLocalRecord,
  },
});
mock.module(new URL("../apps/web/src/subscriptions/deleted-customers.ts", import.meta.url).href, {
  namedExports: {
    readDeletedCustomerRecord: async () =>
      deletionRecorded ? { status: "recorded", metadata: customerMetadata } : { status: "pending" },
    recordDeletedCustomer: async () => {
      deletionRecorded = true;
      return 1;
    },
  },
});

const route = await import(
  new URL("../apps/web/src/app/api/coursebuilder/[...nextCourseBuilder]/route.ts", import.meta.url)
    .href
);

const secret = "synthetic-webhook-secret";
const signer = new StripePaymentAdapter({
  stripeToken: "sk_test_synthetic",
  stripeWebhookSecret: secret,
});
const webhookUrl = "https://example.test/api/coursebuilder/webhook/stripe";

function signedEvent(
  type: string,
  object: Record<string, unknown> = { id: "sub_synthetic", customer: "cus_synthetic" },
) {
  const body = JSON.stringify({
    id: `evt_${type}_${String(object["id"])}`,
    created: 100,
    livemode: false,
    type,
    data: { object },
  });
  const signature = signer.stripe.webhooks.generateTestHeaderString({ payload: body, secret });
  return {
    body,
    request: () =>
      new Request(webhookUrl, { method: "POST", body, headers: { "stripe-signature": signature } }),
  };
}

const runtimes = {
  beta: {
    EGGHEAD_RUNTIME: "beta",
    EGGHEAD_BETA_DB_APPROVED: "true",
    DATABASE_URL: "mysql://synthetic:synthetic@aws.connect.psdb.cloud/synthetic",
    NODE_ENV: "production",
  },
  production: {
    EGGHEAD_RUNTIME: "production",
    DATABASE_URL: "mysql://synthetic:synthetic@aws.connect.psdb.cloud/synthetic",
    NODE_ENV: "production",
  },
} as const;
const keys = [
  "EGGHEAD_RUNTIME",
  "EGGHEAD_BETA_DB_APPROVED",
  "DATABASE_URL",
  "NODE_ENV",
  "NEXT_PUBLIC_APP_URL",
  "STRIPE_SECRET_TOKEN",
  "STRIPE_WEBHOOK_SECRET",
];

async function withEnv(values: Record<string, string>, work: () => Promise<void>) {
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    outcomeReceipts.clear();
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, {
      NEXT_PUBLIC_APP_URL: "https://example.test",
      STRIPE_SECRET_TOKEN: "sk_test_synthetic",
      STRIPE_WEBHOOK_SECRET: secret,
      ...values,
    });
    await work();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function runtimeTests(name: string, env: Record<string, string>) {
  await test(`${name}: a signed deletion is acknowledged with 2xx and nothing is written or sent`, async () => {
    await withEnv(env, async () => {
      forwarded.length = 0;
      sent.length = 0;
      const response = await route.POST(signedEvent("customer.subscription.deleted").request());
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { received: true, skipped: "writes-blocked" });
      assert.deepEqual(sent, []);
      assert.deepEqual(forwarded, []);
    });
  });

  await test(`${name}: refunds, disputes, dunning and customer deletions respect ingress policy`, async () => {
    await withEnv(env, async () => {
      forwarded.length = 0;
      sent.length = 0;
      // Production still forwards these to the CourseBuilder adapter. Beta does not
      // delegate to the writer-capable transport at all.
      const events = [
        signedEvent("customer.deleted", {
          id: "cus_synthetic",
          metadata: { egghead_owner: "cb", egghead_owner_timeline: "cb@0" },
        }),
        signedEvent("invoice.payment_failed", { id: "in_synthetic", customer: "cus_synthetic" }),
        // A workshop charge (no invoice) and a subscription charge (an invoice).
        signedEvent("charge.refunded", {
          id: "ch_workshop",
          customer: "cus_synthetic",
          invoice: null,
        }),
        signedEvent("charge.dispute.created", { id: "dp_workshop", charge: "ch_workshop" }),
        signedEvent("charge.refunded", {
          id: "ch_sub",
          customer: "cus_synthetic",
          invoice: "in_sub",
        }),
        signedEvent("charge.dispute.created", { id: "dp_sub", charge: "ch_sub" }),
      ];
      const replies = await Promise.all(events.map((event) => route.POST(event.request())));
      assert.deepEqual(
        await Promise.all(replies.map((reply) => reply.json())),
        events.map(() =>
          name === "beta"
            ? { received: true, skipped: "writes-blocked" }
            : { handledBy: "coursebuilder" },
        ),
      );
      assert.deepEqual(
        forwarded.map((entry) => entry.body).toSorted(),
        name === "beta" ? [] : events.map((event) => event.body).toSorted(),
      );
      assert.deepEqual(sent, []);
    });
  });

  await test(`${name}: checkout, update and workshop events respect ingress policy`, async () => {
    await withEnv(env, async () => {
      forwarded.length = 0;
      sent.length = 0;
      const events = [
        signedEvent("checkout.session.completed", { id: "cs_synthetic", mode: "subscription" }),
        signedEvent("customer.subscription.updated"),
        signedEvent("checkout.session.async_payment_succeeded", {
          id: "cs_workshop",
          metadata: { workshopId: "synthetic-workshop" },
        }),
      ];
      const responses = await Promise.all(events.map((event) => route.POST(event.request())));
      assert.deepEqual(
        responses.map((response) => response.status),
        [200, 200, 200],
      );
      assert.deepEqual(
        forwarded.map((entry) => entry.body).toSorted(),
        name === "beta" ? [] : events.map((event) => event.body).toSorted(),
      );
      assert.deepEqual(sent, []);
      // The beta endpoint is a no-op. Elsewhere CourseBuilder verifies what it receives.
      const forged = new Request(webhookUrl, {
        method: "POST",
        body: events[1]?.body ?? "",
        headers: { "stripe-signature": "t=1,v1=forged" },
      });
      assert.equal((await route.POST(forged)).status, 200);
      assert.equal(forwarded.length, name === "beta" ? 0 : 4);
    });
  });
}

await runtimeTests("beta", runtimes.beta);
await runtimeTests("production", runtimes.production);

await test("local development: the workshop relay reads a clone, so a deletion still reaches the writer", async () => {
  await withTenantEnv(
    {
      EGGHEAD_RUNTIME: "local",
      DATABASE_URL: "mysql://root:root@127.0.0.1:3307/coursebuilder_test",
      NODE_ENV: "development",
    },
    async () => {
      forwarded.length = 0;
      sent.length = 0;
      customerMetadata = { egghead_owner_timeline: "cb@0" };
      const response = await route.POST(signedEvent("customer.subscription.deleted").request());
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { received: true });
      assert.equal(sent.length, 1);
      assert.deepEqual(forwarded, []);
    },
  );
});

await test("local development: a deletion for a Rails-owned customer is acknowledged, never published", async () => {
  await withTenantEnv(
    {
      EGGHEAD_RUNTIME: "local",
      DATABASE_URL: "mysql://root:root@127.0.0.1:3307/coursebuilder_test",
      NODE_ENV: "development",
    },
    async () => {
      forwarded.length = 0;
      sent.length = 0;
      customerMetadata = { egghead_owner_timeline: "rails@0;cb@1000" };
      // created: 100 is before the flip at 1000, so Rails owns this event.
      const response = await route.POST(signedEvent("customer.subscription.deleted").request());
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { received: true, skipped: "not-owner" });
      assert.deepEqual(sent, []);
      assert.deepEqual(forwarded, []);
    },
  );
});

async function withTenantEnv(env: Record<string, string>, work: () => Promise<void>) {
  await withEnv(env, () => withStripeReads({}, work));
}

/** Replace one Stripe SDK resource method on its prototype for the length of `work`. */
async function withStripeReads(
  replies: {
    charges?: (id: string) => unknown;
    invoices?: (id: string) => unknown;
    customers?: (id: string) => unknown;
    subscriptions?: (id: string) => unknown;
    subscriptionsList?: readonly unknown[];
    site?: string;
  },
  work: () => Promise<void>,
) {
  const { getStripeProvider } = await import("../apps/web/src/coursebuilder/stripe-provider");
  const stripe: unknown = Reflect.get(getStripeProvider()?.options.paymentsAdapter ?? {}, "stripe");
  let customerReadCount = 0;
  const tenantReplies = {
    charges:
      replies.charges ?? ((id: string) => ({ id, customer: "cus_synthetic", invoice: null })),
    invoices:
      replies.invoices ?? ((id: string) => ({ id, customer: "cus_synthetic", subscription: null })),
    subscriptions:
      replies.subscriptions ??
      ((id: string) => ({
        id,
        customer: "cus_synthetic",
        items: {
          data: [
            { price: { id: "price_synthetic", product: EGGHEAD_STRIPE_CATALOGUE.products[0] } },
          ],
        },
      })),
    customers:
      replies.customers ??
      ((id: string) => {
        customerReadCount++;
        if (markerReadFails && customerReadCount > 1)
          throw Object.assign(new Error("Marker read unavailable"), { code: "ECONNREFUSED" });
        return { id, metadata: { ...customerMetadata, site: replies.site ?? "egghead.io" } };
      }),
    products: (id: string) => ({ id, metadata: { site: "egghead.io" } }),
  };
  const restores = (["charges", "invoices", "subscriptions", "customers", "products"] as const).map(
    (resource) => {
      const prototype: unknown = Object.getPrototypeOf(Reflect.get(Object(stripe), resource));
      assert.ok(typeof prototype === "object" && prototype !== null);
      const original = Object.getOwnPropertyDescriptor(prototype, "retrieve");
      assert.equal(typeof original?.value, "function");
      Object.defineProperty(prototype, "retrieve", {
        configurable: true,
        writable: true,
        value: async (id: string) => tenantReplies[resource](id),
      });
      return () => {
        if (original) Object.defineProperty(prototype, "retrieve", original);
      };
    },
  );
  const subscriptionsPrototype: unknown = Object.getPrototypeOf(
    Reflect.get(Object(stripe), "subscriptions"),
  );
  assert.ok(typeof subscriptionsPrototype === "object" && subscriptionsPrototype !== null);
  const originalList = Object.getOwnPropertyDescriptor(subscriptionsPrototype, "list");
  Object.defineProperty(subscriptionsPrototype, "list", {
    configurable: true,
    writable: true,
    value: () => ({
      autoPagingEach: async (visit: (raw: unknown) => Promise<unknown>) => {
        const values = replies.subscriptionsList ?? [tenantReplies.subscriptions("sub_synthetic")];
        await values.reduce(
          async (previous, raw) => (await previous) && (await visit(raw)) !== false,
          Promise.resolve(true),
        );
      },
    }),
  });
  try {
    await work();
  } finally {
    for (const restore of restores) restore();
    if (originalList) Object.defineProperty(subscriptionsPrototype, "list", originalList);
  }
}

const localEnv = {
  EGGHEAD_RUNTIME: "local",
  DATABASE_URL: "mysql://root:root@127.0.0.1:3307/coursebuilder_test",
  NODE_ENV: "development",
};

await test("local development: workshop and subscription refunds and disputes reach CourseBuilder and the seam", async () => {
  await withEnv(localEnv, async () => {
    await withStripeReads(
      {
        charges: (id) => ({
          id,
          customer: "cus_synthetic",
          invoice: id === "ch_sub" ? "in_sub" : null,
        }),
        invoices: (id) => ({ id, customer: "cus_synthetic", subscription: "sub_synthetic" }),
      },
      async () => {
        forwarded.length = 0;
        sent.length = 0;
        customerMetadata = { egghead_owner_timeline: "cb@0" };
        const events = [
          signedEvent("charge.refunded", {
            id: "ch_workshop",
            customer: "cus_synthetic",
            invoice: null,
          }),
          signedEvent("charge.dispute.created", { id: "dp_workshop", charge: "ch_workshop" }),
          signedEvent("charge.refunded", {
            id: "ch_sub",
            customer: "cus_synthetic",
            invoice: "in_sub",
          }),
          signedEvent("charge.dispute.created", { id: "dp_sub", charge: "ch_sub" }),
        ];
        const alerts: string[] = [];
        const original = console.error;
        console.error = (line: unknown) => {
          alerts.push(String(line));
        };
        let replies;
        try {
          replies = await Promise.all(events.map((event) => route.POST(event.request())));
        } finally {
          console.error = original;
        }
        assert.equal(
          alerts.filter(
            (line) =>
              line.includes("alert=unmatched-refund-or-dispute") && line.includes("dp_workshop"),
          ).length,
          1,
        );
        assert.deepEqual(
          replies.map((reply) => reply.status),
          [200, 200, 200, 200],
        );
        // Every one reaches CourseBuilder; only the subscription's go to the billing function.
        assert.deepEqual(
          forwarded.map((entry) => entry.body).toSorted(),
          events.map((event) => event.body).toSorted(),
        );
        assert.deepEqual(
          sent
            .map(
              (event) =>
                z
                  .object({ data: z.object({ signal: z.object({ objectId: z.string() }) }) })
                  .parse(event).data.signal.objectId,
            )
            .toSorted(),
          ["ch_sub", "dp_sub"],
        );
      },
    );
  });
});

for (const type of [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.deleted",
  "invoice.paid",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
  "charge.refunded",
] as const) {
  void test(`${type}: another property's event never reaches CourseBuilder or the native writer`, async () => {
    await withEnv(localEnv, async () => {
      await withStripeReads(
        {
          site: "another-property",
          invoices: (id) => ({ id, subscription: "sub_synthetic", customer: "cus_synthetic" }),
          charges: (id) => ({ id, invoice: "in_sub", customer: "cus_synthetic" }),
        },
        async () => {
          forwarded.length = 0;
          sent.length = 0;
          const object =
            type === "customer.deleted"
              ? { id: "cus_synthetic", metadata: { site: "another-property" } }
              : type.startsWith("invoice.")
                ? { id: "in_sub", subscription: "sub_synthetic", customer: "cus_synthetic" }
                : type === "checkout.session.completed"
                  ? {
                      id: "cs_fixture",
                      mode: "subscription",
                      subscription: "sub_synthetic",
                      customer: "cus_synthetic",
                    }
                  : {
                      id: type === "charge.refunded" ? "ch_sub" : "sub_synthetic",
                      customer: "cus_synthetic",
                    };
          const response = await route.POST(signedEvent(type, object).request());
          assert.deepEqual(await response.json(), { received: true, skipped: "not-egghead" });
          assert.equal(response.status, 200);
          assert.deepEqual(forwarded, [], "no CourseBuilder event-log or merchant writes");
          assert.deepEqual(sent, [], "no Inngest grant writes");
        },
      );
    });
  });
}

for (const type of [
  "invoice.paid",
  "invoice.payment_succeeded",
  "customer.subscription.created",
] as const) {
  void test(`${type}: signed delivery forwards and dispatches explicit native reconciliation`, async () => {
    await withTenantEnv(localEnv, async () => {
      forwarded.length = 0;
      sent.length = 0;
      customerMetadata = { egghead_owner_timeline: "cb@0" };
      const object = type.startsWith("invoice.")
        ? { id: "in_sub", subscription: "sub_synthetic", customer: "cus_synthetic" }
        : { id: "sub_synthetic", customer: "cus_synthetic" };
      const response = await route.POST(signedEvent(type, object).request());
      assert.equal(response.status, 200);
      assert.equal(forwarded.length, 1);
      assert.equal(sent.length, 1);
      assert.equal(
        z.object({ data: z.object({ signal: z.object({ type: z.string() }) }) }).parse(sent[0]).data
          .signal.type,
        type,
      );
    });
  });
}

await test("a CourseBuilder failure is returned as is and the seam does not run", async () => {
  await withTenantEnv(localEnv, async () => {
    forwarded.length = 0;
    sent.length = 0;
    courseBuilderStatus = 500;
    try {
      const response = await route.POST(
        signedEvent("charge.dispute.created", { id: "dp_fail", charge: "ch_sub" }).request(),
      );
      assert.equal(response.status, 500);
      assert.equal(forwarded.length, 1);
      assert.deepEqual(sent, []);
    } finally {
      courseBuilderStatus = 200;
    }
  });
});

await test("marker read failure after a successful tenant read returns 503, never acknowledgement", async () => {
  await withTenantEnv(localEnv, async () => {
    sent.length = 0;
    forwarded.length = 0;
    markerReadFails = true;
    try {
      const reply = await route.POST(signedEvent("customer.subscription.deleted").request());
      assert.equal(reply.status, 503);
      assert.deepEqual(sent, []);
      assert.deepEqual(forwarded, []);
    } finally {
      markerReadFails = false;
    }
  });
});

for (const customerFirst of [false, true]) {
  void test(`deleted-customer tombstone: terminal event is retained, customer first=${customerFirst}`, async () => {
    await withEnv(localEnv, () =>
      withStripeReads({ customers: (id) => ({ id, deleted: true }) }, async () => {
        sent.length = 0;
        forwarded.length = 0;
        deletionRecorded = false;
        const clock = mock.method(Date, "now", () => 100_000);
        customerMetadata = { egghead_owner_timeline: "cb@0" };
        const terminal = signedEvent("customer.subscription.deleted");
        const customer = signedEvent("customer.deleted", {
          id: "cus_synthetic",
          metadata: customerMetadata,
        });
        try {
          if (!customerFirst) {
            const pending = await route.POST(terminal.request());
            assert.equal(pending.status, 503, "pending ownership must retry, never not-egghead");
            assert.deepEqual(sent, []);
          }
          assert.equal((await route.POST(customer.request())).status, 200);
          assert.equal(deletionRecorded, true);
          const reply = await route.POST(terminal.request());
          assert.equal(reply.status, 200);
          assert.deepEqual(await reply.json(), { received: true });
          assert.equal(
            sent.filter(
              (event) =>
                z.object({ name: z.string() }).parse(event).name ===
                "egghead/stripe-subscription-deleted",
            ).length,
            1,
          );
        } finally {
          clock.mock.restore();
          deletionRecorded = false;
        }
      }),
    );
  });
}

await test("workshop-only customer deletion still forwards when Stripe has no subscriptions", async () => {
  await withEnv(localEnv, () =>
    withStripeReads({ subscriptionsList: [] }, async () => {
      forwarded.length = 0;
      const event = signedEvent("customer.deleted", {
        id: "cus_workshop",
        metadata: { site: "egghead.io" },
      });
      assert.equal((await route.POST(event.request())).status, 200);
      assert.deepEqual(
        forwarded.map((row) => row.body),
        [event.body],
      );
    }),
  );
});

for (const type of ["invoice.paid", "invoice.payment_succeeded", "invoice.payment_failed"]) {
  void test(`${type}: a standalone invoice is acknowledged with no subscription dispatch`, async () => {
    await withTenantEnv(localEnv, async () => {
      forwarded.length = 0;
      sent.length = 0;
      const reply = await route.POST(
        signedEvent(type, {
          id: "in_workshop",
          customer: "cus_workshop",
          subscription: null,
        }).request(),
      );
      assert.equal(reply.status, 200);
      assert.equal(forwarded.length, 1);
      assert.deepEqual(sent, []);
    });
  });
}

const { SUBSCRIPTION_DATA_ERROR_CODES, SubscriptionDataError } =
  await import("../apps/web/src/subscriptions/alerts");
for (const code of SUBSCRIPTION_DATA_ERROR_CODES.filter(
  (candidate) => candidate !== "not-egghead",
)) {
  void test(`permanent tenant data error ${code} acknowledges with a reason`, async () => {
    await withEnv(localEnv, () =>
      withStripeReads(
        {
          subscriptions: () => {
            throw new SubscriptionDataError(code, "fixture");
          },
        },
        async () => {
          const reply = await route.POST(signedEvent("customer.subscription.updated").request());
          assert.equal(reply.status, 200);
          assert.deepEqual(await reply.json(), { received: true, skipped: code });
        },
      ),
    );
  });
}
await test("an unclassified Stripe read failure stays retryable", async () => {
  await withEnv(localEnv, () =>
    withStripeReads(
      {
        subscriptions: () => {
          throw new Error("unclassified read failure");
        },
      },
      async () => {
        const reply = await route.POST(signedEvent("customer.subscription.updated").request());
        assert.equal(reply.status, 503);
        assert.deepEqual(await reply.json(), { received: false });
      },
    ),
  );
});
await test("a permanent tenant parse failure acknowledges, not 503", async () => {
  await withEnv(localEnv, () =>
    withStripeReads({ customers: () => ({ metadata: { invalid: 42 } }) }, async () => {
      const reply = await route.POST(signedEvent("customer.subscription.updated").request());
      assert.equal(reply.status, 200);
      assert.deepEqual(await reply.json(), { received: true, skipped: "invalid-event-shape" });
    }),
  );
});
for (const type of [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "charge.succeeded",
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.funds_reinstated",
  "invoice.paid",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
]) {
  void test(`${type}: known workshop bypasses tenant reads and parsing`, async () => {
    await withEnv(localEnv, () =>
      withStripeReads(
        {
          subscriptions: () => {
            throw new Error("Tenant seam must not run");
          },
          customers: () => {
            throw new Error("Ownership seam must not run");
          },
        },
        async () => {
          forwarded.length = 0;
          const reply = await route.POST(
            signedEvent(type, {
              ...completedSubscriptionCheckout.data.object,
              id: "workshop_fixture",
              metadata: { workshopId: "workshop" },
              mode: "payment",
              payment_intent: "pi_workshop",
              subscription: null,
            }).request(),
          );
          assert.equal(reply.status, 200);
          assert.equal(
            forwarded.length,
            type === "checkout.session.async_payment_succeeded" ? 0 : 1,
          );
        },
      ),
    );
  });
}
await test("stored egghead customer deletion forwards despite foreign-only current subscriptions", async () => {
  await withEnv(localEnv, () =>
    withStripeReads({ site: "other-site" }, async () => {
      customerHasLocalRecord = true;
      forwarded.length = 0;
      try {
        assert.equal(
          (
            await route.POST(
              signedEvent("customer.deleted", {
                id: "cus_synthetic",
                metadata: { site: "other-site" },
              }).request(),
            )
          ).status,
          200,
        );
        assert.equal(forwarded.length, 1);
      } finally {
        customerHasLocalRecord = false;
      }
    }),
  );
});
for (const payment of ["paid", "no_payment_required"]) {
  void test(`${payment}: duplicate access failures alarm once per session by suffix`, async () => {
    await withEnv(localEnv, () =>
      withStripeReads({ site: "egghead.io" }, async () => {
        const alarms = mock.method(console, "error", () => {});
        const event = signedEvent("checkout.session.completed", {
          id: "cs_once",
          mode: "subscription",
          metadata: { site: "egghead.io", egghead_owner: "cb" },
          subscription: null,
          payment_status: payment,
        });
        try {
          await route.POST(event.request());
          await route.POST(event.request());
          const lines = alarms.mock.calls
            .map((call) => String(call.arguments[0]))
            .filter((line) => line.includes("alert=paid-checkout-without-access"));
          assert.equal(lines.length, 1);
          assert.match(lines[0] ?? "", /sessionSuffix/);
          assert.ok(!lines[0]?.includes("cs_once"));
        } finally {
          alarms.mock.restore();
        }
      }),
    );
  });
}

for (const foreign of [false, true]) {
  void test(`only Egghead checkout failures raise a Support alarm, foreign=${foreign}`, async () => {
    await withEnv(localEnv, () =>
      withStripeReads({ site: foreign ? "other-site" : "egghead.io" }, async () => {
        sent.length = 0;
        forwarded.length = 0;
        const alerts = mock.method(console, "error", () => {});
        try {
          const reply = await route.POST(
            signedEvent("checkout.session.completed", {
              id: "cs_paid",
              mode: "subscription",
              payment_status: "paid",
              metadata: { site: "egghead.io", egghead_owner: "cb" },
              subscription: foreign ? "sub_synthetic" : null,
            }).request(),
          );
          assert.equal(reply.status, 200);
          assert.deepEqual(await reply.json(), {
            received: true,
            skipped: foreign ? "not-egghead" : "missing-subscription",
          });
          assert.equal(
            alerts.mock.calls.some((call) =>
              String(call.arguments[0]).includes("alert=paid-checkout-without-access"),
            ),
            !foreign,
          );
          assert.equal(outcomeReceipts.size, foreign ? 0 : 1);
          assert.deepEqual(sent, []);
          assert.deepEqual(forwarded, []);
        } finally {
          alerts.mock.restore();
        }
      }),
    );
  });
}
