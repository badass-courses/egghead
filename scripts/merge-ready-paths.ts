/**
 * Which files a test workflow runs, and whether merge-ready's path list for it
 * would notice a change to each one.
 *
 * merge-ready.yml runs a test workflow only when a pull request changes one of
 * its paths. A test that the workflow runs but no path matches can change and
 * still be called ready with its own suite skipped. This reads the workflow's
 * `run:` lines, follows the package.json scripts they call to the files they
 * run and the configs they load, and reports which of those files no path
 * matches, by git's glob pathspec rules, as merge-ready reads them. A command
 * it can't read fails, never counts as running nothing.
 *
 * It asks git which files there are, so that build output isn't among them. It works without
 * git too, because the gate runs on a copy of the tree that has none.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const packageScripts = z.object({ scripts: z.record(z.string(), z.string()) });
const packageName = z.object({ name: z.string() });
const workspaceManifest = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
});

/** The repository: this file lives in `scripts/`. */
export const ROOT = path.resolve(import.meta.dirname, "..");

const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const isFile = (file: string) =>
  existsSync(path.join(ROOT, file)) && statSync(path.join(ROOT, file)).isFile();
const isDirectory = (file: string) =>
  existsSync(path.join(ROOT, file)) && statSync(path.join(ROOT, file)).isDirectory();
const SCRIPT = /\.[cm]?[jt]sx?$/;
const TEST = /\.test\.[cm]?[jt]sx?$/;
const THIS_FILE = "scripts/merge-ready-paths.ts";
const indent = (text: string) => text.search(/\S/);

/** One step's command, the folder it runs in, and the environment its job and step set. */
export type RunCommand = {
  readonly command: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
};

