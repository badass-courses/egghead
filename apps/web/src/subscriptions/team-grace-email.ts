import type { SubscriptionState } from "./lifecycle";
import { finalReminderOpening, formatGraceDeadline } from "./team-grace";

export function teamGraceEmail(
  state: Pick<SubscriptionState, "assignments" | "seats">,
  deadline: number,
  teamUrl: URL,
  ownerName?: string | null,
  day: 0 | 3 | 6 = 0,
  now = Date.now(),
) {
  const firstName = ownerName?.trim().split(/\s+/, 1)[0];
  const greeting = `hey ${firstName || "there"},`;
  const deadlineText = formatGraceDeadline(deadline);
  const opening =
    day === 6
      ? `${finalReminderOpening(deadline, now)} The deadline is ${deadlineText}.`
      : `Choose who keeps access by ${deadlineText}.`;
  const paragraphs = [
    `${opening} Your team has ${state.assignments.length} members and ${state.seats} paid ${state.seats === 1 ? "seat" : "seats"}.`,
    "Otherwise, members with no completed lessons since joining lose access first, followed by those whose last completion was longest ago.",
    "A seated owner keeps access. You can also add seats.",
  ];
  const link = "Manage team seats";
  const signature = "- egghead";
  return {
    subject:
      day === 6
        ? "Final reminder: Choose who keeps team access to egghead"
        : "Choose who keeps team access to egghead",
    text: [greeting, ...paragraphs, `${link}: ${teamUrl.href}`, signature].join("\n\n"),
    html: [
      greeting.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
      ...paragraphs,
      `<a href="${teamUrl.href}">${link}</a>`,
      signature,
    ]
      .map((line) => `<p>${line}</p>`)
      .join("\n"),
  };
}
