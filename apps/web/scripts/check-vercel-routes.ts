// Runs after `next build` and fails the build when Vercel would refuse the
// route config, or is close to refusing it. Vercel checks these limits only
// when it deploys: `next build` and a local `vercel build` both pass over them.
//
// Next writes the config while it builds for Vercel, so this sees the real
// content's routes. Any other build has no such file and nothing to check.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// Vercel's own limits are 4,096 characters per value and 2,048 routes.
export const MAX_ROUTE_VALUE_LENGTH = 3_500;
export const MAX_ROUTE_COUNT = 1_900;

const routeConfig = z.object({
  routes: z.array(z.looseObject({ dest: z.string().optional() })),
});

type RouteValue = { path: string; value: string };

function routeValues(value: unknown, path = ""): RouteValue[] {
  if (typeof value === "string") return [{ path, value }];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    routeValues(child, path ? `${path}.${key}` : key),
  );
}

export function checkVercelRoutes(input: unknown) {
  const { routes } = routeConfig.parse(input);
  const problems: string[] = [];
  let longest = 0;
  for (const [index, route] of routes.entries()) {
    for (const { path, value } of routeValues(route)) {
      longest = Math.max(longest, value.length);
      if (value.length <= MAX_ROUTE_VALUE_LENGTH) continue;
      problems.push(
        `Route ${index} to ${(route.dest ?? "(no dest)").slice(0, 120)}: "${path}" is ${value.length} characters. ` +
          `This check allows ${MAX_ROUTE_VALUE_LENGTH}; Vercel refuses more than 4096. ` +
          `It starts ${value.slice(0, 120)}`,
      );
    }
  }
  if (routes.length > MAX_ROUTE_COUNT) {
    problems.push(
      `The build has ${routes.length} routes. This check allows ${MAX_ROUTE_COUNT}; Vercel refuses more than 2048.`,
    );
  }
  return { longest, problems, routes: routes.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? ".next/output/config.json";
  if (existsSync(file)) {
    const { longest, problems, routes } = checkVercelRoutes(JSON.parse(readFileSync(file, "utf8")));
    if (problems.length > 0) {
      console.error(`Vercel route check failed:\n${problems.join("\n")}`);
      console.error("See experimental.collapseAdapterRoutes in apps/web/next.config.ts.");
      process.exitCode = 1;
    } else {
      console.log(`Vercel route check passed: ${routes} routes, longest value ${longest}`);
    }
  } else {
    console.log(`Vercel route check skipped: this build wrote no ${file}`);
  }
}
