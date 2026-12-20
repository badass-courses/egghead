type Environment = Record<string, string | undefined>;

export type EggheadRuntime = "beta" | "local" | "production";

function isBetaVercelProject(env: Environment) {
  // Use platform-owned project metadata, not a second mutable runtime flag.
  return (
    env["VERCEL_PROJECT_NAME"] === "beta-egghead" ||
    env["VERCEL_PROJECT_PRODUCTION_URL"] === "beta.egghead.io"
  );
}

function isVercel(env: Environment) {
  return env["VERCEL"] === "1" || env["VERCEL_ENV"] !== undefined || isBetaVercelProject(env);
}

export function getEggheadRuntime(env: Environment = process.env): EggheadRuntime {
  const rawRuntime = env["EGGHEAD_RUNTIME"]?.trim().toLowerCase();
  if (!rawRuntime) return isVercel(env) ? "beta" : "local";
  if (rawRuntime !== "local" && rawRuntime !== "beta" && rawRuntime !== "production") {
    throw new Error("Unsupported EGGHEAD_RUNTIME");
  }
  if (rawRuntime === "production" && isBetaVercelProject(env)) {
    throw new Error("The beta Vercel project cannot use production runtime");
  }
  return rawRuntime;
}

/** Vercel local may use local fixture settings, but cannot enable side effects. */
export function isReadOnlyBeta(env: Environment = process.env) {
  const runtime = getEggheadRuntime(env);
  return runtime === "beta" || (runtime === "local" && isVercel(env));
}
