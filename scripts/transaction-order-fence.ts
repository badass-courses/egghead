import ts from "typescript";

/** Statements of one transaction run one after another: `mapInOrder`, not `Promise.all`.
 *
 * It follows local variables and functions of the same file from the arguments of `Promise.all`.
 * What this doesn't see, so don't rely on it there:
 * - statements that are started without `await` and not collected in `Promise.all`, for example
 *   awaited one by one in a loop afterwards;
 * - promises that are put into a list later (`writes.push(tx.insert(…))`);
 * - a helper whose parameter is typed as the plain database, and that is given a transaction;
 * - a connection on which code starts a transaction by hand (`beginTransaction`, `BEGIN`),
 *   unless its type is a transaction or an `AuthSqlConnection`;
 * - a transaction that a function takes inside an object;
 * - `scripts/`, which the test doesn't read.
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

/** The parameters in which a function has a transaction: its first one when it is given to
 * `….transaction(…)`, and every one whose type says so. */
function handlesOf(node: ts.ArrowFunction | ts.FunctionLikeDeclaration) {
  const parent = node.parent;
  const isWork = ts.isCallExpression(parent) && /transaction$/i.test(calledName(parent));
  return node.parameters.filter(
    ({ name, type }, index) =>
      ts.isIdentifier(name) &&
      ((isWork && index === 0) || /transaction|authsqlconnection/i.test(type?.getText() ?? "")),
  );
}

const isTogether = (node: ts.Node): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  node.expression.expression.getText() === "Promise" &&
  TOGETHER.has(node.expression.name.text);

/** One file by itself: enough to know which declaration a name means. */
function readFile(file: string, code: string) {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.ESNext, true);
  const options = { noLib: true, noResolve: true, target: ts.ScriptTarget.ESNext };
  const program = ts.createProgram([file], options, {
    ...ts.createCompilerHost(options),
    getSourceFile: (name) => (name === file ? tree : undefined),
  });
  return { tree, names: program.getTypeChecker() };
}

/** Whether a value still has work of `handle` in it. What was awaited before is finished, unless
 * it is in a function that runs later. */
function uses(
  node: ts.Node,
  handle: ts.Node,
  names: ts.TypeChecker,
  later = false,
  seen = new Set<ts.Node>(),
): boolean {
  if (!later && ts.isAwaitExpression(node)) return false;
  if (ts.isIdentifier(node)) {
    const symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? names.getShorthandAssignmentValueSymbol(node.parent)
      : names.getSymbolAtLocation(node);
    const declared = symbol?.valueDeclaration;
    if (!declared || seen.has(declared)) return false;
    if (declared === handle) return true;
    const from = ts.isBindingElement(declared)
      ? ts.walkUpBindingElementsAndPatterns(declared)
      : declared;
    const value = ts.isVariableDeclaration(from)
      ? from.initializer
      : ts.isFunctionDeclaration(from)
        ? from
        : undefined;
    if (!value) return false;
    return uses(value, handle, names, false, new Set([...seen, declared]));
  }
  const inside = later || isFunction(node);
  return (
    ts.forEachChild(node, (child) => uses(child, handle, names, inside, seen) || undefined) ?? false
  );
}

export function parallelInTransaction(file: string, code: string): ParallelUse[] {
  if (!code.includes("Promise.")) return [];
  const { tree, names } = readFile(file, code);
  const found: ParallelUse[] = [];
  const visit = (node: ts.Node, handles: readonly ts.ParameterDeclaration[]) => {
    const known = isFunction(node) ? [...handles, ...handlesOf(node)] : handles;
    if (isTogether(node)) {
      const handle = known.find((one) => node.arguments.some((given) => uses(given, one, names)));
      if (handle)
        found.push({
          line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          handle: handle.name.getText(),
        });
    }
    ts.forEachChild(node, (child) => visit(child, known));
  };
  visit(tree, []);
  return found;
}
