import assert from "node:assert/strict";
import { z } from "zod";
import { CUSTOMER_IO_RELAY } from "../../src/coursebuilder/customer-io";

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const identity = [part({ alg: "RS256" }), part({ exp: 4102444800 }), "synthetic"].join(".");

/** Our test profile, which a working search has to find. */
export const ownProfile = { email: "test+relay-check@example.invalid", cio: "number-T" };

/** What a test needs so that the site can sign in to the relay. */
export const relaySettings = {
  VERCEL_OIDC_TOKEN: identity,
  EGGHEAD_MARKETING_RELAY_CHECK: ownProfile.email + ",contact-T," + ownProfile.cio,
};

/** An answer that the relay passes on from Customer.io. */
export function marked(response: Response) {
  response.headers.set("x-customer-io-relay", "1");
  return response;
}

const person = z.strictObject({ id: z.string(), by: z.enum(["contact", "cio"]) });

/** What the site asked. Anything the relay would refuse fails the test. */
export function relayCall(url: unknown, init: RequestInit | undefined) {
  assert.equal(init?.method, "POST");
  assert.equal(init.redirect, "error");
  assert.equal(init.cache, "no-store");
  assert.ok(init.signal);
  const headers = new Headers(init.headers);
  assert.equal(headers.get("authorization"), "Bearer " + identity);
  assert.equal(headers.get("content-type"), "application/json");
  assert.ok(typeof init.body === "string");
  const body: unknown = JSON.parse(init.body);
  // The relay wants exactly this text.
  assert.equal(JSON.stringify(body), init.body);
  assert.ok(String(url).startsWith(CUSTOMER_IO_RELAY + "/"));
  const path = String(url).slice(CUSTOMER_IO_RELAY.length);
  if (path === "/find") return { find: z.strictObject({ email: z.string() }).parse(body).email };
  if (path === "/person") {
    assert.deepEqual(Object.keys(person.parse(body)), ["id", "by"]);
    return { person: person.parse(body) };
  }
  assert.equal(path, "/stop");
  return { stop: z.strictObject({ cio: z.string() }).parse(body).cio };
}

const json = (status: number, body: unknown) => () => Response.json(body, { status });

/** Everything but an answer from Customer.io: the relay refuses, is out of calls,
 * can't reach it, or isn't there and something else answers. */
export const relayFailures: Record<string, () => Response> = {
  refused: json(403, { error: "caller" }),
  "over the minute": json(429, { error: "minute" }),
  "over the day": json(429, { error: "day" }),
  "without Customer.io": json(502, { error: "unavailable" }),
  gone: () => new Response("Not found", { status: 404 }),
  "gone, with an empty list": json(200, { results: [] }),
  "gone, with a page": () => new Response("<html></html>"),
  "not answering": () => {
    throw new TypeError("fetch failed");
  },
  "a marked search without a list": () => marked(json(404, {})()),
};
