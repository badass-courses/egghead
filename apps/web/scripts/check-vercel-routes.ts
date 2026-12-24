// Runs after `next build`. Fails the build when Vercel would refuse the route
// config, and warns when it is close. Close is only a warning, so new content
// never holds up a deploy that Vercel would accept. Vercel checks these limits
// only when it deploys: `next build` and a local `vercel build` both pass over
// them.
//
// Next writes the config while it builds for Vercel, so this sees the real
// content's routes. Any other build has no such file and nothing to check.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// Vercel accepts a value or a count at `max` and refuses anything over it.
export const ROUTE_VALUE_LENGTH = { max: 4_096, warn: 3_500 };
export const ROUTE_COUNT = { max: 2_048, warn: 1_900 };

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
  const errors: string[] = [];
  const warnings: string[] = [];
  let longest = 0;
  for (const [index, route] of routes.entries()) {
    for (const { path, value } of routeValues(route)) {
      longest = Math.max(longest, value.length);
      if (value.length <= ROUTE_VALUE_LENGTH.warn) continue;
      const list = value.length > ROUTE_VALUE_LENGTH.max ? errors : warnings;
      list.push(
        `Route ${index} to ${(route.dest ?? "(no dest)").slice(0, 120)}: "${path}" is ${value.length} characters. ` +
          `Vercel refuses more than ${ROUTE_VALUE_LENGTH.max}. It starts ${value.slice(0, 120)}`,
      );
    }
  }
  if (routes.length > ROUTE_COUNT.warn) {
    const list = routes.length > ROUTE_COUNT.max ? errors : warnings;
    list.push(
      `The build has ${routes.length} routes. Vercel refuses more than ${ROUTE_COUNT.max}.`,
    );
  }
  return { errors, longest, routes: routes.length, warnings };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? ".next/output/config.json";
  if (existsSync(file)) {
    const { errors, longest, routes, warnings } = checkVercelRoutes(
      JSON.parse(readFileSync(file, "utf8")),
    );
    const size = `${routes} routes, longest value ${longest}`;
    if (warnings.length > 0) {
      console.warn(`WARNING: Vercel route check, close to the limit:\n${warnings.join("\n")}`);
    }
    if (errors.length > 0) {
      console.error(`Vercel route check failed: ${size}\n${errors.join("\n")}`);
      process.exitCode = 1;
    } else {
      console.log(
        `Vercel route check passed${warnings.length > 0 ? " with a warning" : ""}: ${size}`,
      );
    }
    if (errors.length + warnings.length > 0) {
      console.error("See experimental.collapseAdapterRoutes in apps/web/next.config.ts.");
    }
  } else {
    console.log(`Vercel route check skipped: this build wrote no ${file}`);
  }
}
