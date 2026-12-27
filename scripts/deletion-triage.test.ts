import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { classifyDeletion, type DeletionFacts, triageDeletions } from "./deletion-triage";

const now = Date.parse("2030-03-01T12:00:00Z");
const facts: DeletionFacts = {
  requestId: "req_001",
  accountIds: ["acct_001"],
  ownAddressProven: true,
  planStatuses: [],
  paymentCoversAfterRequest: false,
  openDispute: false,
  teamOwner: false,
  teamManager: false,
  teamSeat: false,
  ownsCourse: false,
  ownsWorkshop: false,
  ownsLifetimeMembership: false,
  ownsGift: false,
  instructor: false,
  publishedAuthor: false,
  pendingAddressChange: false,
  previouslyDeleted: false,
  previouslyBlocked: false,
  previouslyRestored: false,
  signedInAfterRequest: false,
  purchasedAfterRequest: false,
  contactedSupportAfterRequest: false,
  usedSiteAfterRequest: false,
  millisecondsFromLastPurchaseToRequest: "none",
  failedCardsBeforeRequest: 0,
  factsCollectedAt: "2030-03-01T12:00:00Z",
};

const plain = {
  requestId: "req_001",
  accountIds: ["acct_001"],
  factsCollectedAt: facts.factsCollectedAt,
  classification: "plain",
  reasons: [],
};

function expectRead(row: unknown, reasons: string[]) {
  const result = classifyDeletion(row, now);
  assert.equal(result.classification, "read");
  assert.deepEqual(result.reasons, reasons);
}

void test("complete clear facts, including exactly 24 hours old, are plain", () => {
  assert.deepEqual(classifyDeletion(facts, now), plain);
  assert.deepEqual(
    classifyDeletion(
      {
        ...facts,
        factsCollectedAt: "2030-02-28T12:00:00.000Z",
        millisecondsFromLastPurchaseToRequest: 3_600_001,
        failedCardsBeforeRequest: 1,
        planStatuses: ["canceled", "incomplete_expired"],
      },
      now,
    ),
    { ...plain, factsCollectedAt: "2030-02-28T12:00:00.000Z" },
  );
});

const cases: [Partial<DeletionFacts>, string][] = [
  [{ ownAddressProven: false }, "addressUnproven"],
  [{ accountIds: [] }, "noAccount"],
  [{ accountIds: ["acct_001", "acct_002"] }, "multipleAccounts"],
  [{ planStatuses: ["active"] }, "plan_active"],
  [{ planStatuses: ["trialing"] }, "plan_trialing"],
  [{ planStatuses: ["past_due"] }, "plan_past_due"],
  [{ planStatuses: ["unpaid"] }, "plan_unpaid"],
  [{ planStatuses: ["paused"] }, "plan_paused"],
  [{ planStatuses: ["incomplete"] }, "plan_incomplete"],
  [{ paymentCoversAfterRequest: true }, "paymentCoversAfterRequest"],
  [{ openDispute: true }, "openDispute"],
  [{ teamOwner: true }, "teamOwner"],
  [{ teamManager: true }, "teamManager"],
  [{ teamSeat: true }, "teamSeat"],
  [{ ownsCourse: true }, "ownsCourse"],
  [{ ownsWorkshop: true }, "ownsWorkshop"],
  [{ ownsLifetimeMembership: true }, "ownsLifetimeMembership"],
  [{ ownsGift: true }, "ownsGift"],
  [{ instructor: true }, "instructor"],
  [{ publishedAuthor: true }, "publishedAuthor"],
  [{ pendingAddressChange: true }, "pendingAddressChange"],
  [{ previouslyDeleted: true }, "previouslyDeleted"],
  [{ previouslyBlocked: true }, "previouslyBlocked"],
  [{ previouslyRestored: true }, "previouslyRestored"],
  [{ signedInAfterRequest: true }, "signedInAfterRequest"],
  [{ purchasedAfterRequest: true }, "purchasedAfterRequest"],
  [{ contactedSupportAfterRequest: true }, "contactedSupportAfterRequest"],
  [{ usedSiteAfterRequest: true }, "usedSiteAfterRequest"],
  [{ millisecondsFromLastPurchaseToRequest: 0 }, "purchaseWithinHour"],
  [{ millisecondsFromLastPurchaseToRequest: 3_600_000 }, "purchaseWithinHour"],
  [{ failedCardsBeforeRequest: 2 }, "multipleFailedCards"],
  [{ factsCollectedAt: "2030-02-28T11:59:59.999Z" }, "staleFacts"],
];

