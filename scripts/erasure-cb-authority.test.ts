import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  collectAuthority,
  authorityQueries,
  AUTHORITY_START,
  verifyAuthorityRequery,
} from "./erasure-cb-authority";
import { sha } from "./erasure-cb-model";
import { sequence } from "./erasure-cb-sequence";

const key = "synthetic-authority-key";
const endTime = "2026-03-01T00:00:00.000Z";
const rows = [
  {
    _time: "2026-02-06T00:00:00Z",
    event_time: "2026-02-06T00:00:00Z",
    email: "erase@example.invalid",
    event: "user.deletion_started",
    user_id: 42,
  },
  {
    _time: "2026-02-07T00:00:00Z",
    event_time: "2026-02-07T00:00:00Z",
    email: " ERASE@EXAMPLE.INVALID ",
    event: "user.deletion_started",
    user_id: 42,
  },
  {
    _time: "2026-02-08T00:00:00Z",
    event_time: "2026-02-08T00:00:00Z",
    email: "other@example.invalid",
    event: "user.deletion_started",
    user_id: 43,
  },
  {
    _time: "2026-02-09T00:00:00Z",
    event_time: "2026-02-09T00:00:00Z",
    email: null,
    event: "user.deletion_started",
    user_id: 44,
  },
  {
    _time: "2026-02-10T00:00:00Z",
    event_time: "2026-02-10T00:00:00Z",
    email: "  ",
    event: "user.deletion_started",
    user_id: 45,
  },
];
function tabular(data: Record<string, unknown>[], fields: string[], partial = false) {
  return {
    format: "tabular",
    status: { isPartial: partial, isEstimate: false },
    tables: [
      {
        fields: fields.map((name) => ({ name })),
        columns: fields.map((name) => data.map((row) => row[name])),
      },
    ],
  };
}
function httpFor(
  data: Record<string, unknown>[],
  count = data.length,
  partial = false,
): typeof fetch {
  return (raw, options) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    assert.equal(url.origin, "https://api.axiom.co");
    assert.equal(url.pathname, "/v1/datasets/_apl");
    assert.equal(url.searchParams.get("nocache"), "true");
    assert.equal(options?.method, "POST");
    assert.equal(options?.redirect, "error");
    assert.equal(typeof options?.body, "string");
    const request = z
      .object({ apl: z.string(), startTime: z.string(), endTime: z.string() })
      .parse(JSON.parse(typeof options?.body === "string" ? options.body : "null"));
    assert.equal(request.startTime, AUTHORITY_START);
    assert.equal(request.endTime, endTime);
    assert.ok(request.apl.includes("['unknown.event']"));
    assert.equal(request.apl.includes("message"), false);
    return Promise.resolve(
      Response.json(
        request.apl.includes("summarize row_count")
          ? tabular([{ row_count: count }], ["row_count"])
          : tabular(data, ["_time", "event_time", "email", "event", "user_id"], partial),
      ),
    );
  };
}
async function input() {
  const hmac = await suppressionHmac("erase@example.invalid", key);
  const candidateBytes = JSON.stringify({ version: 2, hmacs: [hmac] }) + "\n";
  return {
    candidateBytes,
    candidateSha: sha(candidateBytes),
    endTime,
    key,
    token: "synthetic-query-token",
  };
}
void test("authority pins api.axiom.co and refuses every alternate host before HTTP", async () => {
  const args = await input();
  let calls = 0;
  const http: typeof fetch = (url, options) => {
    calls++;
    return httpFor(rows)(url, options);
  };
  await sequence(
    ["api.eu.axiom.co", "api.axiom.co.evil.invalid", "https://api.axiom.co", ""],
    async (apiHost) => {
      await assert.rejects(collectAuthority({ ...args, apiHost, http }), /AXIOM_API_HOST_REFUSED/);
    },
  );
  assert.equal(calls, 0);
  const accepted = await collectAuthority({ ...args, apiHost: "api.axiom.co", http });
  assert.equal(accepted.receipt.apiHost, "api.axiom.co");
  assert.equal(calls, 2);
});
void test("authority counts source starts but holds missing completions deterministically", async () => {
  const args = await input();
  const first = await collectAuthority({ ...args, http: httpFor(rows) });
  const second = await collectAuthority({ ...args, http: httpFor(rows.toReversed()) });
  assert.equal(first.authorityBytes, second.authorityBytes);
  verifyAuthorityRequery(first.receipt, second.receipt);
  assert.throws(
    () =>
      verifyAuthorityRequery(first.receipt, { ...second.receipt, authoritySha256: "0".repeat(64) }),
    /AUTHORITY_REQUERY_MISMATCH/,
  );
  assert.equal(first.receipt.authoritySha256, sha(first.authorityBytes));
  assert.equal(first.receipt.rowCount, 5);
  assert.equal(first.receipt.no_email, 2);
  assert.equal(first.receipt.matchedEvents, 2);
  assert.equal(first.receipt.authorityRecords, 0);
  assert.equal(first.authorityBytes.includes("2026-02-07T00:00:00.000Z"), false);
  assert.equal(first.authorityBytes.includes("example.invalid"), false);
  assert.equal(JSON.stringify(first.receipt).includes("example.invalid"), false);
  assert.match(first.authorityBytes, /axiom-query:/);
});
function completed(time = "2026-02-06T01:00:00Z", user_id = 42) {
  return { _time: time, event_time: time, email: null, event: "user.deletion_completed", user_id };
}
void test("one completed episode uses its start, not the later completion", async () => {
  const args = await input();
  const result = await collectAuthority({ ...args, http: httpFor([rows[0] ?? {}, completed()]) });
  assert.deepEqual(JSON.parse(result.authorityBytes).records, [
    {
      hmac: await suppressionHmac("erase@example.invalid", key),
      erasedAt: "2026-02-06T00:00:00.000Z",
      completedAt: "2026-02-06T01:00:00.000Z",
      source: "axiom-completed-deletion-start",
    },
  ]);
  assert.equal(
    Object.values(result.receipt.held).reduce((a, b) => a + b, 0),
    0,
  );
});
void test("retry after a return never moves the erasure date forward", async () => {
  const args = await input();
  // Customer returned February 6 at noon. A February 7 retry must not
  // make that activity look older than the deletion responsible for the tombstone.
  const result = await collectAuthority({
    ...args,
    http: httpFor([rows[0] ?? {}, completed(), rows[1] ?? {}]),
  });
  assert.deepEqual(JSON.parse(result.authorityBytes).records, []);
  assert.equal(result.receipt.held.uncompletedLatestStart, 1);
});
void test("two starts with only the first completed hold when activity cannot be read here", async () => {
  const args = await input();
  const result = await collectAuthority({
    ...args,
    http: httpFor([
      { ...rows[0], event: "user.deletion_started", user_id: 42 },
      completed(),
      { ...rows[1], event: "user.deletion_started", user_id: 42 },
    ]),
  });
  assert.deepEqual(JSON.parse(result.authorityBytes).records, []);
});
void test("a start with no completion never authorizes erasure", async () => {
  const args = await input();
  const result = await collectAuthority({ ...args, http: httpFor(rows.slice(0, 1)) });
  assert.deepEqual(JSON.parse(result.authorityBytes).records, []);
});
void test("ambiguous starts and conflicting or missing user IDs are explicit holds", async () => {
  const args = await input();
  await sequence(
    [
      [[rows[0] ?? {}, rows[1] ?? {}, completed("2026-02-08T00:00:00Z")], "ambiguousStarts"],
      [
        [
          rows[0] ?? {},
          { ...rows[1], user_id: 99 },
          completed(),
          completed("2026-02-08T00:00:00Z", 99),
        ],
        "conflictingUserIds",
      ],
      [[{ ...rows[0], user_id: null }, completed()], "missingUserId"],
      [[rows[0] ?? {}, completed("2026-02-06T01:00:00Z", 99)], "noCompletedDeletion"],
    ] as const,
    async ([data, reason]) => {
      const result = await collectAuthority({ ...args, http: httpFor([...data]) });
      assert.deepEqual(JSON.parse(result.authorityBytes).records, []);
      assert.equal(result.receipt.held[reason], 1);
    },
  );
});
void test("same user and time with different normalized emails are distinct starts and hold", async () => {
  const args = await input();
  const result = await collectAuthority({
    ...args,
    http: httpFor([rows[0] ?? {}, { ...rows[0], email: "another@example.invalid" }, completed()]),
  });
  assert.deepEqual(JSON.parse(result.authorityBytes).records, []);
  assert.equal(result.receipt.held.ambiguousStarts, 1);
});
void test("exact duplicate normalized starts and duplicate completions authorize just one episode", async () => {
  const args = await input();
  const result = await collectAuthority({
    ...args,
    http: httpFor([
      rows[0] ?? {},
      { ...rows[0], email: " ERASE@EXAMPLE.INVALID " },
      completed(),
      completed(),
    ]),
  });
  assert.equal(JSON.parse(result.authorityBytes).records.length, 1);
  assert.equal(result.receipt.held.ambiguousStarts, 0);
});
void test("an extra completion interleaved before the next start cannot complete that later start", async () => {
  const args = await input();
  const result = await collectAuthority({
    ...args,
    http: httpFor([rows[0] ?? {}, completed(), completed("2026-02-06T02:00:00Z"), rows[1] ?? {}]),
  });
  assert.deepEqual(JSON.parse(result.authorityBytes).records, []);
  assert.equal(result.receipt.held.uncompletedLatestStart, 1);
});
void test("completion at the same instant or before start cannot prove completion", async () => {
  const args = await input();
  await sequence(["2026-02-06T00:00:00Z", "2026-02-05T00:00:00Z"], async (time) => {
    const result = await collectAuthority({
      ...args,
      http: httpFor([rows[0] ?? {}, completed(time)]),
    });
    assert.deepEqual(JSON.parse(result.authorityBytes).records, []);
    assert.equal(result.receipt.held.noCompletedDeletion, 1);
  });
});
void test("a completion for a later scrubbed-address retry never closes an earlier unmatched start", async () => {
  const args = await input();
  const result = await collectAuthority({
    ...args,
    http: httpFor([
      rows[0] ?? {},
      { ...rows[1], email: "scrubbed@example.invalid" },
      completed("2026-02-08T00:00:00Z"),
    ]),
  });
  assert.deepEqual(JSON.parse(result.authorityBytes).records, []);
  assert.equal(result.receipt.held.ambiguousStarts, 1);
});
void test("separate completed episodes use the latest completed start, independent of row order", async () => {
  const args = await input();
  const data = [rows[0] ?? {}, completed(), rows[1] ?? {}, completed("2026-02-07T01:00:00Z")];
  const result = await collectAuthority({ ...args, http: httpFor(data) });
  const reversed = await collectAuthority({ ...args, http: httpFor(data.toReversed()) });
  assert.equal(result.authorityBytes, reversed.authorityBytes);
  assert.equal(JSON.parse(result.authorityBytes).records[0].erasedAt, "2026-02-07T00:00:00.000Z");
});
void test("authority refuses incomplete query results and candidate pin drift", async () => {
  const args = await input();
  await assert.rejects(
    collectAuthority({ ...args, http: httpFor(rows, 6) }),
    /AXIOM_RESULT_COUNT_MISMATCH/,
  );
  await assert.rejects(
    collectAuthority({ ...args, http: httpFor(rows, 5, true) }),
    /AXIOM_RESULT_PARTIAL_OR_ESTIMATED/,
  );
  await assert.rejects(
    collectAuthority({ ...args, candidateSha: "0".repeat(64), http: httpFor(rows) }),
    /AUTHORITY_CANDIDATE_PIN_MISMATCH/,
  );
  await assert.rejects(
    collectAuthority({
      ...args,
      http: () => Promise.resolve(new Response("do not echo raw source", { status: 403 })),
    }),
    /AXIOM_QUERY_HTTP_403/,
  );
});
void test("authority refuses invalid timestamps even without email, and rejects out-of-window source times", async () => {
  const args = await input();
  await sequence(
    ["not-a-time", "2026-02-06T12:00:00", "2026-04-01T00:00:00Z"],
    async (event_time) => {
      await assert.rejects(
        collectAuthority({ ...args, http: httpFor([{ ...rows[3], event_time }]) }),
      );
    },
  );
  assert.throws(() => authorityQueries("2026-02-01T00:00:00Z"), /AUTHORITY_RANGE_INVALID/);
});
