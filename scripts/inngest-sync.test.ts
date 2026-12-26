import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BUILDER_DEPLOYMENT_ENVIRONMENT,
  interpretResponse,
  resolveEvent,
  syncApp,
  syncUrl,
  type SyncDeps,
} from "./inngest-sync";

function deps(
  responses: Array<Response | Error>,
  calls: string[] = [],
): SyncDeps & { slept: number[] } {
  const slept: number[] = [];
  return {
    slept,
    fetch: async (input, init) => {
      calls.push(
        `${init?.method ?? "GET"} ${input instanceof Request ? input.url : input.toString()}`,
      );
      const next = responses.shift();
      if (!next) throw new Error("no more responses");
      if (next instanceof Error) throw next;
      return next;
    },
    sleep: async (ms) => {
      slept.push(ms);
    },
    log: () => {},
  };
}

const registered = (modified: boolean) =>
  new Response(JSON.stringify({ message: "Successfully registered", modified }), { status: 200 });

void test("sync URLs are the fixed production origins, never egghead.io", () => {
  assert.equal(syncUrl("egghead-web"), "https://egghead-web.vercel.app/api/inngest");
  assert.equal(syncUrl("course-builder-egghead"), "https://builder.egghead.io/api/inngest");
});

void test("registered needs 200, the SDK's success message and a boolean modified", () => {
  assert.deepEqual(
    interpretResponse(200, JSON.stringify({ message: "Successfully registered", modified: false })),
    {
      kind: "registered",
      status: 200,
      message: "Successfully registered",
      modified: false,
    },
  );
  assert.equal(
    interpretResponse(200, JSON.stringify({ message: "Successfully registered" })).kind,
    "failed",
  );
  assert.equal(interpretResponse(200, "<html>sso</html>").kind, "failed");
  const refused = interpretResponse(
    400,
    JSON.stringify({ message: "Invalid signing key", modified: false, config: "x" }),
  );
  assert.deepEqual(refused, {
    kind: "failed",
    status: 400,
    message: "Invalid signing key",
    retryable: false,
  });
});

void test("a failure message is one short line and carries no other body fields", () => {
  const result = interpretResponse(
    500,
    JSON.stringify({ message: `a\n${"b".repeat(400)}`, secret: "nope" }),
  );
  assert.equal(result.kind, "failed");
  assert.ok(result.message.length <= 201);
  assert.ok(!result.message.includes("\n"));
  assert.ok(!result.message.includes("nope"));
});

void test("retries 5xx and network failures with backoff, then succeeds", async () => {
  const calls: string[] = [];
  const d = deps(
    [new Response("{}", { status: 502 }), new TypeError("fetch failed"), registered(true)],
    calls,
  );
  const result = await syncApp("egghead-web", d, [1, 2, 3]);
  assert.equal(result.kind, "registered");
  assert.deepEqual(d.slept, [1, 2]);
  assert.deepEqual(calls, Array(3).fill("PUT https://egghead-web.vercel.app/api/inngest"));
});

void test("gives up after the last retry", async () => {
  const d = deps([500, 500, 503].map((status) => new Response("{}", { status })));
  const result = await syncApp("course-builder-egghead", d, [1, 2]);
  assert.deepEqual(result, {
    kind: "failed",
    status: 503,
    message: "(no message field)",
    retryable: true,
  });
});

void test("does not retry a 4xx", async () => {
  const d = deps([new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 })]);
  const result = await syncApp("egghead-web", d, [1, 2, 3]);
  assert.equal(result.kind, "failed");
  assert.deepEqual(d.slept, []);
});

const dispatch = (action: string, environment: string, name: string) => ({
  name: "repository_dispatch",
  payload: {
    action,
    client_payload: { environment, project: { name }, url: "https://evil.example" },
  },
});

const sync = (project: string) => ({ kind: "sync", project });

void test("Vercel repository_dispatch: production success or promote of a known project only", () => {
  assert.deepEqual(
    resolveEvent(dispatch("vercel.deployment.success", "production", "egghead-web")),
    sync("egghead-web"),
  );
  assert.deepEqual(
    resolveEvent(dispatch("vercel.deployment.promoted", "production", "course-builder-egghead")),
    sync("course-builder-egghead"),
  );
});

void test("an ignored dispatch says why", () => {
  assert.deepEqual(resolveEvent(dispatch("vercel.deployment.error", "production", "egghead-web")), {
    kind: "ignored",
    reason: 'dispatch type "vercel.deployment.error" is not a Vercel success or promote',
  });
  assert.deepEqual(resolveEvent(dispatch("vercel.deployment.success", "preview", "egghead-web")), {
    kind: "ignored",
    reason: 'Vercel environment "preview" is not production',
  });
  for (const name of ["beta-egghead", "egghead-io-nextjs", "toString"]) {
    assert.deepEqual(resolveEvent(dispatch("vercel.deployment.success", "production", name)), {
      kind: "ignored",
      reason: `Vercel project "${name}" has no Inngest app here`,
    });
  }
  assert.deepEqual(resolveEvent({ name: "repository_dispatch", payload: { action: 7 } }), {
    kind: "ignored",
    reason: "dispatch type (number) is not a Vercel success or promote",
  });
});

const status = (state: string, environment: string) => ({
  name: "deployment_status",
  payload: { deployment_status: { state }, deployment: { environment } },
});

void test("the builder environment is the en-dash label Vercel posts", () => {
  assert.equal(BUILDER_DEPLOYMENT_ENVIRONMENT, "Production \u2013 course-builder-egghead");
  assert.deepEqual(
    resolveEvent(status("success", "Production \u2013 course-builder-egghead")),
    sync("course-builder-egghead"),
  );
});

void test("an ignored deployment_status says why", () => {
  assert.deepEqual(resolveEvent(status("pending", BUILDER_DEPLOYMENT_ENVIRONMENT)), {
    kind: "ignored",
    reason: 'deployment state "pending" is not success',
  });
  for (const environment of [
    "Production - course-builder-egghead",
    "Preview \u2013 course-builder-egghead",
    "Production \u2013 beta-egghead",
  ]) {
    const resolution = resolveEvent(status("success", environment));
    assert.equal(resolution.kind, "ignored");
    assert.ok(
      resolution.kind === "ignored" && resolution.reason.startsWith("deployment environment "),
    );
  }
  assert.deepEqual(resolveEvent({ name: "push", payload: {} }), {
    kind: "ignored",
    reason: 'event "push" is not a deploy event',
  });
});

void test("planted: main must refuse a pull request with a red check", () => {
  assert.fail("planted");
});
