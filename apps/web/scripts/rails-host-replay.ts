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
Use paths without . or .. segments. The URL parser would remove them.
Rails logs unknown paths as /404. The original path is lost, so omit those rows.

Offline by default. Offline reports always have complete=false.
--check-origin checks distinct redirect targets, feeds and pages on the new site.
It sends one GET at a time, 250 ms apart, including fixed searches from the map.
It follows up to three same-origin redirects and drops their queries.
The last path of each chain appears in followedRedirects.
Only /profile may ask for sign-in directly.
Other login redirects and HTTP 401 responses fail. The tool never signs in.
Short links need a separate check at the edge.
Exit 2 for any "no rule", "retry" or "not checked" row, even if targets also fail.
Exit 1 for invalid input, offline runs or failed target checks.
Exit 0 only when the checked run passes.`;

class InputError extends Error {}

function reportPath(path: string) {
  return /^\/gifts(?:\/|%2f|$)/i.test(path) ? "/gifts" : path;
}

export function describeResponse(path: string, response: Response) {
  const { status } = response;
  if (isLegacyShortLinkPath(path)) return { kind: "not checked", status } as const;
  if (status === 503) return { kind: "retry", status } as const;
  const target = response.headers.get("location");
  if (status >= 300 && status < 400 && target) return { kind: "redirect", status, target } as const;
  if (status === 410) return { kind: "gone", status } as const;
  if (status === 200) {
    const route = railsHostRoute(path);
    return route.kind === "serve-feed"
      ? ({ kind: "feed", status, target: route.path } as const)
      : ({ kind: "page", status, target: path } as const);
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
    /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(path) ||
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
    path: reportPath(path),
    requests,
    callersAtLeast,
    ...describeResponse(request.nextUrl.pathname, proxy(request)),
  };
}

type TargetResult = {
  status: number | "unavailable";
  reason?: "off-origin" | "loop" | "redirect limit" | "sign-in-required";
};

async function checkTarget(url: URL, visited: URL[]): Promise<TargetResult> {
  visited.push(url);
  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  const { status } = response;
  if (status === 401) return { status, reason: "sign-in-required" };
  const location = response.headers.get("location");
  if (!location || ![301, 302, 303, 307, 308].includes(status)) return { status };

  const next = URL.parse(location, url);
  if (
    !next ||
    next.origin !== url.origin ||
    next.protocol !== url.protocol ||
    next.username ||
    next.password
  ) {
    return { status, reason: "off-origin" };
  }
  next.search = "";
  next.hash = "";
  if (visited.some((previous) => previous.href === next.href)) return { status, reason: "loop" };
  if (visited.length > 3) return { status, reason: "redirect limit" };
  if (/^\/login\/?$/.test(next.pathname)) return { status, reason: "sign-in-required" };

  await pause(250);
  return checkTarget(next, visited);
}

async function checkTargets(origin: string | undefined, targets: Set<string>) {
  const failedTargets: (TargetResult & { target: string })[] = [];
  const signInRequired: { target: string; status: number | "unavailable" }[] = [];
  const followedRedirects: { target: string; finalPath: string }[] = [];
  if (origin === undefined) return { failedTargets, signInRequired, followedRedirects };
  const base = URL.parse(origin);
  if (!base || !["http:", "https:"].includes(base.protocol) || base.href !== base.origin + "/") {
    throw new InputError("Supply an HTTP(S) origin without credentials, path or query.");
  }
  if (base.hostname.replace(/\.+$/, "") === RAILS_HOST) {
    throw new InputError("Supply the new site as the origin.");
  }
  await [...targets].reduce(async (previous, target, index) => {
    await previous;
    if (index > 0) await pause(250);
    const url = new URL(base);
    // Input paths have no queries. Only the map can supply a search here.
    const destination = new URL(target, base);
    url.pathname = destination.pathname;
    url.search = destination.search;
    const visited: URL[] = [];
    try {
      const result = await checkTarget(url, visited);
      if (
        result.reason === "sign-in-required" &&
        url.pathname === "/profile" &&
        visited.length === 1
      ) {
        signInRequired.push({ target: url.href, status: result.status });
      } else if (result.status !== 200) {
        failedTargets.push({ target: url.href, ...result });
      }
    } catch {
      failedTargets.push({ target: url.href, status: "unavailable" });
    }
    const last = visited.at(-1);
    if (last && visited.length > 1) {
      followedRedirects.push({ target: url.href, finalPath: reportPath(last.pathname) });
    }
  }, Promise.resolve());
  return { failedTargets, signInRequired, followedRedirects };
}

export async function replay(input: string, origin?: string) {
  const rows = input
    .replace(/\r?\n$/, "")
    .split(/\r?\n/)
    .map(replayLine)
    .toSorted((a, b) => b.requests - a.requests);
  const targets = new Set(rows.flatMap((row) => ("target" in row ? [row.target] : [])));
  const { failedTargets, signInRequired, followedRedirects } = await checkTargets(origin, targets);
  const needsReview = rows.some(
    ({ kind }) => kind === "no rule" || kind === "retry" || kind === "not checked",
  );
  const complete = origin !== undefined && !needsReview && failedTargets.length === 0;
  const checkedTargets = origin === undefined ? 0 : targets.size;
  return {
    rows,
    checkedTargets,
    failedTargets,
    signInRequired,
    followedRedirects,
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
