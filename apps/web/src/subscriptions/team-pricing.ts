import type { ProInterval } from "./public-offer";

export const TEAM_PRICING = "/pricing?checkout=team";
export const TEAM_INQUIRY = "mailto:support@egghead.io?subject=Team%20invoice%20inquiry";

export type TeamSelection = { interval: ProInterval; quantity: number };
export type TeamReview = TeamSelection & {
  unitCents: number;
  totalCents: number;
  orderKey: string;
};

export function teamPricing({ interval, quantity }: TeamSelection) {
  return `${TEAM_PRICING}&plan=${interval}&quantity=${quantity}`;
}

export function teamSignIn(choice: TeamSelection) {
  return "/login?callbackUrl=" + encodeURIComponent(teamPricing(choice) + "&resume=1");
}
