import { AdapterError, Verification } from "@auth/core/errors";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTH_ERROR_TYPES,
  valueFreeAuthLogger,
  withValueFreeAuthLogger,
  type AuthLogMode,
} from "../../src/coursebuilder/auth-logger";

// Synthetic values; none is a real person or a live link.
const EMAIL = "someone.private@example.test";
const TOKEN = "a1b2c3d4e5f6synthetictoken0987";
const CALLBACK = `https://egghead.example.test/api/auth/callback/postmark?token=${TOKEN}&email=${encodeURIComponent(EMAIL)}`;

/** Every console line a call printed, arguments joined. */
function captured(run: () => void): string[] {
  const lines: string[] = [];
  const keep = (...args: unknown[]) => {
    lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  };
  const spies = [
    vi.spyOn(console, "error").mockImplementation(keep),
    vi.spyOn(console, "warn").mockImplementation(keep),
    vi.spyOn(console, "log").mockImplementation(keep),
    vi.spyOn(console, "info").mockImplementation(keep),
    vi.spyOn(console, "debug").mockImplementation(keep),
  ];
  try {
    run();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines;
}

/** What Auth.js hands its logger when the adapter's useVerificationToken throws. */
function adapterError() {
  const failure = new Error(`Lookup failed for ${EMAIL} with ${TOKEN}`);
  // Auth.js passes the cause and details this way, but marks that signature internal.
  const error: unknown = Reflect.construct(AdapterError, [
    failure,
    { identifier: EMAIL, token: TOKEN, url: CALLBACK },
  ]);
  if (!(error instanceof AdapterError)) throw new Error("Not an AdapterError");
  return error;
}

const MODES = {
  full: { betaAuth: false, loginOnly: false },
  beta: { betaAuth: true, loginOnly: false },
  "login-only": { betaAuth: false, loginOnly: true },
} satisfies Record<AuthLogMode, { betaAuth: boolean; loginOnly: boolean }>;

afterEach(() => vi.restoreAllMocks());

describe("the Auth.js logger is value-free in every mode (auth-logger-redact)", () => {
  for (const [mode, modes] of Object.entries(MODES)) {
    it(`${mode}: the config always carries every level, so Auth.js never falls back to its default`, () => {
      const config = withValueFreeAuthLogger({ providers: [] }, modes);
      expect(typeof config.logger.error).toBe("function");
      expect(typeof config.logger.warn).toBe("function");
      expect(typeof config.logger.debug).toBe("function");
    });

    it(`${mode}: an AdapterError holding an email and token logs its type only`, () => {
      const { logger } = withValueFreeAuthLogger({ providers: [] }, modes);
      const error = adapterError();
      // The leak the default logger had: the message, and the cause data as JSON.
      expect(JSON.stringify(Reflect.get(error, "cause"))).toContain(TOKEN);
      const lines = captured(() => logger.error(error));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^\[auth\] .+ type=AdapterError$/);
      for (const line of lines) {
        expect(line).not.toContain(EMAIL);
        expect(line).not.toContain(TOKEN);
        expect(line).not.toContain("http");
      }
    });

    it(`${mode}: an error whose message holds a callback URL logs no URL, token or address`, () => {
      const { logger } = withValueFreeAuthLogger({ providers: [] }, modes);
      const lines = captured(() => {
        logger.error(new Verification(`Bad link ${CALLBACK}`));
        logger.error(new Error(`fetch ${CALLBACK} failed`));
        logger.debug(`request ${CALLBACK}`, { identifier: EMAIL, token: TOKEN });
        logger.warn("debug-enabled");
      });
      expect(lines).toEqual([
        expect.stringMatching(/ type=Verification$/),
        expect.stringMatching(/ type=unknown$/),
        expect.stringMatching(/ code=debug-enabled$/),
      ]);
      for (const line of lines) {
        expect(line).not.toContain(EMAIL);
        expect(line).not.toContain(encodeURIComponent(EMAIL));
        expect(line).not.toContain(TOKEN);
        expect(line).not.toContain("token=");
      }
    });
  }

  it("keeps each mode's wording, and never reads a type that isn't a plain word", () => {
    const line = (mode: AuthLogMode, error: Error) =>
      captured(() => valueFreeAuthLogger(mode).error(error))[0];
    expect(line("full", new Verification())).toBe("[auth] Authentication failed type=Verification");
    expect(line("beta", new Verification())).toBe(
      "[auth] Beta authentication failed type=Verification",
    );
    expect(line("login-only", new Verification())).toBe("[auth] Sign-in failed type=Verification");
    const forged = Object.assign(new Error("x"), { type: EMAIL });
    expect(line("full", forged)).toBe("[auth] Authentication failed type=unknown");
    // A hostile getter can't break Auth.js's error path: the line still prints.
    const hostile = new Error("x");
    Object.defineProperty(hostile, "type", {
      get() {
        throw new Error(`getter for ${EMAIL}`);
      },
    });
    expect(line("login-only", hostile)).toBe("[auth] Sign-in failed type=unknown");
    // Alphabetic but not one of Auth.js's: unknown, never echoed (r1 Sol B1).
    const named = Object.assign(new Error("x"), { type: "Jane" });
    expect(line("full", named)).toBe("[auth] Authentication failed type=unknown");
    const lines = captured(() => {
      // Auth.js's type admits only its codes; at runtime anything can arrive.
      Reflect.apply(valueFreeAuthLogger("full").warn, undefined, ["janedoe"]);
      valueFreeAuthLogger("full").warn("debug-enabled");
    });
    expect(lines).toEqual([
      "[auth] Authentication warning code=unknown",
      "[auth] Authentication warning code=debug-enabled",
    ]);
  });
});

it("the error-type list is exactly the installed @auth/core's, so an upgrade fails here first (r1 Sol B1)", async () => {
  const errors: Record<string, unknown> = await import("@auth/core/errors");
  const installed = new Set(
    Object.values(errors).flatMap((value) => {
      const type: unknown = typeof value === "function" ? Reflect.get(value, "type") : undefined;
      return typeof type === "string" ? [type] : [];
    }),
  );
  expect([...AUTH_ERROR_TYPES].toSorted()).toEqual([...installed].toSorted());
});

it("a console that throws never throws into Auth.js (r1 Sol B2)", () => {
  const logger = valueFreeAuthLogger("full");
  for (const level of ["error", "warn"] as const)
    vi.spyOn(console, level).mockImplementation(() => {
      throw new Error("console broken");
    });
  expect(() => logger.error(new Verification())).not.toThrow();
  expect(() => logger.warn("debug-enabled")).not.toThrow();
});
