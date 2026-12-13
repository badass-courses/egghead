import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SENTINEL_GUARD_FILES } from "../../erasure-cb-guard";
let saved: Promise<{ dir: string; sha: string }> | undefined;
export const guardFixture = () => (saved ??= createGuardFixture());
export async function createGuardFixture() {
  const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? tmpdir(), "erasure-guard-"));
  const git = async (args: string[]) =>
    (await promisify(execFile)("git", args, { cwd: dir })).stdout.trim();
  await git(["init", "-b", "main"]);
  await git(["remote", "add", "origin", dir]);
  const files = [
    SENTINEL_GUARD_FILES.module,
    SENTINEL_GUARD_FILES.coreModule,
    SENTINEL_GUARD_FILES.migration,
    ...SENTINEL_GUARD_FILES.consumers,
  ];
  await Promise.all(
    files.map(async (file) => {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(
        path.join(dir, file),
        file.endsWith(".sql")
          ? "-- synthetic guard migration\nSELECT 1;\n"
          : file === SENTINEL_GUARD_FILES.coreModule
            ? "export function isErasureSentinelUser(id: string) { return id === 'erased'; }\n"
            : `import { isErasureSentinelUser } from '@egghead/core/erasure-sentinel';\nexport const check = (id: string) => isErasureSentinelUser(id);\n`,
      );
    }),
  );
  await git(["add", "--", ...files]);
  await git([
    "-c",
    "user.name=shitratgit[bot]",
    "-c",
    "user.email=286405550+shitratgit[bot]@users.noreply.github.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "test guard fixture",
  ]);
  return { dir, sha: await git(["rev-parse", "HEAD"]) };
}
