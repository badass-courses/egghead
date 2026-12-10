import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { z } from "zod";
import {
  authCapabilityViolations,
  nonLiteralModuleViolations,
  createCapabilityProgram,
  excludedConfigViolations,
} from "./auth-capability-fence";

const root = new URL("../", import.meta.url);
const configExclusions = z
  .array(z.object({ file: z.string(), reason: z.string().trim().min(1) }))
  .parse(
    JSON.parse(
      readFileSync(
        new URL("scripts/contracts/auth-capability-config-exclusions.json", root),
        "utf8",
      ),
    ),
  );
const reviewedSites = z
  .array(
    z.object({
      capability: z.string(),
      file: z.string(),
      statement: z.string(),
      reason: z.string().trim().min(1),
      bindings: z.array(
        z.object({ name: z.string(), usage: z.enum(["auth-factory", "auth-config"]) }),
      ),
      references: z
        .array(z.object({ local: z.string(), module: z.string(), export: z.string() }))
        .optional(),
    }),
  )
  .parse(
    JSON.parse(
      readFileSync(new URL("scripts/contracts/auth-capability-reviewed-sites.json", root), "utf8"),
    ),
  );
const boundaries = z
  .array(
    z.object({
      module: z.string(),
      exports: z.array(z.string()),
      callers: z.record(z.string(), z.string().trim().min(1)),
      usage: z.enum(["auth-factory", "auth-config", "direct-call"]),
      consumers: z
        .array(
          z.object({
            module: z.string(),
            export: z.string(),
            argument: z.number().int().nonnegative(),
            property: z.string().optional(),
          }),
        )
        .optional(),
      producers: z.array(z.object({ module: z.string(), export: z.string() })).optional(),
    }),
  )
  .parse(
    JSON.parse(readFileSync(new URL("scripts/contracts/auth-capabilities.json", root), "utf8")),
  )
  .map((boundary) =>
    Object.assign({}, boundary, {
      reviews: reviewedSites.filter((review) => review.capability === boundary.module),
    }),
  );
function assertPolicyViolation(
  violations: readonly string[],
  reason: string | RegExp,
  scenario: string,
) {
  const detail = `${scenario}: ${violations.join("; ")}`;
  if (typeof reason === "string") assert.ok(violations.includes(reason), detail);
  else assert.match(violations.join("\n"), reason, detail);
  assert.ok(
    !violations.some((violation) => /overlay|unresolved|program does not contain/.test(violation)),
    detail,
  );
}
function assertValueReferenceRefused(violations: readonly string[], scenario: string) {
  assertPolicyViolation(violations, /^unrecognised capability reference at line \d+$/m, scenario);
}
function files(directory: string): string[] {
  return readdirSync(new URL(directory, root), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (
      entry.name.startsWith(".") ||
      ["node_modules", "dist", "coverage", "test", "tests", "fixtures"].includes(entry.name)
    )
      return [];
    return entry.isDirectory()
      ? files(path)
      : /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|spec)\./.test(path)
        ? [path]
        : [];
  });
}
void test("negative assertions reject unrelated declaration and overlay failures", () => {
  for (const reason of [
    "overlay cannot replace a trusted producer or consumer declaration",
    "unresolved capability declaration",
    "program does not contain the exact supplied source",
  ])
    assert.throws(() => assertValueReferenceRefused([reason], "unrelated rejection"));
});
void test("virtual source resolves the installed Auth.js consumer, not a same-name parameter", () => {
  const original = boundaries.find((entry) => entry.exports.includes("authConfig"));
  assert.ok(original);
  const file = "apps/web/src/server/virtual-auth-symbols.ts";
  const boundary = Object.assign({}, original, {
    callers: { [file]: "Reviewed virtual Auth.js installation." },
  });
  const prefix =
    'import NextAuth from "next-auth"; import {authConfig} from "../coursebuilder/auth-config"; ';
  assert.deepEqual(authCapabilityViolations(prefix + "NextAuth(authConfig)", file, boundary), []);
  assertValueReferenceRefused(
    authCapabilityViolations(
      prefix + "function leak({NextAuth}) { return NextAuth(authConfig) }",
      file,
      boundary,
    ),
    "destructured installed consumer shadow",
  );
});

