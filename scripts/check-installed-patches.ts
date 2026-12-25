// Runs before each app's `next build`. Fails the build when a patch in
// `patches/` isn't in every installed copy of its package. Vercel installs over
// a restored `node_modules`, and pnpm can report success there while a copy is
// still unpatched.
//
// It reads the patch files themselves, so a new patch needs no change here.
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const manifest = z.looseObject({ name: z.string(), version: z.string() });

type PatchedFile = { file: string; blocks: string[] };
type Patch = { id: string; files: PatchedFile[] };

const lines = (text: string) => text.replaceAll("\r\n", "\n").split("\n");

/** What each patched file must contain: every hunk as it reads afterwards. */
export function patchedFiles(diff: string): PatchedFile[] {
  const files: PatchedFile[] = [];
  let left = { old: 0, new: 0 };
  let block: string[] = [];
  for (const line of lines(diff)) {
    if (left.old > 0 || left.new > 0) {
      const mark = line[0] ?? " ";
      if (mark === "\\") continue;
      if (mark !== "+") left.old--;
      if (mark !== "-") {
        left.new--;
        block.push(line.slice(1));
      }
      if (left.old === 0 && left.new === 0) files.at(-1)?.blocks.push(block.join("\n"));
      continue;
    }
    const target = /^\+\+\+ (.+)$/.exec(line)?.[1];
    if (target) {
      if (!target.startsWith("b/")) throw new Error(`Can't check a patch that removes a file`);
      files.push({ file: target.slice(2), blocks: [] });
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      left = { old: Number(hunk[1] ?? 1), new: Number(hunk[2] ?? 1) };
      block = [];
    }
  }
  return files;
}

/** pnpm names a patch file after its package: `@scope__name@1.2.3.patch`. */
function readPatches(root: string): Patch[] {
  const folder = path.join(root, "patches");
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((file) => file.endsWith(".patch"))
    .toSorted()
    .map((file) => {
      const files = patchedFiles(readFileSync(path.join(folder, file), "utf8"));
      if (files.length === 0 || files.some((entry) => entry.blocks.length === 0))
        throw new Error(`patches/${file} has nothing to check`);
      return { id: file.slice(0, -".patch".length).replace("__", "/"), files };
    });
}

function subfolders(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true })
    .filter(
      (entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()),
    )
    .map((entry) => path.join(folder, entry.name));
}

/** Every package folder something links to. pnpm can leave old copies behind in
 * `.pnpm` that nothing links to. Those never reach a build, so they don't count. */
function linkedPackages(root: string): Set<string> {
  const found = new Set<string>();
  const seen = new Set<string>();
  const queue = [
    root,
    ...["apps", "packages"].flatMap((folder) => subfolders(path.join(root, folder))),
    path.join(root, "node_modules", ".pnpm"),
  ].map((folder) => path.join(folder, "node_modules"));
  for (let folder = queue.pop(); folder; folder = queue.pop()) {
    if (seen.has(folder)) continue;
    seen.add(folder);
    for (const entry of subfolders(folder).flatMap((child) =>
      path.basename(child).startsWith("@") ? subfolders(child) : [child],
    )) {
      if (!existsSync(entry)) continue;
      const real = realpathSync(entry);
      if (found.has(real)) continue;
      found.add(real);
      // Its own dependencies: nested, or beside it in pnpm's store folder.
      queue.push(path.join(real, "node_modules"));
      const beside = real.lastIndexOf(`${path.sep}node_modules${path.sep}`);
      if (beside !== -1) queue.push(path.join(real.slice(0, beside), "node_modules"));
    }
  }
  return found;
}

export function checkInstalledPatches(root: string) {
  const patches = readPatches(root);
  const copies = new Map<string, string[]>(patches.map((patch) => [patch.id, []]));
  for (const folder of linkedPackages(root)) {
    const file = path.join(folder, "package.json");
    if (!existsSync(file)) continue;
    const parsed = manifest.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) copies.get(`${parsed.data.name}@${parsed.data.version}`)?.push(folder);
  }
  const errors: string[] = [];
  const passed: string[] = [];
  for (const { id, files } of patches) {
    const folders = copies.get(id) ?? [];
    if (folders.length === 0) errors.push(`${id} has a patch but isn't installed.`);
    const before = errors.length;
    for (const folder of folders) {
      const missing = files.filter(({ file, blocks }) => {
        const installed = path.join(folder, file);
        if (!existsSync(installed)) return true;
        const text = lines(readFileSync(installed, "utf8")).join("\n");
        return blocks.some((block) => !text.includes(block));
      });
      if (missing.length > 0)
        errors.push(
          `${id} is installed without its patch in ${path.relative(root, folder)}: ` +
            missing.map((entry) => entry.file).join(", "),
        );
    }
    if (errors.length === before && folders.length > 0)
      passed.push(`${id} (${folders.length} ${folders.length === 1 ? "copy" : "copies"})`);
  }
  return { errors, passed };
}

// Real paths on both sides, so a symlinked checkout still runs the check.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { errors, passed } = checkInstalledPatches(root);
  if (errors.length > 0) {
    console.error(
      `Patch check failed:\n${errors.join("\n")}\n` +
        "Install again from an empty node_modules. On Vercel, redeploy without the build cache.",
    );
    process.exitCode = 1;
  } else {
    console.log(`Patch check passed: ${passed.join(", ") || "no patches"}`);
  }
}