/** The `KEY: value` lines of an `env:` block that starts at `at`. */
function envBlock(lines: string[], at: number): Record<string, string> {
  const env: Record<string, string> = {};
  const column = indent(lines[at] ?? "");
  for (const next of lines.slice(at + 1)) {
    if (next.trim() === "" || next.trimStart().startsWith("#")) continue;
    if (indent(next) <= column) break;
    const pair = /^\s*([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$/.exec(next);
    if (pair) env[pair[1] ?? ""] = (pair[2] ?? "").replace(/^(["'])(.*)\1$/, "$2");
  }
  return env;
}

/** The lines of the step a `run:` line belongs to, and of its job before its steps. */
function stepContext(lines: string[], at: number): { cwd: string; env: Record<string, string> } {
  const isDash = (text: string, column: number) =>
    indent(text) === column && text.trimStart().startsWith("- ");
  const line = lines[at] ?? "";
  // The step's own `- ` sits two columns left of its keys.
  const dash = line.trimStart().startsWith("- ") ? indent(line) : indent(line) - 2;
  let start = at;
  while (start > 0 && !isDash(lines[start] ?? "", dash)) start -= 1;
  let end = start + 1;
  while (end < lines.length && !(lines[end]?.trim() !== "" && indent(lines[end] ?? "") <= dash))
    end += 1;
  // The job: the nearest line above the step at the job key's column (`  name:`).
  let job = start;
  while (job > 0 && !/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[job] ?? "")) job -= 1;
  const jobEnv = lines
    .slice(job + 1, start)
    .map((text, offset) => ({ text, index: job + 1 + offset }))
    .find(({ text }) => /^ {4}env:\s*$/.test(text));
  const stepEnvAt = lines
    .slice(start, end)
    .map((text, offset) => ({ text, index: start + offset }))
    .find(({ text }) => /^\s*(?:- )?env:\s*$/.test(text));
  const folders = lines
    .slice(start, end)
    .map((text) => /^\s*(?:- )?working-directory: *(\S+)/.exec(text)?.[1]);
  return {
    cwd: folders.find((folder) => folder !== undefined) ?? "",
    env: {
      ...(jobEnv ? envBlock(lines, jobEnv.index) : {}),
      ...(stepEnvAt ? envBlock(lines, stepEnvAt.index) : {}),
    },
  };
}

/** Every command in a workflow's `run:` keys, one-line or block. */
export function runCommands(workflow: string): RunCommand[] {
  const lines = workflow.split("\n");
  const commands: RunCommand[] = [];
  lines.forEach((line, at) => {
    const match = /^(\s*)(?:- )?run: ?(.*)$/.exec(line);
    if (!match) return;
    const [, keyIndent = "", rest = ""] = match;
    const { cwd, env } = stepContext(lines, at);
    if (rest !== "|" && rest !== ">") {
      commands.push({ command: rest, cwd, env });
      return;
    }
    const block: string[] = [];
    for (const next of lines.slice(at + 1)) {
      if (next.trim() !== "" && indent(next) <= keyIndent.length) break;
      block.push(next.trim());
    }
    commands.push({ command: block.join("\n"), cwd, env });
  });
  return commands;
}

/** One simple command: its `VAR=value` prefixes, then its words. */
export type SimpleCommand = { readonly env: Record<string, string>; readonly words: string[] };

/** Split at `&&`, `||`, `;` and newlines outside quotes, then into words, quotes kept whole. */
export function simpleCommands(command: string): SimpleCommand[] {
  const parts: string[] = [];
  let quote = "";
  let current = "";
  for (let at = 0; at < command.length; at += 1) {
    const char = command[at] ?? "";
    if (quote) {
      if (char === quote) quote = "";
      current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (
      char === "\n" ||
      char === ";" ||
      ((char === "&" || char === "|") && command[at + 1] === char)
    ) {
      parts.push(current);
      current = "";
      if (char !== "\n" && char !== ";") at += 1;
    } else current += char;
  }
  if (quote) throw new Error(`unclosed quote in: ${command}`);
  parts.push(current);
  return (
    parts
      // A subshell's ( ) only groups commands: read what is inside.
      .map((part) =>
        part
          .trim()
          .replace(/^\(\s*/, "")
          .replace(/\s*\)$/, ""),
      )
      .map((part) => [...part.matchAll(/"[^"]*"|'[^']*'|\S+/g)].map(([word]) => word))
      .filter((words) => words.length > 0)
      .map((words) => {
        const env: Record<string, string> = {};
        let start = 0;
        while (start < words.length) {
          const assignment = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(words[start] ?? "");
          if (!assignment) break;
          // The shell drops the quotes: X="" sets X to nothing.
          env[assignment[1] ?? ""] = (assignment[2] ?? "").replace(/^(["'])(.*)\1$/, "$2");
          start += 1;
        }
        return { env, words: words.slice(start) };
      })
      .filter(({ words }) => words.length > 0)
  );
}

/** The vitest config a run loads: the named one, or the folder's default. */
function vitestConfig(args: string[], cwd: string): string | undefined {
  const at = args.indexOf("--config");
  if (at !== -1) return path.join(cwd, args[at + 1] ?? "");
  return ["vitest.config.ts", "vitest.config.mts", "vitest.config.js"]
    .map((name) => path.join(cwd, name))
    .find(isFile);
}

/** The flags of `vitest run` that don't change which files it runs. */
const VITEST_FLAGS = new Set(["--config", "--no-file-parallelism"]);

/** A quoted text, or a comment outside of one: a glob has a comment's signs in it too. */
const TEXT_OR_COMMENT =
  /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/.*$/gm;
const INCLUDE = /\binclude\s*:/;

/**
 * The globs in a vitest config's `include` list, or undefined when it has none. Comments
 * don't count. Throws when the config, or a vitest config it builds on, however far up,
 * leaves files out again, and when only one it builds on has a list.
 */
export function includeList(config: string, readFile = read): string[] | undefined {
  const sources = new Map<string, string>();
  const load = (file: string) => {
    if (sources.has(file)) return;
    const text = readFile(file).replace(TEXT_OR_COMMENT, "$1");
    sources.set(file, text);
    for (const [, name = ""] of text.matchAll(
      /["'](\.[\w./-]*vitest[\w.-]*\.config)(?:\.ts)?["']/g,
    ))
      load(path.join(path.dirname(file), `${name}.ts`));
  };
  load(config);
  for (const [file, text] of sources)
    if (/\bexclude\s*:/.test(text))
      throw new Error(`${file}: can't read \`exclude\`. List what runs in \`include\` instead`);
  const own = sources.get(config) ?? "";
  if (!INCLUDE.test(own)) {
    const base = [...sources].find(([, text]) => INCLUDE.test(text))?.[0];
    if (base) throw new Error(`${config}: only ${base} has an \`include\`. Give it one of its own`);
    return undefined;
  }
  const include = /\binclude\s*:\s*\[([^\]]*)\]/.exec(own)?.[1] ?? "";
  const listed = [...include.matchAll(/(["'])(.+?)\1/g)].map(([, , name = ""]) => name);
  if (listed.length === 0) throw new Error(`${config}: can't read its include list`);
  return listed;
}

/** A `vitest run`'s config, and the files it runs: the named ones, or its include list. */
function vitestFiles(args: string[], cwd: string): string[] {
  const unknown = args.find((arg) => arg.startsWith("-") && !VITEST_FLAGS.has(arg));
  if (unknown)
    throw new Error(`can't read: vitest run ${unknown}. Teach ${THIS_FILE} what it does`);
  const named = args
    .filter((arg, at) => !arg.startsWith("-") && args[at - 1] !== "--config")
    .map((arg) => path.join(cwd, arg));
  const config = vitestConfig(args, cwd);
  const listed = config && includeList(config)?.map((glob) => path.join(cwd, glob));
  const loaded = config ? [config] : [];
  if (named.length === 0) {
    if (!config) throw new Error(`vitest run in ${cwd || "."}: no config and no files`);
    if (listed) return [config, ...listed];
    // Without a list it runs every test in its folder.
    if (cwd) return [config, cwd];
    throw new Error(`${config}: vitest run with no files and no include list`);
  }
  // A name on the command line only picks from what the config lets in.
  const patterns = listed ? listed.map(globPattern) : [TEST];
  return [
    ...loaded,
    ...named.flatMap((name) => {
      const files = expand(name).filter((file) => patterns.some((pattern) => pattern.test(file)));
      if (files.length === 0)
        throw new Error(
          `${name}: vitest won't run it, because ${config ?? "its default"} doesn't include it`,
        );
      return files;
    }),
  ];
}

/** The folder of the workspace package with this name, if there is one. */
function packageDirectory(name: string): string | undefined {
  const folders = ["apps", "packages"].flatMap((parent) =>
    readdirSync(path.join(ROOT, parent)).map((child) => `${parent}/${child}`),
  );
  return folders.find(
    (folder) =>
      isFile(`${folder}/package.json`) &&
      packageName.parse(JSON.parse(read(`${folder}/package.json`))).name === name,
  );
}

/** The folder of a workspace package named by `--filter`. */
function filterDirectory(name: string): string {
  const found = packageDirectory(name);
  if (!found) throw new Error(`--filter ${name}: no workspace package has that name`);
  return found;
}

/** Commands that run no repository file, and why each is safe to read as nothing. */
const HARMLESS: ReadonlyArray<{ readonly why: string; readonly is: (words: string[]) => boolean }> =
  [
    { why: "installs dependencies", is: (words) => words.join(" ").startsWith("pnpm install") },
    {
      why: "inline script, no repository file",
      is: (words) => words[0] === "node" && words[1] === "-e",
    },
    {
      why: "inline Ruby version check",
      is: (words) => words[0] === "ruby" && words[1] === "-e",
    },
    { why: "shell test of a variable", is: (words) => words[0] === "test" },
    {
      why: "looks for a system tool, installing it if missing",
      is: (words) =>
        (words[0] === "command" && words[1] === "-v") ||
        (words[0] === "sudo" && words[1] === "apt-get"),
    },
    { why: "prints a tool's version", is: (words) => words.at(-1) === "--version" },
    {
      why: "checks types, lint or format, or writes types, and runs no test",
      is: (words) =>
        ["tsc", "tsgo", "oxlint", "oxfmt"].includes(words[0] ?? "") ||
        /^(?:turbo typecheck(?::tsgo)?|next typegen)$/.test(words.join(" ")),
    },
  ];

/**
 * Test files a runner script starts itself, such as `pnpm --filter @egghead/web
 * exec vitest run <file>` from inside the script: each quoted test path, from
 * the root or from a workspace package the script names in quotes.
 */
export function launchedTests(script: string): string[] {
  if (!isFile(script)) return [];
  const text = read(script);
  // Only a script that starts a test run: other files, tests included, quote paths as data.
  if (TEST.test(script)) return [];
  if (!/["'](?:vitest|--test)["']/.test(text)) return [];
  const folders = [
    "",
    ...[...text.matchAll(/["'](@[\w-]+\/[\w-]+)["']/g)].flatMap(([, name = ""]) => {
      const folder = packageDirectory(name);
      return folder ? [folder] : [];
    }),
  ];
  const named = [...text.matchAll(/["']([\w./-]+)["']/g)]
    .map(([, name = ""]) => name)
    .filter((name) => TEST.test(name));
  return [
    ...new Set(
      named.flatMap((name) =>
        folders.map((folder) => path.join(folder, name)).filter((file) => isFile(file)),
      ),
    ),
  ].toSorted((a, b) => a.localeCompare(b));
}

/** A file a command runs or loads, with the environment it gets. */
export type RunFile = {
  readonly file: string;
  readonly env: Record<string, string>;
  /** A vitest config or runner script between the command and the file: either can set more. */
  readonly via: readonly string[];
};

const plain = (files: string[], env: Record<string, string>, via: string[] = []): RunFile[] =>
  files.map((file) => ({ file, env, via }));

/** A `vitest run`'s files, each test passing through the config it loads. */
function vitestRuns(args: string[], cwd: string, env: Record<string, string>): RunFile[] {
  const config = vitestConfig(args, cwd);
  return vitestFiles(args, cwd).map((file) => ({
    file,
    env,
    via: config && file !== config ? [config] : [],
  }));
}

/** The package.json a command's `pnpm <script>` means, and the folder its scripts run in. */
type Home = { readonly folder: string; readonly scripts: Record<string, string> };
const homeOf = (folder: string): Home => ({
  folder,
  scripts: packageScripts.parse(JSON.parse(read(path.join(folder, "package.json")))).scripts,
});

/** Files one command runs or loads, from the repository root. Throws on a command it can't read. */
function commandFiles(
  command: SimpleCommand,
  cwd: string,
  inherited: Record<string, string>,
  home: Home,
  seen: Set<string>,
): RunFile[] {
  const { words } = command;
  const env = { ...inherited, ...command.env };
  const loaded = plain(
    env["TSX_TSCONFIG_PATH"] ? [path.join(cwd, env["TSX_TSCONFIG_PATH"])] : [],
    env,
  );
  if (HARMLESS.some(({ is }) => is(words))) return loaded;
  const [tool = "", ...args] = words;
  if (tool === "pnpm") {
    const [first = "", ...rest] = args;
    if (first === "exec" && rest[0] === "vitest" && rest[1] === "run")
      return [...loaded, ...vitestRuns(rest.slice(2), cwd, env)];
    if (first === "--filter" && rest[1] === "exec" && rest[2] === "vitest" && rest[3] === "run")
      return [...loaded, ...vitestRuns(rest.slice(4), filterDirectory(rest[0] ?? ""), env)];
    const [filter = "", script = ""] = rest;
    if (first === "--filter" && /^\w[\w:-]*$/.test(script) && rest.length === 2) {
      const own = homeOf(filterDirectory(filter));
      const inside = { env: {}, words: ["pnpm", script] };
      return [...loaded, ...commandFiles(inside, own.folder, env, own, seen)];
    }
    if (first.startsWith("-") || first === "exec")
      throw new Error(`can't read: ${words.join(" ")}`);
    const name = first === "run" ? (rest[0] ?? "") : first;
    const body = home.scripts[name];
    if (body === undefined) throw new Error(`pnpm ${name}: no such package.json script`);
    // The same script with other settings runs its files with those settings.
    const key = `${home.folder} ${name} ${JSON.stringify(env)}`;
    if (seen.has(key)) return loaded;
    seen.add(key);
    // A script runs in its package.json's folder, with the caller's environment.
    return [
      ...loaded,
      ...simpleCommands(body).flatMap((part) => commandFiles(part, home.folder, env, home, seen)),
    ];
  }
  if (tool === "node") {
    const files = args.filter((arg) => !arg.startsWith("-") && SCRIPT.test(arg));
    if (files.length === 0) throw new Error(`can't read: ${words.join(" ")}`);
    // Arguments that name a repository file, such as a schema a script loads.
    const data = args.filter(
      (arg) => !arg.startsWith("-") && !SCRIPT.test(arg) && isFile(path.join(cwd, arg)),
    );
    const run = files.map((file) => path.join(cwd, file));
    return [
      ...loaded,
      ...plain(run, env),
      ...plain(
        data.map((file) => path.join(cwd, file)),
        env,
      ),
      ...run.flatMap((runner) => plain(launchedTests(runner), env, [runner])),
    ];
  }
  if (tool === "vitest" && args[0] === "run")
    return [...loaded, ...vitestRuns(args.slice(1), cwd, env)];
  if (tool === "tsx") {
    const at = args.indexOf("--tsconfig");
    const tsconfig = at === -1 ? [] : [path.join(cwd, args[at + 1] ?? "")];
    const file = args.find(
      (arg, index) => !arg.startsWith("-") && args[index - 1] !== "--tsconfig",
    );
    if (!file) throw new Error(`can't read: ${words.join(" ")}`);
    const runner = path.join(cwd, file);
    return [
      ...loaded,
      ...plain([...tsconfig, runner], env),
      ...plain(launchedTests(runner), env, [runner]),
    ];
  }
  throw new Error(
    `can't read: ${words.join(" ")}. Teach ${THIS_FILE} this command, or list it in HARMLESS with the reason.`,
  );
}

/** Not looked into when there is no git to say what is ignored. */
const NOT_OURS = new Set(["node_modules", ".git", ".next", ".turbo", "coverage", "dist"]);
const walk = (root: string, folder: string): string[] =>
  readdirSync(path.join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(folder, entry.name);
    if (entry.isDirectory()) return NOT_OURS.has(entry.name) ? [] : walk(root, name);
    return entry.isFile() ? [name] : [];
  });

/** The environment without git's own settings. A hook sets GIT_DIR, and then git works on the
 * hook's repository, whatever folder it's called in. */
export const gitEnv = (): NodeJS.ProcessEnv => ({
  // Next's types ask for this one by name.
  NODE_ENV: process.env.NODE_ENV,
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
});

/** Every file in the repository, new ones too, without what git ignores. */
export function repoFiles(root = ROOT): string[] {
  // A copy without its own `.git` can lie inside another repository.
  if (!existsSync(path.join(root, ".git"))) return walk(root, "");
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    env: gitEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((file) => file !== "" && existsSync(path.join(root, file)));
}
let listing: readonly string[] | undefined;
const allFiles = () => (listing ??= [...new Set(repoFiles())]);

/** Files under a folder. */
const filesUnder = (folder: string) => {
  const inside = `${path.normalize(folder).replace(/\/$/, "")}/`;
  return allFiles().filter((file) => file.startsWith(inside));
};

/** A file, or every test file in a folder vitest was pointed at or a config's glob matches. */
function expand(entry: string): string[] {
  if (/[*?]/.test(entry)) {
    const matches = globPattern(entry);
    const found = repoTests().filter((file) => matches.test(file));
    if (found.length === 0) throw new Error(`${entry}: a vitest config lists it, and it's empty`);
    return found;
  }
  if (isDirectory(entry))
    return filesUnder(entry)
      .filter((file) => TEST.test(file))
      .toSorted();
  if (!isFile(entry)) throw new Error(`${entry}: the workflow runs it, but there is no such file`);
  return [entry];
}

type Given = { readonly workflow?: string; readonly scripts?: Record<string, string> };

/** Every file a test workflow runs or loads, once per run, with that run's environment. */
export function workflowRuns(workflowFile: string, given: Given = {}): RunFile[] {
  const home = given.scripts ? { folder: "", scripts: given.scripts } : homeOf("");
  const seen = new Set<string>();
  return runCommands(given.workflow ?? read(workflowFile))
    .flatMap(({ command, cwd, env }) =>
      simpleCommands(command).flatMap((part) => commandFiles(part, cwd, env, home, seen)),
    )
    .flatMap((run) =>
      expand(path.normalize(run.file)).map((file) => ({ file, env: run.env, via: run.via })),
    );
}

/** Every file a test workflow runs or loads: test files, scripts, configs and tsconfigs. */
export function workflowFiles(workflowFile: string, given: Given = {}): string[] {
  return [...new Set(workflowRuns(workflowFile, given).map(({ file }) => file))].toSorted();
}

/** The settings a guard needs: all of them, or any one. No names: it needs none. */
export type Needs = { readonly all: boolean; readonly names: readonly string[] };

/**
 * The setting behind a variable, only when the file defines it once, exactly as
 * `const x = process.env["NAME"];` (or `.NAME`, either quote) on one line.
 * Without the semicolon, the next line mustn't go on with `?`, `:`, `.`, `&`
 * or `|`. Anything else, such as `??`, `&&`, a ternary or a wrapped line, is
 * unread.
 */
function settingOf(text: string, name: string): string | undefined {
  if ([...text.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`, "g"))].length !== 1)
    return undefined;
  const definition = new RegExp(
    `^\\s*const ${name} = process\\.env(?:\\[(["'])([A-Z][A-Z0-9_]*)\\1\\]|\\.([A-Z][A-Z0-9_]*))(?:;[ \\t]*$|[ \\t]*$(?!\n\\s*[?:.&|]))`,
    "m",
  ).exec(text);
  return definition?.[2] ?? definition?.[3];
}

/** One skip guard in a test: its text, and the setting it needs if the reader knows its form. */
export type SkipGuard = { readonly guard: string; readonly setting: string | undefined };

/** The three forms the reader knows, each to its end; `x` is the variable. */
const READ_FORMS = [
  /^\.skipIf\(!([A-Za-z_]\w*)\)$/,
  /^skip: ([A-Za-z_]\w*) === undefined \? (?:"[^"]*"|'[^']*') : false$/,
  /^skip: ([A-Za-z_]\w*) \? false : (?:"[^"]*"|'[^']*')$/,
];

/**
 * Every conditional skip in a test: `skipIf(…)`, `runIf(…)`, a `skip:` option
 * or `{ skip }`, `.skip(…)`, and `.skip` passed on without a call. The reader
 * knows only `skipIf(!x)`, `skip: x === undefined ? "…" : false` and
 * `skip: x ? false : "…"`, with `x` defined as one plain `process.env` read.
 * Anything else has `setting: undefined` and must stand in UNREAD_GUARDS.
 * Constant options (`skip: true`, `skip: 20`) and type annotations
 * (`skip: boolean`) aren't guards.
 */
export function skipGuards(text: string): SkipGuard[] {
  const found = [
    ...text.matchAll(
      /\.(?:skipIf|runIf)\(((?:[^()]|\([^()]*\))*)\)|\bskip:\s*((?:"[^"\n]*"|'[^'\n]*'|[^,}\n"'])+)|\.skip\(([^)]*)\)|\.skip\b(?!\s*\()|[{,]\s*skip\s*(?=[,}])/g,
    ),
  ];
  const matched = found.flatMap((match): SkipGuard[] => {
    const [whole, , option] = match;
    if (
      option !== undefined &&
      /^(?:(?:true|false|\d+)$|(?:boolean|number|string)\b)/.test(option.trim())
    )
      return [];
    const guard = whole
      .replace(/^[{,]\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    const variable = READ_FORMS.map((form) => form.exec(guard)?.[1]).find(Boolean);
    return [{ guard, setting: variable === undefined ? undefined : settingOf(text, variable) }];
  });
  // A skipIf( or runIf( whose brackets the pattern above couldn't close.
  const closed = new Set(found.map((match) => match.index));
  const open = [...text.matchAll(/\.(?:skipIf|runIf)\(/g)]
    .filter((match) => !closed.has(match.index))
    .map(
      (match): SkipGuard => ({
        guard: text
          .slice(match.index, match.index + 40)
          .replace(/\s+/g, " ")
          .trim(),
        setting: undefined,
      }),
    );
  return [...matched, ...open];
}

/**
 * Whether a config or runner assigns a setting, outside comments: an object
 * key (`NAME:` or `"NAME":`), or `NAME =`, `env.NAME =` or `env["NAME"] =`.
 * After `env.NAME` or `env["NAME"]` a colon is a ternary, not a key.
 */
export function assignsSetting(source: string, name: string): boolean {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .map((line) => line.replace(/\s\/\/\s.*$/, ""))
    .join("\n");
  const key = new RegExp(`(?<![\\w.\\["'])["']?${name}["']?\\s*:`);
  const assigned = new RegExp(`(?:(?<![\\w.])|(?<=\\benv\\.))["'\\[]*${name}["'\\]]*\\s*=(?!=)`);
  return key.test(code) || assigned.test(code);
}

/**
 * Skip guards in tests a workflow runs that the reader doesn't read, written
 * down by hand: the settings each needs, and the exact text of the lines they
 * come from, so a change to those lines fails the check until this is redone.
 */
export const UNREAD_GUARDS: ReadonlyArray<{
  readonly file: string;
  readonly guard: string;
  readonly definition: string;
  readonly needs: Needs;
  readonly why: string;
}> = [
  {
    file: "apps/builder-egghead/test/content/invite-identity.mysql.test.ts",
    guard: ".skipIf(!mysqlUrl)",
    definition: [
      'const explicitUrl = process.env["INVITE_MYSQL_TEST_URL"];',
      'const mysqlUrl = localTestDatabase(explicitUrl ?? process.env["DATABASE_URL"]);',
    ].join("\n"),
    needs: { all: false, names: ["DATABASE_URL", "INVITE_MYSQL_TEST_URL"] },
    why: "either setting will do, checked for a local *_test database",
  },
  {
    file: "apps/web/src/progress/import.test.ts",
    guard: ".skipIf(!exportTestPgUrl)",
    definition:
      'const exportTestPgUrl = testDatabaseUrl ? process.env["PROGRESS_EXPORT_TEST_PG_URL"] : undefined;',
    needs: {
      all: true,
      names: ["PROGRESS_EXPORT_TEST_PG_URL", "PROGRESS_IMPORT_TEST_DATABASE_URL"],
    },
    why: "the Postgres export runs only beside the MySQL import database",
  },
  {
    file: "apps/web/test/auth/erasure-production-wiring.test.ts",
    guard: ".skipIf(Boolean(mysqlUrl))",
    definition: 'const mysqlUrl = process.env["ERASURE_WIRING_MYSQL_URL"];',
    needs: { all: true, names: [] },
    why: "the other way round on purpose: the no-database case runs only without the setting",
  },
  {
    file: "apps/web/test/auth/github-account-linking.test.ts",
    guard: 'skip: store.name !== "mysql" && "the in-memory adapter has no repeat-click window"',
    definition: [
      'const mysqlUrl = process.env["AUTH_LINKING_MYSQL_URL"];',
      "const store: AuthStore = mysqlUrl ? await createMysqlAuthStore(mysqlUrl) : createMemoryAuthStore();",
    ].join("\n"),
    needs: { all: true, names: ["AUTH_LINKING_MYSQL_URL"] },
    why: "the store is MySQL only with the setting; the in-memory store has no repeat-click window",
  },
  {
    file: "scripts/access-delta.test.ts",
    guard: '.skip("local MySQL only")',
    definition: 'if (process.env["ACCESS_DELTA_MYSQL_FIXTURE_USER_SHA256"]) {',
    needs: { all: true, names: [] },
    why: "the shared fixture branch can't take SET GLOBAL; CI sets no fixture checksum, so it runs",
  },
];

/** Guards in these tests that the reader doesn't read and UNREAD_GUARDS doesn't list. */
export function unlistedGuards(files: readonly string[]): Array<{ file: string; guard: string }> {
  return [...new Set(files)]
    .filter((file) => TEST.test(file))
    .flatMap((file) =>
      skipGuards(read(file))
        .filter(({ setting }) => setting === undefined)
        .filter(
          ({ guard }) =>
            !UNREAD_GUARDS.some((entry) => entry.file === file && entry.guard === guard),
        )
        .map(({ guard }) => ({ file, guard })),
    );
}

/**
 * Tests a workflow runs whose skip guard no run of theirs gets past: the
 * settings it needs (read, or written down in UNREAD_GUARDS) aren't set, and
 * non-empty, in the run's environment or assigned in a config or runner it
 * passes through. Those tests skip quietly.
 */
export function quietSkips(
  runs: readonly RunFile[],
  readFile: (file: string) => string = read,
): Array<{ file: string; settings: string[] }> {
  const files = [...new Set(runs.map(({ file }) => file))].filter((file) => TEST.test(file));
  return files.flatMap((file) =>
    skipGuards(readFile(file))
      .flatMap(({ guard, setting }): Needs[] => {
        if (setting !== undefined) return [{ all: true, names: [setting] }];
        const entry = UNREAD_GUARDS.find((item) => item.file === file && item.guard === guard);
        return entry && entry.needs.names.length > 0 ? [entry.needs] : [];
      })
      .filter(
        (needs) =>
          !runs.some((run) => {
            if (run.file !== file) return false;
            const set = (name: string) =>
              Boolean(run.env[name]) || run.via.some((via) => assignsSetting(readFile(via), name));
            return needs.all ? needs.names.every(set) : needs.names.some(set);
          }),
      )
      .map((needs) => ({ file, settings: [...needs.names] })),
  );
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
  return candidates.find(isFile) ?? null;
}

/**
 * The `@/` alias of the app or package a file is in, from its tsconfig.json:
 * `"@/*": ["./src/*"]` gives "<folder>/src/". Undefined when it has none.
 */
function aliasRoot(file: string): string | undefined {
  const folder = /^(?:apps|packages)\/[^/]+/.exec(file)?.[0];
  if (!folder || !isFile(`${folder}/tsconfig.json`)) return undefined;
  const target = /"@\/\*"\s*:\s*\[\s*"\.\/([^"*]*)\*"/.exec(read(`${folder}/tsconfig.json`))?.[1];
  return target === undefined ? undefined : path.join(folder, target);
}

/**
 * Files these files import by a relative path or their folder's `@/` alias,
 * wherever they are: the first step of the import graph, not counting the
 * files themselves.
 */
export function localImports(files: string[]): string[] {
  const imported = files.flatMap((file) => {
    if (!SCRIPT.test(file) || !isFile(file)) return [];
    const specifiers = [
      ...read(file).matchAll(/(?:from|import)\s*\(?\s*["']((?:\.{1,2}|@)\/[^"']+)["']/g),
    ].map(([, specifier = ""]) => specifier);
    const alias = aliasRoot(file);
    return specifiers.flatMap((specifier) => {
      if (specifier.startsWith("@/")) {
        if (alias === undefined) return [];
        const found = resolveImport(path.join(alias, "x"), `./${specifier.slice(2)}`);
        return found ? [found] : [];
      }
      const found = resolveImport(file, specifier);
      return found ? [found] : [];
    });
  });
  return [...new Set(imported)].filter((file) => !files.includes(file)).toSorted();
}

/** Files under `scripts/` or `apps/web/src/` that one of these files imports directly. */
export function directImports(files: string[]): string[] {
  return localImports(files).filter(
    (file) => file.startsWith("scripts/") || file.startsWith("apps/web/src/"),
  );
}

/**
 * Workspace packages these files import: by name (`@egghead/<name>`, with or
 * without a subpath) or by a relative path into `packages/<name>/`. Each is
 * the package's folder.
 */
export function packageImports(files: string[]): string[] {
  const folders = files.flatMap((file) => {
    if (!SCRIPT.test(file) || !isFile(file)) return [];
    const specifiers = [...read(file).matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
      ([, specifier = ""]) => specifier,
    );
    return specifiers.flatMap((specifier) => {
      const named = /^(@[\w-]+\/[\w-]+)/.exec(specifier)?.[1];
      if (named) {
        const folder = packageDirectory(named);
        return folder?.startsWith("packages/") ? [folder] : [];
      }
      if (!specifier.startsWith(".")) return [];
      const target = path.join(path.dirname(file), specifier);
      const folder = /^packages\/[^/]+/.exec(target)?.[0];
      return folder ? [folder] : [];
    });
  });
  return [...new Set(folders)].toSorted((a, b) => a.localeCompare(b));
}

/**
 * Every package name a package.json needs: its dependencies and peer
 * dependencies, whatever the version says. Which of them are ours is up to
 * the folders: see workspaceDependencies.
 */
export function dependencyNames(manifest: unknown): string[] {
  const { dependencies, peerDependencies } = workspaceManifest.parse(manifest);
  const names = [...Object.keys(dependencies ?? {}), ...Object.keys(peerDependencies ?? {})];
  return [...new Set(names)].toSorted((a, b) => a.localeCompare(b));
}

/** The workspace packages one package needs. */
export function workspaceDependencies(folder: string): string[] {
  if (!isFile(`${folder}/package.json`)) return [];
  return dependencyNames(JSON.parse(read(`${folder}/package.json`))).flatMap((name) => {
    const found = packageDirectory(name);
    return found?.startsWith("packages/") ? [found] : [];
  });
}

/**
 * These packages and every workspace package they need, and those need in
 * turn, until nothing new comes: a change to any of them can change what the
 * first ones do.
 */
export function withPackageDependencies(
  folders: string[],
  dependsOn: (folder: string) => string[] = workspaceDependencies,
): string[] {
  const found = new Set(folders);
  const pending = [...folders];
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    for (const next of dependsOn(folder)) {
      if (found.has(next)) continue;
      found.add(next);
      pending.push(next);
    }
  }
  return [...found].toSorted((a, b) => a.localeCompare(b));
}

/** Workspace packages whose files these paths don't all cover. */
export function uncoveredPackages(folders: string[], paths: string[]): string[] {
  return folders.filter((folder) => uncovered(filesUnder(folder), paths).length > 0);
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

/**
 * Git's glob pathspec (GIT_GLOB_PATHSPECS=1) as a regular expression: `*` and
 * `?` stop at a slash; `**` as a whole segment crosses them. A path with no
 * wildcard also matches everything under it, as a pathspec does.
 */
export function globPattern(glob: string): RegExp {
  if (!/[*?[]/.test(glob)) {
    const literal = glob.replaceAll(/[.+^${}()|\\]/g, "\\$&");
    return new RegExp(`^${literal}(?:/.*)?$`);
  }
  let pattern = "";
  for (let at = 0; at < glob.length; at += 1) {
    const char = glob[at] ?? "";
    const segmentStart = at === 0 || glob[at - 1] === "/";
    if (char === "*" && glob[at + 1] === "*" && segmentStart) {
      const after = glob[at + 2];
      if (after === "/") {
        pattern += "(?:.*/)?";
        at += 2;
        continue;
      }
      if (after === undefined) {
        pattern += ".*";
        at += 1;
        continue;
      }
    }
    if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += "[^/]";
    else if (char === "[") {
      const close = glob.indexOf("]", at + 1);
      if (close === -1) throw new Error(`${glob}: unclosed [`);
      pattern += `[${glob.slice(at + 1, close).replace(/^!/, "^")}]`;
      at = close;
    } else pattern += char.replaceAll(/[.+^${}()|\\/]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`);
}

/** The files no path matches. */
export function uncovered(files: string[], paths: string[]): string[] {
  const patterns = paths.map(globPattern);
  return files.filter((file) => !patterns.some((pattern) => pattern.test(file)));
}

/** A database suite: a test or integration file with a `mysql` or `pg` part in its path. */
const DATABASE_SUITE = /(?:^|[./-])(?:mysql|pg)[./-]/;
const SUITE_FILE = /(?:[.-]test|\.integration|\.mysql)\.[cm]?[jt]sx?$/;

/** Whether a path names a database suite. */
export function isDatabaseSuite(file: string): boolean {
  return DATABASE_SUITE.test(file) && SUITE_FILE.test(file);
}

/** Every database suite in the repository. */
export function databaseSuites(): string[] {
  return allFiles().filter(isDatabaseSuite).toSorted();
}

/**
 * Database suites that no workflow runs on purpose, each with its reason in
 * one sentence. The test fails when one of these files is gone, or when a
 * workflow starts running it.
 */
export const NOT_RUN: ReadonlyArray<{ readonly suite: string; readonly why: string }> = [
  {
    suite: "apps/builder-egghead/test/workshops/egghead-pg-sql.test.ts",
    why: "It only builds Postgres query text and needs no database; pnpm check runs it with the builder's tests.",
  },
  {
    suite: "scripts/subscription-shadow-mysql-test.ts",
    why: "It leases a PlanetScale fixture credential from this machine's secret store, and CI has no secrets.",
  },
  {
    suite: "apps/web/src/subscriptions/ownership/grants-mysql.test.ts",
    why: "It stubs mysql2 and needs no database; pnpm check runs it with the rest of the ownership folder.",
  },
  {
    suite: "apps/web/src/subscriptions/ownership/shadow-mysql.test.ts",
    why: "It stubs mysql2 and needs no database; pnpm check runs it with the rest of the ownership folder.",
  },
];

/**
 * Conditional skips in tests neither database workflow runs, each with its
 * reason in one sentence. Elsewhere such a test can only skip, so a setting
 * guard there means a suite CI never runs. This file's own test is left out:
 * its guards are examples in strings, and its one real guard needs git.
 */
export const GUARDED_ELSEWHERE: ReadonlyArray<{
  readonly file: string;
  readonly guard: string;
  readonly why: string;
}> = [
  {
    file: "apps/web/src/feeds/parity.test.ts",
    guard: ".skipIf(!saved || !existsSync(saved))",
    why: "It compares against a saved copy of the Rails feed, which only a person fetches by hand.",
  },
  {
    file: "scripts/returned-payer-proof.test.ts",
    guard: 'skip: !existsSync("/dev/full")',
    why: "It needs a device that always reports a full disk, which Linux has and macOS lacks.",
  },
];

/** Every test file in the repository, except this file's own. */
export function repoTests(files: readonly string[] = allFiles()): string[] {
  return files
    .filter((file) => TEST.test(file) && file !== "scripts/merge-ready-paths.test.ts")
    .toSorted();
}

/** Test files that neither `pnpm check` nor a test workflow runs. merge-ready runs every step
 * of `pnpm check`, which a test of its own proves. */
export function testsNobodyRuns(files = repoTests(), given: Given = {}): string[] {
  const check = "jobs:\n  check:\n    steps:\n      - run: pnpm check\n";
  const run = new Set([
    ...workflowFiles("pnpm check", { ...given, workflow: check }),
    ...["db-tests", "builder-schema", "inngest-sync"].flatMap((name) =>
      workflowFiles(`.github/workflows/${name}.yml`),
    ),
  ]);
  return files.filter((file) => !run.has(file));
}

/** Skip guards in tests no database workflow runs that GUARDED_ELSEWHERE doesn't explain. */
export function guardedElsewhere(
  run: readonly string[],
  files = repoTests(),
  readFile: (file: string) => string = read,
): Array<{ file: string; guard: string }> {
  return files
    .filter((file) => !run.includes(file))
    .flatMap((file) => skipGuards(readFile(file)).map(({ guard }) => ({ file, guard })))
    .filter(
      ({ file, guard }) =>
        !GUARDED_ELSEWHERE.some((entry) => entry.file === file && entry.guard === guard),
    );
}

/** Database suites that no workflow runs and that NOT_RUN doesn't explain. */
export function unrunSuites(run: string[], suites = databaseSuites()): string[] {
  const excused = new Set(NOT_RUN.map(({ suite }) => suite));
  return suites.filter((suite) => !run.includes(suite) && !excused.has(suite));
}
