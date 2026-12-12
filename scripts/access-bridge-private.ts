import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalBridge, sequenceBridge } from "../apps/web/src/access/access-bridge-model";
const repo = fileURLToPath(new URL("../", import.meta.url));
export async function privateBridgePath(path: string, root: string = repo) {
  if (!isAbsolute(path)) throw new Error("bridge custody path must be absolute");
  const parent = await realpath(dirname(path));
  const canonicalRoot = await realpath(root);
  const destination = resolve(parent, path.split("/").at(-1) ?? "");
  const inside = relative(canonicalRoot, destination);
  if (inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside))
    throw new Error("bridge custody output cannot be in repository");
  if (destination.split("/").some((part) => part === ".brain" || part === ".git"))
    throw new Error("bridge custody output cannot be Brain or Git");
  return destination;
}
export async function writeBridgePrivate(path: string, text: string) {
  const file = await open(
    await privateBridgePath(path),
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
}
export async function paidPrivatePath(path: string) {
  const checked = await privateBridgePath(path);
  const directory = await stat(dirname(checked));
  if (
    !directory.isDirectory() ||
    (directory.mode & 0o077) !== 0 ||
    directory.uid !== process.getuid?.()
  )
    throw new Error("paid custody needs an owned private directory");
  return checked;
}
export async function readPaidPrivate(path: string) {
  const file = await open(await paidPrivatePath(path), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
      throw new Error("paid custody needs an owned private file");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}
export async function reservePaidOutputs(paths: Record<string, string>) {
  const files = new Map<string, Awaited<ReturnType<typeof openPaidJournal>>>();
  try {
    await sequenceBridge(Object.entries(paths), async ([name, path]) =>
      files.set(name, await openPaidJournal(path)),
    );
  } catch (error) {
    await Promise.all([...files.values()].map((file) => file.close()));
    throw error;
  }
  return {
    async append(name: string, value: object) {
      const file = files.get(name);
      if (!file) throw new Error("paid output was not reserved");
      await file.append(value);
    },
    close: () => Promise.all([...files.values()].map((file) => file.close())),
  };
}
export async function openPaidJournal(path: string) {
  const file = await open(
    await paidPrivatePath(path),
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_NOFOLLOW,
    0o600,
  );
  return {
    async append(event: object) {
      await file.writeFile(`${canonicalBridge(event)}\n`);
      await file.sync();
    },
    close: () => file.close(),
  };
}
