import ts from "typescript";

const customerHost = /(^|\.)customer\.io\.?$/i;
const customerReference = /^(?:[a-z0-9-]+\.)*customer\.io\.?(?=$|[/:?#])/i;
const customerHttpReference = /(?:https?:)?\/\/(?:[a-z0-9-]+\.)*customer\.io\.?(?=$|[/:?#])/i;
const customerSdk = /^(?:customerio(?:[-/]|$)|@customerio\/)/i;

/** Resolve ordinary constant assembly without evaluating application code or
 * reading environment values. Dynamic destinations remain unproved, not safe.
 */
function parsed(code: string) {
  const tree = ts.createSourceFile(
    "producer.tsx",
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const scopes = new Map<ts.Node, Map<string, ts.Expression | undefined>>();
  const scopeFor = (node: ts.Node): ts.Node => {
    let parent = node.parent;
    while (
      parent &&
      !ts.isSourceFile(parent) &&
      !ts.isBlock(parent) &&
      !ts.isFunctionLike(parent) &&
      !ts.isForStatement(parent) &&
      !ts.isForOfStatement(parent) &&
      !ts.isForInStatement(parent) &&
      !ts.isCatchClause(parent)
    )
      parent = parent.parent;
    return parent ?? tree;
  };
  const bind = (scope: ts.Node, name: ts.BindingName, value: ts.Expression | undefined) => {
    if (ts.isIdentifier(name)) {
      let entries = scopes.get(scope);
      if (!entries) {
        entries = new Map();
        scopes.set(scope, entries);
      }
      entries.set(name.text, entries.has(name.text) ? undefined : value);
    } else {
      for (const element of name.elements) {
        if (!ts.isBindingElement(element)) continue;
        const property = element.propertyName ?? element.name;
        const field =
          ts.isIdentifier(property) || ts.isStringLiteral(property) ? property.text : undefined;
        bind(
          scope,
          element.name,
          value && field && ts.isObjectBindingPattern(name)
            ? ts.factory.createPropertyAccessExpression(value, field)
            : undefined,
        );
      }
    }
  };
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node)) {
      const constant =
        ts.isVariableDeclarationList(node.parent) &&
        Boolean(node.parent.flags & ts.NodeFlags.Const);
      bind(scopeFor(node), node.name, constant ? node.initializer : undefined);
    }
    if (ts.isParameter(node)) bind(scopeFor(node), node.name, undefined);
    ts.forEachChild(node, collect);
  };
  collect(tree);
  const lookup = (node: ts.Identifier): ts.Expression | undefined => {
    let parent: ts.Node | undefined = node.parent;
    while (parent) {
      const entries = scopes.get(parent);
      if (entries?.has(node.text)) return entries.get(node.text);
      parent = parent.parent;
    }
    return undefined;
  };

  const text = (node: ts.Node | undefined, depth = 0): string | undefined => {
    if (!node || depth > 32) return undefined;
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
    if (ts.isIdentifier(node)) return text(lookup(node), depth + 1);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node)
    ) {
      return text(node.expression, depth + 1);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = text(node.left, depth + 1);
      const right = text(node.right, depth + 1);
      return left === undefined || right === undefined ? undefined : left + right;
    }
    if (ts.isTemplateExpression(node)) {
      let result = node.head.text;
      for (const span of node.templateSpans) {
        const value = text(span.expression, depth + 1);
        if (value === undefined) return undefined;
        result += value + span.literal.text;
      }
      return result;
    }
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL"
    ) {
      return text(node.arguments?.[0], depth + 1);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      if (node.expression.name.text === "concat") {
        const parts = [
          text(node.expression.expression, depth + 1),
          ...node.arguments.map((arg) => text(arg, depth + 1)),
        ];
        return parts.some((part) => part === undefined) ? undefined : parts.join("");
      }
      if (node.expression.name.text === "join") {
        const receiver = node.expression.expression;
        const array = ts.isIdentifier(receiver) ? lookup(receiver) : receiver;
        if (!array || !ts.isArrayLiteralExpression(array)) return undefined;
        const parts = array.elements.map((part) => text(part, depth + 1));
        const separator = node.arguments.length ? text(node.arguments[0], depth + 1) : ",";
        return separator === undefined || parts.some((part) => part === undefined)
          ? undefined
          : parts.join(separator);
      }
    }
    return undefined;
  };

  return { tree, text, lookup };
}

