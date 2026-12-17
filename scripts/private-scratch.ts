import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

/**
 * A root for test scratch that must stay outside the repository: `$TMPDIR`
 * when set (CI sets the runner's temp directory), else `~/.cache`, created
 * private (0700) if it is missing, as on a fresh CI runner.
 */
export async function privateScratchRoot(): Promise<string> {
  const root = process.env["TMPDIR"] ?? resolve(homedir(), ".cache");
  await mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}
