import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  databaseSuites,
  dependencyNames,
  directImports,
  globPattern,
  isDatabaseSuite,
  launchedTests,
  localImports,
  mergeReadyPaths,
  NOT_RUN,
  packageImports,
  quietSkips,
  ROOT,
  runCommands,
  simpleCommands,
  skipGuards,
  skipSettings,
  uncovered,
  uncoveredPackages,
  UNREAD_GUARDS,
  unlistedGuards,
  unrunSuites,
  withPackageDependencies,
  workspaceDependencies,
  workflowFiles,
  workflowRuns,
} from "./merge-ready-paths";

const workflows = [
  { name: "db-tests", file: ".github/workflows/db-tests.yml" },
  { name: "builder-schema", file: ".github/workflows/builder-schema.yml" },
] as const;

for (const { name, file } of workflows) {
  void test(`merge-ready runs ${name} for a change to any file it runs or loads, or that those import`, () => {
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
    // A plain `node` run of a script, not a test runner.
    "scripts/subscription-boundaries.ts",
    // `pnpm --filter @egghead/web exec vitest run <files>`, from apps/web, with
    // its default config.
    "apps/web/test/team-invite-signin.mysql.test.ts",
    "apps/web/vitest.config.ts",
    // A vitest folder, and a config with only its own include list.
    "apps/web/src/progress/import.test.ts",
    "apps/web/vitest.auth.config.ts",
    "apps/web/test/auth/github-callback.test.ts",
    // `node --test` written in the workflow itself, and `pnpm exec vitest run`.
    "scripts/access-bridge.mysql.test.ts",
    "packages/core/src/erasure-sentinel.test.ts",
    // `tsx <script>`, and the tsconfig TSX_TSCONFIG_PATH or --tsconfig loads.
    "scripts/stripe-subscription-contract.ts",
    "apps/web/tsconfig.json",
    // A test run that a runner script starts itself.
    "apps/web/src/feeds/mysql.integration.test.ts",
    "apps/web/test/content/free-mode-readers.mysql.test.ts",
    // A file a `node` script is given to load.
    "apps/builder-egghead/test/fixtures/live-schema.sql",
  ])
    assert.ok(db.includes(expected), expected);
  assert.deepEqual(workflowFiles(".github/workflows/builder-schema.yml"), [
    "apps/builder-egghead/test/auth/device-token-lifecycle.test.ts",
    "apps/builder-egghead/test/auth/staff-sign-in.mysql.test.ts",
    "apps/builder-egghead/test/content/invite-identity.mysql.test.ts",
    "apps/builder-egghead/test/content/post-version-race.mysql.test.ts",
    "apps/builder-egghead/test/schema/live-schema.test.ts",
    "apps/builder-egghead/test/workshops-mysql/actor.test.ts",
    "apps/builder-egghead/test/workshops-mysql/content-store.test.ts",
    "apps/builder-egghead/test/workshops-mysql/store.test.ts",
    "apps/builder-egghead/vitest.workshops-mysql.config.ts",
    "apps/builder-egghead/vitest.workshops.config.ts",
    // `vitest run <file>` from a root package.json script.
    "packages/workshop-catalog/integration/mysql.test.ts",
  ]);
});

void test("every database suite is run by db-tests or builder-schema, or says why not", () => {
  const run = [
    ...workflowFiles(".github/workflows/db-tests.yml"),
    ...workflowFiles(".github/workflows/builder-schema.yml"),
  ];
  assert.deepEqual(
    unrunSuites(run),
    [],
    "no workflow runs these: add each to db-tests.yml or builder-schema.yml, or to NOT_RUN with the reason",
  );
  const suites = databaseSuites();
  for (const { suite, why } of NOT_RUN) {
    assert.ok(
      existsSync(path.join(ROOT, suite)),
      `${suite} is in NOT_RUN but is gone: take it out`,
    );
    assert.ok(suites.includes(suite), `${suite} is in NOT_RUN but isn't a database suite`);
    assert.ok(!run.includes(suite), `${suite} is in NOT_RUN but a workflow runs it: take it out`);
    assert.match(why, /^[A-Z][^.]*(?:\.[a-z][^.]*)*\.$/, `${suite}: one sentence, please`);
  }
  // A suite is a test or integration file with a mysql or pg part in its path.
  assert.deepEqual(
    unrunSuites(
      [],
      [
        "scripts/new.mysql.test.ts",
        "apps/web/src/x/mysql.integration.ts",
        "apps/builder-egghead/test/workshops-mysql/new.test.ts",
        ...NOT_RUN.map(({ suite }) => suite),
      ],
    ),
    [
      "scripts/new.mysql.test.ts",
      "apps/web/src/x/mysql.integration.ts",
      "apps/builder-egghead/test/workshops-mysql/new.test.ts",
    ],
  );
  for (const [file, suite] of [
    ["scripts/a.mysql.test.ts", true],
    ["apps/web/src/feeds/mysql.integration.test.ts", true],
    ["scripts/team-handover-rails.pg.test.ts", true],
    ["apps/web/test/auth/login-only-canary.mysql.ts", true],
    ["scripts/feeds-mysql-test.ts", true],
    ["apps/web/test/auth/mysql-auth-store.ts", false],
    ["apps/web/vitest.login-canary-mysql.config.ts", false],
    ["scripts/subscription-store.test.ts", false],
    ["scripts/mysqlish.test.ts", false],
  ] as const)
    assert.equal(isDatabaseSuite(file), suite, file);
});

