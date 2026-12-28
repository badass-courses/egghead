// The private files that an import and its undo share, and how each notices the other.
//
// The undo writes its file first and then reads the cursor; the import writes its cursor
// first and then looks for that file. Whatever the timing, at least one of them stops.
import { chmod, rename, stat, writeFile } from "node:fs/promises";

import type { ApplyCursor } from "../apps/web/src/access/rails-access-delta-plan";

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
      if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return false;
      throw error;
    },
  );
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
