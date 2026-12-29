// The invoice pages with Stripe's real library. Only the network is a stand-in.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as claudeCode from "../../src/app/workshop/claude-code/invoice/[chargeId]/page";
import * as cursor from "../../src/app/workshop/cursor/invoice/[chargeId]/page";
import * as anyWorkshop from "../../src/app/workshop/invoice/[chargeId]/page";
import { createWorkshopInvoiceReader } from "../../src/workshops/invoice-reader";

const io = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>(), options: vi.fn() }));
vi.mock("stripe", async (original) => {
  const { default: Stripe } = await original<typeof import("stripe")>();
  return {
    default: class extends Stripe {
      constructor(key: string, options: import("stripe").default.StripeConfig) {
        io.options(key, options);
        super(key, { ...options, httpClient: Stripe.createFetchHttpClient(io.fetch) });
      }
    },
  };
});

const EXTRA = "NOT_ON_THE_INVOICE";
const ID = "ch_1AbC";
const NAME = "Ada Buyer";
const ADDRESS = "ada@example.invalid";
const charge = {
  id: ID,
  object: "charge",
  amount: 25000,
  amount_refunded: 0,
  created: 1750000000,
  currency: "usd",
  status: "succeeded",
  refunded: false,
  description: null,
  payment_intent: "pi_1",
  receipt_url: "https://pay.stripe.com/receipts/1",
  billing_details: { name: NAME, email: ADDRESS, phone: EXTRA, address: { line1: EXTRA } },
  customer: EXTRA,
  payment_method_details: { card: { last4: EXTRA } },
  metadata: { extra: EXTRA },
};
const order = {
  id: "cs_1",
  object: "checkout.session",
  mode: "payment",
  payment_link: "plink_1",
  customer_details: { email: EXTRA },
  metadata: { extra: EXTRA },
  line_items: { data: [{ description: "A Live Workshop", price: { id: EXTRA } }] },
};

type Answer = { status?: number; body: unknown };
let answers: { charge: Answer; orders: Answer };
let requests: { method: string | undefined; path: string; query: Record<string, string> }[];
let logged: string;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubEnv("SUBSCRIPTION_STRIPE_READ_KEY", "rk_live_reader");
  vi.stubEnv("STRIPE_SECRET_TOKEN", "");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
  answers = { charge: { body: charge }, orders: { body: { object: "list", data: [order] } } };
  requests = [];
  io.fetch.mockReset().mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push({
      method: init?.method,
      path: url.origin + url.pathname,
      query: Object.fromEntries(url.searchParams),
    });
    const { status = 200, body } = answers[url.pathname.includes("sessions") ? "orders" : "charge"];
    return Response.json(body, { status });
  });
  io.options.mockReset();
  logged = "";
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, level).mockImplementation((...args) => {
      logged += `${level} ${args.map(String).join(" ")}\n`;
    });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function open(page: typeof anyWorkshop = anyWorkshop, chargeId = ID) {
  let digest: unknown;
  const stream = await renderToReadableStream(
    page.default({ params: Promise.resolve({ chargeId }) }),
    {
      onError: (error) => {
        digest = error instanceof Error && "digest" in error ? error.digest : error;
      },
    },
  );
  await stream.allReady;
  const html = await new Response(stream).text();
  // React writes markers between pieces of text.
  return { html, text: html.replaceAll(/<!--.*?-->/g, ""), digest };
}
const NOT_FOUND = "NEXT_HTTP_ERROR_FALLBACK;404";
const noSuchCharge = {
  status: 404,
  body: {
    error: {
      type: "invalid_request_error",
      code: "resource_missing",
      message: `No such charge: '${ID}'`,
    },
  },
};