for (const { name, file } of workflows) {
  void test(`merge-ready runs ${name} for a change to any workspace package those files import`, () => {
    const files = workflowFiles(file);
    const missing = uncoveredPackages(
      withPackageDependencies(packageImports([...files, ...localImports(files)])),
      mergeReadyPaths(name),
    );
    assert.deepEqual(
      missing,
      [],
      `merge-ready.yml's ${name} paths don't cover these imported packages: add <folder>/** for each`,
    );
  });
}

for (const { name, file } of workflows) {
  void test(`every skip guard in a test ${name} runs reads a setting that run sets`, () => {
    assert.deepEqual(
      quietSkips(workflowRuns(file)),
      [],
      `these ${name} tests skip quietly: set one of the settings in the step that runs them, or in its runner`,
    );
  });
}

for (const { name, file } of workflows) {
  void test(`every skip guard in a test ${name} runs is read, or listed in UNREAD_GUARDS with why`, () => {
    assert.deepEqual(
      unlistedGuards(workflowFiles(file)),
      [],
      `the path check can't read these ${name} skip guards: use skipIf(!x) or skip: x ? false : "…" with x from process.env, or add them to UNREAD_GUARDS with the reason`,
    );
  });
}

void test("forms the reader doesn't know are reported, not passed over", () => {
  const text = [
    "const url = process.env.A_URL;",
    "const suite = url ? describe : describe.skip;",
    'test("shorthand", { skip }, () => {});',
    'it.skipIf(!ready(check(url)))("deep", () => {});',
    'test("count", { skip: 20 });',
    "type Options = { skip: boolean };",
  ].join("\n");
  assert.deepEqual(
    skipGuards(text).map(({ guard, needs }) => [guard, needs]),
    [
      [".skip", undefined],
      ["skip", undefined],
      ['.skipIf(!ready(check(url)))("deep", () =', undefined],
    ],
  );
});

void test("with && or a ? b : undefined every setting is needed; with ?? or || one is enough", () => {
  const text = [
    'const db = process.env["DB_URL"];',
    'const pg = db ? process.env["PG_URL"] : undefined;',
    'const both = process.env["X_URL"] && process.env["Y_URL"];',
    'const either = process.env["X_URL"] ?? process.env["Y_URL"];',
    'const mixed = process.env["X_URL"] ?? process.env["Y_URL"] && process.env["Z_URL"];',
    'describe.skipIf(!pg)("pg", () => {});',
    'describe.skipIf(!both)("both", () => {});',
    'describe.skipIf(!either)("either", () => {});',
    'describe.skipIf(!mixed)("mixed", () => {});',
  ].join("\n");
  assert.deepEqual(
    skipGuards(text).map(({ needs }) => needs),
    [
      { all: true, names: ["DB_URL", "PG_URL"] },
      { all: true, names: ["X_URL", "Y_URL"] },
      { all: false, names: ["X_URL", "Y_URL"] },
      undefined,
    ],
  );
  const files: Record<string, string> = { "a.test.ts": text };
  const readFile = (file: string) => files[file] ?? "";
  const run = { file: "a.test.ts", via: [] };
  const quiet = (env: Record<string, string>) =>
    quietSkips([{ ...run, env }], readFile).map(({ settings }) => settings.join("+"));
  assert.deepEqual(quiet({ DB_URL: "x", X_URL: "x", Y_URL: "x" }), ["DB_URL+PG_URL"]);
  assert.deepEqual(quiet({ DB_URL: "x", PG_URL: "x", X_URL: "x" }), ["X_URL+Y_URL"]);
});

