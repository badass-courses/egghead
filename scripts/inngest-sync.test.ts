import assert from "node:assert/strict";
import { test } from "node:test";

import {
  JOB_SYNC_HEADER,
  JOB_SYNC_SETTING,
  jobAddress,
  jobSyncKey,
} from "@egghead/core/job-registration";

import {
  interpretResponse,
  SYNC_HEADER,
  SYNC_SETTING,
  syncApp,
  syncKey,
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

const KEY = "c0".repeat(32);

void test("the script and the apps agree on addresses, header and setting", () => {
  assert.equal(syncUrl("egghead-web"), jobAddress("web"));
  assert.equal(syncUrl("course-builder-egghead"), jobAddress("builder"));
  assert.equal(SYNC_HEADER, JOB_SYNC_HEADER);
  assert.equal(SYNC_SETTING, JOB_SYNC_SETTING);
  for (const value of [undefined, "", "short", KEY, ` ${KEY}\n`, `${KEY}\n${KEY}`]) {
    assert.equal(syncKey({ [SYNC_SETTING]: value }), jobSyncKey({ [JOB_SYNC_SETTING]: value }));
  }
  assert.equal(syncKey({ [SYNC_SETTING]: ` ${KEY}\n` }), KEY);
  assert.equal(syncKey({ [SYNC_SETTING]: `${KEY}\n${KEY}` }), undefined);
});

void test("sends our key with every try, and never logs it or follows a redirect", async () => {
  const sent: Array<[string | null, string | undefined]> = [];
  const lines: string[] = [];
  const answers = [new Response("{}", { status: 502 }), registered(true)];
  const result = await syncApp(
    "egghead-web",
    {
      key: KEY,
      sleep: async () => {},
      log: (line) => {
        lines.push(line);
      },
      fetch: async (_input, init) => {
        sent.push([new Headers(init?.headers).get(SYNC_HEADER), init?.redirect]);
        return answers.shift() ?? Response.error();
      },
    },
    [1],
  );
  assert.equal(result.kind, "registered");
  assert.deepEqual(sent, Array(2).fill([KEY, "manual"]));
  assert.equal(lines.length, 2);
  assert.ok(!lines.join("\n").includes(KEY));
});

void test("never prints our header or its value, whatever comes back", async () => {
  const quoted = `refused: ${SYNC_HEADER.toUpperCase()}: ${KEY.toUpperCase()}`;
  const answers: Array<Response | Error> = [
    new Response(JSON.stringify({ message: quoted }), { status: 403 }),
    new Response(JSON.stringify({ message: `no ${SYNC_HEADER}` }), { status: 403 }),
    // The value alone, and cut off inside the 200 characters that get printed.
    new Response(JSON.stringify({ message: KEY }), { status: 400 }),
    new Response(JSON.stringify({ message: `${"x".repeat(180)}${KEY}` }), { status: 400 }),
    new Response(JSON.stringify({ message: "no", headers: { [SYNC_HEADER]: KEY } }), {
      status: 403,
    }),
    new Response(`<html>${quoted}</html>`, { status: 403 }),
    new Response(`<html>${quoted}</html>`, { status: 200 }),
    new Response(null, { status: 307, headers: { location: `https://example.invalid/?${KEY}` } }),
    new TypeError(`Headers.append: "${KEY}" is an invalid header value.`),
  ];
  const printed = await Promise.all(
    answers.map(async (answer) => {
      const lines: string[] = [];
      const result = await syncApp(
        "egghead-web",
        {
          key: KEY,
          sleep: async () => {},
          log: (line) => {
            lines.push(line);
          },
          fetch: async () => {
            if (answer instanceof Error) throw answer;
            return answer;
          },
        },
        [],
      );
      assert.equal(result.kind, "failed");
      return [...lines, result.message].join("\n");
    }),
  );
  for (const text of printed) {
    assert.match(text, /^egghead-web attempt 1\/1: status=/);
    assert.doesNotMatch(text, /c0c0|x-egghead-job-sync/i);
  }
});

void test("without a key it syncs as before, without the header", async () => {
  const sent: boolean[] = [];
  const result = await syncApp("egghead-web", {
    ...deps([]),
    fetch: async (_input, init) => {
      sent.push(new Headers(init?.headers).has(SYNC_HEADER));
      return registered(true);
    },
  });
  assert.equal(result.kind, "registered");
  assert.deepEqual(sent, [false]);
});
