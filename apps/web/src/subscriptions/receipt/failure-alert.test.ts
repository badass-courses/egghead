import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { InngestTestEngine } from "@inngest/test";
import { NonRetriableError, serializeError, StepError } from "inngest";
import { errors as inngestErrors } from "inngest/internals";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inngest } from "../../inngest/client";
import { subscriptionPaymentReceipt } from "../../inngest/subscription-receipt";
import { FixedMessageError, KNOWN_FIXED_ERROR_MESSAGES, safeFixedErrorMessage } from "../alerts";
import { membershipTopic } from "../membership-events";
import { BILLING_SIGNAL_EVENT } from "../webhook-contract";

afterEach(() => {
  vi.restoreAllMocks();
});

const RECEIPT_EVENT = {
  name: membershipTopic(BILLING_SIGNAL_EVENT),
  data: {
    stripeEvent: { id: "evt_canary_receipt" },
    signal: { type: "invoice.payment_succeeded", objectId: "in_canary_receipt" },
  },
};

function simulateInngestStepFailure(thrown: Error) {
  // Mirrors Inngest v2 execution: step.run serializes the thrown error, final
  // replay re-throws StepError, function exit serializes StepError into
  // event.data.error, and onFailure calls Inngest's deserializeError(event.data.error).
  const stepSerialized = serializeError(thrown);
  const stepError = new StepError("prepare-receipt", stepSerialized);
  const eventError = serializeError(stepError);
  const deserialized = inngestErrors.deserializeError(eventError);
  return { eventError, deserialized };
}

