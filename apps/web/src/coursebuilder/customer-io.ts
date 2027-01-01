import { request } from "node:https";
import { setTimeout as pause } from "node:timers/promises";
import type { OneClick } from "../old-mail/forms";
import { expiresAt } from "../old-mail/identity";
import { deliveryId } from "../old-mail/links";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { getVercelOidcToken } from "@vercel/oidc";
import { z } from "zod";
import { deliveryEnabled } from "../marketing/delivery-request";
import { mapInOrder } from "../subscriptions/grants/in-order";
import { reportAddress, reportId, reportsEnabled, type Report } from "../marketing/report";
import { marketingEnabled, maySendMarketing, type MarketingPerson } from "../marketing/opt-out";
import { testProfile, type TestProfile } from "../marketing/relay-test-profile";

export const reportSources = {
  refusal: "customerio-webhook",
  conflict: "customerio-conflict",
  link: "customerio-link",
} as const;

/** Source names used in exports and on saved refusals. */
export const customerIoSources = {
  export: ["customerio", "customerio-channel"],
  live: [reportSources.refusal, reportSources.conflict, "customerio-nightly"],
} as const;

/** Identify adapters must enter
 * here before emitting an event or creating/updating a marketing profile.
 * Account access, self-service sign-in and renewal notices grant no permission.
 */
export async function identifyCustomerIo<T>(
  input: MarketingPerson & { identify: () => Promise<T> },
) {
  if (!(await maySendMarketing(input)))
    return { status: marketingEnabled() ? "suppressed" : "erased" } as const;
  return { status: "identified", result: await input.identify() } as const;
}

const flag = z.union([z.boolean(), z.enum(["true", "false"])]);
const customer = z.object({
  unsubscribed: flag.nullish(),
  id: z.string().nullish(),
  cio_id: z.string().nullish(),
  email: z.string().nullish(),
  identifiers: z
    .object({
      id: z.string().nullish(),
      cio_id: z.string().nullish(),
      email: z.string().nullish(),
    })
    .optional(),
  attributes: z.object({
    cio_id: z.string().nullish(),
    unsubscribed: flag.nullish(),
    email: z.string().nullish(),
    cio_subscription_preferences: z.unknown().optional(),
  }),
});
const results = z.object({ results: z.array(z.object({ cio_id: z.string() })) });
const preferences = z.object({
  channels: z.object({ email: flag.optional() }).optional(),
  topics: z
    .object({
      topic_5: flag.optional(),
      topic_6: flag.optional(),
      topic_7: flag.optional(),
      topic_8: flag.optional(),
      topic_9: flag.optional(),
    })
    .optional(),
});

/** Our relay to Customer.io. Written down here so that no setting can send the
 * site's identity anywhere else. */
export const CUSTOMER_IO_RELAY = "https://egghead-cio-relay.joelhooks.workers.dev";

type RelayCall =
  | { path: "/find"; body: { email: string } }
  | { path: "/person"; body: { id: string; by: "contact" | "cio" } }
  | { path: "/stop"; body: { cio: string } };

/** Why there's no answer, in one fixed word. An error of the runtime or of a
 * parser can quote an address. */
class NoAnswer extends Error {
  constructor(readonly reason: string) {
    super("No answer: " + reason);
  }
}

function fail(reason: string): never {
  console.warn("marketing_relay failed=" + reason);
  throw new NoAnswer(reason);
}

/** Ask Customer.io through the relay, which holds the key. Only an answer that
 * the relay marks came from Customer.io. Without the mark every answer is a
 * failure, a 404 too. */
async function askRelay({ path, body }: RelayCall) {
  const token = await getVercelOidcToken().catch(() => fail("token"));
  const response = await fetch(CUSTOMER_IO_RELAY + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(body),
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  }).catch(() => fail("unreachable"));
  if (response.headers.has("x-customer-io-relay-day"))
    console.error("marketing_relay count=1 alert=marketing-relay-day-mostly-used");
  if (response.headers.has("x-customer-io-relay")) return response;
  if (response.status === 403) return fail("refused");
  if (response.status === 502) return fail("unavailable");
  if (response.status !== 429) return fail("unmarked");
  if ((await response.text().catch(() => "")) === '{"error":"day"}')
    console.error("marketing_relay count=1 alert=marketing-relay-day-limit");
  return fail("limit");
}

