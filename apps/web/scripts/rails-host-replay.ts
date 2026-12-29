import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { METHODS } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { NextRequest } from "next/server";

import { proxy } from "../src/proxy";
import { isLegacyShortLinkPath } from "../src/routing/legacy-short-links";
import { RAILS_HOST, railsHostRoute } from "../src/routing/rails-host";

const help = `pnpm exec tsx apps/web/scripts/rails-host-replay.ts FILE [--check-origin URL]

Keep the file and report private. Supply headerless TSV, one row per method and path.
METHOD<TAB>PATH<TAB>REQUESTS<TAB>DISTINCT_CALLERS
Use uppercase methods and positive counts. The caller count is a lower bound.
Remove queries and replace personal values with TOKEN or ADDRESS before export.
Rails logs unknown paths as /404. The original path is lost, so omit those rows.

Offline by default. Offline reports always have complete=false.
--check-origin checks distinct redirect targets, feeds and pages on the new site.
It sends one GET at a time, 250 ms apart, and never follows redirects.
Short links need a separate check at the edge.
Exit 2 for any "no rule", "retry" or "not checked" row, even if targets also fail.
Exit 1 for invalid input, offline runs or failed target checks.
Exit 0 only when the checked run passes.`;

class InputError extends Error {}

export function describeResponse(path: string, response: Response) {
  const { status } = response;
  if (isLegacyShortLinkPath(path)) return { kind: "not checked", status } as const;
  if (status === 503) return { kind: "retry", status } as const;
  const target = response.headers.get("location");
  if (status >= 300 && status < 400 && target) return { kind: "redirect", status, target } as const;
  if (status === 410) return { kind: "gone", status } as const;
  if (status === 200) {
    const kind = railsHostRoute(path).kind === "serve-feed" ? "feed" : "page";
    return { kind, status, target: path } as const;
  }
  return { kind: "no rule", status } as const;
}

function replayLine(line: string, index: number) {
  const invalid = new InputError(`Invalid input at line ${index + 1}.`);
  const match = /^([A-Z]+)\t(\/(?!\/)[^\s?#\\\p{Cc}]*)\t([1-9]\d*)\t([1-9]\d*)$/u.exec(line);
  if (!match) throw invalid;
  const [, method, path, hits, callers] = match;
  const requests = Number(hits);
  const callersAtLeast = Number(callers);
  if (
    !method ||
    !METHODS.includes(method) ||
    !path ||
    !Number.isSafeInteger(requests) ||
    callersAtLeast > requests
  ) {
    throw invalid;
  }

  let request: NextRequest;
  try {
    request = new NextRequest(`https://${RAILS_HOST}${path}`, {
      method,
      headers: { host: RAILS_HOST },
    });
  } catch {
    throw invalid;
  }
  return {
    method,
    path,
    requests,
    callersAtLeast,
    ...describeResponse(request.nextUrl.pathname, proxy(request)),
  };
}

async function checkTargets(origin: string, targets: Set<string>) {
  const base = URL.parse(origin);
  if (!base || !["http:", "https:"].includes(base.protocol) || base.href !== base.origin + "/") {
    throw new InputError("Supply an HTTP(S) origin without credentials, path or query.");
  }
  if (base.hostname.replace(/\.+$/, "") === RAILS_HOST) {
    throw new InputError("Supply the new site as the origin.");
  }
  const failures: { target: string; status: number | "unavailable" }[] = [];
  await [...targets].reduce(async (previous, target, index) => {
    await previous;
    if (index > 0) await pause(250);
    const url = new URL(base);
    url.pathname = new URL(target, base).pathname;
    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      if (response.status !== 200) failures.push({ target: url.href, status: response.status });
    } catch {
      failures.push({ target: url.href, status: "unavailable" });
    }
  }, Promise.resolve());
  return failures;
}

export async function replay(input: string, origin?: string) {
  const rows = input
    .replace(/\r?\n$/, "")
    .split(/\r?\n/)
    .map(replayLine)
    .toSorted((a, b) => b.requests - a.requests);
  const targets = new Set(rows.flatMap((row) => ("target" in row ? [row.target] : [])));
  const failedTargets = origin === undefined ? [] : await checkTargets(origin, targets);
  const needsReview = rows.some(
    ({ kind }) => kind === "no rule" || kind === "retry" || kind === "not checked",
  );
  const complete = origin !== undefined && !needsReview && failedTargets.length === 0;
  const checkedTargets = origin === undefined ? 0 : targets.size;
  return {
    rows,
    checkedTargets,
    failedTargets,
    complete,
    exitCode: needsReview ? 2 : complete ? 0 : 1,
  };
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { help: { type: "boolean" }, "check-origin": { type: "string" } },
    });
    if (values.help) {
      console.log(help);
    } else {
      const [file] = positionals;
      if (!file || positionals.length !== 1) throw new InputError(help);
      const result = await replay(await readFile(file, "utf8"), values["check-origin"]);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.exitCode;
    }
  } catch (error) {
    console.error(
      error instanceof InputError ? error.message : "Replay failed. Check the file and options.",
    );
    process.exitCode = 1;
  }
}