void test("a runner or config sets a setting only by assigning it, not in a comment", () => {
  const files: Record<string, string> = {
    "a.test.ts":
      'const url = process.env["FEEDS_URL"];\ndescribe.skipIf(!url)("on MySQL", () => {});',
    "comment.ts":
      "// Sets FEEDS_URL for the suite.\n/* FEEDS_URL = later */\nrun(env); // FEEDS_URL",
    "object.ts": "run({ FEEDS_URL: url });",
    "quoted.ts": 'env["FEEDS_URL"] = url;',
    "compare.ts": 'if (env.FEEDS_URL === "") run();',
    "longer.ts": "run({ OLD_FEEDS_URL: url });",
  };
  const readFile = (file: string) => files[file] ?? "";
  const quiet = (via: string) =>
    quietSkips([{ file: "a.test.ts", env: {}, via: [via] }], readFile).length;
  assert.equal(quiet("comment.ts"), 1);
  assert.equal(quiet("compare.ts"), 1);
  assert.equal(quiet("longer.ts"), 1);
  assert.equal(quiet("object.ts"), 0);
  assert.equal(quiet("quoted.ts"), 0);
  // X="" in a command sets X to nothing.
  assert.deepEqual(simpleCommands('FEEDS_URL="" pnpm feeds')[0]?.env, { FEEDS_URL: "" });
});

void test("every UNREAD_GUARDS entry is still in a test a workflow runs", () => {
  const run = new Set(workflows.flatMap(({ file }) => workflowFiles(file)));
  for (const entry of UNREAD_GUARDS) {
    assert.ok(run.has(entry.file), `${entry.file}: no workflow runs it, so it needs no entry`);
    assert.ok(
      skipGuards(readFileSync(path.join(ROOT, entry.file), "utf8")).some(
        ({ guard }) => guard === entry.guard,
      ),
      `${entry.file} no longer has ${entry.guard}`,
    );
  }
});

void test("a skip guard's settings come from process.env, through the variables it names", () => {
  const text = [
    'const explicit = process.env["A_URL"];',
    "const url = pick(explicit ?? process.env.B_URL)",
    'const raw = process.env["C_URL"];',
    'const d = process.env["D_URL"];',
    "const other = 1;",
    'describe.skipIf(!url)("on MySQL", () => {});',
    'test("pg", { skip: raw === undefined ? "C_URL is not set" : false }, () => {});',
    'test("mysql", { skip: d ? false : "set D_URL" }, () => {});',
    'it.skipIf(!other)("no setting", () => {});',
    'it.runIf(process.platform === "linux")("linux", () => {});',
    'test("data", { skip: true });',
    'context.skip("local only");',
  ].join("\n");
  assert.deepEqual(skipSettings(text), [["A_URL", "B_URL"], ["C_URL"], ["D_URL"]]);
  // Forms the reader doesn't know, and a guard that reads no setting, come back unread.
  assert.deepEqual(
    skipGuards(text)
      .filter(({ needs }) => needs === undefined)
      .map(({ guard }) => guard),
    [".skipIf(!other)", '.runIf(process.platform === "linux")', '.skip("local only")'],
  );
});

void test("a run's settings carry through package.json scripts, and a runner or config may set them", () => {
  const suite = "scripts/access-delta-export.pg.test.ts";
  const workflow = [
    "jobs:",
    "  one:",
    "    env:",
    "      JOB: job",
    "    steps:",
    "      - name: a",
    "        env:",
    "          STEP: step",
    "        run: OUTER=outer pnpm outer",
  ].join("\n");
  const scripts = { outer: "INNER=inner pnpm inner", inner: `node --test ${suite}` };
  const run = workflowRuns("x.yml", { workflow, scripts }).find(({ file }) => file === suite);
  assert.deepEqual(run?.env, { JOB: "job", STEP: "step", OUTER: "outer", INNER: "inner" });
  // Without the setting it skips quietly; with it anywhere on the way, it runs.
  const settings = ["ACCESS_EXPORT_TEST_PG_URL"];
  const bare = { file: suite, env: {}, via: [] };
  assert.deepEqual(quietSkips([bare]), [{ file: suite, settings }]);
  assert.deepEqual(quietSkips([{ ...bare, env: { ACCESS_EXPORT_TEST_PG_URL: "" } }]), [
    { file: suite, settings },
  ]);
  assert.deepEqual(quietSkips([bare, { ...bare, env: { ACCESS_EXPORT_TEST_PG_URL: "x" } }]), []);
  // The feeds runner names the setting itself.
  const feeds = "apps/web/src/feeds/mysql.integration.test.ts";
  assert.deepEqual(
    quietSkips([{ file: feeds, env: {}, via: ["scripts/feeds-mysql-test.ts"] }]),
    [],
  );
  assert.equal(quietSkips([{ file: feeds, env: {}, via: [] }]).length, 1);
});