void test("excluded configs cannot directly or transitively reach capability modules or consumers", () => {
  const file = "packages/mail/config.ts";
  const boundary = {
    module: "packages/mail/delivery.ts",
    exports: ["sendNotice"],
    callers: {},
    usage: "direct-call" as const,
    consumers: [{ module: "packages/mail/consumer.ts", export: "installAuth", argument: 0 }],
  };
  const fixtures = new Map([
    [boundary.module, "export function sendNotice() {}"],
    ["packages/mail/consumer.ts", "export function installAuth(value) {}"],
    ["packages/mail/proxy.ts", 'export {sendNotice} from "./delivery"'],
  ]);
  const safe = "export default {}";
  assert.deepEqual(
    excludedConfigViolations(
      createCapabilityProgram([file], new Map([...fixtures, [file, safe]])),
      file,
      [boundary],
    ),
    [],
  );
  for (const code of [
    'import {sendNotice} from "./delivery"',
    'import {sendNotice} from "./proxy"',
    'import {installAuth} from "./consumer"',
  ])
    assertPolicyViolation(
      excludedConfigViolations(
        createCapabilityProgram([file], new Map([...fixtures, [file, code]])),
        file,
        [boundary],
      ),
      "excluded config reaches a capability definition or consumer",
      code,
    );
});

