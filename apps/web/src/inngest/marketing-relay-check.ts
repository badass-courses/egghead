import { z } from "zod";
import { findTestProfile, stopTestProfile } from "../coursebuilder/customer-io";
import { inngest } from "./client";

/** A test profile of ours: its address, its contact and its profile number, with
 * commas between them. */
const SETTING = "EGGHEAD_MARKETING_RELAY_CHECK";
export const relayCheckEnabled = () => !!process.env[SETTING];

const settingSchema = z.tuple([z.email(), z.string().min(1), z.string().min(1)]);

function testProfile() {
  const values = (process.env[SETTING] ?? "").split(",").map((value) => value.trim());
  const setting = settingSchema.safeParse(values);
  if (!setting.success) throw new Error("Relay check failed: at=setting reason=malformed");
  const [email, contact, cio] = setting.data;
  return { email, contact, cio };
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
    const before = await step.run("Find the test profile", () => findTestProfile(testProfile()));
    await step.run("Stop it", () => stopTestProfile(testProfile()));
    const stop = before === "subscribed" ? "seen" : "accepted";
    console.info("marketing_relay reads=works stop=" + stop);
    return stop;
  },
);