for (const [patch, reason] of cases) {
  void test(`read for ${reason} alone (${JSON.stringify(patch)})`, () => {
    expectRead({ ...facts, ...patch }, [reason]);
  });
}

for (const key of Object.keys(facts)) {
  void test(`missing or unreadable ${key} cannot be plain`, () => {
    const { [key]: omitted, ...rest }: Record<string, unknown> = facts;
    assert.ok(omitted !== undefined);
    const expected =
      key === "ownAddressProven" ? ["addressUnproven", "invalidFacts"] : ["invalidFacts"];
    expectRead(rest, expected);
    for (const value of [null, undefined, NaN, {}, "false"]) {
      expectRead({ ...facts, [key]: value }, expected);
    }
  });
}

void test("reject impossible timestamps, malformed lists and numeric lookalikes", () => {
  for (const factsCollectedAt of [
    "2030-02-29T00:00:00Z",
    "2030-03-01",
    "2030-03-01T12:00:00.001Z",
    "2030-03-01T12:00:00",
    "yesterday",
  ]) {
    expectRead({ ...facts, factsCollectedAt }, ["invalidFacts"]);
  }
  for (const value of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1, "0"]) {
    expectRead({ ...facts, failedCardsBeforeRequest: value }, ["invalidFacts"]);
    expectRead({ ...facts, millisecondsFromLastPurchaseToRequest: value }, ["invalidFacts"]);
  }
  for (const planStatuses of [["unknown"], [null], [42]]) {
    expectRead({ ...facts, planStatuses }, ["invalidFacts"]);
  }
  expectRead({ ...facts, accountIds: [""] }, ["invalidFacts"]);
  expectRead({ ...facts, accountIds: ["req_001"] }, ["invalidFacts"]);
  expectRead({ ...facts, accountIds: ["acct_001", "acct_001"] }, ["invalidFacts"]);
  expectRead({ ...facts, accountIds: ["acct_001", "acct_002", null] }, [
    "multipleAccounts",
    "invalidFacts",
  ]);
  for (const clock of [NaN, Infinity]) {
    assert.deepEqual(classifyDeletion(facts, clock).reasons, ["invalidFacts"]);
  }
});

void test("inherited fields cannot supply missing evidence or add reasons", () => {
  for (const key of Object.keys(facts)) {
    const { [key]: inherited, ...row }: Record<string, unknown> = facts;
    Object.setPrototypeOf(row, { [key]: inherited });
    assert.ok(classifyDeletion(row, now).reasons.includes("invalidFacts"), key);
  }
  const own = { ...facts };
  Object.setPrototypeOf(own, { openDisputes: true });
  assert.deepEqual(classifyDeletion(own, now), plain);
});

void test("unrecognized fields flag only their own row and never reach the report", () => {
  for (const extra of [
    { openDisputes: true },
    { email: "synthetic@example.invalid" },
    { notes: "private" },
  ]) {
    const report = triageDeletions(
      [
        { ...facts, ...extra },
        { ...facts, requestId: "req_002", accountIds: ["acct_002"] },
      ],
      now,
    );
    assert.deepEqual(report.requests[0], {
      ...plain,
      classification: "read",
      reasons: ["unknownFactField"],
    });
    assert.equal(report.requests[1]?.classification, "plain");
    assert.doesNotMatch(JSON.stringify(report), /openDisputes|email|notes|private|@/);
  }
});

void test("keep all reasons in rule order, counting each once per request", () => {
  const mixed = {
    ...facts,
    ownAddressProven: false,
    accountIds: ["acct_001", "acct_002"],
    planStatuses: ["paused", "active", "active", null],
    openDispute: true,
    teamOwner: true,
    teamSeat: true,
    failedCardsBeforeRequest: 3,
    factsCollectedAt: "2030-02-25T12:00:00Z",
  };
  const reasons = [
    "addressUnproven",
    "multipleAccounts",
    "plan_active",
    "plan_paused",
    "openDispute",
    "teamOwner",
    "teamSeat",
    "multipleFailedCards",
    "staleFacts",
    "invalidFacts",
  ];
  expectRead(mixed, reasons);
  const report = triageDeletions(
    [
      mixed,
      { ...facts, requestId: "req_002", accountIds: ["acct_003"], teamSeat: true },
      { ...facts, requestId: "req_003", accountIds: ["acct_004"] },
    ],
    now,
  );
  assert.deepEqual(report.summary, {
    total: 3,
    plain: 1,
    read: 2,
    byReason: {
      addressUnproven: 1,
      multipleAccounts: 1,
      plan_active: 1,
      plan_paused: 1,
      openDispute: 1,
      teamOwner: 1,
      teamSeat: 2,
      multipleFailedCards: 1,
      staleFacts: 1,
      invalidFacts: 1,
    },
  });
});