void test("a package that an imported package needs counts too, and so on until nothing new comes", () => {
  // The catalog store names @egghead/workshop-catalog; workshops comes only through its package.json.
  // The real packages: what's expected must be there; more may come later.
  assert.ok(workspaceDependencies("packages/workshop-catalog").includes("packages/workshops"));
  assert.ok(workspaceDependencies("packages/discounts").includes("packages/core"));
  assert.ok(withPackageDependencies(["packages/workshop-catalog"]).includes("packages/workshops"));
  // Names that aren't ours don't become folders.
  assert.ok(
    workspaceDependencies("packages/discounts").every((folder) => folder.startsWith("packages/")),
  );
  // Dependencies and peer dependencies count whatever their version says, a
  // name in both counts once, and dev dependencies don't count.
  assert.deepEqual(
    dependencyNames({
      dependencies: { "@egghead/a": "workspace:*", zod: "^4.0.0" },
      peerDependencies: { "@egghead/a": "^1.0.0", "@egghead/b": "^1.0.0" },
      devDependencies: { "@egghead/c": "workspace:*" },
    }),
    ["@egghead/a", "@egghead/b", "zod"],
  );
  // Further steps and loops, on a made-up graph.
  const graph = new Map([
    ["packages/a", ["packages/b"]],
    ["packages/b", ["packages/c", "packages/a"]],
  ]);
  assert.deepEqual(
    withPackageDependencies(["packages/a"], (folder) => graph.get(folder) ?? []),
    ["packages/a", "packages/b", "packages/c"],
  );
});

void test("a package only an imported file outside scripts/ and apps/web/src/ names still counts", () => {
  // Relative: the suite names no discounts import; the builder's stripe.ts does.
  const admin = "scripts/team-administrator-change.mysql.test.ts";
  assert.ok(!packageImports([admin, ...directImports([admin])]).includes("packages/discounts"));
  assert.ok(localImports([admin]).includes("apps/builder-egghead/src/server/membership/stripe.ts"));
  assert.ok(packageImports([admin, ...localImports([admin])]).includes("packages/discounts"));
  // The builder's @/ alias: the suite reaches packages/core only through it.
  const staff = "apps/builder-egghead/test/auth/staff-sign-in.mysql.test.ts";
  assert.ok(!packageImports([staff]).includes("packages/core"));
  assert.ok(localImports([staff]).includes("apps/builder-egghead/src/server/staff-sign-in.ts"));
  assert.ok(packageImports([staff, ...localImports([staff])]).includes("packages/core"));
  // directImports keeps its own filter for the path lists.
  assert.ok(!directImports([admin]).some((file) => file.startsWith("apps/builder-egghead/")));
});

void test("a workspace package counts by name, by subpath, and by a relative path into packages/", () => {
  // By name (@egghead/core) and by a relative path into packages/discounts.
  assert.deepEqual(packageImports(["scripts/discounted-pro-switchon.mysql.test.ts"]), [
    "packages/core",
    "packages/discounts",
  ]);
  assert.deepEqual(packageImports(["packages/workshop-catalog/integration/mysql.test.ts"]), [
    "packages/workshop-catalog",
    "packages/workshops",
  ]);
  // An app is not a package here, and a file with no package imports names none.
  assert.deepEqual(packageImports(["scripts/mysql-schema-load.ts"]), []);
  // A package only partly covered still counts as missing.
  assert.deepEqual(uncoveredPackages(["packages/discounts"], ["packages/discounts/src/**"]), [
    "packages/discounts",
  ]);
  assert.deepEqual(uncoveredPackages(["packages/discounts"], ["packages/discounts/**"]), []);
});

