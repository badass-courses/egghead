import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { z } from "zod";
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

/** There is no Customer.io producer today. Future identify adapters must enter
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

async function readCustomer(path: string): Promise<unknown> {
  const key = process.env["CUSTOMERIO_APP_API_KEY"];
  if (!reportsEnabled() || !key?.trim()) throw new Error("Reader unavailable");
  const response = await fetch("https://api.customer.io/v1/customers" + path, {
    headers: { Authorization: "Bearer " + key },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error("Profile read unavailable");
  return response.json();
}

async function profile(id: string, providerId: boolean): Promise<z.infer<typeof customer> | null> {
  if (!id) return null;
  if (!reportId(id)) throw new Error("Invalid profile");
  const result = await readCustomer(
    "/" + encodeURIComponent(id) + "/attributes" + (providerId ? "?id_type=cio_id" : ""),
  );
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
  const result = await readCustomer("?email=" + encodeURIComponent(email));
  if (result === null) return byEmail(others);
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
  if (checks.some((check) => check.choice === "partial"))
    console.info("marketing_report count=1 partial_topics");
  if (!checks.some((check) => check.choice === "off")) {
    return { status: "unchanged", conflict } as const;
  }
  return {
    status: "refused",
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
