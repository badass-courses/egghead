import ts from "typescript";
import { dirname, join, normalize } from "node:path";

export type CapabilityConsumer = {
  module: string;
  export: string;
  argument: number;
  property?: string | undefined;
};
export type CapabilityUseReview = {
  file: string;
  statement: string;
  reason: string;
  bindings?: readonly { name: string; usage: "auth-factory" | "auth-config" }[];
};
export type CapabilityBoundary = {
  module: string;
  exports: readonly string[];
  callers: Readonly<Record<string, string>>;
  usage?: "auth-factory" | "auth-config" | "direct-call" | undefined;
  consumers?: readonly CapabilityConsumer[] | undefined;
  producers?: readonly { module: string; export: string }[] | undefined;
  reviews?: readonly CapabilityUseReview[] | undefined;
};
export type ModuleAcquisitionReview = { file: string; expression: string; reason: string };
const exported = (node: ts.Node) =>
  ts.canHaveModifiers(node) &&
  Boolean(ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));
const modulePath = (node: ts.Node | undefined, file: string) => {
  if (!node || !ts.isStringLiteralLike(node)) return undefined;
  const sourceRoot =
    file.startsWith("apps/") || file.startsWith("packages/")
      ? file.split("/").slice(0, 2).join("/") + "/src"
      : "apps/web/src";
  return normalize(
    node.text.startsWith("@/")
      ? join(sourceRoot, node.text.slice(2))
      : node.text.startsWith(".")
        ? join(dirname(file), node.text)
        : node.text,
  )
    .replace(/[?#].*$/, "")
    .replace(/\.[cm]?[jt]sx?$/, "");
};
const requireFactories = (tree: ts.SourceFile) =>
  new Set(
    tree.statements.flatMap((node) =>
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      ["node:module", "module"].includes(node.moduleSpecifier.text) &&
      !node.importClause?.isTypeOnly &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
        ? node.importClause.namedBindings.elements
            .filter(
              (entry) =>
                !entry.isTypeOnly &&
                (entry.propertyName?.text ?? entry.name.text) === "createRequire",
            )
            .map((entry) => entry.name.text)
        : [],
    ),
  );
const moduleLoaders = (tree: ts.SourceFile) => {
  const names = new Map([["require", true]]);
  const factories = requireFactories(tree);
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression) &&
      factories.has(node.initializer.expression.text)
    )
      names.set(node.name.text, node.initializer.arguments[0]?.getText(tree) === "import.meta.url");
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return names;
};
const acquisition = (
  node: ts.Node,
  loaders: ReadonlyMap<string, boolean> = new Map([["require", true]]),
): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && loaders.has(node.expression.text)) ||
    (ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "require" &&
      ts.isIdentifier(node.expression.expression) &&
      ["globalThis", "module"].includes(node.expression.expression.text)));

/** No expression evaluation or guessed module names. Every exception is an exact,
 * reasoned review, not permission for an entire file to acquire unknown modules. */