type ReadCall = Exclude<RelayCall, { path: "/stop" }>;

async function readAnswer(call: ReadCall): Promise<unknown> {
  const response = await askRelay(call);
  // Nobody has this number. A search answers with an empty list instead, so its
  // callers take this null for a failure.
  if (response.status === 404) return null;
  if (response.status !== 200) return fail("unexpected");
  return response.json().catch(() => fail("unreadable"));
}

async function readCustomer(call: ReadCall, forStop = false) {
  if (!(forStop ? deliveryEnabled() : reportsEnabled())) throw new Error("Reader unavailable");
  return readAnswer(call);
}

async function profile(id: string, providerId: boolean): Promise<z.infer<typeof customer> | null> {
  if (!id) return null;
  if (!reportId(id)) throw new Error("Invalid profile");
  const result = await readCustomer({
    path: "/person",
    body: { id, by: providerId ? "cio" : "contact" },
  });
  if (result === null) return null;
  const found = z.object({ customer }).parse(result).customer;
  return {
    ...found,
    id: reportId(found.identifiers?.id, found.id, providerId ? "" : id),
    cio_id: reportId(
      found.identifiers?.cio_id,
      found.attributes.cio_id,
      found.cio_id,
      providerId ? id : "",
    ),
  };
}

async function byEmail([email, ...others]: string[]): Promise<z.infer<typeof customer> | null> {
  if (!email) return null;
  const result = await readCustomer({ path: "/find", body: { email } });
  const list = results.parse(result).results;
  if (list.length > 1) throw new Error("Ambiguous address");
  const match = list[0];
  return match ? profile(match.cio_id, true) : byEmail(others);
}

/** Choices can come as text. A parser's error would quote them. */
function readChoices(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Unreadable choices");
  }
}

function choice(found: z.infer<typeof customer>) {
  const flags = [found.unsubscribed, found.attributes.unsubscribed];
  if (flags.some((value) => value === true || value === "true")) return "off";
  // Without a flag only a clear "off" counts. Nothing else shows they want mail.
  const unflagged = flags.every((value) => value == null);
  const raw = found.attributes.cio_subscription_preferences;
  if (raw == null || raw === "") return unflagged ? "unclear" : "unchanged";
  const { channels, topics } = preferences.parse(readChoices(raw));
  if (channels?.email === false || channels?.email === "false") return "off";
  const count = [topics?.topic_5, topics?.topic_6].filter(
    (value) => value === false || value === "false",
  ).length;
  const otherTopicOn = [topics?.topic_7, topics?.topic_8, topics?.topic_9].some(
    (value) => value === true || value === "true",
  );
  if (count === 2 && !otherTopicOn) return "off";
  if (unflagged) return "unclear";
  return count ? "partial" : "unchanged";
}

function profileChoice(found: z.infer<typeof customer>) {
  return {
    contact: reportId(found.id),
    profile: reportId(found.cio_id),
    addresses: [
      ...new Set(
        [found.identifiers?.email, found.attributes.email, found.email]
          .map(reportAddress)
          .filter(Boolean),
      ),
    ],
    choice: choice(found),
  };
}
export type ProfileChoice = ReturnType<typeof profileChoice>;

