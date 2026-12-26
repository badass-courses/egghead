import assert from "node:assert/strict";
import { test } from "node:test";
import {
  directImports,
  mergeReadyPaths,
  runCommands,
  uncovered,
  workflowFiles,
} from "./merge-ready-paths";

const workflows = [
  { name: "db-tests", file: ".github/workflows/db-tests.yml" },
  { name: "builder-schema", file: ".github/workflows/builder-schema.yml" },
] as const;

for (const { name, file } of workflows) {
  void test(`merge-ready runs ${name} for a change to any file it runs, or that its tests import`, () => {
    const files = workflowFiles(file);
    const missing = uncovered([...files, ...directImports(files)], mergeReadyPaths(name));
    assert.deepEqual(
      missing,
      [],
      `merge-ready.yml's ${name} paths match none of these, so a change to one skips ${name}: add a path for each\n${missing.join("\n")}`,
    );
  });
}

void test("it reads every suite the workflows run, not an empty list", () => {
  const db = workflowFiles(".github/workflows/db-tests.yml");
  for (const expected of [
    // `pnpm <script>`, followed through package.json.
    "scripts/team-administrator-change.mysql.test.ts",
    "scripts/native-signup.mysql.test.ts",
    // A script that calls another script.
    "scripts/native-signup-fulfillment.mysql.test.ts",
    // `pnpm --filter @egghead/web exec vitest run <files>`, from apps/web.
    "apps/web/test/team-invite-signin.mysql.test.ts",
    // A vitest folder, and a config with only its own include list.
    "apps/web/src/progress/import.test.ts",
    "apps/web/vitest.auth.config.ts",
    "apps/web/test/auth/github-callback.test.ts",
    // `node --test` written in the workflow itself, and `pnpm exec vitest run`.
    "scripts/access-bridge.mysql.test.ts",
    "packages/core/src/erasure-sentinel.test.ts",
    // `tsx <script>`.
    "scripts/stripe-subscription-contract.ts",
  ])
    assert.ok(db.includes(expected), expected);
  assert.deepEqual(workflowFiles(".github/workflows/builder-schema.yml"), [
    "apps/builder-egghead/test/auth/device-token-lifecycle.test.ts",
    "apps/builder-egghead/test/schema/live-schema.test.ts",
    "apps/builder-egghead/vitest.workshops.config.ts",
  ]);
});

void test("a path taken out of the list names the files it covered", () => {
  const paths = mergeReadyPaths("db-tests").filter(
    (glob) => glob !== "scripts/member-email-change*",
  );
  const files = workflowFiles(".github/workflows/db-tests.yml");
  assert.deepEqual(uncovered([...files, ...directImports(files)], paths), [
    "scripts/member-email-change.mysql.test.ts",
    "scripts/member-email-change-model.ts",
    "scripts/member-email-change-read.ts",
    "scripts/member-email-change.ts",
  ]);
});

void test("run commands keep their step's working directory, one-line or block", () => {
  const workflow = [
    "jobs:",
    "  one:",
    "    steps:",
    "      - run: pnpm install",
    "      - name: In a folder",
    "        working-directory: apps/builder-egghead",
    "        run: |",
    "          first",
    "          second",
    "      - run: last",
    "        working-directory: packages/core",
  ].join("\n");
  assert.deepEqual(runCommands(workflow), [
    { command: "pnpm install", cwd: "" },
    { command: "first\nsecond", cwd: "apps/builder-egghead" },
    { command: "last", cwd: "packages/core" },
  ]);
});

void test("a path list the workflow file doesn't have fails, rather than reading as empty", () => {
  assert.throws(() => mergeReadyPaths("no-such-workflow"), /no path list for no-such-workflow/);
});