void test("shorthand object values cannot escape protected factories or configs", () => {
  for (const name of ["getAuthCourseBuilderAdapter", "authConfig"]) {
    const boundary = boundaries.find((entry) => entry.exports.includes(name));
    assert.ok(boundary);
    const file =
      name === "authConfig"
        ? "apps/web/src/server/auth.ts"
        : "apps/web/src/coursebuilder/auth-config.ts";
    const code = `import { ${name} } from "${name === "authConfig" ? "../coursebuilder/auth-config" : "../db/adapter"}"; export const leaked = { ${name} };`;
    assertValueReferenceRefused(authCapabilityViolations(code, file, boundary), name);
  }
});
void test("destructuring defaults cannot borrow a protected value", () => {
  const boundary = boundaries.find((entry) =>
    entry.exports.includes("getAuthCourseBuilderAdapter"),
  );
  assert.ok(boundary);
  for (const suffix of [
    "const { factory = getAuthCourseBuilderAdapter } = source",
    "function leak({factory = getAuthCourseBuilderAdapter}) { return factory }",
    "({ factory = getAuthCourseBuilderAdapter } = source)",
  ])
    assertValueReferenceRefused(
      authCapabilityViolations(
        'import {getAuthCourseBuilderAdapter} from "../db/adapter"; ' + suffix,
        "apps/web/src/coursebuilder/auth-config.ts",
        boundary,
      ),
      suffix,
    );
});
void test("local export specifiers cannot forward a protected import", () => {
  const boundary = boundaries.find((entry) => entry.exports.includes("authConfig"));
  assert.ok(boundary);
  for (const suffix of ["export {authConfig}", "export {authConfig as leaked}"])
    assertValueReferenceRefused(
      authCapabilityViolations(
        'import {authConfig} from "../coursebuilder/auth-config"; ' + suffix,
        "apps/web/src/server/auth.ts",
        boundary,
      ),
      suffix,
    );
});
void test("default exports cannot forward a protected import", () => {
  const boundary = boundaries.find((entry) => entry.exports.includes("authConfig"));
  assert.ok(boundary);
  assertValueReferenceRefused(
    authCapabilityViolations(
      'import {authConfig} from "../coursebuilder/auth-config"; export default authConfig',
      "apps/web/src/server/auth.ts",
      boundary,
    ),
    "default export",
  );
});
void test("excluded configuration globals cannot be aliased or computed", () => {
  const file = "apps/web/config-alias-fixture.ts";
  const boundary = { module: "packages/fixture/src/protected.ts", exports: ["make"], callers: {} };
  const factory =
    'import {createRequire} from "node:module"; const sdkLoader=createRequire(import.meta.url); ';
  const globalReason = "excluded config references a forbidden loader global";
  const pathReason = "excluded config aliases or executes a path-only loader";
  for (const [code, reason] of [
    ["const scope = module; scope[key](path)", globalReason],
    ["const scope = require; scope(path)", globalReason],
    ["const scope = globalThis; scope[key](path)", globalReason],
    ["const scope = global; scope[key](path)", globalReason],
    [
      "const scope = process.mainModule; scope[key](path)",
      "native loader or module reference outside the closed grammar",
    ],
    ["module[key](path)", globalReason],
    ["globalThis[key](path)", globalReason],
    [factory + "const scope=sdkLoader; scope[key](path)", pathReason],
    [factory + "const value={sdkLoader}", pathReason],
  ] as const) {
    const program = createCapabilityProgram(
      [file, boundary.module],
      new Map([
        [file, code],
        [boundary.module, "export function make() {}"],
      ]),
    );
    assertPolicyViolation(excludedConfigViolations(program, file, [boundary]), reason, code);
  }
});
void test("excluded configuration permits only exports writes, literal require and fixed path resolution", () => {
  const file = "apps/web/config-closed-fixture.ts";
  const boundary = { module: "packages/fixture/src/protected.ts", exports: ["make"], callers: {} };
  for (const code of [
    "module.exports = {plugins:{}}",
    'module.exports = require("node:path")',
    'import {createRequire} from "node:module"; const sdkLoader=createRequire(import.meta.url); export default sdkLoader.resolve("node:path")',
  ]) {
    const program = createCapabilityProgram(
      [file, boundary.module],
      new Map([
        [file, code],
        [boundary.module, "export function make() {}"],
      ]),
    );
    assert.deepEqual(excludedConfigViolations(program, file, [boundary]), [], code);
  }
});
void test("real producer declaration overlays are not authority", () => {
  const boundary = boundaries.find((entry) =>
    entry.exports.includes("getAuthCourseBuilderAdapter"),
  );
  assert.ok(boundary);
  const code = "export function getAuthCourseBuilderAdapter() { return {} }";
  assert.deepEqual(authCapabilityViolations(code, boundary.module, boundary), [
    "overlay cannot replace a trusted producer or consumer declaration",
  ]);
});
void test("real consumer declaration overlays are not authority", () => {
  const boundary = boundaries.find((entry) =>
    entry.exports.includes("getAuthCourseBuilderAdapter"),
  );
  assert.ok(boundary);
  const file = "apps/web/src/coursebuilder/virtual-trust.ts";
  const consumer = "apps/web/src/server/auth-js-adapter.ts";
  const code =
    'import {getAuthCourseBuilderAdapter} from "../db/adapter"; import {createAuthJsAdapter} from "../server/auth-js-adapter"; createAuthJsAdapter(getAuthCourseBuilderAdapter())';
  const program = createCapabilityProgram(
    [file, boundary.module, consumer],
    new Map([
      [file, code],
      [consumer, "export function createAuthJsAdapter(value) {return value}"],
    ]),
  );
  assert.deepEqual(
    authCapabilityViolations(
      code,
      file,
      Object.assign({}, boundary, { callers: { [file]: "Fixture caller." } }),
      program,
    ),
    ["overlay cannot replace a trusted producer or consumer declaration"],
  );
});
void test("installed declaration overlays are refused, including nonexistent package paths", () => {
  assert.throws(
    () =>
      createCapabilityProgram(
        [],
        new Map([
          [
            "node_modules/forged/index.d.ts",
            "export default function accept(value: unknown): unknown;",
          ],
        ]),
      ),
    { name: "Error", message: "Installed declarations cannot be replaced by an overlay" },
  );
});

