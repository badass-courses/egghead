import ts from "typescript";
import { dirname, join, normalize } from "node:path";

const exported = (node: ts.Node) =>
  ts.canHaveModifiers(node) &&
  Boolean(ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));

export type CapabilityBoundary = {
  module: string;
  exports: readonly string[];
  callers: Readonly<Record<string, string>>;
};

/** AST policy, not a text search: aliases, namespace/dynamic imports and export
 * forwarding all acquire the same capability. Auth facades stay separately fenced.
 */
export function authCapabilityViolations(
  code: string,
  file: string,
  boundary: CapabilityBoundary,
): string[] {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = new Set<string>();
  const failures = new Set<string>();
  const modulePath = (node: ts.Node | undefined) => {
    if (!node || !ts.isStringLiteralLike(node)) return undefined;
    const target = node.text.startsWith("@/")
      ? join("apps/web/src", node.text.slice(2))
      : node.text.startsWith(".")
        ? join(dirname(file), node.text)
        : node.text;
    return normalize(target).replace(/\.[cm]?[jt]sx?$/, "");
  };
  const matches = (node: ts.Node | undefined) =>
    modulePath(node) === boundary.module.replace(/\.ts$/, "");
  const constructors = new Map<string, readonly string[]>([
    ["next-auth", ["default"]],
    ["apps/web/src/server/auth-js-adapter", ["createAuthJsAdapter"]],
    ["apps/web/src/server/beta-auth-adapter", ["createBetaAuthAdapter"]],
    ["apps/web/src/coursebuilder/auth-config-factory", ["createAuthConfig"]],
  ]);
  const authConstructors = new Set<string>();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const allowed = constructors.get(modulePath(statement.moduleSpecifier) ?? "");
    if (!allowed) continue;
    const clause = statement.importClause;
    if (clause?.name && allowed.includes("default")) authConstructors.add(clause.name.text);
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings))
      for (const entry of clause.namedBindings.elements)
        if (!entry.isTypeOnly && allowed.includes(entry.propertyName?.text ?? entry.name.text))
          authConstructors.add(entry.name.text);
  }
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      (!node.arguments[0] || !ts.isStringLiteralLike(node.arguments[0]))
    )
      failures.add("unproved dynamic module acquisition");
    if (
      ts.isImportDeclaration(node) &&
      matches(node.moduleSpecifier) &&
      !node.importClause?.isTypeOnly
    ) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (clause?.name) names.add(clause.name.text);
      if (bindings && ts.isNamespaceImport(bindings)) names.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings))
        for (const entry of bindings.elements)
          if (
            !entry.isTypeOnly &&
            boundary.exports.includes(entry.propertyName?.text ?? entry.name.text)
          )
            names.add(entry.name.text);
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && matches(node.moduleSpecifier)) {
      if (
        !node.exportClause ||
        !ts.isNamedExports(node.exportClause) ||
        node.exportClause.elements.some(
          (entry) =>
            !entry.isTypeOnly &&
            boundary.exports.includes(entry.propertyName?.text ?? entry.name.text),
        )
      )
        failures.add("capability re-export");
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
      matches(node.arguments[0])
    ) {
      const value = ts.isAwaitExpression(node.parent) ? node.parent : node;
      const binding = value.parent;
      const publicOnly =
        ts.isVariableDeclaration(binding) &&
        binding.initializer === value &&
        ts.isObjectBindingPattern(binding.name) &&
        binding.name.elements.every((item) => {
          const key = item.propertyName ?? item.name;
          return (
            !item.dotDotDotToken && ts.isIdentifier(key) && !boundary.exports.includes(key.text)
          );
        });
      if (!publicOnly) failures.add("dynamic capability acquisition");
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  if ((names.size || failures.size) && !boundary.callers[file]) failures.add("non-Auth caller");
  // Dynamic module acquisition cannot be audited down to a named capability.
  // Even an Auth-owned file must keep these imports statically explicit.
  const exposes = (node: ts.Node | undefined): boolean => {
    if (!node) return false;
    if (ts.isIdentifier(node)) return names.has(node.text);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isAwaitExpression(node)
    )
      return exposes(node.expression);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      return exposes(node.expression);
    if (ts.isCallExpression(node))
      return ts.isIdentifier(node.expression)
        ? names.has(node.expression.text)
        : ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "bind" &&
            exposes(node.expression.expression);
    if (ts.isConditionalExpression(node)) return exposes(node.whenTrue) || exposes(node.whenFalse);
    if (ts.isObjectLiteralExpression(node))
      return node.properties.some((property) =>
        ts.isShorthandPropertyAssignment(property)
          ? exposes(property.name)
          : ts.isPropertyAssignment(property)
            ? exposes(property.initializer)
            : ts.isSpreadAssignment(property)
              ? exposes(property.expression)
              : (ts.isMethodDeclaration(property) || ts.isGetAccessorDeclaration(property)) &&
                Boolean(property.body && returnsRaw(property.body)),
      );
    if (ts.isArrayLiteralExpression(node)) return node.elements.some(exposes);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node))
      return ts.isBlock(node.body) ? returnsRaw(node.body) : exposes(node.body);
    return false;
  };
  const returnsRaw = (body: ts.Node): boolean => {
    let found = false;
    const inspect = (node: ts.Node) => {
      if (ts.isReturnStatement(node) && exposes(node.expression)) found = true;
      if (!ts.isFunctionLike(node)) ts.forEachChild(node, inspect);
    };
    ts.forEachChild(body, inspect);
    return found;
  };
  const bindNames = (binding: ts.BindingName) => {
    if (ts.isIdentifier(binding)) names.add(binding.text);
    else for (const item of binding.elements) if (ts.isBindingElement(item)) bindNames(item.name);
  };
  // Propagate local aliases and private helper returns to a fixed point. Merely
  // renaming the factory or storing its result does not make it public-safe.
  let changed = true;
  while (changed) {
    const size = names.size;
    const collect = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && exposes(node.initializer)) bindNames(node.name);
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left) &&
        exposes(node.right)
      )
        names.add(node.left.text);
      if (ts.isFunctionDeclaration(node) && node.name && node.body && returnsRaw(node.body))
        names.add(node.name.text);
      ts.forEachChild(node, collect);
    };
    collect(tree);
    changed = names.size !== size;
  }
  const check = (node: ts.Node) => {
    if (ts.isExportAssignment(node) && exposes(node.expression))
      failures.add("capability default export");
    if (
      ts.isExportDeclaration(node) &&
      !node.moduleSpecifier &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause) &&
      node.exportClause.elements.some((entry) =>
        names.has(entry.propertyName?.text ?? entry.name.text),
      )
    )
      failures.add("capability local export");
    if (
      ts.isVariableStatement(node) &&
      exported(node) &&
      node.declarationList.declarations.some((item) => exposes(item.initializer))
    )
      failures.add("capability exported binding");
    if (ts.isFunctionDeclaration(node) && exported(node) && node.body && returnsRaw(node.body))
      failures.add("capability returned from exported function");
    // Only explicit Auth.js adapter constructors may receive the raw capability.
    if (
      (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
      node.arguments?.some(exposes) &&
      !(ts.isIdentifier(node.expression) && authConstructors.has(node.expression.text)) &&
      !(
        file === "apps/web/src/coursebuilder/auth-config.ts" &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "providers" &&
        node.expression.name.text === "push"
      )
    )
      failures.add("capability handed outside Auth constructor");
    ts.forEachChild(node, check);
  };
  check(tree);
  return [...failures];
}
