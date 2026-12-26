// Runs after `next build`. Fails the build when Vercel would refuse the route
// config, and warns when it is close. Close is only a warning, so new content
// never holds up a deploy that Vercel would accept. Vercel checks these limits
// only when it deploys: `next build` and a local `vercel build` both pass over
// them.
//
// Vercel's Next adapter writes the config during the build, so this sees the
// real content's routes. A build without the adapter has no such file.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// Vercel accepts a value or a count at `max` and refuses anything over it.
// Length: the route schema in Vercel's published `@vercel/routing-utils`.
// Count: "Routes created per Deployment" at https://vercel.com/docs/limits.
export const ROUTE_VALUE_LENGTH = { max: 4_096, warn: 3_500 };
export const ROUTE_COUNT = { max: 2_048, warn: 1_900 };

const routeConfig = z.object({
  routes: z.array(z.looseObject({ dest: z.string().optional() })),
});

type RouteValue = { path: string; value: string };

/** Every string in a route, on purpose: Vercel's schema puts the same limit on
 * headers, `has` values and transforms as on `src` and `dest`. */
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

// Real paths on both sides, so a symlinked checkout still runs the check.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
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
  } else if (process.env["NEXT_ADAPTER_PATH"]) {
    // Vercel sets this when it builds with the adapter, which always writes the
    // file. VERCEL alone is not enough: Vercel can turn the adapter off, and
    // that build is good but writes no file.
    console.error(
      `Vercel route check failed: Next built through an adapter but wrote no ${file}. ` +
        "If the output moved, update apps/web/scripts/check-vercel-routes.ts.",
    );
    process.exitCode = 1;
  } else if (process.env["VERCEL"]) {
    console.warn(
      `WARNING: Vercel route check did not run: Vercel built without the Next adapter, so there is no ${file}`,
    );
  } else {
    console.log(`Vercel route check skipped: this build wrote no ${file}`);
  }
}
