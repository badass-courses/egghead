// The count's Stripe reader and command line. The database half is in
// old-site-billing.mysql.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { readCustomerPlanIds, readRunningPlans } from "./old-site-billing-count";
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

void test("reads each running status page by page, with the customer, using GET only", async () => {
  const asked: string[] = [];
  const pages: Record<string, unknown> = {
    "active:": { data: [plan("sub_1", "active")], has_more: true },
    "active:sub_1": { data: [plan("sub_2", "active")], has_more: false },
    // Changed status between the two lists: one plan, not two.
    "past_due:": { data: [plan("sub_2", "past_due")], has_more: false },
    "trialing:": { data: [], has_more: false },
  };
  const found = await readRunningPlans("rk_synthetic", async (input, init) => {
    const url = new URL(typeof input === "string" ? input : "invalid:");
    assert.equal(init?.method, "GET");
    assert.equal(url.pathname, "/v1/subscriptions");
    assert.equal(url.searchParams.get("expand[]"), "data.customer");
    const at = `${url.searchParams.get("status")}:${url.searchParams.get("starting_after") ?? ""}`;
    asked.push(at);
    return Response.json(pages[at]);
  });
  assert.deepEqual(asked, ["active:", "active:sub_1", "past_due:", "trialing:"]);
  assert.deepEqual(
    found.map((entry) => entry.id),
    ["sub_1", "sub_2"],
  );
});

void test("reads every plan on one customer, ended ones too", async () => {
  const asked: string[] = [];
  const found = await readCustomerPlanIds("rk_synthetic", "cus_1", async (input) => {
    const url = new URL(typeof input === "string" ? input : "invalid:");
    asked.push(url.search);
    return Response.json(
      url.searchParams.has("starting_after")
        ? { data: [plan("sub_2", "canceled")], has_more: false }
        : { data: [plan("sub_1", "active")], has_more: true },
    );
  });
  assert.deepEqual(found, ["sub_1", "sub_2"]);
  assert.deepEqual(asked, [
    "?customer=cus_1&status=all&limit=100",
    "?customer=cus_1&status=all&limit=100&starting_after=sub_1",
  ]);
});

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