export function hasCustomerIoProducer(code: string): boolean {
  const { tree, text } = parsed(code);
  const isDestination = (value: string) => {
    try {
      if (customerHost.test(new URL(value, "https://producer-fence.invalid").hostname)) return true;
    } catch {
      // Event names and SDK specifiers still need the explicit checks below.
    }
    return customerReference.test(value) || customerHttpReference.test(value);
  };
  let found = false;
  const visit = (node: ts.Node) => {
    const value = text(node);
    if (value !== undefined && (customerSdk.test(value) || isDestination(value))) found = true;
    if (!found) ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

const networkModule =
  /^(?:(?:node:)?(?:https?|http2)$|(?:axios|undici|node-fetch|cross-fetch|got|ky|superagent)(?:\/|$))/;
const httpMethods = new Set(["request", "get", "post", "put", "patch", "delete", "head", "fetch"]);

/** This is an inventory alarm, not a sandbox. Changes inside an inventoried
 * file still require review; we deliberately do not pin whole-file hashes.
 */
export function hasDynamicOutboundTransport(code: string): boolean {
  const { tree, text, lookup } = parsed(code);
  const imports = new Set<string>();
  for (const statement of tree.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !networkModule.test(text(statement.moduleSpecifier) ?? "")
    )
      continue;
    const clause = statement.importClause;
    if (clause?.name) imports.add(clause.name.text);
    if (clause?.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) imports.add(clause.namedBindings.name.text);
      else
        for (const element of clause.namedBindings.elements) {
          const name = element.propertyName?.text ?? element.name.text;
          if (httpMethods.has(name) || name === "Client" || name === "Pool")
            imports.add(element.name.text);
        }
    }
  }
  const transport = (node: ts.Expression, depth = 0): boolean => {
    if (depth > 32) return false;
    if (ts.isIdentifier(node)) {
      if (
        ["fetch", "fetchEmail", "WebSocket", "EventSource"].includes(node.text) ||
        imports.has(node.text)
      )
        return true;
      const value = lookup(node);
      return value ? transport(value, depth + 1) : false;
    }
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      return transport(node.expression, depth + 1);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : text(node.argumentExpression);
      if (name === "fetch" || name === "fetchEmail") return true;
      return Boolean(
        name && (httpMethods.has(name) || name === "bind") && transport(node.expression, depth + 1),
      );
    }
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === "require")
        return networkModule.test(text(node.arguments[0]) ?? "");
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "bind")
        return transport(node.expression.expression, depth + 1);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    )
      return transport(node.left, depth + 1) || transport(node.right, depth + 1);
    return false;
  };
  const destination = (node: ts.Expression | undefined, depth = 0): string | undefined => {
    if (!node || depth > 32) return undefined;
    if (ts.isIdentifier(node)) return destination(lookup(node), depth + 1);
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL"
    ) {
      const url = text(node.arguments?.[0]);
      if (url === undefined) return undefined;
      const base = text(node.arguments?.[1]);
      try {
        return new URL(url, base).href;
      } catch {
        return undefined;
      }
    }
    return text(node);
  };
  let found = false;
  const visit = (node: ts.Node) => {
    // A dynamically acquired network module is itself an unproved capability,
    // regardless of await/then/destructuring or where its method is called.
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      (text(node.arguments[0]) === undefined || networkModule.test(text(node.arguments[0]) ?? ""))
    )
      found = true;
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      networkModule.test(text(node.moduleSpecifier) ?? "") &&
      (!node.exportClause ||
        !ts.isNamedExports(node.exportClause) ||
        node.exportClause.elements.some(
          (item) => !item.isTypeOnly && httpMethods.has(item.propertyName?.text ?? item.name.text),
        ))
    )
      found = true;
    if (
      (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
      transport(node.expression) &&
      destination(node.arguments?.[0]) === undefined
    )
      found = true;
    if (!found) ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}
