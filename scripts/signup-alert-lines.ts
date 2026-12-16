// Every native-signup alarm (a console.error under the signup code) is one fixed,
// value-free line ending in ` alert=<code>`, so a single log monitor on `alert=`
// covers them all, and a new alarm can't be invisible to it. The check is static:
// it reads source, never runs it, and anything it can't prove is a finding.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export const SIGNUP_ALERT_ROOTS = ["apps/web/src/signup", "apps/web/src/app/signup"] as const;
const ALERT_LINE = /^\[signup\] [^\n]* alert=([a-z][a-z0-9-]*)$/;

export type AlertLineFinding = {
  readonly file: string;
  readonly line: number;
  readonly reason: string;
};
export type AlertLineScan = {
  readonly codes: readonly string[];
  readonly findings: readonly AlertLineFinding[];
};

/** A top-level `const NAME = "..."` (or a `+` of such strings and names) as its value. */
function constantStrings(tree: ts.SourceFile) {
  const values = new Map<string, string>();
  const evaluate = (node: ts.Expression): string | null => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return evaluate(node.expression);
    if (ts.isIdentifier(node)) return values.get(node.text) ?? null;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = evaluate(node.left);
      const right = evaluate(node.right);
      return left === null || right === null ? null : left + right;
    }
    return null;
  };
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if (!(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
      const value = evaluate(declaration.initializer);
      if (value !== null) values.set(declaration.name.text, value);
    }
  }
  return { evaluate };
}

/** Scan one source text. Exported so the test can prove a bare alarm is caught. */
export function scanAlertLines(file: string, code: string): AlertLineScan {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const { evaluate } = constantStrings(tree);
  const codes: string[] = [];
  const findings: AlertLineFinding[] = [];
  const visit = (node: ts.Node) => {
    // `console["error"]` would slip past the property match below; there is no
    // reason to write it that way in these directories, so it is a finding.
    if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "console"
    )
      findings.push({
        file,
        line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        reason: "console accessed by element",
      });
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "console" &&
      node.expression.name.text === "error"
    ) {
      const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      const first = node.arguments[0];
      const text = first ? evaluate(first) : null;
      const match = text === null ? null : ALERT_LINE.exec(text);
      // Exactly one argument: a second one (an error, an email) would log a
      // runtime value beside the fixed line (Sol B1).
      if (node.arguments.length > 1)
        findings.push({ file, line, reason: "more than one argument" });
      else if (text === null)
        findings.push({ file, line, reason: "first argument is not a fixed string" });
      else if (!match?.[1])
        findings.push({ file, line, reason: "line does not end in alert=<code>" });
      else codes.push(match[1]);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return { codes, findings };
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** Every alarm under the signup roots, from the repository root. */
export function scanSignupAlertLines(root: string): AlertLineScan {
  const scans = SIGNUP_ALERT_ROOTS.flatMap((dir) => sourceFiles(join(root, dir))).map((path) =>
    scanAlertLines(path.slice(root.length + 1), readFileSync(path, "utf8")),
  );
  return {
    codes: scans.flatMap((scan) => scan.codes).toSorted((a, b) => a.localeCompare(b)),
    findings: scans.flatMap((scan) => scan.findings),
  };
}
