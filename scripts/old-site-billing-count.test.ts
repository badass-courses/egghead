// The count's Stripe reader and command line. The database half is in
// old-site-billing.mysql.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { knownToStripe, readCustomerPlans, readRunningPlans } from "./old-site-billing-count";
import { privateScratchRoot } from "./private-scratch";

const plan = (id: string, status: string, change: Record<string, unknown> = {}) => ({
  id,
  status,
  livemode: true,
  customer: { id: `cus_${id}`, email: "payer@example.invalid" },
  metadata: {},
  cancel_at_period_end: false,
  cancel_at: null,
  items: { data: [{ quantity: 1, price: { id: "price_x", product: "prod_x" } }] },
  ...change,
});

const command = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, ["--import", "tsx", "scripts/old-site-billing-count.ts", ...args], {
    encoding: "utf8",
    env: {
      NODE_ENV: "test",
      PATH: process.env["PATH"] ?? "",
      TSX_TSCONFIG_PATH: "apps/web/tsconfig.json",
      ...env,
    },
  });

void test("reads one listing page by page, with the customer, using GET only", async () => {
  const asked: string[] = [];
  const pages: Record<string, unknown> = {
    "": { data: [plan("sub_1", "active"), { id: "sub_x", status: "incomplete" }], has_more: true },
    sub_x: {
      data: [
        plan("sub_2", "past_due"),
        plan("sub_3", "trialing"),
        plan("sub_4", "unpaid"),
        plan("sub_5", "unpaid"),
      ],
      has_more: false,
    },
  };
  const { plans, notRunning } = await readRunningPlans("rk_synthetic", async (input, init) => {
    const url = new URL(typeof input === "string" ? input : "invalid:");
    assert.equal(init?.method, "GET");
    assert.equal(url.pathname, "/v1/subscriptions");
    assert.equal(url.searchParams.get("expand[]"), "data.customer");
    // A listing per status would lose a plan that changes between two of them.
    assert.equal(url.searchParams.has("status"), false);
    const at = url.searchParams.get("starting_after") ?? "";
    asked.push(at);
    return Response.json(pages[at]);
  });
  assert.deepEqual(asked, ["", "sub_x"]);
  assert.deepEqual(
    plans.map((entry) => entry.id),
    ["sub_1", "sub_2", "sub_3"],
  );
  assert.deepEqual(notRunning, { incomplete: 1, unpaid: 2 });
});

void test("a plan is unknown only when Stripe says so itself", async () => {
  const asked: string[] = [];
  const answer = (status: number, body: unknown) =>
    knownToStripe("rk_synthetic", "sub_1", async (input, init) => {
      asked.push(`${init?.method} ${typeof input === "string" ? new URL(input).pathname : ""}`);
      return Response.json(body, { status });
    });
  assert.equal(await answer(200, plan("sub_1", "canceled")), true);
  // It wasn't running when the plans were listed. The next count has it.
  await assert.rejects(answer(200, plan("sub_1", "active")), /plan_started_during_count/);
  await assert.rejects(answer(200, { id: "sub_1" }), /stripe_plan_shape_unknown/);
  assert.equal(await answer(404, { error: { code: "resource_missing" } }), false);
  await assert.rejects(answer(404, { error: { code: "other" } }), /stripe_read_failed_404/);
  await assert.rejects(
    answer(403, { error: { code: "resource_missing" } }),
    /stripe_read_failed_403/,
  );
  assert.deepEqual([...new Set(asked)], ["GET /v1/subscriptions/sub_1"]);
});

void test("reads every plan on one customer, ended ones too", async () => {
  const asked: string[] = [];
  const found = await readCustomerPlans("rk_synthetic", "cus_1", async (input) => {
    const url = new URL(typeof input === "string" ? input : "invalid:");
    asked.push(url.search);
    return Response.json(
      url.searchParams.has("starting_after")
        ? {
            data: [plan("sub_2", "canceled", { metadata: { userId: "someone" } })],
            has_more: false,
          }
        : { data: [plan("sub_1", "active")], has_more: true },
    );
  });
  assert.deepEqual(found, [
    { id: "sub_1", userId: null },
    { id: "sub_2", userId: "someone" },
  ]);
  assert.deepEqual(asked, [
    "?customer=cus_1&status=all&limit=100",
    "?customer=cus_1&status=all&limit=100&starting_after=sub_1",
  ]);
});

const garbled = async () => new Response("payer@example.invalid {");

void test("a refused read or an unknown shape stops the count without quoting Stripe", async () => {
  await assert.rejects(
    readRunningPlans("rk_synthetic", async () =>
      Response.json({ error: { message: "payer@example.invalid" } }, { status: 403 }),
    ),
    /^Error: stripe_read_failed_403$/,
  );
  await assert.rejects(
    readRunningPlans("rk_synthetic", async () =>
      Response.json({ data: [plan("sub_1", "active", { livemode: false })], has_more: false }),
    ),
    /^Error: stripe_plan_shape_unknown$/,
  );
  // A body that isn't JSON is a failed read too, never one plan's answer.
  await assert.rejects(
    readRunningPlans("rk_synthetic", garbled),
    /^Error: stripe_body_unreadable$/,
  );
  await assert.rejects(
    readCustomerPlans("rk_synthetic", "cus_1", garbled),
    /^Error: stripe_body_unreadable$/,
  );
});

void test("the command refuses before it reads anything", async () => {
  const root = await mkdtemp(join(await privateScratchRoot(), "old-site-billing-"));
  const taken = join(root, "taken.json");
  await writeFile(taken, "{}");
  const env = {
    GRANT_REPLAY_CB_READER_URL: "mysql://reader:hidden-word@aws.connect.psdb.cloud/egghead",
    GRANT_REPLAY_STRIPE_KEY: "rk_hidden_word",
  };
  try {
    const cases: [string[], Record<string, string>, string][] = [
      [[], env, "usage_ids_file"],
      [["--ids-file", join(root, "ids.json")], {}, "reader_or_stripe_key_missing"],
      [["--ids-file", taken], env, "ids_file_exists"],
      [["--ids-file", join(process.cwd(), "ids.json")], env, "ids_file_path_refused"],
      [["--ids-file", join(root, "missing", "ids.json")], env, "ids_file_path_refused"],
    ];
    for (const [args, given, name] of cases) {
      const result = command(args, given);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.startsWith(`old-site-billing-count: ${name} (`), result.stderr);
      assert.doesNotMatch(result.stderr, /hidden/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
