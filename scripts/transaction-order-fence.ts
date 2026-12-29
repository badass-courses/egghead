import ts from "typescript";

/** Statements of one transaction run one after another: `mapInOrder`, not `Promise.all`.
 *
 * What this doesn't see, so don't rely on it there:
 * - a connection on which code starts a transaction by hand (`beginTransaction`, `BEGIN`),
 *   unless its type is a transaction or an `AuthSqlConnection`;
 * - a transaction under a second name, or inside an object;
 * - statements that are started without `await` and never collected in `Promise.all`.
 */
export type ParallelUse = { line: number; handle: string };

const TOGETHER = new Set(["all", "allSettled", "any", "race"]);

const isFunction = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionLikeDeclaration =>
  ts.isFunctionLike(node) && "body" in node;

/** The last word of what is called: `transaction` in `db.transaction(…)`. */
function calledName({ expression }: ts.CallExpression) {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return ts.isIdentifier(expression) ? expression.text : "";
}

/** The names under which a function has a transaction: its first parameter when it is given to
 * `….transaction(…)`, and every parameter whose type says so. */
function handlesOf(node: ts.ArrowFunction | ts.FunctionLikeDeclaration) {
  const parent = node.parent;
  const isWork = ts.isCallExpression(parent) && /transaction$/i.test(calledName(parent));
  return node.parameters.flatMap(({ name, type }, index) =>
    ts.isIdentifier(name) &&
    ((isWork && index === 0) || /Transaction|AuthSqlConnection/.test(type?.getText() ?? ""))
      ? [name.text]
      : [],
  );
}

const isTogether = (node: ts.Node): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  node.expression.expression.getText() === "Promise" &&
  TOGETHER.has(node.expression.name.text);

function mentions(node: ts.Node, name: string): boolean {
  if (ts.isIdentifier(node) && node.text === name) {
    const isMember = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
    const isKey = ts.isPropertyAssignment(node.parent) && node.parent.name === node;
    const isFrom = ts.isBindingElement(node.parent) && node.parent.propertyName === node;
    if (!isMember && !isKey && !isFrom) return true;
  }
  return ts.forEachChild(node, (child) => mentions(child, name) || undefined) ?? false;
}

export function parallelInTransaction(file: string, code: string): ParallelUse[] {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.ESNext, true);
  const found: ParallelUse[] = [];
  const visit = (node: ts.Node, handles: readonly string[]) => {
    const known = isFunction(node) ? [...handles, ...handlesOf(node)] : handles;
    if (isTogether(node)) {
      const handle = known.find((name) => node.arguments.some((given) => mentions(given, name)));
      if (handle)
        found.push({ line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1, handle });
    }
    ts.forEachChild(node, (child) => visit(child, known));
  };
  visit(tree, []);
  return found;
}