describe.each([
  ["/workshop/invoice", anyWorkshop],
  ["/workshop/claude-code/invoice", claudeCode],
  ["/workshop/cursor/invoice", cursor],
])("%s", (_path, page) => {
  it("shows the invoice, and nothing else that Stripe sent", async () => {
    const { html, text, digest } = await open(page);
    expect(digest).toBeUndefined();
    for (const shown of [
      "Your Invoice for A Live Workshop",
      `Invoice ID: <strong>${ID}</strong>`,
      "Created: <strong>June 15, 2025</strong>",
      "Status: <strong>Paid</strong>",
      NAME,
      ADDRESS,
      "USD $250.00",
      "12333 Sowden Rd",
      'href="https://pay.stripe.com/receipts/1"',
    ])
      expect(text).toContain(shown);
    expect(html).not.toContain(EXTRA);
    expect(html).not.toMatch(/cs_1|pi_1|plink_1|rk_live/);
    const mail = /href="(mailto:\?[^"]+)"/.exec(html)?.[1] ?? "";
    expect(decodeURIComponent(mail)).toContain(
      `Invoice for A Live Workshop purchase: https://egghead.io/workshop/invoice/${ID}`,
    );
    expect(logged).toBe("");
  });

  it("keeps out of search, whatever it answers", () => {
    expect(page.metadata).toMatchObject({
      title: "Your invoice | egghead",
      robots: { index: false, follow: false },
      referrer: "strict-origin",
    });
  });

  it("asks people to try again when Stripe doesn't answer", async () => {
    answers.charge = { status: 500, body: { error: { type: "api_error", message: ID } } };
    const { text, digest } = await open(page);
    expect(digest).toBeUndefined();
    expect(text).toContain("We couldn&#x27;t load your invoice.");
    expect(text).toContain("Try again");
    expect(text).not.toContain(ID);
  });
});

it("reads one charge and its newest order, and nothing more", async () => {
  await open();
  expect(requests).toEqual([
    { method: "GET", path: `https://api.stripe.com/v1/charges/${ID}`, query: {} },
    {
      method: "GET",
      path: "https://api.stripe.com/v1/checkout/sessions",
      query: { payment_intent: "pi_1", limit: "1", "expand[0]": "data.line_items" },
    },
  ]);
  expect(io.options.mock.calls).toEqual([
    ["rk_live_reader", { apiVersion: "2024-06-20", timeout: 5000, maxNetworkRetries: 1 }],
  ]);
});

it("the reader has these two reads, and only the invoice uses it", () => {
  expect(Object.keys(createWorkshopInvoiceReader("rk_test_x"))).toEqual(["charge", "newestOrder"]);
  const src = fileURLToPath(new URL("../../src", import.meta.url));
  const read = (file: string) => readFileSync(join(src, file), "utf8");
  const reader = read("workshops/invoice-reader.ts");
  expect(reader.match(/\bstripe\b(?=[.,;)\]}[])[\w.]*/g)).toEqual([
    "stripe.charges.retrieve",
    "stripe.checkout.sessions.list",
  ]);
  const users = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file))
    .filter((file) => read(file).includes("createWorkshopInvoiceReader"));
  expect(users.toSorted()).toEqual(["workshops/invoice-reader.ts", "workshops/invoice.ts"]);
});

describe("not found, the same for everybody", () => {
  const cases: [string, () => void][] = [
    ["an ID that doesn't exist", () => (answers.charge = noSuchCharge)],
    ["a payment without an order", () => (answers.orders = { body: { data: [] } })],
    [
      "a membership",
      () => (answers.orders = { body: { data: [{ ...order, mode: "subscription" }] } }),
    ],
    [
      "an order from another checkout",
      () => (answers.orders = { body: { data: [{ ...order, payment_link: null }] } }),
    ],
    [
      "a charge without a payment",
      () => (answers.charge = { body: { ...charge, payment_intent: null } }),
    ],
  ];
  it.each(cases)("%s", async (_name, given) => {
    given();
    const answer = await open();
    expect(answer.digest).toBe(NOT_FOUND);
    expect(answer.html).not.toMatch(new RegExp(`${ID}|${NAME}|${ADDRESS}`));
    expect(logged).toBe("");
    // The pages can't be told apart either.
    answers.charge = noSuchCharge;
    expect((await open()).html).toBe(answer.html);
  });

  it.each(["txn_1", "cs_live_1", "../customers/cus_1", "ch_", "ch_1?x=1", "ch_1/refunds"])(
    "doesn't ask Stripe about %s",
    async (id) => {
      expect((await open(anyWorkshop, id)).digest).toBe(NOT_FOUND);
      expect(requests).toEqual([]);
    },
  );
});

