import {
  parseTeamSelection,
  quoteTeam,
  teamOrderKey,
  type TeamQuoteV1,
} from "@egghead/core/team-offer";
import { teamCheckoutEnabled } from "./builder-payments";
import { teamWritesAllowed } from "./write-policy";
import { MAX_TEAM_SEATS, MIN_TEAM_SEATS } from "./team-contracts";
import type { TeamReview, TeamSelection } from "./team-pricing";
import type { ProInterval } from "./public-offer";

// Do not solicit an email or offer payment before the roster writer can
// deliver the purchase. Builder separately checks its own sales switch.
export function teamEntryReady() {
  return teamCheckoutEnabled() && teamWritesAllowed();
}

export function teamCountry(headers: Pick<Headers, "get">) {
  return headers.get("x-vercel-ip-country") ?? headers.get("cf-ipcountry") ?? "US";
}

export function currentTeamQuote(choice: TeamSelection, country: string) {
  return quoteTeam(choice, {
    mode: "live",
    country,
    pinnedPrice: process.env["EGGHEAD_PRO_" + choice.interval.toUpperCase() + "_PRICE"],
  });
}

export function reviewTerms(quote: TeamQuoteV1): TeamReview {
  const { interval, quantity, unitCents, totalCents } = quote;
  return { interval, quantity, unitCents, totalCents, orderKey: teamOrderKey(quote) };
}

// team-offer uses node:crypto. Send only the display amounts and the comparison
// key for each allowed choice to the interactive picker, never the provider pin.
export function teamRates(interval: ProInterval, country: string) {
  const rates: Record<string, TeamReview> = {};
  for (let quantity = MIN_TEAM_SEATS; quantity <= MAX_TEAM_SEATS; quantity++) {
    const quote = currentTeamQuote({ interval, quantity }, country);
    if (!quote) return null;
    rates[String(quantity)] = reviewTerms(quote);
  }
  return { interval, rates };
}

export function submittedTeamReview(
  form: FormData,
  country: string,
  step: "signed" | "email" | "guest",
) {
  const allowed = new Set([
    "checkout",
    "plan",
    "quantity",
    "quotedCents",
    "orderKey",
    ...(step === "guest" ? ["t"] : step === "email" ? ["email", "confirmed", "press"] : []),
  ]);
  for (const name of form.keys()) {
    if (!name.startsWith("$ACTION_") && (!allowed.has(name) || form.getAll(name).length !== 1))
      return null;
  }
  if (form.get("checkout") !== "team") return null;
  const selection = parseTeamSelection({
    interval: form.get("plan"),
    quantity: form.get("quantity"),
  });
  if (!selection) return null;
  const quote = currentTeamQuote(selection, country);
  return {
    selection,
    quote:
      quote &&
      form.get("quotedCents") === String(quote.totalCents) &&
      form.get("orderKey") === teamOrderKey(quote)
        ? quote
        : null,
  };
}
