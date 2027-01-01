import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { getVercelOidcToken } from "@vercel/oidc";
import { z } from "zod";
import { deliveryEnabled } from "../marketing/delivery-request";
import { mapInOrder } from "../subscriptions/grants/in-order";
import { reportAddress, reportId, reportsEnabled, type Report } from "../marketing/report";
import { marketingEnabled, maySendMarketing, type MarketingPerson } from "../marketing/opt-out";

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

function relayUrl(path: RelayCall["path"]) {
  const address = process.env["EGGHEAD_CUSTOMER_IO_RELAY_URL"] ?? "";
  if (!URL.canParse(address)) return null;
  const { origin, protocol } = new URL(address);
  return protocol === "https:" && address === origin ? origin + path : null;
}

type RelayCall =
  | { path: "/find"; body: { email: string } }
  | { path: "/person"; body: { id: string; by: "contact" | "cio" } }
  | { path: "/stop"; body: { cio: string } };

/** Ask Customer.io through the relay, which holds the key. Only an answer that
 * the relay marks came from Customer.io. Without the mark even a 404 is a
 * failure: read as "nobody has this profile", it would lose an unsubscribe. */
async function askRelay({ path, body }: RelayCall) {
  const url = relayUrl(path);
  if (!url) throw new Error("Relay unavailable");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + (await getVercelOidcToken()),
    },
    body: JSON.stringify(body),
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (response.headers.has("x-customer-io-relay")) return response;
  if (response.status === 429 && (await response.text()) === '{"error":"day"}')
    console.error("marketing_relay count=1 alert=marketing-relay-day-limit");
  throw new Error("Relay unavailable");
}

type ReadCall = Exclude<RelayCall, { path: "/stop" }>;

async function readAnswer(call: ReadCall): Promise<unknown> {
  const response = await askRelay(call);
  // Nobody has this number. A search answers with an empty list instead, so its
  // callers take this null for a failure.
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error("Profile read unavailable");
  return response.json();
}

async function readCustomer(call: ReadCall, forStop = false) {
  if (!(forStop ? deliveryEnabled() : reportsEnabled())) throw new Error("Reader unavailable");
  return readAnswer(call);
}

/** Whether a profile we know is found by its address and by both its numbers.
 * Reads only, and needs neither switch. */
export async function checkProfile(known: { email: string; contact: string; cio: string }) {
  const hits = results.parse(
    await readAnswer({ path: "/find", body: { email: known.email } }),
  ).results;
  if (!hits.some((hit) => hit.cio_id === known.cio)) return "not-found-by-address";
  const isKnown = async (body: { id: string; by: "contact" | "cio" }) => {
    const answer = await readAnswer({ path: "/person", body });
    if (answer === null) return false;
    const found = z.object({ customer }).parse(answer).customer;
    return (
      reportId(found.identifiers?.cio_id, found.attributes.cio_id, found.cio_id) === known.cio &&
      reportId(found.identifiers?.id, found.id) === known.contact
    );
  };
  if (!(await isKnown({ id: known.contact, by: "contact" }))) return "not-found-by-contact";
  if (!(await isKnown({ id: known.cio, by: "cio" }))) return "not-found-by-number";
  return "works";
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

function choice(found: z.infer<typeof customer>) {
  if (
    [found.unsubscribed, found.attributes.unsubscribed].some(
      (value) => value === true || value === "true",
    )
  )
    return "off";
  const raw = found.attributes.cio_subscription_preferences;
  if (raw == null || raw === "") return "unchanged";
  const { channels, topics } = preferences.parse(typeof raw === "string" ? JSON.parse(raw) : raw);
  if (channels?.email === false || channels?.email === "false") return "off";
  const count = [topics?.topic_5, topics?.topic_6].filter(
    (value) => value === false || value === "false",
  ).length;
  const otherTopicOn = [topics?.topic_7, topics?.topic_8, topics?.topic_9].some(
    (value) => value === true || value === "true",
  );
  if (count === 2 && !otherTopicOn) return "off";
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
const stored = z.object({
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
  const response = await readCustomer({ path: "/person", body: { id, by } }, true);
  if (response === null) return null;
  const found = z.object({ customer }).parse(response).customer;
  const { identifiers, attributes } = found;
  const cioId = profileNumber.parse(
    oneValue([identifiers?.cio_id, attributes.cio_id, found.cio_id]),
  );
  const contact = oneValue([identifiers?.id, found.id]);
  const email = reportAddress(oneValue([identifiers?.email, attributes.email, found.email]));
  if (!email || (by === "cio" ? cioId : contact) !== id || (contact && !reportId(contact)))
    throw new Error("Unverified profile");
  const raw = attributes.cio_subscription_preferences;
  const settings = stored.parse(!raw ? {} : typeof raw === "string" ? JSON.parse(raw) : raw);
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
export async function markStopped(person: DeliveryProfile) {
  if (!deliveryEnabled() || person.marked) throw new Error("Update unavailable");
  const cio = profileNumber.parse(person.cioId);
  const response = await askRelay({ path: "/stop", body: { cio } });
  if (response.status !== 200) throw new Error("Update unavailable");
}