void test("computed loader access fails closed", () => {
  const boundary = boundaries[0];
  assert.ok(boundary);
  for (const code of [
    'const scope = globalThis; scope["require"](p)',
    'const scope = globalThis; scope["module"][key](p)',
  ])
    assertPolicyViolation(
      authCapabilityViolations(code, "apps/web/src/computed.ts", boundary),
      "native loader or module reference outside the closed grammar",
      code,
    );
  for (const [code, reason] of [
    ['module["require"](p)', "module object reference is not permitted"],
    ["module[key](p)", "module object reference is not permitted"],
    ['globalThis["require"](p)', "global loader access is not permitted"],
    ['const loader = module["require"]', "module object reference is not permitted"],
  ] as const)
    assertPolicyViolation(
      nonLiteralModuleViolations(code, "apps/web/src/computed.ts"),
      reason,
      code,
    );
});
void test("a destructured parameter cannot impersonate the real consumer", () => {
  const boundary = boundaries[0];
  assert.ok(boundary);
  const code =
    'import {getAuthCourseBuilderAdapter} from "../db/adapter"; import {createAuthJsAdapter} from "../server/auth-js-adapter"; function leak({createAuthJsAdapter}) { return createAuthJsAdapter(getAuthCourseBuilderAdapter()) }';
  assertValueReferenceRefused(
    authCapabilityViolations(code, "apps/web/src/coursebuilder/auth-config.ts", boundary),
    "destructured adapter consumer shadow",
  );
});
void test("local producer declarations exported later retain their protected identity", () => {
  const registered = boundaries[0];
  assert.ok(registered);
  const boundary = Object.assign({}, registered, {
    module: "packages/fixture/src/local-producer.ts",
  });
  assert.deepEqual(
    authCapabilityViolations(
      "function getAuthCourseBuilderAdapter() { return {} }; export {getAuthCourseBuilderAdapter};",
      boundary.module,
      boundary,
    ),
    [],
  );
  for (const suffix of [
    "const alias = getAuthCourseBuilderAdapter",
    "export function leak() { return getAuthCourseBuilderAdapter() }",
  ])
    assertValueReferenceRefused(
      authCapabilityViolations(
        "function getAuthCourseBuilderAdapter() { return {} }; export {getAuthCourseBuilderAdapter}; " +
          suffix,
        boundary.module,
        boundary,
      ),
      suffix,
    );
});