const other = { ...facts, requestId: "req_002", accountIds: ["acct_002"] };

void test("distinct requests and accounts stay plain", () => {
  const { generatedAt, requests, summary } = triageDeletions([facts, other], now);
  assert.equal(generatedAt, new Date(now).toISOString());
  assert.deepEqual(
    requests.map((row) => row.classification),
    ["plain", "plain"],
  );
  assert.deepEqual(summary, { total: 2, plain: 2, read: 0, byReason: {} });
});

for (const [reason, second] of [
  ["duplicateRequest", { ...other, requestId: facts.requestId }],
  ["duplicateAccount", { ...other, accountIds: facts.accountIds }],
] as const) {
  void test(`${reason} sends both otherwise clear requests to review`, () => {
    const { requests, summary } = triageDeletions([facts, second], now);
    for (const row of requests) {
      assert.equal(row.classification, "read");
      assert.deepEqual(row.reasons, [reason]);
    }
    assert.deepEqual(summary, { total: 2, plain: 0, read: 2, byReason: { [reason]: 2 } });
  });
}

for (const [label, row] of [
  ["null row", null],
  ["account ID instead of list", { ...other, accountIds: "acct_001" }],
  ["malformed account ID", { ...other, accountIds: ["acct_001 "] }],
  ["missing account IDs", { ...other, accountIds: undefined }],
  ["malformed request ID", { ...other, requestId: "req_001 " }],
  ["missing request ID", { ...other, requestId: undefined }],
] as const) {
  void test(`${label} prevents clearing the entire batch`, () => {
    const { requests, summary } = triageDeletions([facts, row], now);
    assert.deepEqual(requests[0], {
      ...plain,
      classification: "read",
      reasons: ["unreadableBatchIdentity"],
    });
    assert.deepEqual(
      requests[1]?.reasons,
      row === null
        ? ["addressUnproven", "invalidFacts", "unreadableBatchIdentity"]
        : ["invalidFacts", "unreadableBatchIdentity"],
    );
    assert.equal(summary.read, 2);
    assert.equal(summary.byReason.unreadableBatchIdentity, 2);
  });
}

void test("overlapping IDs keep every reason, even in a partly unreadable list", () => {
  const { requests, summary } = triageDeletions(
    [facts, { ...facts, accountIds: ["acct_002", "acct_001", null], openDispute: true }, other],
    now,
  );
  assert.deepEqual(
    requests.map((row) => row.reasons),
    [
      ["duplicateRequest", "duplicateAccount", "unreadableBatchIdentity"],
      [
        "multipleAccounts",
        "openDispute",
        "invalidFacts",
        "duplicateRequest",
        "duplicateAccount",
        "unreadableBatchIdentity",
      ],
      ["duplicateAccount", "unreadableBatchIdentity"],
    ],
  );
  assert.equal(summary.read, 3);
  assert.deepEqual(summary.byReason, {
    duplicateRequest: 2,
    duplicateAccount: 3,
    unreadableBatchIdentity: 3,
    multipleAccounts: 1,
    openDispute: 1,
    invalidFacts: 1,
  });
});

const address = "synthetic@example.invalid";
const script = fileURLToPath(new URL("./deletion-triage-cli.ts", import.meta.url));

void test("text before an otherwise valid ID is rejected and never echoed", () => {
  const result = classifyDeletion(
    {
      ...facts,
      requestId: address + "req_001",
      accountIds: [address + "acct_001"],
    },
    now,
  );
  assert.equal(result.classification, "read");
  assert.equal(result.requestId, null);
  assert.equal(result.accountIds, null);
  assert.doesNotMatch(JSON.stringify(result), /@/);
});

