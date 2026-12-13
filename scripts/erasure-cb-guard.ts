import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import ts from "typescript";
import { sequence } from "./erasure-cb-sequence";
import { refuse } from "./erasure-cb-evidence";
export const SENTINEL_GUARD_FILES = {
  module: "apps/web/src/subscriptions/erasure-sentinel.ts",
  coreModule: "packages/core/src/erasure-sentinel.ts",
  migration: "apps/web/src/subscriptions/grants/migrations/0002-parked-resolution.sql",
  consumers: [
    "apps/web/src/subscriptions/checkout-customer.ts",
    "apps/web/src/subscriptions/checkout.ts",
    "apps/web/src/workshops/checkout.ts",
    "apps/web/src/subscriptions/grants/handler.ts",
    "apps/web/src/subscriptions/grants/mysql-store.ts",
  ],
};
function guardExports(moduleContent: string) {
  const guardModule = ts.createSourceFile("guard.ts", moduleContent, ts.ScriptTarget.Latest, true);
  const exports = new Set<string>();
  for (const node of guardModule.statements)
    if (
      ts.isFunctionDeclaration(node) &&
      node.body &&
      !node.asteriskToken &&
      node.name &&
      /sentinel|erased/i.test(node.name.text) &&
      node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      !node.modifiers.some(
        (m) => m.kind === ts.SyntaxKind.DefaultKeyword || m.kind === ts.SyntaxKind.DeclareKeyword,
      )
    )
      exports.add(node.name.text);
  for (const node of guardModule.statements)
    if (
      ts.isVariableStatement(node) &&
      (node.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0 &&
      node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      !node.modifiers.some(
        (m) => m.kind === ts.SyntaxKind.DefaultKeyword || m.kind === ts.SyntaxKind.DeclareKeyword,
      )
    )
      for (const declaration of node.declarationList.declarations)
        if (
          ts.isIdentifier(declaration.name) &&
          /guard|sentinel|erased/i.test(declaration.name.text) &&
          declaration.initializer &&
          (ts.isArrowFunction(declaration.initializer) ||
            (ts.isFunctionExpression(declaration.initializer) &&
              !declaration.initializer.asteriskToken))
        )
          exports.add(declaration.name.text);
  return exports;
}
function guardValueEvidence(
  content: string,
  moduleContent: string,
  coreModuleContent: string,
  file: string,
) {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const coreExports = guardExports(coreModuleContent);
  const webExports = guardExports(moduleContent);
  const locals = new Set<string>();
  const guardImports = new Set<ts.ImportSpecifier>();
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    const moduleSpecifier = node.moduleSpecifier.text;
    const exports =
      moduleSpecifier === "@egghead/core/erasure-sentinel"
        ? coreExports
        : moduleSpecifier.startsWith(".") &&
            moduleSpecifier.endsWith("/erasure-sentinel") &&
            path.posix.normalize(path.posix.join(path.posix.dirname(file), moduleSpecifier)) ===
              SENTINEL_GUARD_FILES.module.slice(0, -3)
          ? webExports
          : undefined;
    if (!exports) continue;
    const clause = node.importClause;
    if (
      !clause ||
      clause.isTypeOnly ||
      !clause.namedBindings ||
      !ts.isNamedImports(clause.namedBindings)
    )
      continue;
    for (const specifier of clause.namedBindings.elements)
      if (!specifier.isTypeOnly && exports.has((specifier.propertyName ?? specifier.name).text)) {
        locals.add(specifier.name.text);
        guardImports.add(specifier);
      }
  }
  const imported = locals.size > 0;
  const excludeBinding = (name: ts.BindingName) => {
    if (ts.isIdentifier(name)) locals.delete(name.text);
    else
      for (const element of name.elements)
        if (ts.isBindingElement(element)) excludeBinding(element.name);
  };
  // Conservatively reject a local with any competing binding anywhere in the file.
  // Even an unrelated nested scope cannot stand in for calling the imported guard.
  const bindings = (node: ts.Node) => {
    if (ts.isImportSpecifier(node)) {
      if (!guardImports.has(node)) excludeBinding(node.name);
    } else if (
      ts.isVariableDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isBindingElement(node)
    ) {
      excludeBinding(node.name);
    } else if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isClassDeclaration(node) ||
      ts.isClassExpression(node) ||
      ts.isEnumDeclaration(node) ||
      ts.isModuleDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      ts.isNamespaceImport(node) ||
      ts.isImportClause(node)
    ) {
      if (node.name && ts.isIdentifier(node.name)) excludeBinding(node.name);
    }
    ts.forEachChild(node, bindings);
  };
  bindings(source);
  let called = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      locals.has(node.expression.text)
    )
      called = true;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { imported, called };
}
export function guardValueCalled(
  content: string,
  moduleContent: string,
  coreModuleContent = "",
  file = SENTINEL_GUARD_FILES.module,
) {
  const evidence = guardValueEvidence(content, moduleContent, coreModuleContent, file);
  return evidence.imported && evidence.called;
}
export async function verifySentinelGuard(sha: string | undefined, cwd = process.cwd()) {
  if (!sha || !/^[a-f0-9]{40}$/.test(sha)) refuse("SENTINEL_GUARD_SHA_REQUIRED");
  const git = async (args: string[], code: string) => {
    try {
      return (
        await promisify(execFile)("git", args, { cwd, timeout: 30000, maxBuffer: 2 * 1024 * 1024 })
      ).stdout;
    } catch {
      return refuse(code);
    }
  };
  await git(["fetch", "origin", "main"], "SENTINEL_GUARD_FETCH_FAILED");
  if (
    (
      await git(["rev-parse", "--verify", `${sha}^{commit}`], "SENTINEL_GUARD_SHA_UNRESOLVED")
    ).trim() !== sha
  )
    refuse("SENTINEL_GUARD_SHA_UNRESOLVED");
  await git(["merge-base", "--is-ancestor", sha, "origin/main"], "SENTINEL_GUARD_NOT_ON_MAIN");
  const moduleContent = await git(
    ["show", `${sha}:${SENTINEL_GUARD_FILES.module}`],
    "SENTINEL_GUARD_FILES_MISSING",
  );
  const coreModuleContent = await git(
    ["show", `${sha}:${SENTINEL_GUARD_FILES.coreModule}`],
    "SENTINEL_GUARD_FILES_MISSING",
  );
  const migration = await git(
    ["show", `${sha}:${SENTINEL_GUARD_FILES.migration}`],
    "SENTINEL_GUARD_FILES_MISSING",
  );
  if (!moduleContent.trim() || !coreModuleContent.trim() || !migration.trim())
    refuse("SENTINEL_GUARD_FILES_MISSING");
  await sequence(SENTINEL_GUARD_FILES.consumers, async (file) => {
    const content = await git(["show", `${sha}:${file}`], "SENTINEL_GUARD_FILES_MISSING");
    const evidence = guardValueEvidence(content, moduleContent, coreModuleContent, file);
    if (!evidence.imported) refuse("SENTINEL_GUARD_IMPORT_MISSING");
    if (!evidence.called) refuse("SENTINEL_GUARD_CALL_MISSING");
  });
  return sha;
}