void test("only explicit Auth-owned modules acquire access capabilities, without forwarding them", () => {
  const sourceFiles = [...files("apps"), ...files("packages")];
  const program = createCapabilityProgram(sourceFiles);
  assert.equal(new Set(configExclusions.map((entry) => entry.file)).size, configExclusions.length);
  for (const file of sourceFiles) {
    if (configExclusions.some((entry) => entry.file === file)) {
      assert.deepEqual(
        excludedConfigViolations(program, file, boundaries),
        [],
        file + " excluded config reachability",
      );
      continue;
    }
    const code = readFileSync(new URL(file, root), "utf8");
    assert.deepEqual(
      nonLiteralModuleViolations(code, file),
      [],
      file + " unknown module acquisition",
    );
    for (const boundary of boundaries)
      assert.deepEqual(
        authCapabilityViolations(code, file, boundary, program),
        [],
        file + " -> " + boundary.module,
      );
  }
});
void test("a fourth module cannot acquire an access adapter through any import spelling", () => {
  const boundary = boundaries[0];
  assert.ok(boundary);
  for (const code of [
    'const module = "./db/adapter"; const raw = await import(module)',
    'import { getAuthCourseBuilderAdapter } from "./db/adapter"',
    'import { getAuthCourseBuilderAdapter as make } from "./db/adapter"',
    'import * as storage from "./db/adapter"',
    'const { getAuthCourseBuilderAdapter: make } = await import("./db/adapter")',
    'import("./db/adapter").then(({getAuthCourseBuilderAdapter: make}) => make())',
    'export { getAuthCourseBuilderAdapter as make } from "./db/adapter"',
    'export * from "./db/adapter"',
  ])
    assert.ok(authCapabilityViolations(code, "apps/web/src/fourth.ts", boundary).length, code);
  assert.deepEqual(
    authCapabilityViolations(
      'import { getCourseBuilderAdapter } from "./db/adapter"',
      "apps/web/src/fourth.ts",
      boundary,
    ),
    [],
  );
});
void test("even an allowlisted Auth module cannot export or hand out its raw capability", () => {
  const boundary = boundaries[0];
  assert.ok(boundary);
  const prefix = 'import { getAuthCourseBuilderAdapter as make } from "../db/adapter"; ';
  for (const code of [
    'export { getAuthCourseBuilderAdapter } from "../db/adapter"',
    prefix + "export { make as factory }",
    prefix + "export default make",
    prefix + "export const leaked = make()",
    prefix + "export function leak() { return make() }",
    prefix + "export function leak() { if (enabled) return make() }",
    prefix + "const raw = make(); export function leak() { return raw }",
    prefix + "const raw = make(); publishToSdk(raw)",
    prefix + 'import NextAuth from "random-sdk"; NextAuth(make())',
    prefix + "export const leak = function () { return make() }",
    prefix + "export default function () { return make() }",
    prefix + "export const leak = { get adapter() { return make() } }",
    prefix + "export default () => make()",
    prefix + "function helper() { return make() }; export function leak() { return helper() }",
  ])
    assert.ok(
      authCapabilityViolations(code, "apps/web/src/coursebuilder/auth-config.ts", boundary).length,
      code,
    );
});
void test("unrecognised capability uses fail closed, not just known leak patterns", () => {
  const boundary = boundaries[0];
  assert.ok(boundary);
  const prefix = 'import { getAuthCourseBuilderAdapter } from "../db/adapter"; ';
  for (const code of [
    prefix + "export function leak() { return getAuthCourseBuilderAdapter.call(null) }",
    prefix + "getAuthCourseBuilderAdapter.apply(null, [])",
    prefix + "getAuthCourseBuilderAdapter.bind(null)",
    prefix + "const alias = getAuthCourseBuilderAdapter",
    prefix + "const raw = getAuthCourseBuilderAdapter()",
    prefix + "const object = { ...getAuthCourseBuilderAdapter }",
    prefix + "const object = { ...getAuthCourseBuilderAdapter() }",
    prefix + "getAuthCourseBuilderAdapter.call(null)",
    prefix + "consume(getAuthCourseBuilderAdapter)",
    prefix + "consume(getAuthCourseBuilderAdapter())",
    'const p = "../db/adapter"; const { getAuthCourseBuilderAdapter } = require(p)',
    'const p = "../db/adapter"; const raw = await import(p)',
  ])
    assert.ok(
      authCapabilityViolations(code, "apps/web/src/coursebuilder/auth-config.ts", boundary).length,
      code,
    );
  const fullConfig = {
    module: "apps/web/src/coursebuilder/auth-config.ts",
    exports: ["authConfig"],
    callers: { "apps/web/src/server/auth.ts": "Install directly into Auth.js." },
    usage: "auth-config" as const,
  };
  assert.ok(
    authCapabilityViolations(
      'import { authConfig } from "../coursebuilder/auth-config"; const leaked = { ...authConfig }',
      "apps/web/src/server/auth.ts",
      fullConfig,
    ).length,
  );
});

