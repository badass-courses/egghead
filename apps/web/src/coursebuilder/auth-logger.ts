import type { NextAuthConfig } from "next-auth";

/** Every level set: Auth.js uses its default logger for any level left undefined. */
type AuthLogger = Required<Pick<NonNullable<NextAuthConfig["logger"]>, "error" | "warn" | "debug">>;

/** Which auth this deployment runs; only the line's wording differs. */
export type AuthLogMode = "full" | "beta" | "login-only";

const ERROR_LINE: Record<AuthLogMode, string> = {
  full: "[auth] Authentication failed",
  beta: "[auth] Beta authentication failed",
  "login-only": "[auth] Sign-in failed",
};
const WARN_LINE: Record<AuthLogMode, string> = {
  full: "[auth] Authentication warning",
  beta: "[auth] Beta authentication warning",
  "login-only": "[auth] Sign-in warning",
};

/**
 * Auth.js's error type (`AuthError.type`, such as `Verification` or
 * `AdapterError`), or `unknown`. Only the type is read, never the message,
 * cause or stack: those carry emails, tokens and callback URLs.
 */
function errorType(error: unknown): string {
  let type: unknown;
  try {
    type = typeof error === "object" && error !== null ? Reflect.get(error, "type") : undefined;
  } catch {
    // A getter that throws must not break Auth.js's error path, only lose the type.
    return "unknown";
  }
  return typeof type === "string" && /^[A-Za-z]{1,64}$/.test(type) ? type : "unknown";
}

/** Auth.js warning codes are a fixed set of lowercase words; anything else is `unknown`. */
function warningCode(code: unknown): string {
  return typeof code === "string" && /^[a-z][a-z-]{0,63}$/.test(code) ? code : "unknown";
}

/**
 * The value-free Auth.js logger, for every mode (auth-logger-redact, 2026-12-17).
 * Auth.js's default logger prints the error message, the cause's stack and
 * `JSON.stringify` of the cause data, which for an AdapterError holds the
 * adapter call's email and token. Production lines must never carry those.
 * Every level is set, since Auth.js falls back to its default for any level
 * left undefined. `debug` prints nothing.
 */
export function valueFreeAuthLogger(mode: AuthLogMode): AuthLogger {
  return {
    error: (error) => console.error(`${ERROR_LINE[mode]} type=${errorType(error)}`),
    warn: (code) => console.warn(`${WARN_LINE[mode]} code=${warningCode(code)}`),
    debug: () => undefined,
  };
}

/** The mode's logger on the config, whatever the mode: there is no default logger path. */
export function withValueFreeAuthLogger<Config extends NextAuthConfig>(
  config: Config,
  modes: { readonly betaAuth: boolean; readonly loginOnly: boolean },
): Config & { logger: AuthLogger } {
  const mode: AuthLogMode = modes.loginOnly ? "login-only" : modes.betaAuth ? "beta" : "full";
  return { ...config, logger: valueFreeAuthLogger(mode) };
}