export function nonLiteralModuleViolations(
  code: string,
  file: string,
  reviews: readonly ModuleAcquisitionReview[] = [],
): string[] {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const failures: string[] = [];
  const loaders = moduleLoaders(tree);
  const factories = requireFactories(tree);
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      /^(?:\/|file:|https?:)/.test(node.moduleSpecifier.text)
    )
      failures.push("unproved static module target");
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      ["node:module", "module"].includes(node.moduleSpecifier.text) &&
      !node.importClause?.isTypeOnly &&
      (!node.importClause?.namedBindings ||
        !ts.isNamedImports(node.importClause.namedBindings) ||
        node.importClause.namedBindings.elements.some(
          (entry) =>
            !entry.isTypeOnly && (entry.propertyName?.text ?? entry.name.text) !== "createRequire",
        ))
    )
      failures.push("unrecognised module-loader acquisition");
    if (
      acquisition(node, loaders) &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (["node:module", "module"].includes(node.arguments[0].text) ||
        /^(?:\/|file:|https?:)/.test(node.arguments[0].text) ||
        (ts.isIdentifier(node.expression) &&
          loaders.get(node.expression.text) === false &&
          node.arguments[0].text.startsWith(".")))
    )
      failures.push("unproved module-loader target");
    if (ts.isIdentifier(node) && (loaders.has(node.text) || factories.has(node.text))) {
      const parent = node.parent;
      const declaration =
        (ts.isImportSpecifier(parent) && (parent.name === node || parent.propertyName === node)) ||
        (ts.isVariableDeclaration(parent) &&
          parent.name === node &&
          Boolean(
            parent.initializer &&
            ts.isCallExpression(parent.initializer) &&
            ts.isIdentifier(parent.initializer.expression) &&
            factories.has(parent.initializer.expression.text),
          ));
      const propertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node);
      const direct =
        ts.isCallExpression(parent) &&
        parent.expression === node &&
        (!factories.has(node.text) ||
          (ts.isVariableDeclaration(parent.parent) &&
            parent.parent.initializer === parent &&
            ts.isIdentifier(parent.parent.name)));
      const resolver =
        loaders.has(node.text) &&
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node &&
        parent.name.text === "resolve" &&
        ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent &&
        parent.parent.arguments[0] !== undefined &&
        ts.isStringLiteralLike(parent.parent.arguments[0]);
      if (!declaration && !propertyName && !direct && !resolver)
        failures.push("unrecognised module-loader use");
    }
    if (
      acquisition(node, loaders) &&
      (!node.arguments[0] || !ts.isStringLiteralLike(node.arguments[0])) &&
      !reviews.some(
        (review) =>
          review.file === file && review.expression === node.getText(tree) && review.reason.trim(),
      )
    )
      failures.push(
        `unreviewed non-literal module acquisition at line ${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1}`,
      );
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return failures;
}

/** Capabilities have a closed grammar of permitted references. Unknown syntax is
 * refused; no partial taint propagation or list of recognised escape patterns. */
