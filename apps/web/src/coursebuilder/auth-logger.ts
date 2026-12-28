import type { NextAuthConfig } from "next-auth";
import { noteSessionReadFailed } from "./session-read";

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
 * Every `AuthError.type` in the installed @auth/core (0.41.3, `errors.js`). A
 * fixed list, never a pattern: a type that isn't here prints `unknown`, so an
 * upgrade's new type can't carry a value into a log line (r1 Sol B1). A test
 * pins this list to the installed package's exported classes.
 */
export const AUTH_ERROR_TYPES: ReadonlySet<string> = new Set([
  "AccessDenied",
  "AccountNotLinked",
  "AdapterError",
  "CallbackRouteError",
  "CredentialsSignin",
  "DuplicateConditionalUI",
  "EmailSignInError",
  "ErrorPageLoop",
  "EventError",
  "ExperimentalFeatureNotEnabled",
  "InvalidCallbackUrl",
  "InvalidCheck",
  "InvalidEndpoints",
  "InvalidProvider",
  "JWTSessionError",
  "MissingAdapter",
  "MissingAdapterMethods",
  "MissingAuthorize",
  "MissingCSRF",
  "MissingSecret",
  "MissingWebAuthnAutocomplete",
  "OAuthAccountNotLinked",
  "OAuthCallbackError",
  "OAuthProfileParseError",
  "OAuthSignInError",
  "SessionTokenError",
  "SignOutError",
  "UnknownAction",
  "UnsupportedStrategy",
  "UntrustedHost",
  "Verification",
  "WebAuthnVerificationError",
]);

type WarningCode = Parameters<AuthLogger["warn"]>[0];
/** Auth.js's fixed warning codes, every one: the check below fails to compile if a new one appears. */
const WARNING_CODES = [
  "debug-enabled",
  "csrf-disabled",
  "experimental-webauthn",
  "env-url-basepath-redundant",
  "env-url-basepath-mismatch",
] as const satisfies readonly WarningCode[];
type UnlistedWarningCode = Exclude<WarningCode, (typeof WARNING_CODES)[number]>;
const everyWarningCodeListed: [UnlistedWarningCode] extends [never] ? true : never = true;
export const AUTH_WARNING_CODES: ReadonlySet<string> = new Set(
  everyWarningCodeListed ? WARNING_CODES : [],
);

/**
 * Auth.js's error type, only when it's on the list, else `unknown`. Only the
 * type is read, never the message, cause or stack: those carry emails, tokens
 * and callback URLs.
 */
function errorType(error: unknown): string {
  let type: unknown;
  try {
    type = typeof error === "object" && error !== null ? Reflect.get(error, "type") : undefined;
  } catch {
    // A getter that throws must not break Auth.js's error path, only lose the type.
    return "unknown";
  }
  return typeof type === "string" && AUTH_ERROR_TYPES.has(type) ? type : "unknown";
}

/** A warning code only when it's one of Auth.js's own, else `unknown`. */
function warningCode(code: unknown): string {
  return typeof code === "string" && AUTH_WARNING_CODES.has(code) ? code : "unknown";
}

/** Run one console write; a console that throws must never throw into Auth.js (r1 Sol B2). */
function quietly(write: () => void) {
  try {
    write();
  } catch {
    // Nothing to log to: the line is dropped.
  }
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
    error: (error) => {
      // Auth.js reports a session it couldn't extend or end here, and then says "no session".
      noteSessionReadFailed();
      quietly(() => console.error(`${ERROR_LINE[mode]} type=${errorType(error)}`));
    },
    warn: (code) => quietly(() => console.warn(`${WARN_LINE[mode]} code=${warningCode(code)}`)),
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