/** Read the named profile too if the contact lookup doesn't confirm it. */
export async function readPreference(report: Report) {
  const contactMatch = await profile(report.contact, false);
  const profileMatch =
    report.profile && contactMatch?.cio_id !== report.profile
      ? await profile(report.profile, true)
      : null;
  const matches = [contactMatch, profileMatch].filter((found) => found !== null);
  if (!matches.length) {
    const fallback = await byEmail([
      ...new Set(report.addresses.flatMap((value) => [value, normalizeSuppressionEmail(value)])),
    ]);
    if (!fallback) return { status: "missing" } as const;
    matches.push(fallback);
  }
  const checks = matches.map(profileChoice);
  const contacts = [
    ...new Set([report.contact, ...checks.map((check) => check.contact)].filter(Boolean)),
  ];
  const profiles = [
    ...new Set([report.profile, ...checks.map((check) => check.profile)].filter(Boolean)),
  ];
  const addresses = [
    ...new Set([...report.addresses, ...checks.flatMap((check) => check.addresses)]),
  ];
  const conflict =
    contacts.length > 1 ||
    profiles.length > 1 ||
    new Set(addresses.map(normalizeSuppressionEmail)).size > 1;
  const partial = checks.some((check) => check.choice === "partial");
  if (!checks.some((check) => check.choice === "off")) {
    if (checks.some((check) => check.choice === "unclear"))
      throw new Error("Missing unsubscribe flag");
    return { status: "unchanged", conflict, partial } as const;
  }
  return {
    status: "refused",
    partial,
    report: {
      ...report,
      kind: "preferences",
      checks,
      contacts,
      profiles,
      addresses,
      contact: contacts[0] ?? "",
      profile: profiles[0] ?? "",
    },
  } as const;
}

// Keep explicit choices, including string flags, without other profile fields.
export const storedPreferences = z.object({
  channels: z
    .object({
      email: flag.optional(),
      sms: flag.optional(),
      push: flag.optional(),
      in_app: flag.optional(),
    })
    .optional(),
  topics: z.record(z.string().regex(/^topic_[0-9]+$/), flag).optional(),
});
const profileNumber = z.string().regex(/^[a-zA-Z0-9_-]{1,255}$/);

function oneValue(values: (string | null | undefined)[]) {
  const present = new Set(values.filter((value): value is string => !!value));
  if (present.size > 1) throw new Error("Inconsistent identity");
  return [...present][0] ?? "";
}

export async function deliveryProfile(id: string, by: "contact" | "cio") {
  if (!reportId(id)) throw new Error("Missing identifier");
  const answer = await readCustomer({ path: "/person", body: { id, by } }, true);
  return answer === null ? null : verifiedProfile(answer, id, by);
}

function verifiedProfile(answer: unknown, id: string, by: "contact" | "cio") {
  const found = z.object({ customer }).parse(answer).customer;
  const { identifiers, attributes } = found;
  const cioId = profileNumber.parse(
    oneValue([identifiers?.cio_id, attributes.cio_id, found.cio_id]),
  );
  const contact = oneValue([identifiers?.id, found.id]);
  const email = reportAddress(oneValue([identifiers?.email, attributes.email, found.email]));
  if (!email || (by === "cio" ? cioId : contact) !== id || (contact && !reportId(contact)))
    throw new Error("Unverified profile");
  const raw = attributes.cio_subscription_preferences;
  const settings = storedPreferences.parse(raw ? readChoices(raw) : {});
  const choices =
    Object.keys(settings.channels ?? {}).length || Object.keys(settings.topics ?? {}).length
      ? settings
      : null;
  const global = found.unsubscribed ?? attributes.unsubscribed;
  if (global == null) throw new Error("Missing unsubscribe flag");
  if (attributes.unsubscribed != null && String(global) !== String(attributes.unsubscribed))
    throw new Error("Inconsistent unsubscribe flag");
  return {
    cioId,
    contact,
    email,
    choices,
    readAt: new Date(),
    stopped: choice(found) === "off",
    marked: global === true || global === "true",
  };
}
export type DeliveryProfile = NonNullable<Awaited<ReturnType<typeof deliveryProfile>>>;

export async function deliveryProfilesByEmail(email: string) {
  const spellings = [...new Set([email, normalizeSuppressionEmail(email)])];
  const groups = await mapInOrder(spellings, async (spelling) => {
    const result = await readCustomer({ path: "/find", body: { email: spelling } }, true);
    return results.parse(result).results.map((row) => profileNumber.parse(row.cio_id));
  });
  return [...new Set(groups.flat())];
}

// Only the provider number goes to the relay. It fixes the rest of the update,
// so a stop can neither create nor change a profile in any other way.
const askStop = (id: string) => askRelay({ path: "/stop", body: { cio: profileNumber.parse(id) } });

