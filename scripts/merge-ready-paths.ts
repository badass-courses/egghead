/**
 * Which files a test workflow runs, and whether merge-ready's path list for it
 * would notice a change to each one.
 *
 * merge-ready.yml runs a test workflow only when a pull request changes one of
 * its paths. A test that the workflow runs but no path matches can change and
 * still be called ready with its own suite skipped. This reads the workflow's
 * `run:` lines, follows the package.json scripts they call to the test files,
 * and asks git, with the same pathspec rules merge-ready uses, which of those
 * files no path matches.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const packageScripts = z.object({ scripts: z.record(z.string(), z.string()) });

/** The repository: this file lives in `scripts/`. */
export const ROOT = path.resolve(import.meta.dirname, "..");

const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/** One step's command, and the folder it runs in. */
export type RunCommand = { readonly command: string; readonly cwd: string };

const indent = (text: string) => text.search(/\S/);

/** The step's `working-directory`, or the repository root. */
function stepDirectory(lines: string[], at: number): string {
  const isDash = (text: string, column: number) =>
    indent(text) === column && text.trimStart().startsWith("- ");
  const line = lines[at] ?? "";
  // The step's own `- ` sits two columns left of its keys.
  const dash = line.trimStart().startsWith("- ") ? indent(line) : indent(line) - 2;
  let start = at;
  while (start > 0 && !isDash(lines[start] ?? "", dash)) start -= 1;
  const step = [lines[start] ?? ""];
  for (const next of lines.slice(start + 1)) {
    if (next.trim() !== "" && indent(next) <= dash) break;
    step.push(next);
  }
  const folders = step.map((text) => /^\s*(?:- )?working-directory: *(\S+)/.exec(text)?.[1]);
  return folders.find((folder) => folder !== undefined) ?? "";
}

/** Every command in a workflow's `run:` keys, one-line or block. */
export function runCommands(workflow: string): RunCommand[] {
  const lines = workflow.split("\n");
  const commands: RunCommand[] = [];
  lines.forEach((line, at) => {
    const match = /^(\s*)(?:- )?run: ?(.*)$/.exec(line);
    if (!match) return;
    const [, keyIndent = "", rest = ""] = match;
    const cwd = stepDirectory(lines, at);
    if (rest !== "|" && rest !== ">") {
      commands.push({ command: rest, cwd });
      return;
    }
    const block: string[] = [];
    for (const next of lines.slice(at + 1)) {
      if (next.trim() !== "" && indent(next) <= keyIndent.length) break;
      block.push(next.trim());
    }
    commands.push({ command: block.join("\n"), cwd });
  });
  return commands;
}

/** Shell words, keeping quoted strings whole. Enough for our own commands. */
function words(command: string): string[] {
  return [...command.matchAll(/"[^"]*"|'[^']*'|\S+/g)].map(([word]) => word);
}

/** One command split at `&&`, `;` and newlines, each part without leading `VAR=value`s. */
function simpleCommands(command: string): string[][] {
  return command
    .split(/&&|;|\n/)
    .map((part) => words(part.trim()))
    .map((part) => {
      const start = part.findIndex((word) => !/^[A-Z_][A-Z0-9_]*=/.test(word));
      return start === -1 ? [] : part.slice(start);
    })
    .filter((part) => part.length > 0);
}

/** The test file arguments of `vitest run`, or its config's `include` if it names none. */
function vitestFiles(args: string[], cwd: string): string[] {
  const files: string[] = [];
  let config: string | undefined;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (arg === "--config") {
      config = args[at + 1];
      at += 1;
    } else if (!arg.startsWith("-")) files.push(path.join(cwd, arg));
  }
  if (config) {
    const file = path.join(cwd, config);
    files.push(file);
    if (files.length === 1) {
      const include = /include:\s*\[([^\]]*)\]/.exec(read(file))?.[1] ?? "";
      files.push(
        ...[...include.matchAll(/"([^"]+)"/g)].map(([, name = ""]) => path.join(cwd, name)),
      );
    }
  }
  return files;
}

