import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { authCapabilityViolations } from "./auth-capability-fence";

const root = new URL("../", import.meta.url);
const boundaries = z
  .array(
    z.object({
      module: z.string(),
      exports: z.array(z.string()),
      callers: z.record(z.string(), z.string().trim().min(1)),
    }),
  )
  .parse(
    JSON.parse(readFileSync(new URL("scripts/contracts/auth-capabilities.json", root), "utf8")),
  );
function files(directory: string): string[] {
  return readdirSync(new URL(directory, root), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory()
      ? files(path)
      : /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|spec)\./.test(path)
        ? [path]
        : [];
  });
}
void test("only explicit Auth-owned modules acquire access capabilities, without forwarding them", () => {
  for (const file of files("apps/web/src")) {
    const code = readFileSync(new URL(file, root), "utf8");
    for (const boundary of boundaries)
      assert.deepEqual(
        authCapabilityViolations(code, file, boundary),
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
