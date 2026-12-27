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
import { readFile } from "node:fs/promises";
import { railsAccountHmac } from "./erasure-cb-deletion-log";
import {
  axiomAuthoritySchema,
  AUTHORITY_API_HOST,
  AUTHORITY_ROW_LIMIT,
  canonicalAuthorityBytes,
  custodyEraseRecordSchema,
  CUSTODY_EVIDENCE_CLOCK_SKEW_MS,
  custodyEraseRecordSchemaAt,
  authoritySchema,
  parseCompletedAuthority,
} from "./erasure-cb-authority-contract";
import { mergeCustodyAuthority } from "./erasure-cb-custody-authority";
import {
  fixtureCustodyRecord,
  fixtureCustodyBytes,
  fixtureRehashedCustodyRecord,
  FIXTURE_VALIDATION_NOW,
} from "./fixtures/erasure-cb/custody-authority";

const key = "synthetic-authority-key";
function golden(file: string) {
  return readFile(new URL("fixtures/erasure-cb/authority-golden/" + file, import.meta.url), "utf8");
}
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
    assert.equal(url.origin, "https://us-east-1.aws.edge.axiom.co");
    assert.equal(url.pathname, "/v1/query/_apl");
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
void test("authority pins its region's address and refuses every alternate host before HTTP", async () => {
  const args = await input();
  let calls = 0;
  const http: typeof fetch = (url, options) => {
    calls++;
    // The receipt says where the query went, so the two must be the same.
    assert.equal(new URL(z.string().parse(url)).host, AUTHORITY_API_HOST);
    return httpFor(rows)(url, options);
  };
  await sequence(
    [
      "api.axiom.co",
      "eu-central-1.aws.edge.axiom.co",
      "us-east-1.aws.edge.axiom.co.evil.invalid",
      "https://us-east-1.aws.edge.axiom.co",
      "",
    ],
    async (apiHost) => {
      await assert.rejects(collectAuthority({ ...args, apiHost, http }), /AXIOM_API_HOST_REFUSED/);
    },
  );
  assert.equal(calls, 0);
  const accepted = await collectAuthority({
    ...args,
    apiHost: "us-east-1.aws.edge.axiom.co",
    http,
  });
  assert.equal(accepted.receipt.apiHost, "us-east-1.aws.edge.axiom.co");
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
function started(time: string, email: string | null, user_id = 42) {
  return { _time: time, event_time: time, email, event: "user.deletion_started", user_id };
}
const day = (time: string) => `2026-02-06T${time}Z`;
const own = "erase@example.invalid";
const scrambled = "user_42_0a1b2c3d@example.com";
async function dated(data: Record<string, unknown>[]) {
  const args = await input();
  const result = await collectAuthority({ ...args, http: httpFor(data) });
  const reversed = await collectAuthority({ ...args, http: httpFor(data.toReversed()) });
  assert.equal(result.authorityBytes, reversed.authorityBytes, "row order changes nothing");
  const authority = axiomAuthoritySchema.parse(JSON.parse(result.authorityBytes));
  return { authority, record: authority.records[0], held: authority.receipt.held };
}

void test("two starts less than a second apart are one deletion, from the first", async () => {
  await sequence(["10:00:00.122", "10:00:01.120"], async (second) => {
    const { record } = await dated([
      started(day("10:00:00.121"), own),
      started(day(second), own),
      completed(day("10:00:02.483")),
    ]);
    assert.equal(record?.erasedAt, day("10:00:00.121"));
    assert.equal(record?.completedAt, day("10:00:02.483"));
  });
  const apart = await dated([
    started(day("10:00:00.121"), own),
    started(day("10:00:01.121"), own),
    completed(day("10:00:02.483")),
  ]);
  assert.equal(apart.record, undefined);
  assert.equal(apart.held.ambiguousStarts, 1);
});
void test("starts a moment apart, each a little after the last, don't run together", async () => {
  // Counted from the first: the third is over a second later, so it's another one.
  const { record, held } = await dated([
    started(day("10:00:00.000"), own),
    started(day("10:00:00.900"), own),
    started(day("10:00:01.800"), own),
    completed(day("10:00:03.000")),
  ]);
  assert.equal(record, undefined);
  assert.equal(held.ambiguousStarts, 1);
});
void test("the same two starts for two accounts stay two, and hold", async () => {
  const { record, held } = await dated([
    started(day("10:00:00.121"), own),
    started(day("10:00:00.122"), own, 43),
    completed(day("10:00:00.483")),
    completed(day("10:00:00.484"), 43),
  ]);
  assert.equal(record, undefined);
  assert.equal(held.conflictingUserIds, 1);
});
void test("deleting the scrambled account again doesn't take the first date away", async () => {
  // The log of a real account, with other days: both deletions started twice.
  const { record } = await dated([
    started(day("22:54:48.121"), own),
    started(day("22:54:48.122"), own),
    completed(day("22:54:48.483")),
    started(day("22:56:02.172"), scrambled),
    started(day("22:56:02.172"), scrambled),
    completed(day("22:56:02.608")),
  ]);
  assert.ok(record);
  const { hmac: _hmac, account, ...times } = record;
  assert.equal(account, railsAccountHmac("42", key));
  assert.deepEqual(times, {
    erasedAt: day("22:54:48.121"),
    completedAt: day("22:54:48.483"),
    firstStartedAt: day("22:54:48.121"),
    lastCompletedAt: day("22:56:02.608"),
    source: "axiom-completed-deletion-start",
  });
});
void test("a later deletion under any other address still holds", async () => {
  await sequence(
    [
      "another@example.invalid",
      // Scrambled, but another account's.
      "user_43_0a1b2c3d@example.com",
      "user_42_0a1b2c3@example.com",
      "User_42_0a1b2c3d@example.com",
      null,
    ],
    async (later) => {
      const { record, held, authority } = await dated([
        started(day("10:00:00"), own),
        completed(day("10:00:01")),
        started(day("11:00:00"), later),
        completed(day("11:00:01")),
      ]);
      assert.equal(record, undefined, String(later));
      assert.equal(held.ambiguousStarts, 1);
      assert.equal(authority.heldByAddress.length, 1);
    },
  );
});
void test("an unfinished later deletion holds, even under the scrambled address", async () => {
  const { record, held } = await dated([
    started(day("10:00:00"), own),
    completed(day("10:00:01")),
    started(day("11:00:00"), scrambled),
  ]);
  assert.equal(record, undefined);
  assert.equal(held.uncompletedLatestStart, 1);
});
void test("a new deletion that starts before both workers of the last one are done holds", async () => {
  const first = [
    started(day("10:00:00.000"), own),
    started(day("10:00:00.005"), own),
    completed(day("10:00:02.000")),
  ];
  // On its own, one completion for two workers is normal.
  assert.equal((await dated(first)).record?.erasedAt, day("10:00:00.000"));
  // The second worker's completion looks like the end of the new deletion.
  const { record, held } = await dated([
    ...first,
    started(day("10:05:00.000"), own),
    completed(day("10:05:01.000")),
  ]);
  assert.equal(record, undefined);
  assert.equal(held.ambiguousStarts, 1);
  // With both of them done, the new one is a deletion of its own.
  const after = await dated([
    ...first,
    completed(day("10:00:02.010")),
    started(day("10:05:00.000"), own),
    completed(day("10:05:01.000")),
  ]);
  assert.equal(after.record?.erasedAt, day("10:05:00.000"));
  // A run on the scrambled account in between doesn't hide the missing worker.
  const hidden = await dated([
    ...first,
    started(day("10:00:03.000"), scrambled),
    completed(day("10:00:04.000")),
    started(day("10:05:00.000"), own),
    completed(day("10:05:01.000")),
  ]);
  assert.equal(hidden.record, undefined);
  assert.equal(hidden.held.ambiguousStarts, 1);
  // Nor does the end of a deletion that started before the log begins.
  const older = await dated([
    completed(day("09:00:00.000")),
    ...first,
    started(day("10:00:03.000"), scrambled),
    completed(day("10:00:04.000")),
    started(day("10:05:00.000"), own),
    completed(day("10:05:01.000")),
  ]);
  assert.equal(older.record, undefined);
  assert.equal(older.held.ambiguousStarts, 1);
});
void test("an account deleted twice without an address says when the first one ended", async () => {
  const { authority } = await dated([
    started(day("10:00:00.000"), null),
    completed(day("10:00:02.000")),
    started(day("12:00:00.000"), null),
    completed(day("12:00:03.000")),
  ]);
  assert.deepEqual(authority.withoutAddress, [
    {
      account: railsAccountHmac("42", key),
      firstStartedAt: day("10:00:00.000"),
      firstCompletedAt: day("10:00:02.000"),
      lastCompletedAt: day("12:00:03.000"),
    },
  ]);
});
void test("the same address again within a minute of the last completion holds", async () => {
  // It could be the second worker, slow to start, or somebody who came back.
  const again = (start: string, end: string) =>
    dated([
      started(day("10:00:00.000"), own),
      completed(day("10:00:01.200")),
      started(day(start), own),
      completed(day(end)),
    ]);
  const slow = await again("10:00:01.300", "10:00:02.000");
  assert.equal(slow.record, undefined);
  assert.equal(slow.held.ambiguousStarts, 1);
  assert.equal((await again("10:01:01.199", "10:01:02.000")).record, undefined);
  const later = await again("10:01:01.200", "10:01:02.000");
  assert.equal(later.record?.erasedAt, day("10:01:01.200"));
});
void test("a real return and second deletion keeps the later date, and says when the first began", async () => {
  const { record } = await dated([
    started(day("10:00:00"), own),
    completed(day("10:00:01")),
    started(day("20:00:00"), own),
    completed(day("20:00:01")),
  ]);
  assert.equal(record?.erasedAt, `${day("20:00:00").slice(0, -1)}.000Z`);
  assert.equal(record?.firstStartedAt, `${day("10:00:00").slice(0, -1)}.000Z`);
});
void test("a deletion logged without an address is listed by account, and dates nobody here", async () => {
  const { authority, held } = await dated([
    started(day("10:00:00.000"), null),
    started(day("10:00:00.001"), null),
    completed(day("10:00:02.000")),
    // Not finished, so not listed.
    started(day("12:00:00.000"), null, 43),
    // One start with an address rules the account out.
    started(day("12:00:00.000"), null, 44),
    completed(day("12:00:01.000"), 44),
    started(day("13:00:00.000"), "another@example.invalid", 44),
    completed(day("13:00:01.000"), 44),
  ]);
  assert.deepEqual(authority.records, []);
  assert.equal(held.noCompletedDeletion, 1);
  assert.deepEqual(authority.heldByAddress, [], "the log never names this address");
  assert.deepEqual(authority.withoutAddress, [
    {
      account: railsAccountHmac("42", key),
      firstStartedAt: day("10:00:00.000"),
      firstCompletedAt: day("10:00:02.000"),
      lastCompletedAt: day("10:00:02.000"),
    },
  ]);
  assert.equal(authority.receipt.withoutAddress, 1);
});
void test("exactly 1,000 rows are read whole, and an answer as long as the limit is refused", async () => {
  const args = await input();
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => completed(day("10:00:00"), index + 100));
  const thousand = await collectAuthority({
    ...args,
    http: httpFor([started(day("09:00:00"), own), ...many(998), completed(day("09:00:01"))]),
  });
  assert.equal(thousand.receipt.rowCount, 1000);
  assert.equal(thousand.receipt.authorityRecords, 1);
  assert.match(thousand.receipt.apl, /\n\| limit 50000$/);
  assert.doesNotMatch(thousand.receipt.countApl, /limit/);
  const limit = many(AUTHORITY_ROW_LIMIT);
  // Cut off, whatever the count says: both agree, or the count saw more or fewer.
  await sequence([AUTHORITY_ROW_LIMIT, AUTHORITY_ROW_LIMIT + 1, 5], async (count) => {
    await assert.rejects(collectAuthority({ ...args, http: httpFor(limit, count) }), {
      code: "AXIOM_RESULT_AT_ROW_LIMIT",
    });
  });
});

void test("one completed episode uses its start, not the later completion", async () => {
  const args = await input();
  const result = await collectAuthority({ ...args, http: httpFor([rows[0] ?? {}, completed()]) });
  assert.deepEqual(JSON.parse(result.authorityBytes).records, [
    {
      hmac: await suppressionHmac("erase@example.invalid", key),
      account: railsAccountHmac("42", key),
      erasedAt: "2026-02-06T00:00:00.000Z",
      completedAt: "2026-02-06T01:00:00.000Z",
      firstStartedAt: "2026-02-06T00:00:00.000Z",
      lastCompletedAt: "2026-02-06T01:00:00.000Z",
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

void test("collector and receipt bytes match the committed golden files", async () => {
  const args = await input();
  const result = await collectAuthority({
    ...args,
    http: httpFor([
      rows[0] ?? {},
      completed(),
      started("2026-02-07T00:00:00Z", null, 43),
      completed("2026-02-07T00:00:02Z", 43),
    ]),
  });
  assert.equal(args.candidateBytes, await golden("collector.candidates.golden"));
  assert.equal(result.authorityBytes, await golden("collector.authority.golden"));
  assert.equal(canonicalAuthorityBytes(result.receipt), await golden("collector.receipt.golden"));
});

async function mixed(
  data: Record<string, unknown>[],
  records: Parameters<typeof fixtureCustodyBytes>[0],
) {
  const args = await input();
  const bytes = fixtureCustodyBytes(records);
  const result = await collectAuthority({
    ...args,
    http: httpFor(data),
    custody: { bytes, sha256: sha(bytes) },
  });
  const parsed = parseCompletedAuthority(result.authorityBytes);
  assert.ok(parsed.version === 3);
  return { ...result, parsed };
}
void test("default authority schema captures one fresh instant per parse rather than caching its first clock", async (t) => {
  const hmac = await suppressionHmac("erase@example.invalid", key);
  const result = await mixed([], [fixtureCustodyRecord(hmac)]);
  let reads = 0;
  t.mock.method(Date, "now", () => {
    reads++;
    return Date.parse(FIXTURE_VALIDATION_NOW) + reads;
  });
  authoritySchema.parse(JSON.parse(result.authorityBytes));
  assert.equal(reads, 1);
  authoritySchema.parse(JSON.parse(result.authorityBytes));
  assert.equal(reads, 2);
});
void test("collector and nested mixed validators reuse the injected instant without reading the wall clock", async (t) => {
  const now = Date.parse(FIXTURE_VALIDATION_NOW);
  const args = await input();
  const record = fixtureCustodyRecord(await suppressionHmac("erase@example.invalid", key), {}, now);
  const bytes = fixtureCustodyBytes([record]);
  t.mock.method(Date, "now", () => {
    throw new Error("unexpected wall clock read");
  });
  const result = await collectAuthority({
    ...args,
    validationNowMs: now,
    http: httpFor([]),
    custody: { bytes, sha256: sha(bytes) },
  });
  assert.equal(parseCompletedAuthority(result.authorityBytes, now).records.length, 1);
});
void test("custody evidence clock bound accepts exactly the named skew but rejects one millisecond later", () => {
  const now = Date.parse(FIXTURE_VALIDATION_NOW);
  assert.equal(CUSTODY_EVIDENCE_CLOCK_SKEW_MS, 60_000);
  const time = new Date(now + CUSTODY_EVIDENCE_CLOCK_SKEW_MS).toISOString();
  const record = fixtureCustodyRecord(
    "a".repeat(64),
    {
      completionBasis: "run-start-lower-bound",
      erasedAt: "2026-02-05T23:59:00.000Z",
      completedAt: new Date(now + CUSTODY_EVIDENCE_CLOCK_SKEW_MS + 1000).toISOString(),
      checksCompletedAt: new Date(now + CUSTODY_EVIDENCE_CLOCK_SKEW_MS + 2000).toISOString(),
      timeEvidence: [
        {
          source: "cloudtrail-execute-command",
          recordedAt: "2026-02-06T00:00:00.000Z",
          receiptSha256: "1".repeat(64),
        },
        { source: "issued-command", recordedAt: time, receiptSha256: "2".repeat(64) },
      ],
    },
    now,
  );
  assert.ok(custodyEraseRecordSchemaAt(now).safeParse(record).success);
  const late = fixtureRehashedCustodyRecord({
    ...record,
    timeEvidence: record.timeEvidence.map((item) =>
      item.source === "issued-command"
        ? Object.assign({}, item, {
            recordedAt: new Date(now + CUSTODY_EVIDENCE_CLOCK_SKEW_MS + 1).toISOString(),
          })
        : item,
    ),
  });
  assert.throws(() => custodyEraseRecordSchemaAt(now).parse(late), {
    message: /CUSTODY_EVIDENCE_FUTURE/,
  });
});
void test("custody-only authority supplies a time with source and basis counts", async () => {
  const hmac = await suppressionHmac("erase@example.invalid", key);
  const record = fixtureCustodyRecord(hmac);
  const result = await mixed([], [record]);
  assert.deepEqual(result.parsed.records, [record]);
  assert.deepEqual(result.parsed.receipt.authoritySources, {
    axiomCompletedDeletionStart: 0,
    custodyEraseReceipt: 1,
  });
  assert.deepEqual(result.parsed.receipt.custodyTimeBases, {
    emittedCompletion: 1,
    runStartLowerBound: 0,
  });
  assert.equal(result.parsed.receipt.held.ERASURE_TIME_UNKNOWN, 0);
});
void test("post-erase flags, clean markers, unknown fields, pins and receipt hashes are strict", async () => {
  const args = await input();
  const record = fixtureCustodyRecord(await suppressionHmac("erase@example.invalid", key));
  for (const name of Object.keys(record.postErase)) {
    assert.equal(
      custodyEraseRecordSchema.safeParse(
        fixtureRehashedCustodyRecord({
          ...record,
          postErase: { ...record.postErase, [name]: false },
        }),
      ).success,
      false,
    );
    const missing = Object.fromEntries(
      Object.entries(record.postErase).filter(([flag]) => flag !== name),
    );
    assert.equal(
      custodyEraseRecordSchema.safeParse(
        fixtureRehashedCustodyRecord({ ...record, postErase: missing }),
      ).success,
      false,
    );
  }
  for (const invalid of [
    { ...record, phaseBClean: false },
    { ...record, customerIoClean: false },
    { ...record, rawUserId: "not-allowed" },
    { ...record, email: "not-allowed" },
    { ...record, postErase: { ...record.postErase, can_contact: false } },
  ])
    assert.equal(
      custodyEraseRecordSchema.safeParse(fixtureRehashedCustodyRecord(invalid)).success,
      false,
    );
  assert.equal(
    custodyEraseRecordSchema.safeParse({ ...record, receiptSha256: "0".repeat(64) }).success,
    false,
  );
  const base = await collectAuthority({ ...args, http: httpFor([]) });
  const axiom = axiomAuthoritySchema.parse(JSON.parse(base.authorityBytes));
  const bytes = fixtureCustodyBytes([record]);
  assert.throws(
    () =>
      mergeCustodyAuthority({
        axiom,
        candidateBytes: args.candidateBytes,
        custodyBytes: bytes,
        custodySha256: "0".repeat(64),
      }),
    /CUSTODY_RECEIPT_PIN_MISMATCH/,
  );
  const duplicate = fixtureCustodyBytes([record, record]);
  assert.throws(() =>
    mergeCustodyAuthority({
      axiom,
      candidateBytes: args.candidateBytes,
      custodyBytes: duplicate,
      custodySha256: sha(duplicate),
    }),
  );
  const outside = fixtureCustodyBytes([fixtureCustodyRecord("0".repeat(64))]);
  assert.throws(
    () =>
      mergeCustodyAuthority({
        axiom,
        candidateBytes: args.candidateBytes,
        custodyBytes: outside,
        custodySha256: sha(outside),
      }),
    /CUSTODY_RECEIPT_OUTSIDE_CANDIDATES/,
  );
});
void test("disagreeing completions hold; tolerance never advances the Axiom activity boundary", async () => {
  const hmac = await suppressionHmac("erase@example.invalid", key);
  const conflict = await mixed(
    [rows[0] ?? {}, completed("2026-02-06T01:01:00Z")],
    [fixtureCustodyRecord(hmac)],
  );
  assert.deepEqual(conflict.parsed.records, []);
  assert.equal(conflict.parsed.receipt.held.AUTHORITY_SOURCE_CONFLICT, 1);
  const agrees = await mixed(
    [rows[0] ?? {}, completed("2026-02-06T01:00:00.500Z")],
    [fixtureCustodyRecord(hmac)],
  );
  assert.equal(agrees.parsed.records[0]?.erasedAt, "2026-02-06T00:00:00.000Z");
  assert.equal(agrees.parsed.records[0]?.source, "axiom-completed-deletion-start");
});
void test("lower bound uses earliest corroboration, keeps earlier activity visible and rejects a later contradiction", async () => {
  const hmac = await suppressionHmac("erase@example.invalid", key);
  const record = fixtureCustodyRecord(hmac, {
    completionBasis: "run-start-lower-bound",
    completedAt: null,
    erasedAt: "2026-02-05T23:58:00.000Z",
    timeEvidence: [
      {
        source: "issued-command",
        recordedAt: "2026-02-05T23:59:10.000Z",
        receiptSha256: "1".repeat(64),
      },
      {
        source: "cloudtrail-execute-command",
        recordedAt: "2026-02-05T23:59:00.000Z",
        receiptSha256: "2".repeat(64),
      },
    ],
  });
  const earlier = await mixed([rows[0] ?? {}, completed()], [record]);
  assert.equal(earlier.parsed.records[0]?.erasedAt, record.erasedAt);
  assert.equal(earlier.parsed.receipt.custodyTimeBases.runStartLowerBound, 1);
  const contradiction = fixtureCustodyRecord(hmac, {
    completionBasis: "run-start-lower-bound",
    completedAt: null,
    erasedAt: "2026-02-06T00:00:02.000Z",
    timeEvidence: [
      {
        source: "issued-command",
        recordedAt: "2026-02-06T00:01:02.000Z",
        receiptSha256: "1".repeat(64),
      },
    ],
  });
  const held = await mixed([rows[0] ?? {}, completed()], [contradiction]);
  assert.deepEqual(held.parsed.records, []);
  assert.equal(held.parsed.receipt.held.AUTHORITY_SOURCE_CONFLICT, 1);
});
void test("a readback upper-bound receipt overrides otherwise valid Axiom authority with a hold", async () => {
  const hmac = await suppressionHmac("erase@example.invalid", key);
  const result = await mixed(
    [rows[0] ?? {}, completed()],
    [fixtureCustodyRecord(hmac, { completionBasis: "readback-upper-bound", completedAt: null })],
  );
  assert.equal(result.parsed.sources.axiom.records.length, 1);
  assert.deepEqual(result.parsed.records, []);
  assert.equal(result.parsed.receipt.held.CUSTODY_ERASURE_TIME_UNPROVEN, 1);
  assert.deepEqual(result.parsed.receipt.authoritySources, {
    axiomCompletedDeletionStart: 0,
    custodyEraseReceipt: 0,
  });
});
void test("readback upper bounds are represented but never authorize a time", async () => {
  const hmac = await suppressionHmac("erase@example.invalid", key);
  const result = await mixed(
    [],
    [fixtureCustodyRecord(hmac, { completionBasis: "readback-upper-bound", completedAt: null })],
  );
  assert.deepEqual(result.parsed.records, []);
  assert.equal(result.parsed.receipt.held.CUSTODY_ERASURE_TIME_UNPROVEN, 1);
});