/** One part of the morning check. Its error names the part and a fixed reason. */
async function part<T>(name: string, work: () => Promise<T>) {
  return work().catch((error: unknown) => {
    const reason = error instanceof NoAnswer ? error.reason : "unclear";
    throw new Error(`Relay check failed: at=${name} reason=${reason}`);
  });
}

async function readOwn(own: TestProfile, by: "contact" | "cio") {
  const id = by === "cio" ? own.cio : own.contact;
  const answer = await readAnswer({ path: "/person", body: { id, by } });
  const found = answer === null ? null : verifiedProfile(answer, id, by);
  if (
    found?.cioId !== own.cio ||
    found.contact !== own.contact ||
    normalizeSuppressionEmail(found.email) !== normalizeSuppressionEmail(own.email)
  )
    throw new NoAnswer("not-found");
  return found;
}

async function isFound(own: TestProfile) {
  const answer = await readAnswer({ path: "/find", body: { email: own.email } });
  const hits = results.parse(answer).results;
  return hits.length === 1 && hits[0]?.cio_id === own.cio;
}

/** Whether an empty search means that nobody has the address. It does only if a
 * search still finds our test profile. */
export async function searchFinds() {
  const own = testProfile();
  return own !== null && deliveryEnabled() && (await isFound(own));
}

/** Is the test profile found by its address and both numbers, and nobody by a
 * made-up one? Needs neither switch and changes nothing. */
export async function findTestProfile(own: TestProfile) {
  await part("address", async () => {
    if (!(await isFound(own))) throw new NoAnswer("not-found");
  });
  await part("contact", () => readOwn(own, "contact"));
  await part("number", () => readOwn(own, "cio"));
  await part("nobody", async () => {
    const body = { id: "marketing-relay-check-nobody", by: "contact" } as const;
    if ((await readAnswer({ path: "/person", body })) !== null) throw new NoAnswer("found");
  });
}

/** Stop the test profile and read it back. It's read again right before, on every
 * try: unless all three of its identities still agree, nobody is stopped. Only if
 * that read still found it subscribed has this stop been seen to work. */
export async function stopTestProfile(own: TestProfile) {
  const before = await part("number", () => readOwn(own, "cio"));
  await part("stop", async () => {
    const response = await askStop(before.cioId);
    if (response.status !== 200) throw new NoAnswer("unexpected");
  });
  // Customer.io may accept an update before its readers see it.
  await pause(5_000);
  await part("readback", async () => {
    if (!(await readOwn(own, "cio")).marked) throw new NoAnswer("not-stopped");
  });
  if (before.marked) return "stop=accepted";
  const topics = Object.values(before.choices?.topics ?? {});
  const seen = topics.some((value) => value === false || value === "false");
  return "stop=seen topics=" + (seen ? "seen" : "none");
}

export async function markStopped(person: DeliveryProfile) {
  if (!deliveryEnabled() || person.marked) throw new Error("Update unavailable");
  const response = await askStop(person.cioId);
  if (response.status !== 200) throw new Error("Update unavailable");
}

// Some requests rely on the provider's report to record the stop here.
export function canForwardStop(segment: string) {
  return (
    process.env["EGGHEAD_OLD_MAIL_FORWARD"] === "true" &&
    reportsEnabled() &&
    Date.now() < expiresAt &&
    deliveryId(segment) !== null
  );
}

// Do not forward viewer headers or follow redirects.
export function forwardStop(segment: string, input: OneClick) {
  if (!canForwardStop(segment)) throw new Error("Forwarding unavailable");
  return new Promise<boolean>((resolve) => {
    const req = request(
      {
        hostname: "track.customer.io",
        path: "/unsubscribe/" + segment,
        method: "POST",
        signal: AbortSignal.timeout(3000),
        headers: { "content-type": input.type, "content-length": input.body.byteLength },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        response.on("error", () => resolve(false));
        response.on("end", () => resolve(response.complete && status >= 200 && status < 300));
        response.resume();
      },
    );
    req.on("error", () => resolve(false));
    req.end(input.body);
  });
}
