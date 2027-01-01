import { findTestProfile, stopTestProfile } from "../coursebuilder/customer-io";
import { testProfile } from "../marketing/relay-test-profile";
import { inngest } from "./client";

function named() {
  const own = testProfile();
  if (!own) throw new Error("Relay check failed: at=setting reason=malformed");
  return own;
}

/** Inngest hands a failed step's error on as plain data, so only its message is left. */
function reasonOf(error: unknown) {
  const message: unknown =
    typeof error === "object" && error !== null ? Reflect.get(error, "message") : null;
  return /^Relay check failed: (at=[a-z]+ reason=[a-z-]+)$/.exec(String(message))?.[1];
}

/**
 * Every morning: does the relay still find a profile that we know is there, and is a
 * stop still accepted? The profile is a test profile of ours and stays unsubscribed,
 * so only somebody who switches it on first sees a stop work: then the line says so.
 */
export const marketingRelayCheck = inngest.createFunction(
  {
    id: "marketing-relay-check",
    retries: 3,
    concurrency: { limit: 1 },
    onFailure: ({ error }) =>
      console.error(
        "marketing_relay count=1 alert=marketing-relay-check " +
          (reasonOf(error) ?? "at=unknown reason=unknown"),
      ),
  },
  { cron: "TZ=America/Los_Angeles 20 8 * * *" },
  async ({ step }) => {
    await step.run("Find the test profile", () => findTestProfile(named()));
    const result = await step.run("Stop it", () => stopTestProfile(named()));
    console.info("marketing_relay reads=works " + result);
    return result;
  },
);
