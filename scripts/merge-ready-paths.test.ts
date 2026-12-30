import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { z } from "zod";
import {
  databaseSuites,
  dependencyNames,
  directImports,
  gitEnv,
  globPattern,
  includeList,
  isDatabaseSuite,
  launchedTests,
  localImports,
  mergeReadyPaths,
  NOT_RUN,
  packageImports,
  quietSkips,
  repoFiles,
  repoTests,
  ROOT,
  runCommands,
  simpleCommands,
  skipGuards,
  testsNobodyRuns,
  uncovered,
  uncoveredPackages,
  UNREAD_GUARDS,
  unlistedGuards,
  unrunSuites,
  GUARDED_ELSEWHERE,
  guardedElsewhere,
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
    "apps/builder-egghead/test/auth/account-token-refresh.test.ts",
    "apps/builder-egghead/test/auth/device-token-lifecycle.test.ts",
    "apps/builder-egghead/test/auth/staff-sign-in.mysql.test.ts",
    "apps/builder-egghead/test/auth/staff-sign-in.test.ts",
    "apps/builder-egghead/test/content/builder-create-index.test.ts",
    "apps/builder-egghead/test/content/builder-job-registry.test.ts",
    "apps/builder-egghead/test/content/builder-profiles-tags.test.ts",
    "apps/builder-egghead/test/content/builder-publication.test.ts",
    "apps/builder-egghead/test/content/hidden-tags.mysql.test.ts",
    "apps/builder-egghead/test/content/invite-identity.mysql.test.ts",
    "apps/builder-egghead/test/content/invite-rails-identity.test.ts",
    "apps/builder-egghead/test/content/old-index.mysql.test.ts",
    "apps/builder-egghead/test/content/post-version-race.mysql.test.ts",
    "apps/builder-egghead/test/content/refresh-web.mysql.test.ts",
    "apps/builder-egghead/test/content/search-check.mysql.test.ts",
    "apps/builder-egghead/test/content/site-access.mysql.test.ts",
    // A schema file the loader script gets as an argument.
    "apps/builder-egghead/test/fixtures/live-schema.sql",
    "apps/builder-egghead/test/schema/live-schema.test.ts",
    // From the include list of its own config, in single quotes.
    "apps/builder-egghead/test/switchb/machine-routes.test.ts",
    "apps/builder-egghead/test/switchb/outage-rehearsal.test.ts",
    "apps/builder-egghead/test/switchb/whole-way.test.ts",
    "apps/builder-egghead/test/workshops-mysql/actor.test.ts",
    "apps/builder-egghead/test/workshops-mysql/content-store.test.ts",
    "apps/builder-egghead/test/workshops-mysql/store.test.ts",
    "apps/builder-egghead/vitest.switchb.config.ts",
    "apps/builder-egghead/vitest.workshops-mysql.config.ts",
    "apps/builder-egghead/vitest.workshops.config.ts",
    // `vitest run <file>` from a root package.json script.
    "packages/workshop-catalog/integration/mysql.test.ts",
    "scripts/mysql-schema-load.ts",
  ]);
});