void test("direct-call mode protects its defining module as well as its callers", () => {
  const boundary = {
    module: "packages/mail/src/delivery.ts",
    exports: ["sendNotice"],
    callers: { "packages/mail/src/job.ts": "Reviewed job only." },
    usage: "direct-call" as const,
  };
  assert.deepEqual(
    authCapabilityViolations(
      "export async function sendNotice() { return { status: 'sent' } }",
      boundary.module,
      boundary,
    ),
    [],
  );
  assert.deepEqual(
    authCapabilityViolations(
      'import { sendNotice } from "./delivery"; await sendNotice()',
      "packages/mail/src/job.ts",
      boundary,
      createCapabilityProgram(
        [boundary.module, "packages/mail/src/job.ts"],
        new Map([
          [boundary.module, "export function sendNotice() {}"],
          [
            "packages/mail/src/job.ts",
            'import { sendNotice } from "./delivery"; await sendNotice()',
          ],
        ]),
      ),
    ),
    [],
  );
  assert.deepEqual(
    authCapabilityViolations(
      "export function sendNotice() {}; sendNotice()",
      boundary.module,
      Object.assign({}, boundary, {
        callers: { [boundary.module]: "Explicitly reviewed producer self-call." },
      }),
    ),
    [],
  );
  for (const suffix of [
    "export function otherMail(input) { return sendNotice(input) }",
    "sendNotice()",
    "export const escape = sendNotice",
    "export function leak() { return sendNotice }",
    "const alias = sendNotice",
    "sendNotice.call(null)",
    "sendNotice.apply(null, [])",
    "sendNotice.bind(null)",
    "const object = { ...sendNotice }",
    "consume(sendNotice)",
    "export { sendNotice as forwarded }",
  ])
    assert.ok(
      authCapabilityViolations(
        "export function sendNotice() {} ; " + suffix,
        boundary.module,
        boundary,
      ).length,
      suffix,
    );
});

void test("full config and its factory cannot be borrowed, spread or aliased", () => {
  const boundary = boundaries.find((entry) => entry.exports.includes("authConfig"));
  assert.ok(boundary);
  const prefix =
    'import NextAuth from "next-auth"; import { authConfig } from "../coursebuilder/auth-config"; ';
  assert.deepEqual(
    authCapabilityViolations(
      prefix + "NextAuth(authConfig)",
      "apps/web/src/server/auth.ts",
      boundary,
    ),
    [],
  );
  for (const suffix of [
    "const raw = authConfig",
    "const raw = {...authConfig}",
    "const raw = authConfig.adapter",
    "publish(authConfig)",
    "export {authConfig}",
    "NextAuth({ ...authConfig })",
  ])
    assert.ok(
      authCapabilityViolations(prefix + suffix, "apps/web/src/server/auth.ts", boundary).length,
      suffix,
    );
  const factory = boundaries.find((entry) => entry.exports.includes("createAuthConfig"));
  assert.ok(factory);
  assert.ok(
    authCapabilityViolations(
      'import { createAuthConfig } from "../coursebuilder/auth-config-factory"; createAuthConfig({})',
      "apps/web/src/server/fourth.ts",
      factory,
    ).length,
  );
});

void test("reviewed statements cannot authorise changed, duplicated or downstream alias use", () => {
  const file = "apps/web/src/consumer.ts";
  const statement = "const raw = make();";
  const tree = ts.createSourceFile(file, statement, ts.ScriptTarget.Latest, true);
  const node = tree.statements[0];
  assert.ok(node);
  const boundary = {
    module: "apps/web/src/secure.ts",
    exports: ["make"],
    callers: { [file]: "Auth producer." },
    usage: "auth-factory" as const,
    reviews: [
      {
        file,
        statement: ts
          .createPrinter({ removeComments: true })
          .printNode(ts.EmitHint.Unspecified, node, tree),
        reason: "Temporary reviewed binding; PR 121 owns replacement.",
        bindings: [{ name: "raw", usage: "auth-config" as const }],
      },
    ],
  };
  const prefix = 'import { make } from "./secure"; ';
  assert.deepEqual(
    authCapabilityViolations(
      prefix + statement,
      file,
      boundary,
      createCapabilityProgram(
        [file, boundary.module],
        new Map([
          [file, prefix + statement],
          [boundary.module, "export function make() { return {} }"],
        ]),
      ),
    ),
    [],
  );
  for (const code of [
    prefix + statement + "publish(raw)",
    prefix + statement + "function second() { const raw = make(); }",
    prefix + "const raw = make.call(null)",
  ])
    assert.ok(authCapabilityViolations(code, file, boundary).length, code);
});