describe("subscription payment receipt onFailure alert", () => {
  it("logs FixedMessageError message both directly and after Inngest step/onFailure serialization", async () => {
    const hook = subscriptionPaymentReceipt.opts.onFailure;
    if (!hook) throw new Error("Missing onFailure hook on subscriptionPaymentReceipt");

    const thrown = new FixedMessageError("Receipt suppression lookup unavailable");
    const { eventError, deserialized } = simulateInngestStepFailure(thrown);

    // Prove the real Inngest serialization hazard: StepError + deserializeError
    // loses both instanceof FixedMessageError and the custom error name.
    expect(eventError.name).toBe("Error");
    expect(deserialized instanceof FixedMessageError).toBe(false);
    expect(deserialized.name).toBe("Error");

    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1. Real serialized Inngest onFailure envelope
    const failureFunction = inngest.createFunction(
      { id: "synthetic-receipt-failure-test" },
      { event: "inngest/function.failed" },
      async (ctx) =>
        hook({
          ...ctx,
          error: deserialized,
          event: {
            name: "inngest/function.failed",
            data: {
              function_id: "egghead-subscription-payment-receipt",
              run_id: "synthetic_run",
              error: eventError,
              event: RECEIPT_EVENT,
            },
          },
        }),
    );
    const result = await new InngestTestEngine({ function: failureFunction }).execute();
    expect(result.error).toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      "[egghead-subscriptions] alert=retries-exhausted " +
        JSON.stringify({
          function: RECEIPT_EVENT.name,
          stripeEventId: "evt_canary_receipt",
          error: "Error",
          message: "Receipt suppression lookup unavailable",
        }),
    );

    // 2. Direct in-process instanceof FixedMessageError
    log.mockClear();
    const directFunction = inngest.createFunction(
      { id: "synthetic-receipt-direct-failure-test" },
      { event: "inngest/function.failed" },
      async (ctx) =>
        hook({
          ...ctx,
          error: thrown,
          event: {
            name: "inngest/function.failed",
            data: {
              function_id: "egghead-subscription-payment-receipt",
              run_id: "synthetic_run_direct",
              error: { name: "FixedMessageError", message: thrown.message },
              event: RECEIPT_EVENT,
            },
          },
        }),
    );
    const directResult = await new InngestTestEngine({ function: directFunction }).execute();
    expect(directResult.error).toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      "[egghead-subscriptions] alert=retries-exhausted " +
        JSON.stringify({
          function: RECEIPT_EVENT.name,
          stripeEventId: "evt_canary_receipt",
          error: "FixedMessageError",
          message: "Receipt suppression lookup unavailable",
        }),
    );

    // 3. Wrapped inside NonRetriableError cause
    log.mockClear();
    const wrapped = new NonRetriableError("step failed", { cause: thrown });
    const wrappedFunction = inngest.createFunction(
      { id: "synthetic-receipt-wrapped-failure-test" },
      { event: "inngest/function.failed" },
      async (ctx) =>
        hook({
          ...ctx,
          error: wrapped,
          event: {
            name: "inngest/function.failed",
            data: {
              function_id: "egghead-subscription-payment-receipt",
              run_id: "synthetic_run_wrapped",
              error: serializeError(wrapped),
              event: RECEIPT_EVENT,
            },
          },
        }),
    );
    const wrappedResult = await new InngestTestEngine({ function: wrappedFunction }).execute();
    expect(wrappedResult.error).toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      "[egghead-subscriptions] alert=retries-exhausted " +
        JSON.stringify({
          function: RECEIPT_EVENT.name,
          stripeEventId: "evt_canary_receipt",
          error: "NonRetriableError",
          message: "Receipt suppression lookup unavailable",
        }),
    );
  });

  it("strips plain Error and spoofed FixedMessageError messages to error.name only with zero leakage", async () => {
    const hook = subscriptionPaymentReceipt.opts.onFailure;
    if (!hook) throw new Error("Missing onFailure hook on subscriptionPaymentReceipt");

    const plain = new Error("private owner@example.invalid");
    const { eventError, deserialized } = simulateInngestStepFailure(plain);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const plainFunction = inngest.createFunction(
      { id: "synthetic-receipt-plain-failure-test" },
      { event: "inngest/function.failed" },
      async (ctx) =>
        hook({
          ...ctx,
          error: deserialized,
          event: {
            name: "inngest/function.failed",
            data: {
              function_id: "egghead-subscription-payment-receipt",
              run_id: "synthetic_run_plain",
              error: eventError,
              event: RECEIPT_EVENT,
            },
          },
        }),
    );
    await new InngestTestEngine({ function: plainFunction }).execute();
    expect(log).toHaveBeenCalledWith(
      "[egghead-subscriptions] alert=retries-exhausted " +
        JSON.stringify({
          function: RECEIPT_EVENT.name,
          stripeEventId: "evt_canary_receipt",
          error: "Error",
        }),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
    expect(JSON.stringify(log.mock.calls)).not.toContain("owner@example.invalid");

    // Spoofed name + private message or suffixed known message must NEVER log message
    log.mockClear();
    const spoofed = Object.assign(new Error("private owner@example.invalid"), {
      name: "FixedMessageError",
    });
    const suffixed = new Error("Receipt suppression lookup unavailable: owner@example.invalid");
    await Promise.all(
      [spoofed, suffixed].map((bad, index) => {
        const fn = inngest.createFunction(
          { id: `synthetic-receipt-spoof-failure-test-${index}` },
          { event: "inngest/function.failed" },
          async (ctx) =>
            hook({
              ...ctx,
              error: bad,
              event: {
                name: "inngest/function.failed",
                data: {
                  function_id: "egghead-subscription-payment-receipt",
                  run_id: `synthetic_run_spoof_${index}`,
                  error: { name: bad.name, message: bad.message },
                  event: RECEIPT_EVENT,
                },
              },
            }),
        );
        return new InngestTestEngine({ function: fn }).execute();
      }),
    );
    const output = JSON.stringify(log.mock.calls);
    expect(output).not.toContain("owner@example.invalid");
    expect(output).not.toContain("private");
    expect(output).not.toContain('"message"');
  });

  it("refuses unlisted dynamic FixedMessageError messages on every in-process and cause path", async () => {
    const unlisted = new FixedMessageError("unlisted dynamic owner@example.invalid");
    expect(safeFixedErrorMessage(unlisted)).toBeNull();
    expect(
      safeFixedErrorMessage(unlisted, {
        data: { error: { name: "FixedMessageError", message: unlisted.message } },
      }),
    ).toBeNull();

    class DynamicFixedSubclass extends FixedMessageError {
      constructor(detail: string) {
        super(`unlisted dynamic ${detail}`);
      }
    }
    expect(safeFixedErrorMessage(new DynamicFixedSubclass("owner@example.invalid"))).toBeNull();

    const wrappedUnlisted = new NonRetriableError("step failed", { cause: unlisted });
    expect(safeFixedErrorMessage(wrappedUnlisted)).toBeNull();
    expect(
      safeFixedErrorMessage(wrappedUnlisted, {
        data: { error: serializeError(wrappedUnlisted) },
      }),
    ).toBeNull();

    const hook = subscriptionPaymentReceipt.opts.onFailure;
    if (!hook) throw new Error("Missing onFailure hook on subscriptionPaymentReceipt");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fn = inngest.createFunction(
      { id: "synthetic-receipt-unlisted-fixed-failure-test" },
      { event: "inngest/function.failed" },
      async (ctx) =>
        hook({
          ...ctx,
          error: unlisted,
          event: {
            name: "inngest/function.failed",
            data: {
              function_id: "egghead-subscription-payment-receipt",
              run_id: "synthetic_run_unlisted_fixed",
              error: { name: "FixedMessageError", message: unlisted.message },
              event: RECEIPT_EVENT,
            },
          },
        }),
    );
    const result = await new InngestTestEngine({ function: fn }).execute();
    expect(result.error).toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      "[egghead-subscriptions] alert=retries-exhausted " +
        JSON.stringify({
          function: RECEIPT_EVENT.name,
          stripeEventId: "evt_canary_receipt",
          error: "FixedMessageError",
        }),
    );
    const output = JSON.stringify(log.mock.calls);
    expect(output).not.toContain("owner@example.invalid");
    expect(output).not.toContain("unlisted");
    expect(output).not.toContain('"message"');
  });

  it("keeps KNOWN_FIXED_ERROR_MESSAGES in sync with every FixedMessageError literal in apps/web/src", () => {
    const srcRoot = path.resolve(import.meta.dirname, "../..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (
          (full.endsWith(".ts") || full.endsWith(".tsx")) &&
          !full.endsWith(".test.ts") &&
          !full.endsWith(".test.tsx")
        ) {
          files.push(full);
        }
      }
    };
    walk(srcRoot);

    const literalCall = /new\s+FixedMessageError\s*\(\s*(?:"([^"]+)"|'([^']+)')\s*,?\s*\)/g;
    const anyCall = /new\s+FixedMessageError\s*\(/g;
    const missing: string[] = [];
    let totalCalls = 0;
    let matchedCalls = 0;

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      totalCalls += (source.match(anyCall) ?? []).length;
      for (const match of source.matchAll(literalCall)) {
        matchedCalls += 1;
        const message = match[1] ?? match[2];
        if (message && !KNOWN_FIXED_ERROR_MESSAGES.has(message)) {
          missing.push(`${path.relative(srcRoot, file)}: ${message}`);
        }
      }
    }

    expect(totalCalls).toBeGreaterThan(0);
    expect(matchedCalls).toBe(totalCalls);
    expect(missing).toEqual([]);
  });
});
