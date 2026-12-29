// The private files that an import and its undo share, and how each notices the other.
//
// The undo writes its file first and then reads the cursor; the import writes its cursor
// first and then looks for that file. Whatever the timing, at least one of them stops.
import { chmod, readFile, rename, stat, writeFile } from "node:fs/promises";

import { type ApplyCursor, parseCursor } from "../apps/web/src/access/rails-access-delta-plan";

const isNoSuchFile = (error: unknown) =>
  error instanceof Error && Reflect.get(error, "code") === "ENOENT";

/** Whole or not at all, and only for this user. */
export async function writePrivate(file: string, content: string) {
  const temporary = `${file}.tmp`;
  await writeFile(temporary, content, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, file);
}

/** `access:delta:rollback --apply` writes this one before its first batch. */
export const undoFileOf = (cursorPath: string) => `${cursorPath}.rollback.json`;

/** Whether an undo of this import has started. Only "no such file" means no. */
export async function undoHasStarted(cursorPath: string) {
  return stat(undoFileOf(cursorPath)).then(
    () => true,
    (error: unknown) => {
      if (isNoSuchFile(error)) return false;
      throw error;
    },
  );
}

/**
 * The cursor of the import in this folder, null when there is none. Only "no such file"
 * means none. "unreadable" is a cursor that nothing may be written over: it holds the rows
 * that the undo needs. The error stays out of it, because it can quote the private file.
 */
export async function existingImport(
  cursorPath: string,
): Promise<ApplyCursor | "unreadable" | null> {
  try {
    return parseCursor(await readFile(cursorPath, "utf8"));
  } catch (error) {
    return isNoSuchFile(error) ? null : "unreadable";
  }
}

/**
 * Save the cursor, and stop the import when its undo has started. Inside a batch that also
 * rolls the batch back.
 */
export async function saveImportCursor(cursorPath: string, cursor: ApplyCursor) {
  await writePrivate(cursorPath, `${JSON.stringify(cursor)}\n`);
  if (await undoHasStarted(cursorPath))
    throw new Error(
      `an undo of this import has started (${undoFileOf(cursorPath)}), so the import stops here. ` +
        "Dry-run the undo again: the cursor has everything this import wrote",
    );
}