void test("a runner script's own test run counts; a test file's quoted paths don't", () => {
  assert.deepEqual(launchedTests("scripts/feeds-mysql-test.ts"), [
    "apps/web/src/feeds/mysql.integration.test.ts",
    "apps/web/test/content/free-mode-readers.mysql.test.ts",
  ]);
  assert.deepEqual(launchedTests("scripts/merge-ready-paths.test.ts"), []);
  // A script that starts no test run names no tests.
  assert.deepEqual(launchedTests("scripts/mysql-schema-load.ts"), []);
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

// The gate runs on a copy of the tree without git; GitHub and local runs have it.
const hasGit = existsSync(path.join(ROOT, ".git"));
void test(
  "the matcher agrees with git's own glob pathspecs on every file, for every path in both lists",
  { skip: hasGit ? false : "no git in this copy of the tree" },
  () => {
    const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
    // Both lists, and shapes they don't use yet: a plain folder, part of a
    // folder name, ** first, and * in the middle of a name.
    const extra = [
      "apps/web/src/subscriptions/receipt",
      "apps/web/src/subscriptions/rec",
      "**/package.json",
      "scripts/*-mysql*.ts",
    ];
    for (const glob of [
      ...mergeReadyPaths("db-tests"),
      ...mergeReadyPaths("builder-schema"),
      ...extra,
    ]) {
      const byGit = execFileSync("git", ["ls-files", "-z", "--", glob], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, GIT_GLOB_PATHSPECS: "1" },
      })
        .split("\0")
        .filter(Boolean);
      assert.deepEqual(
        files.filter((file) => globPattern(glob).test(file)),
        byGit,
        glob,
      );
    }
  },
);

void test("globs: * stops at a slash, ** as a segment crosses them, a plain path covers its folder", () => {
  const cases: [string, string, boolean][] = [
    ["scripts/team-handover*", "scripts/team-handover-loop.ts", true],
    ["scripts/team-handover*", "scripts/team-handover/x.ts", false],
    ["apps/web/src/db/**", "apps/web/src/db/a/b.ts", true],
    ["apps/web/src/db/**", "apps/web/src/dbx.ts", false],
    ["**/package.json", "package.json", true],
    ["**/package.json", "apps/web/package.json", true],
    ["apps/web/test/team-*.mysql.test.ts", "apps/web/test/team-x.mysql.test.ts", true],
    ["package.json", "package.json", true],
    ["package.json", "apps/web/package.json", false],
    ["apps/web/src/runtime.ts", "apps/web/src/runtime.tsx", false],
    ["apps/web/src/subscriptions", "apps/web/src/subscriptions/receipt/delivery.ts", true],
    ["apps/web/src/subscriptions", "apps/web/src/subscriptionsx.ts", false],
  ];
  for (const [glob, file, matches] of cases)
    assert.equal(globPattern(glob).test(file), matches, `${glob} vs ${file}`);
});

void test("commands split at && ; and newlines only outside quotes, with env prefixes apart", () => {
  assert.deepEqual(
    simpleCommands(`A=1 B=2 node -e "x(); y() && z()" && pnpm one\nruby -e 'p 1; p 2'`),
    [
      { env: { A: "1", B: "2" }, words: ["node", "-e", '"x(); y() && z()"'] },
      { env: {}, words: ["pnpm", "one"] },
      { env: {}, words: ["ruby", "-e", "'p 1; p 2'"] },
    ],
  );
});

void test("run commands keep their step's working directory and their job's and step's env", () => {
  const workflow = [
    "jobs:",
    "  one:",
    "    runs-on: ubuntu-24.04",
    "    env:",
    "      SHARED: job",
    "      KEPT: job",
    "    steps:",
    "      - run: pnpm install",
    "      - name: In a folder",
    "        working-directory: apps/builder-egghead",
    "        env:",
    "          # A comment line.",
    "          SHARED: step",
    '          QUOTED: "a b"',
    "        run: |",
    "          first",
    "          second",
    "      - run: last",
    "        working-directory: packages/core",
    "  two:",
    "    steps:",
    "      - run: alone",
  ].join("\n");
  assert.deepEqual(runCommands(workflow), [
    { command: "pnpm install", cwd: "", env: { SHARED: "job", KEPT: "job" } },
    {
      command: "first\nsecond",
      cwd: "apps/builder-egghead",
      env: { SHARED: "step", KEPT: "job", QUOTED: "a b" },
    },
    { command: "last", cwd: "packages/core", env: { SHARED: "job", KEPT: "job" } },
    { command: "alone", cwd: "", env: {} },
  ]);
});