describe("when Stripe doesn't answer", () => {
  const secret = `No answer about ${ID} for ${NAME} <${ADDRESS}>`;
  const failure = (status: number, type: string) => ({
    status,
    body: { error: { type, message: secret, param: ID, charge: ID } },
  });
  const quiet = (line: string) => {
    expect(line).not.toMatch(new RegExp(`${ID}|${NAME}|${ADDRESS}|rk_live`));
    expect(line).not.toBe("");
  };

  it.each(["charge", "orders"] as const)("%s: logs the kind of error only", async (which) => {
    answers[which] = failure(500, "api_error");
    expect((await open()).text).toContain("Try again");
    expect(logged).toBe(
      'warn [egghead-subscriptions] warning=workshop-invoice-unreadable {"name":"Error","type":"StripeAPIError","code":null}\n',
    );
    quiet(logged);
  });

  it("orders that Stripe says are missing aren't an invoice that doesn't exist", async () => {
    answers.orders = noSuchCharge;
    const { text, digest } = await open();
    expect(digest).toBeUndefined();
    expect(text).toContain("Try again");
    quiet(logged);
  });

  it("raises an alert when the key is refused, which waiting doesn't fix", async () => {
    answers.charge = failure(403, "invalid_request_error");
    expect((await open()).text).toContain("Try again");
    expect(logged).toContain("alert=workshop-invoice-unreadable");
    expect(logged).toContain("StripePermissionError");
    quiet(logged);
  });

  it("a broken connection or an answer nobody can read", async () => {
    io.fetch.mockRejectedValue(new Error(secret));
    expect((await open()).text).toContain("Try again");
    quiet(logged);
    logged = "";
    io.fetch.mockReset().mockResolvedValue(new Response(secret));
    expect((await open()).text).toContain("Try again");
    quiet(logged);
  });

  it("without a key it asks nobody and raises an alert", async () => {
    vi.stubEnv("SUBSCRIPTION_STRIPE_READ_KEY", "");
    expect((await open()).text).toContain("Try again");
    expect(requests).toEqual([]);
    expect(logged).toContain("alert=workshop-invoice-unreadable");
  });
});

it("a developer's own test key works without the live one", async () => {
  vi.stubEnv("SUBSCRIPTION_STRIPE_READ_KEY", "");
  vi.stubEnv("STRIPE_SECRET_TOKEN", "sk_test_mine");
  expect((await open()).text).toContain(ID);
  expect(io.options.mock.calls[0]?.[0]).toBe("sk_test_mine");
});

it.each([
  [{ refunded: true }, "Refunded"],
  [{ amount_refunded: 100 }, "Paid"],
  [{ status: "pending" }, "Pending"],
])("%j is %s", async (change, status) => {
  answers.charge = { body: { ...charge, ...change } };
  expect((await open()).text).toContain(`Status: <strong>${status}</strong>`);
});

// Intl shows no decimals for ISK, UGX and HUF. Stripe counts hundredths there.
it.each([
  ["jpy", 5000, "JPY ¥5,000"],
  ["isk", 25000, "ISK 250"],
  ["ugx", 25000, "UGX 250"],
  ["huf", 25050, "HUF 250.5"],
  ["kwd", 25000, "KWD 25.000"],
  ["eur", 25000, "EUR €250.00"],
])("%s %i is %s", async (currency, amount, shown) => {
  answers.charge = { body: { ...charge, currency, amount } };
  const text = (await open()).text.replaceAll("\u00a0", " ");
  expect(text.split(`>${shown}<`)).toHaveLength(4);
});

it("a mail link holds the whole name, and this site's address", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://preview.example.invalid");
  const line = { description: "Cursor & Claude? 100% #1" };
  answers.orders = { body: { data: [{ ...order, line_items: { data: [line] } }] } };
  const name = "Cursor%20%26%20Claude%3F%20100%25%20%231";
  expect((await open()).html).toContain(
    `href="mailto:?subject=Invoice%20for%20${name}&amp;body=Invoice%20for%20${name}%20purchase%3A%20https%3A%2F%2Fpreview.example.invalid%2Fworkshop%2Finvoice%2F${ID}"`,
  );
});

it("a buyer without a name or a receipt, an order without a line", async () => {
  answers.charge = {
    body: {
      ...charge,
      receipt_url: null,
      billing_details: { name: null, email: ADDRESS },
    },
  };
  answers.orders = { body: { data: [{ ...order, line_items: { data: [] } }] } };
  const { text } = await open();
  expect(text).toContain("Your Invoice for egghead Workshop");
  expect(text).not.toContain("Stripe Receipt");
  answers.charge = { body: { ...charge, description: "From the charge" } };
  expect((await open()).text).toContain("Your Invoice for From the charge");
});