void test("unknown module acquisition fails in every source tree, with no capability import required", () => {
  for (const file of [
    "apps/web/src/unknown.ts",
    "apps/builder-egghead/src/unknown.ts",
    "packages/mail/src/unknown.ts",
  ])
    for (const code of ['const p = "./secure"; require(p)', 'const p = "./secure"; import(p)'])
      assert.ok(nonLiteralModuleViolations(code, file).length, file + code);
  for (const code of [
    "const load = require; load(path)",
    'import {createRequire} from "node:module"; const load = createRequire(import.meta.url); load(path)',
    'import * as moduleApi from "node:module"; moduleApi.createRequire(import.meta.url)(path)',
  ])
    assert.ok(nonLiteralModuleViolations(code, "packages/mail/src/unknown.ts").length, code);
  assert.ok(
    nonLiteralModuleViolations(
      'import {createRequire} from "node:module"; const load = createRequire(import.meta.url); load("node:path")',
      "packages/mail/src/known.ts",
    ).length,
  );
  assert.deepEqual(
    nonLiteralModuleViolations(
      'require("node:path"); import("node:fs")',
      "packages/mail/src/known.ts",
    ),
    [],
  );
});

void test("builder SDK and middleware keep the audited secret-only getter wired", () => {
  for (const [file, property, call] of [
    ["apps/builder-egghead/src/coursebuilder/course-builder-config.ts", "authConfig", true],
    ["apps/builder-egghead/src/inngest/inngest.server.ts", "getAuthConfig", false],
  ] as const) {
    const tree = ts.createSourceFile(
      file,
      readFileSync(new URL(file, root), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    let count = 0;
    const visit = (node: ts.Node) => {
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === property
      ) {
        count++;
        if (call)
          assert.ok(
            ts.isCallExpression(node.initializer) &&
              ts.isIdentifier(node.initializer.expression) &&
              node.initializer.expression.text === "getSdkAuthConfig" &&
              node.initializer.arguments.length === 0,
          );
        else
          assert.ok(
            ts.isIdentifier(node.initializer) && node.initializer.text === "getSdkAuthConfig",
          );
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    assert.equal(count, 1, file);
  }
});

void test("installed core runtime has no authConfig readers to broaden the secret-only SDK contract", () => {
  const runtime = files("node_modules/@coursebuilder/core/dist").filter((file) =>
    /\.(?:js|cjs)$/.test(file),
  );
  assert.ok(
    runtime.length > 0,
    "inspect the installed runtime, not only declarations or source maps",
  );
  const readers = runtime.filter((file) =>
    /\b(?:authConfig|getAuthConfig)\b/.test(readFileSync(new URL(file, root), "utf8")),
  );
  assert.deepEqual(
    readers,
    [],
    "The installed core auth contract changed. Re-audit every read and the SDK magic-link regression before widening it.",
  );
});

void test("the requested-link transport is private and accepts exactly recipient and link", () => {
  const file = "apps/web/src/coursebuilder/email-provider.ts";
  const tree = ts.createSourceFile(
    file,
    readFileSync(new URL(file, root), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  let count = 0;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "sendSignInEmail") {
      count++;
      assert.equal(node.parameters.length, 2);
      assert.equal(
        ts.isSourceFile(node.parent),
        false,
        "capability stays inside the Auth provider closure",
      );
      assert.equal(
        node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false,
        false,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.equal(count, 1);
});