/** A one-step workflow with TSX_TSCONFIG_PATH set on the job or the step. */
const withEnv = (where: "job" | "step", command: string) =>
  [
    "jobs:",
    "  one:",
    ...(where === "job" ? ["    env:", "      TSX_TSCONFIG_PATH: apps/web/tsconfig.json"] : []),
    "    steps:",
    "      - name: A step",
    ...(where === "step"
      ? ["        env:", "          TSX_TSCONFIG_PATH: apps/web/tsconfig.json"]
      : []),
    `        run: ${command}`,
  ].join("\n");

void test("a step's or job's TSX_TSCONFIG_PATH loads that tsconfig, also for the scripts it calls", () => {
  for (const where of ["job", "step"] as const) {
    assert.deepEqual(
      workflowFiles("given.yml", {
        workflow: withEnv(where, "node --import tsx --test scripts/merge-ready-paths.test.ts"),
      }),
      ["apps/web/tsconfig.json", "scripts/merge-ready-paths.test.ts"],
      where,
    );
    assert.deepEqual(
      workflowFiles("given.yml", {
        workflow: withEnv(where, "pnpm suite"),
        scripts: { suite: "node --import tsx --test scripts/merge-ready-paths.test.ts" },
      }),
      ["apps/web/tsconfig.json", "scripts/merge-ready-paths.test.ts"],
      `${where}, through a script`,
    );
  }
});

void test("|| splits too, a subshell's commands are read, and vitest with nothing to run fails", () => {
  assert.deepEqual(
    simpleCommands(
      "command -v psql >/dev/null || (sudo apt-get update -qq && sudo apt-get install x)",
    ),
    [
      { env: {}, words: ["command", "-v", "psql", ">/dev/null"] },
      { env: {}, words: ["sudo", "apt-get", "update", "-qq"] },
      { env: {}, words: ["sudo", "apt-get", "install", "x"] },
    ],
  );
  assert.throws(
    () => workflowFiles("given.yml", { workflow: steps("command -v x || (make everything)") }),
    /can't read: make everything/,
  );
  const inScripts =
    "jobs:\n  one:\n    steps:\n      - run: pnpm exec vitest run\n        working-directory: scripts\n";
  assert.throws(
    () => workflowFiles("given.yml", { workflow: inScripts }),
    /vitest run in scripts: no config and no files/,
  );
});

/** A one-step workflow running one command. */
const steps = (command: string) => `jobs:\n  one:\n    steps:\n      - run: ${command}\n`;

void test("a command it can't read fails, naming it, rather than counting as running nothing", () => {
  assert.throws(
    () => workflowFiles("given.yml", { workflow: steps("make everything") }),
    /can't read: make everything/,
  );
  assert.throws(
    () =>
      workflowFiles("given.yml", {
        workflow: steps("pnpm suite"),
        scripts: { suite: "node --import tsx scripts/merge-ready-paths.ts && bun x" },
      }),
    /can't read: bun x/,
  );
  assert.throws(
    () => workflowFiles("given.yml", { workflow: steps("pnpm missing") }),
    /pnpm missing: no such package.json script/,
  );
  // The tsconfig a TSX_TSCONFIG_PATH prefix loads is one of its files.
  assert.deepEqual(
    workflowFiles("given.yml", {
      workflow: steps(
        "TSX_TSCONFIG_PATH=apps/web/tsconfig.json node --import tsx --test scripts/merge-ready-paths.test.ts",
      ),
    }),
    ["apps/web/tsconfig.json", "scripts/merge-ready-paths.test.ts"],
  );
  // Known harmless commands read as nothing.
  assert.deepEqual(
    workflowFiles("given.yml", {
      workflow: steps(`node -e "1" && ruby -e 'p 1' && test -n "$X" && pnpm install`),
    }),
    [],
  );
});

void test("a path list the workflow file doesn't have fails, rather than reading as empty", () => {
  assert.throws(() => mergeReadyPaths("no-such-workflow"), /no path list for no-such-workflow/);
});