void test("the 128-character ID limit includes the prefix", () => {
  const requestId = "req_".padEnd(128, "a");
  const account = "acct_".padEnd(128, "b");
  assert.equal(
    classifyDeletion({ ...facts, requestId, accountIds: [account] }, now).classification,
    "plain",
  );
  const result = classifyDeletion(
    { ...facts, requestId: requestId + "a", accountIds: [account + "b"] },
    now,
  );
  assert.equal(result.classification, "read");
  assert.equal(result.requestId, null);
  assert.equal(result.accountIds, null);
});

void test("missing and unreadable collection times are reported as null", () => {
  for (const factsCollectedAt of [undefined, null, address]) {
    const result = classifyDeletion({ ...facts, factsCollectedAt }, now);
    assert.equal(result.classification, "read");
    assert.equal(result.factsCollectedAt, null);
  }
});

void test("CLI requires exactly one input file", () => {
  for (const args of [[], [address, address]]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", script, ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Usage/);
    assert.doesNotMatch(result.stderr, /@/);
  }
});

function cli(contents?: string) {
  const dir = mkdtempSync(join(tmpdir(), "deletion-triage-"));
  try {
    const path = join(dir, address);
    if (contents !== undefined) writeFileSync(path, contents);
    const result = spawnSync(process.execPath, ["--import", "tsx", script, path], {
      encoding: "utf8",
    });
    assert.doesNotMatch(result.stdout + result.stderr, /@|example\.invalid|email/i);
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("CLI uses the current clock for stale facts and the report timestamp", () => {
  const before = Date.now();
  const result = cli(JSON.stringify([{ ...facts, factsCollectedAt: "2000-01-01T00:00:00Z" }]));
  const after = Date.now();
  assert.equal(result.status, 0);
  const generatedAt = /"generatedAt":"([^"]+)"/.exec(result.stdout)?.[1];
  assert.ok(generatedAt);
  assert.ok(Date.parse(generatedAt) >= before && Date.parse(generatedAt) <= after);
  assert.deepEqual(JSON.parse(result.stdout), {
    generatedAt,
    requests: [
      {
        ...plain,
        factsCollectedAt: "2000-01-01T00:00:00Z",
        classification: "read",
        reasons: ["staleFacts"],
      },
    ],
    summary: { total: 1, plain: 0, read: 1, byReason: { staleFacts: 1 } },
  });
});

void test("CLI never echoes addresses, unrecognized keys or their values", () => {
  const row = {
    ...facts,
    factsCollectedAt: new Date().toISOString(),
    email: address,
    notes: { address, text: "private" },
    openDisputes: true,
  };
  const result = cli(
    JSON.stringify([
      row,
      {
        ...facts,
        factsCollectedAt: row.factsCollectedAt,
        requestId: "req_" + address,
        accountIds: ["acct_" + address],
        planStatuses: [address],
        ownsGift: true,
      },
      address,
    ]),
  );
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.doesNotMatch(result.stdout, /notes|openDisputes|private|email|@/i);
  const generatedAt = /"generatedAt":"([^"]+)"/.exec(result.stdout)?.[1];
  assert.ok(generatedAt);
  assert.deepEqual(JSON.parse(result.stdout), {
    generatedAt,
    requests: [
      {
        ...plain,
        factsCollectedAt: row.factsCollectedAt,
        classification: "read",
        reasons: ["unknownFactField", "unreadableBatchIdentity"],
      },
      {
        requestId: null,
        accountIds: null,
        factsCollectedAt: row.factsCollectedAt,
        classification: "read",
        reasons: ["ownsGift", "invalidFacts", "unreadableBatchIdentity"],
      },
      {
        requestId: null,
        accountIds: null,
        factsCollectedAt: null,
        classification: "read",
        reasons: ["addressUnproven", "invalidFacts", "unreadableBatchIdentity"],
      },
    ],
    summary: {
      total: 3,
      plain: 0,
      read: 3,
      byReason: {
        unknownFactField: 1,
        unreadableBatchIdentity: 3,
        ownsGift: 1,
        invalidFacts: 2,
        addressUnproven: 1,
      },
    },
  });
});

void test("CLI fails without a partial report or input in diagnostics", () => {
  for (const contents of [undefined, JSON.stringify({ email: address }), `["${address}",`]) {
    const result = cli(contents);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Could not read/);
  }
});
