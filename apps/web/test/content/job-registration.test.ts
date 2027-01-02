import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * The real route and the real SDK, with a stand-in for Inngest: what an app
 * registers is always its one address, whatever address was called.
 */
const ADDRESS = "https://egghead-web.vercel.app/api/inngest";

const h = vi.hoisted(() => ({
  /** Registrations as Inngest would receive them. */
  registered: new Array<unknown>(),
  /** Requests as the SDK receives them. */
  seen: new Array<unknown>(),
  quiet: () => undefined,
}));

vi.mock("../../src/inngest/config", async () => {
  const { Inngest } = await import("inngest");
  const client = new Inngest({
    id: "probe",
    isDev: false,
    logger: { info: h.quiet, warn: h.quiet, error: h.quiet, debug: h.quiet },
    fetch: async (_url: unknown, init?: RequestInit) => {
      h.registered.push(JSON.parse(typeof init?.body === "string" ? init.body : "null"));
      return Response.json({ ok: true, status: 200, modified: true });
    },
  });
  const job = client.createFunction({ id: "one" }, { event: "a/b" }, async () => "ran");
  return { inngestConfig: { client, functions: [job] } };
});

vi.mock("inngest/next", async (original) => {
  const real = await original<typeof import("inngest/next")>();
  return {
    serve: (options: Parameters<typeof real.serve>[0]) => {
      const handlers = real.serve(options);
      const noted =
        (handler: typeof handlers.PUT): typeof handlers.PUT =>
        (request, response) => {
          h.seen.push(request);
          return handler(request, response);
        };
      return {
        GET: noted(handlers.GET),
        POST: noted(handlers.POST),
        PUT: noted(handlers.PUT),
      };
    },
  };
});

const call = (method: string, url: string, headers: Record<string, string> = {}, body?: string) =>
  new NextRequest(url, {
    method,
    headers: { host: new URL(url).host, ...headers },
    ...(body === undefined ? {} : { body }),
  });

beforeEach(() => {
  vi.resetModules();
  h.registered.length = 0;
  h.seen.length = 0;
  vi.stubEnv("INNGEST_SIGNING_KEY", "signkey-test-" + "ab".repeat(32));
  vi.stubEnv("INNGEST_SERVE_HOST", undefined);
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([
  ["its own address", ADDRESS],
  ["a query", `${ADDRESS}?deployId=old&fnId=other&probe=trust&a=b`],
  ["another host", "https://elsewhere.example.invalid/api/inngest"],
  ["another ending", `${ADDRESS}.rsc`],
  ["a slash at the end and a port", "https://elsewhere.example.invalid:8443/api/inngest/?x=1"],
])("registers its one address when called on %s", async (_name, url) => {
  const { PUT } = await import("../../src/app/api/inngest/route");
  const response = await PUT(call("PUT", url), undefined);
  expect(await response.json()).toEqual({ message: "Successfully registered", modified: true });
  expect(h.registered).toEqual([
    expect.objectContaining({
      url: ADDRESS,
      functions: [
        expect.objectContaining({
          steps: {
            step: expect.objectContaining({
              runtime: { type: "http", url: `${ADDRESS}?fnId=probe-one&stepId=step` },
            }),
          },
        }),
      ],
    }),
  ]);
});

it("takes nothing else from the request either", async () => {
  const { PUT } = await import("../../src/app/api/inngest/route");
  const elsewhere = "https://elsewhere.example.invalid/api/inngest";
  const headers = { "x-inngest-sync-kind": "in_band", "x-inngest-server-kind": "dev" };
  const response = await PUT(
    call("PUT", elsewhere, headers, JSON.stringify({ url: elsewhere })),
    undefined,
  );
  expect(response.status).toBe(200);
  expect(h.registered).toEqual([expect.objectContaining({ url: ADDRESS })]);
  const [request] = h.seen;
  if (!(request instanceof Request)) throw new Error("The SDK saw no request");
  expect([request.url, [...request.headers]]).toEqual([ADDRESS, []]);
});

it("hands job calls and the status page over as they came", async () => {
  const { GET, POST } = await import("../../src/app/api/inngest/route");
  const run = call("POST", `${ADDRESS}?fnId=probe-one&stepId=step`, {}, "{}");
  const look = call("GET", "https://elsewhere.example.invalid/api/inngest?a=b");
  // Without Inngest's signature both are refused, as before.
  expect((await POST(run, undefined)).status).toBe(401);
  expect((await GET(look, undefined)).status).toBe(401);
  expect(h.seen[0]).toBe(run);
  expect(h.seen[1]).toBe(look);
  expect(h.registered).toEqual([]);
});

/** As Next hands a request to a route: every method bound to the original. */
const asNextDoes = (request: NextRequest) =>
  new Proxy(request, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

it("off live, hands the incoming request over untouched", async () => {
  vi.stubEnv("VERCEL_ENV", undefined);
  // The website's route is closed on a preview of its own, so this is the local case.
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  const { PUT } = await import("../../src/app/api/inngest/route");
  const request = asNextDoes(call("PUT", "http://localhost:3008/api/inngest"));
  expect(() => new NextRequest(request)).toThrow();
  const response = await PUT(request, undefined);
  expect(await response.json()).toEqual({ message: "Successfully registered", modified: true });
  expect(h.seen[0]).toBe(request);
  expect(h.registered).toEqual([
    expect.objectContaining({ url: "http://localhost:3008/api/inngest" }),
  ]);
});

it("on live, copes with the request as Next hands it over", async () => {
  const { PUT } = await import("../../src/app/api/inngest/route");
  const request = asNextDoes(call("PUT", "https://elsewhere.example.invalid/api/inngest"));
  expect((await PUT(request, undefined)).status).toBe(200);
  expect(h.registered).toEqual([expect.objectContaining({ url: ADDRESS })]);
});

it("still answers 404 on beta", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  const { PUT } = await import("../../src/app/api/inngest/route");
  expect((await PUT(call("PUT", ADDRESS), undefined)).status).toBe(404);
  expect(h.seen).toEqual([]);
});