export function authCapabilityViolations(
  code: string,
  file: string,
  boundary: CapabilityBoundary,
): string[] {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const names = new Map<string, "auth-factory" | "auth-config" | "direct-call">();
  const declarations = new Set<ts.Node>();
  const failures = new Set(nonLiteralModuleViolations(code, file));
  const consumers = new Map<string, CapabilityConsumer[]>();
  const loaders = moduleLoaders(tree);
  const matches = (node: ts.Node | undefined) =>
    modulePath(node, file) === boundary.module.replace(/\.[cm]?[jt]sx?$/, "");
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const clause = statement.importClause;
    if (matches(statement.moduleSpecifier)) {
      if (clause?.name || (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)))
        failures.add("capability requires explicit named imports");
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings))
        for (const entry of clause.namedBindings.elements) {
          if (
            entry.isTypeOnly ||
            !boundary.exports.includes(entry.propertyName?.text ?? entry.name.text)
          )
            continue;
          names.set(entry.name.text, boundary.usage ?? "auth-factory");
          declarations.add(entry.name);
          if (entry.propertyName) {
            declarations.add(entry.propertyName);
            if (entry.propertyName.text !== entry.name.text)
              failures.add("capability import alias");
          }
        }
    }
    for (const consumer of boundary.consumers ?? []) {
      if (
        modulePath(statement.moduleSpecifier, file) !==
        consumer.module.replace(/\.[cm]?[jt]sx?$/, "")
      )
        continue;
      const add = (name: string) => consumers.set(name, [...(consumers.get(name) ?? []), consumer]);
      if (clause?.name && consumer.export === "default") add(clause.name.text);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings))
        for (const entry of clause.namedBindings.elements)
          if (
            !entry.isTypeOnly &&
            (entry.propertyName?.text ?? entry.name.text) === consumer.export
          )
            add(entry.name.text);
    }
  }
  if (file === boundary.module)
    for (const statement of tree.statements) {
      if (
        ts.isFunctionDeclaration(statement) &&
        exported(statement) &&
        statement.name &&
        boundary.exports.includes(statement.name.text)
      ) {
        names.set(statement.name.text, boundary.usage ?? "auth-factory");
        declarations.add(statement.name);
      }
      if (ts.isVariableStatement(statement) && exported(statement))
        for (const declaration of statement.declarationList.declarations)
          if (
            ts.isIdentifier(declaration.name) &&
            boundary.exports.includes(declaration.name.text)
          ) {
            names.set(declaration.name.text, boundary.usage ?? "auth-factory");
            declarations.add(declaration.name);
          }
    }
  const printer = ts.createPrinter({ removeComments: true });
  const reviewed = new Set<ts.Node>();
  for (const review of boundary.reviews ?? []) {
    if (review.file !== file) continue;
    const matched: ts.Node[] = [];
    const find = (node: ts.Node) => {
      if (
        ts.isStatement(node) &&
        printer.printNode(ts.EmitHint.Unspecified, node, tree) === review.statement
      )
        matched.push(node);
      ts.forEachChild(node, find);
    };
    find(tree);
    if (!review.reason.trim() || matched.length !== 1)
      failures.add("reviewed use site changed or duplicated");
    else {
      for (const node of matched) reviewed.add(node);
      for (const binding of review.bindings ?? []) names.set(binding.name, binding.usage);
    }
  }
  const explicitlyReviewed = (node: ts.Node): boolean =>
    reviewed.has(node) || (!ts.isSourceFile(node) && explicitlyReviewed(node.parent));
  // A same-spelling local parameter or binding cannot impersonate an imported
  // consumer. Reject conservatively rather than trusting its textual name.
  const shadowed = (node: ts.Node) => {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    )
      consumers.delete(node.name.text);
    ts.forEachChild(node, shadowed);
  };
  shadowed(tree);
  const consumerAccepts = (expression: ts.Expression): boolean => {
    let value: ts.Node = expression;
    const unwrapParentheses = () => {
      while (ts.isParenthesizedExpression(value.parent) && value.parent.expression === value)
        value = value.parent;
    };
    unwrapParentheses();
    while (
      ts.isConditionalExpression(value.parent) &&
      (value.parent.whenTrue === value || value.parent.whenFalse === value)
    )
      value = value.parent;
    let property: string | undefined;
    if (ts.isArrayLiteralExpression(value.parent)) {
      value = value.parent;
      // Conditional provider arrays may be spread, never a capability object.
      while (
        ts.isConditionalExpression(value.parent) &&
        (value.parent.whenTrue === value || value.parent.whenFalse === value)
      )
        value = value.parent;
      unwrapParentheses();
      if (ts.isSpreadElement(value.parent) && ts.isArrayLiteralExpression(value.parent.parent))
        value = value.parent.parent;
    }
    if (
      ts.isPropertyAssignment(value.parent) &&
      value.parent.initializer === value &&
      ts.isIdentifier(value.parent.name) &&
      ts.isObjectLiteralExpression(value.parent.parent)
    ) {
      property = value.parent.name.text;
      value = value.parent.parent;
    }
    const parent = value.parent;
    if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression))
      return Boolean(
        consumers
          .get(parent.expression.text)
          ?.some(
            (consumer) =>
              consumer.property === property && parent.arguments[consumer.argument] === value,
          ),
      );
    // Only a declared producer may publish its constructor's result. This is
    // not permission for an Auth caller to invent another export or alias.
    if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === value &&
      ts.isIdentifier(parent.name) &&
      ts.isVariableDeclarationList(parent.parent) &&
      ts.isVariableStatement(parent.parent.parent) &&
      exported(parent.parent.parent)
    )
      return Boolean(
        boundary.producers?.some(
          (producer) => producer.module === file && producer.export === parent.name.getText(tree),
        ),
      );
    return false;
  };
  const visit = (node: ts.Node) => {
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      matches(node.moduleSpecifier) &&
      (!node.exportClause ||
        !ts.isNamedExports(node.exportClause) ||
        node.exportClause.elements.some(
          (entry) =>
            !entry.isTypeOnly &&
            boundary.exports.includes(entry.propertyName?.text ?? entry.name.text),
        ))
    )
      failures.add("capability re-export");
    if (acquisition(node, loaders) && matches(node.arguments[0])) {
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
    if (ts.isIdentifier(node) && names.has(node.text) && !declarations.has(node)) {
      const parent = node.parent;
      if (names.get(node.text) === "direct-call" && !boundary.callers[file]?.trim())
        failures.add("direct invocation requires a reviewed caller, including the defining module");
      const permitted =
        explicitlyReviewed(node) ||
        (names.get(node.text) === "auth-config"
          ? consumerAccepts(node)
          : ts.isCallExpression(parent) &&
            parent.expression === node &&
            (names.get(node.text) === "direct-call" || consumerAccepts(parent)));
      if (!permitted)
        failures.add(
          `unrecognised capability use at line ${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1}`,
        );
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  if ((names.size || failures.size) && !boundary.callers[file] && file !== boundary.module)
    failures.add("non-Auth caller");
  return [...failures];
}