void test("merge-ready runs every step of `pnpm check`", () => {
  const { scripts } = z
    .object({ scripts: z.record(z.string(), z.string()) })
    .parse(JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")));
  const called = [
    ...readFileSync(path.join(ROOT, ".github/workflows/merge-ready.yml"), "utf8").matchAll(
      /uses: \.\/(\S+\.yml)/g,
    ),
  ].map(([, file = ""]) => readFileSync(path.join(ROOT, file), "utf8"));
  const run = new Set(
    called
      .flatMap(runCommands)
      .flatMap(({ command }) => command.split(/&&|\n/).map((part) => part.trim())),
  );
  const steps = (scripts["check"] ?? "").split(" && ");
  assert.ok(steps.length > 5);
  assert.deepEqual(
    steps.filter((step) => !run.has(step)),
    [],
    "no workflow runs these: move each into check:quick, or give it a step in a workflow",
  );
});

void test("every test file is run by `pnpm check` or a test workflow", () => {
  assert.deepEqual(
    testsNobodyRuns(),
    [],
    "nothing runs these: name each in a package.json script that `pnpm check` calls, or in a workflow",
  );
  // It finds one, wherever it is.
  const made = [
    "apps/web/test/auth/new.test.ts",
    "apps/web/src/inngest/new.test.ts",
    "scripts/new.test.ts",
    "packages/ui/test/new.test.tsx",
    "tools/new.test.ts",
  ];
  assert.deepEqual(testsNobodyRuns(made), made);
  // And it reads what `pnpm check` runs, through a package's own script, a config's globs, a
  // folder and a list of files.
  const { scripts } = z
    .object({ scripts: z.record(z.string(), z.string()) })
    .parse(JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")));
  const without = (step: string) => {
    const check = scripts["check:quick"] ?? "";
    assert.ok(check.includes(` && ${step}`), step);
    return testsNobodyRuns(undefined, {
      scripts: { ...scripts, "check:quick": check.replace(` && ${step}`, "") },
    });
  };
  const builder = without("pnpm workshops:unit:test");
  for (const file of [
    "packages/core/test/content-refresh.test.ts",
    "apps/builder-egghead/test/content/post-writers.test.ts",
    "apps/web/test/workshops/sitemap-route.test.ts",
  ])
    assert.ok(builder.includes(file), file);
  assert.ok(without("pnpm feeds:test").includes("apps/web/src/feeds/parity.test.ts"));
  assert.ok(
    without("pnpm routing:parity-contract").includes("apps/web/test/routing/rails-host.test.ts"),
  );
});

void test("a file named to vitest counts as run only when the config includes it", () => {
  const files = (command: string) => workflowFiles("given.yml", { workflow: steps(command) });
  const auth = "pnpm --filter @egghead/web exec vitest run --config vitest.auth.config.ts";
  // The list has files of its own, and none of `test/content`.
  assert.throws(
    () => files(`${auth} test/content/lesson-access.test.ts`),
    /test\/content\/lesson-access\.test\.ts: vitest won't run it, because apps\/web\/vitest\.auth\.config\.ts/,
  );
  assert.throws(() => files(`${auth} test/content`), /test\/content: vitest won't run it/);
  // Of a folder, only what is on the list.
  const inAuth = files(`${auth} test/auth`);
  assert.ok(inAuth.includes("apps/web/test/auth/github-callback.test.ts"));
  assert.ok(!inAuth.includes("apps/web/test/auth/native-signup-start-wired.test.ts"));
  assert.deepEqual(inAuth, files(auth));
  // Without a list, vitest runs what is called a test.
  const web = "pnpm --filter @egghead/web exec vitest run";
  assert.throws(() => files(`${web} test/auth/login-only-canary.mysql.ts`), /vitest won't run it/);
  assert.ok(
    files(`${web} test/content/lesson-access.test.ts`).includes(
      "apps/web/test/content/lesson-access.test.ts",
    ),
  );
});

/** What a made-up config lists, with the one it builds on, and the one that builds on. */
const listOf = (config: string, base = "", first = "") => {
  const files = new Map([
    ["apps/x/vitest.some.config.ts", config],
    ["apps/x/vitest.config.ts", base],
    ["apps/vitest.first.config.ts", first],
  ]);
  return includeList("apps/x/vitest.some.config.ts", (file) => {
    const text = files.get(file);
    assert.ok(text !== undefined, file);
    return text;
  });
};
const included = (...lines: string[]) => `test: {\n  include: [\n${lines.join("\n")}\n  ],\n}`;
void test("a vitest run that leaves files out again fails, rather than counting them as run", () => {
  const web = "pnpm --filter @egghead/web exec vitest run";
  for (const flags of ["--exclude src/a.test.ts", "--exclude=src/a.test.ts", "-t name"])
    assert.throws(
      () => workflowFiles("given.yml", { workflow: steps(`${web} ${flags} test/content`) }),
      /can't read: vitest run -/,
      flags,
    );
  assert.deepEqual(listOf(included('"src/**/*.test.ts",', "'test/a.test.ts',")), [
    "src/**/*.test.ts",
    "test/a.test.ts",
  ]);
  assert.equal(listOf("test: {}"), undefined);
  // What is commented out isn't on the list.
  assert.deepEqual(
    listOf(
      included(
        '// "a/**/*.test.ts",',
        '//"a.test.ts",',
        '/* "b.test.ts", */',
        '/*"b.test.ts",',
        '  "b/b.test.ts",*/',
        '"c/**/*.test.ts", // "d.test.ts"',
        '"e/**/*.test.ts", /* "f.test.ts" */',
        '"g/**/*.test.ts",//"h.test.ts"',
      ),
    ),
    ["c/**/*.test.ts", "e/**/*.test.ts", "g/**/*.test.ts"],
  );
  assert.deepEqual(listOf('include: [/*"a.test.ts",*/"b.test.ts"]'), ["b.test.ts"]);
  assert.equal(listOf('// include: ["a.test.ts"],'), undefined);
  assert.throws(() => listOf(included('// "a.test.ts",')), /can't read its include list/);
  // An exclude, in the config or in the one it builds on.
  const some = included('"src/**/*.test.ts",');
  for (const exclude of [
    'exclude: ["src/slow/**"],',
    '/* slow */ exclude: ["src/slow/**"],\n/* more */',
    '{/* slow */exclude: ["src/slow/**"]},\n/* more */',
  ])
    assert.throws(() => listOf(`${exclude}\n${some}`), /can't read `exclude`/, exclude);
  const built = `import base from "./vitest.config";\n${some}`;
  assert.deepEqual(listOf(built, "test: {}"), ["src/**/*.test.ts"]);
  assert.throws(
    () => listOf(built, 'exclude: ["src/slow/**"]'),
    /apps\/x\/vitest\.config\.ts: can't read `exclude`/,
  );
  // Two levels up as well.
  const second = 'import first from "../vitest.first.config";\ntest: {}';
  assert.deepEqual(listOf(built, second, "test: {}"), ["src/**/*.test.ts"]);
  assert.throws(
    () => listOf(built, second, 'exclude: ["src/slow/**"]'),
    /apps\/vitest\.first\.config\.ts: can't read `exclude`/,
  );
  // With a list of its own only that one counts, though mergeConfig would run both.
  assert.deepEqual(listOf(built, included('"test/**/*.test.ts",')), ["src/**/*.test.ts"]);
  const none = 'import base from "./vitest.config";\ntest: {}';
  assert.equal(listOf(none, second, "test: {}"), undefined);
  assert.throws(() => listOf(none, some), /only apps\/x\/vitest\.config\.ts has an `include`/);
  assert.throws(
    () => listOf(none, second, some),
    /only apps\/vitest\.first\.config\.ts has an `include`/,
  );
  // Two that name each other come to an end.
  assert.deepEqual(listOf(built, 'import "./vitest.some.config";'), ["src/**/*.test.ts"]);
});

void test("a test file that quotes another one's path doesn't run it", () => {
  // This file quotes "vitest" and many test files.
  assert.deepEqual(launchedTests("scripts/merge-ready-paths.test.ts"), []);
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" });
void test("it lists the repository's files, new ones and new folders too, without what git ignores", () => {
  const root = mkdtempSync(path.join(tmpdir(), "repo-files-"));
  const other = mkdtempSync(path.join(tmpdir(), "repo-hook-"));
  const before = process.env["GIT_DIR"];
  const put = (file: string, text = "") => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  try {
    put(".gitignore", "out/\n");
    put("tools/new.test.ts");
    put("apps/web/a b.test.ts");
    put("node_modules/x/x.test.js");
    put("packages/x/dist/x.test.js");
    // Without git, as in the gate's copy: by the names of the folders.
    const plain = [".gitignore", "apps/web/a b.test.ts", "tools/new.test.ts"];
    assert.deepEqual(repoFiles(root).toSorted(), plain);
    assert.deepEqual(repoTests(repoFiles(root)), ["apps/web/a b.test.ts", "tools/new.test.ts"]);
    if (!hasGit) return;
    put(".gitignore", "out/\nnode_modules\n");
    put("out/x.test.js");
    put("gone.test.ts");
    // A hook of another repository runs this. That one must stay as it is.
    git(other, "init", "-q");
    writeFileSync(path.join(other, ".git/info/exclude"), "apps\n");
    process.env["GIT_DIR"] = path.join(other, ".git");
    git(root, "init", "-q");
    // Some people ignore `dist` everywhere.
    git(root, "config", "core.excludesFile", "/dev/null");
    git(root, "add", "gone.test.ts", "tools/new.test.ts");
    rmSync(path.join(root, "gone.test.ts"));
    assert.deepEqual(repoFiles(root).toSorted(), [
      ".gitignore",
      "apps/web/a b.test.ts",
      // Nobody said to ignore it, so it could be committed.
      "packages/x/dist/x.test.js",
      "tools/new.test.ts",
    ]);
    assert.equal(git(other, "ls-files"), "");
  } finally {
    if (before === undefined) delete process.env["GIT_DIR"];
    else process.env["GIT_DIR"] = before;
    rmSync(root, { recursive: true });
    rmSync(other, { recursive: true });
  }
});

void test("a test with a skip guard is run by db-tests or builder-schema, or says why not", () => {
  const run = workflows.flatMap(({ file }) => workflowFiles(file));
  assert.deepEqual(
    guardedElsewhere(run),
    [],
    "only db-tests and builder-schema give a test its setting: run each of these there, or add the guard to GUARDED_ELSEWHERE with the reason",
  );
  for (const { file, guard, why } of GUARDED_ELSEWHERE) {
    assert.ok(!run.includes(file), `${file}: a workflow runs it now, so take it out`);
    assert.ok(
      skipGuards(readFileSync(path.join(ROOT, file), "utf8")).some((item) => item.guard === guard),
      `${file} no longer has ${guard}`,
    );
    assert.match(why, /^[A-Z][^.]*\.$/, `${file}: one sentence, please`);
  }
  // A guarded test that neither workflow runs is found.
  const text = 'const url = process.env["A_URL"];\ndescribe.skipIf(!url)("x", () => {});';
  assert.deepEqual(
    guardedElsewhere([], ["apps/web/test/a.test.ts"], () => text),
    [{ file: "apps/web/test/a.test.ts", guard: ".skipIf(!url)" }],
  );
  assert.deepEqual(
    guardedElsewhere(["apps/web/test/a.test.ts"], ["apps/web/test/a.test.ts"], () => text),
    [],
  );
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
      `the path check can't read these ${name} skip guards: use skipIf(!x), skip: x === undefined ? "…" : false or skip: x ? false : "…" with const x = process.env["NAME"]; on one line, or write them in UNREAD_GUARDS with the settings they need`,
    );
  });
}

const unread = (...lines: string[]) =>
  skipGuards(lines.join("\n")).map(({ guard, setting }) => [guard, setting]);

void test("anything but the three plain forms comes back unread, one form per line", () => {
  const env = 'const url = process.env["A_URL"];';
  // The three plain forms are read.
  assert.deepEqual(unread(env, 'describe.skipIf(!url)("x", f);'), [[".skipIf(!url)", "A_URL"]]);
  assert.deepEqual(
    unread(env, 'test("x", { skip: url === undefined ? "set A_URL" : false }, f);'),
    [['skip: url === undefined ? "set A_URL" : false', "A_URL"]],
  );
  assert.deepEqual(unread(env, "test(\"x\", { skip: url ? false : 'set A_URL, please' }, f);"), [
    ["skip: url ? false : 'set A_URL, please'", "A_URL"],
  ]);
  // Without a semicolon, a line the next one doesn't go on is read too.
  assert.deepEqual(unread('const url = process.env["A_URL"]', 'describe.skipIf(!url)("x", f);'), [
    [".skipIf(!url)", "A_URL"],
  ]);
  // Every other form, and every other definition, is found and unread.
  const no = (form: string, ...lines: string[]) =>
    assert.deepEqual(
      unread(...lines).map(([, setting]) => setting),
      [undefined],
      form,
    );
  no(
    "?? in the definition",
    'const url = process.env["A"] ?? process.env["B"];',
    "it.skipIf(!url)(n, f);",
  );
  no(
    "&& in the definition",
    'const url = process.env["A"] && process.env["B"];',
    "it.skipIf(!url)(n, f);",
  );
  no(
    "a ? b : undefined",
    'const pg = db ? process.env["PG"] : undefined;',
    "it.skipIf(!pg)(n, f);",
  );
  no(
    "no semicolon, then ? on the next line",
    'const pg = process.env["A"]\n  ? process.env["PG"]\n  : undefined;',
    "it.skipIf(!pg)(n, f);",
  );
  no(
    "no semicolon, then && on the next line",
    'const url = process.env["A"]\n  && process.env["B"];',
    "it.skipIf(!url)(n, f);",
  );
  no(
    "a wrapped definition",
    'const pg = db\n  ? process.env["PG"]\n  : undefined;',
    "it.skipIf(!pg)(n, f);",
  );
  no(
    "&& on the next line",
    "const url = process.env.A &&\n  process.env.B;",
    "it.skipIf(!url)(n, f);",
  );
  no(
    "another variable",
    'const raw = process.env["A"];',
    "const url = raw;",
    "it.skipIf(!url)(n, f);",
  );
  no("a call around it", 'const url = pick(process.env["A"]);', "it.skipIf(!url)(n, f);");
  no("defined twice", env, 'let url = process.env["B"];', "it.skipIf(!url)(n, f);");
  no("no definition", "it.skipIf(!url)(n, f);");
  no(
    "two conditions",
    env,
    'test(n, { skip: url === undefined || pg === undefined ? "set both" : false });',
  );
  no("more after a form", env, 'test(n, { skip: url === undefined ? "set" : false || !pg });');
  no("false || !url", env, "test(n, { skip: false || !url });");
  no("a nested skipIf", env, "it.skipIf(!ready(check(url)))(n, f);");
  no("runIf", env, "it.runIf(url)(n, f);");
  no(".skip without a call", env, "const suite = url ? describe : describe.skip;");
  no("{ skip }", env, "test(n, { skip }, f);");
  no("context.skip", env, 'context.skip("local only");');
  // Constants and types aren't guards.
  assert.deepEqual(
    unread("test(n, { skip: 20 });", "type O = { skip: boolean };", "test(n, { skip: true });"),
    [],
  );
});

void test("an UNREAD_GUARDS entry's settings are held to the runs like any read guard", () => {
  const entry = UNREAD_GUARDS.find(({ file }) => file.endsWith("invite-identity.mysql.test.ts"));
  assert.ok(entry);
  const readFile = (file: string) => (file === entry.file ? entry.guard : "");
  const quiet = (env: Record<string, string>) =>
    quietSkips([{ file: entry.file, env, via: [] }], readFile).length;
  assert.equal(quiet({ INVITE_MYSQL_TEST_URL: "x" }), 0);
  assert.equal(quiet({ DATABASE_URL: "x" }), 0);
  // The setting renamed in the workflow.
  assert.equal(quiet({ INVITE_MYSQL_URL: "x" }), 1);
  const both = UNREAD_GUARDS.find(({ file }) => file.endsWith("progress/import.test.ts"));
  assert.ok(both);
  const bothRead = (file: string) => (file === both.file ? both.guard : "");
  const quietBoth = (env: Record<string, string>) =>
    quietSkips([{ file: both.file, env, via: [] }], bothRead).length;
  assert.equal(quietBoth({ PROGRESS_IMPORT_TEST_DATABASE_URL: "x" }), 1);
  assert.equal(
    quietBoth({ PROGRESS_IMPORT_TEST_DATABASE_URL: "x", PROGRESS_EXPORT_TEST_PG_URL: "x" }),
    0,
  );
});

void test("a runner or config sets a setting only by assigning it, not in a comment", () => {
  const files: Record<string, string> = {
    "a.test.ts":
      'const url = process.env["FEEDS_URL"];\ndescribe.skipIf(!url)("on MySQL", () => {});',
    "comment.ts":
      "// Sets FEEDS_URL for the suite.\n/* FEEDS_URL = later */\nrun(env); // FEEDS_URL",
    "object.ts": "run({ FEEDS_URL: url });",
    "quoted.ts": 'env["FEEDS_URL"] = url;',
    "dotted.ts": "process.env.FEEDS_URL = url;",
    "compare.ts": 'if (env.FEEDS_URL === "") run();',
    "ternary.ts": "const url = ci ? process.env.FEEDS_URL : local;",
    "longer.ts": "run({ OLD_FEEDS_URL: url });",
  };
  const readFile = (file: string) => files[file] ?? "";
  const quiet = (via: string) =>
    quietSkips([{ file: "a.test.ts", env: {}, via: [via] }], readFile).length;
  assert.equal(quiet("comment.ts"), 1);
  assert.equal(quiet("compare.ts"), 1);
  assert.equal(quiet("ternary.ts"), 1);
  assert.equal(quiet("longer.ts"), 1);
  assert.equal(quiet("object.ts"), 0);
  assert.equal(quiet("quoted.ts"), 0);
  assert.equal(quiet("dotted.ts"), 0);
  // X="" in a command sets X to nothing.
  assert.deepEqual(simpleCommands('FEEDS_URL="" pnpm feeds')[0]?.env, { FEEDS_URL: "" });
});

void test("every UNREAD_GUARDS entry is still in a test a workflow runs, word for word", () => {
  const run = new Set(workflows.flatMap(({ file }) => workflowFiles(file)));
  for (const entry of UNREAD_GUARDS) {
    assert.ok(run.has(entry.file), `${entry.file}: no workflow runs it, so it needs no entry`);
    const text = readFileSync(path.join(ROOT, entry.file), "utf8");
    assert.ok(
      skipGuards(text).some(({ guard }) => guard === entry.guard),
      `${entry.file} no longer has ${entry.guard}`,
    );
    assert.ok(
      text.includes(entry.definition),
      `${entry.file}: the lines behind ${entry.guard} changed; check the settings it needs and copy them here again`,
    );
  }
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
    "scripts/member-email-change-marketing.ts",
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
    const files = execFileSync("git", ["ls-files", "-z"], {
      cwd: ROOT,
      encoding: "utf8",
      env: gitEnv(),
    })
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
        env: { ...gitEnv(), GIT_GLOB_PATHSPECS: "1" },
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