/** Test files and scripts one command runs, from the repository root. */
function commandFiles(
  command: string[],
  cwd: string,
  scripts: Record<string, string>,
  seen: Set<string>,
): string[] {
  const [tool = "", ...args] = command;
  if (tool === "pnpm") {
    const [first = "", ...rest] = args;
    if (first === "install") return [];
    if (first === "exec" && rest[0] === "vitest" && rest[1] === "run")
      return vitestFiles(rest.slice(2), cwd);
    if (first === "--filter" && rest[1] === "exec" && rest[2] === "vitest" && rest[3] === "run")
      return vitestFiles(rest.slice(4), filterDirectory(rest[0] ?? ""));
    const name = first === "run" ? (rest[0] ?? "") : first;
    const script = scripts[name];
    if (script === undefined) throw new Error(`pnpm ${name}: no such package.json script`);
    if (seen.has(name)) return [];
    seen.add(name);
    // Root package.json scripts run at the root.
    return simpleCommands(script).flatMap((part) => commandFiles(part, "", scripts, seen));
  }
  if (tool === "node" && args.includes("--test"))
    return args
      .filter((arg) => !arg.startsWith("-") && /\.[cm]?[jt]sx?$/.test(arg))
      .map((file) => path.join(cwd, file));
  if (tool === "tsx") {
    const files = args.filter((arg, at) => !arg.startsWith("-") && args[at - 1] !== "--tsconfig");
    return files.slice(0, 1).map((file) => path.join(cwd, file));
  }
  return [];
}

/** The folder of a workspace package named by `--filter`. */
function filterDirectory(name: string): string {
  const folders = ["apps/web", "apps/builder-egghead", "packages/core"];
  const found = folders.find(
    (folder) =>
      existsSync(path.join(ROOT, folder, "package.json")) &&
      z.object({ name: z.string() }).parse(JSON.parse(read(`${folder}/package.json`))).name ===
        name,
  );
  if (!found) throw new Error(`--filter ${name}: no known workspace package`);
  return found;
}

/** Every file in the repository, tracked or new, that git would see change. */
function repositoryFiles(): string[] {
  return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
}

/** A test file, or every test file in a folder vitest was pointed at. */
function expand(entry: string, all: string[]): string[] {
  const full = path.join(ROOT, entry);
  if (existsSync(full) && statSync(full).isDirectory())
    return all.filter((file) => file.startsWith(`${entry}/`) && /\.test\.[cm]?[jt]sx?$/.test(file));
  return [entry];
}

/** Every file a test workflow runs: its test files, configs and script entries. */
export function workflowFiles(workflowFile: string): string[] {
  const { scripts } = packageScripts.parse(JSON.parse(read("package.json")));
  const seen = new Set<string>();
  const all = repositoryFiles();
  const named = runCommands(read(workflowFile)).flatMap(({ command, cwd }) =>
    simpleCommands(command).flatMap((part) => commandFiles(part, cwd, scripts, seen)),
  );
  return [...new Set(named.flatMap((entry) => expand(path.normalize(entry), all)))].toSorted();
}

/** A relative import's file: the name as written, or with a TypeScript extension. */
function resolveImport(from: string, specifier: string): string | null {
  const base = path.join(path.dirname(from), specifier);
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
  ];
  return (
    candidates.find(
      (file) => existsSync(path.join(ROOT, file)) && statSync(path.join(ROOT, file)).isFile(),
    ) ?? null
  );
}

/** Files under `scripts/` or `apps/web/src/` that one of these files imports directly. */
export function directImports(files: string[]): string[] {
  const imported = files.flatMap((file) => {
    if (!/\.[cm]?[jt]sx?$/.test(file)) return [];
    const source = read(file);
    const specifiers = [
      ...source.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g),
    ].map(([, specifier = ""]) => specifier);
    return specifiers.flatMap((specifier) => {
      const found = resolveImport(file, specifier);
      return found ? [found] : [];
    });
  });
  return [...new Set(imported)]
    .filter((file) => file.startsWith("scripts/") || file.startsWith("apps/web/src/"))
    .filter((file) => !files.includes(file))
    .toSorted();
}

/** The paths merge-ready.yml lists for one workflow. */
export function mergeReadyPaths(
  name: string,
  mergeReady = read(".github/workflows/merge-ready.yml"),
) {
  const start = mergeReady.indexOf(`echo "${name}=$(changed \\`);
  if (start === -1) throw new Error(`merge-ready.yml has no path list for ${name}`);
  const end = mergeReady.indexOf(')"', start);
  return [...mergeReady.slice(start, end).matchAll(/^\s*"([^"]+)"/gm)].map(([, glob = ""]) => glob);
}

/** The files no path matches, by git's own pathspecs, as merge-ready reads them. */
export function uncovered(files: string[], paths: string[]): string[] {
  if (files.length === 0) return [];
  const matched = new Set(
    execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...paths],
      { cwd: ROOT, encoding: "utf8", env: { ...process.env, GIT_GLOB_PATHSPECS: "1" } },
    )
      .split("\0")
      .filter(Boolean),
  );
  return files.filter((file) => !matched.has(file));
}
