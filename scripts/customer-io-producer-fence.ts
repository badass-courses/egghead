import ts from "typescript";

const customerHost = /(^|\.)customer\.io\.?$/i;
const customerReference = /^(?:[a-z0-9-]+\.)*customer\.io\.?(?=$|[/:?#])/i;
const customerHttpReference = /(?:https?:)?\/\/(?:[a-z0-9-]+\.)*customer\.io\.?(?=$|[/:?#])/i;
const customerSdk = /^(?:customerio(?:[-/]|$)|@customerio\/)/i;
const networkModule =
  /^(?:(?:node:)?(?:https?|http2|net|tls|dgram|child_process)$|(?:axios|undici|node-fetch|cross-fetch|got|ky|superagent)(?:\/|$))/;
const networkNames = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]);

function parsed(code: string) {
  const tree = ts.createSourceFile(
    "privacy-fence.tsx",
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const bindings = new Map<string, ts.Expression>();
  const collect = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.parent) &&
      node.parent.flags & ts.NodeFlags.Const
    )
      bindings.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(tree);
  const text = (node: ts.Node | undefined, depth = 0): string | undefined => {
    if (!node || depth > 32) return undefined;
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
    if (ts.isIdentifier(node)) return text(bindings.get(node.text), depth + 1);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      return text(node.expression, depth + 1);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = text(node.left, depth + 1),
        right = text(node.right, depth + 1);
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
    )
      return text(node.arguments?.[0], depth + 1);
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
        const array = ts.isIdentifier(receiver) ? bindings.get(receiver.text) : receiver;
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
  return { tree, text };
}
function customerDestination(value: string) {
  try {
    if (customerHost.test(new URL(value, "https://privacy-fence.invalid").hostname)) return true;
  } catch {
    /* Not a URL: event names/host constants still need checking below. */
  }
  return customerReference.test(value) || customerHttpReference.test(value);
}

/** Constant folding catches ordinary assembly, escapes, regional hosts and
 * URL constructors. It never evaluates application code or reads env values. */
export function hasCustomerIoProducer(code: string) {
  const { tree, text } = parsed(code);
  let found = false;
  const visit = (node: ts.Node) => {
    const value = text(node);
    if (value !== undefined && (customerSdk.test(value) || customerDestination(value)))
      found = true;
    if (!found) ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/** Unknown/dynamic destinations cannot be proved safe by string inspection.
 * Any raw transport capability therefore needs a reviewed whole-file pin.
 * Changing even a binding in an approved transport invalidates its pin.
 */
export function hasHttpTransportCapability(code: string) {
  const { tree, text } = parsed(code);
  let found = false;
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && networkNames.has(node.text)) found = true;
    const value = text(node);
    if (value !== undefined && networkModule.test(value)) found = true;
    if (ts.isElementAccessExpression(node) && networkNames.has(text(node.argumentExpression) ?? ""))
      found = true;
    if (!found) ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}
