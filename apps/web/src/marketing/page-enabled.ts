import { isReadOnlyBeta } from "../runtime";

export const mailPagesEnabled = () =>
  process.env["EGGHEAD_MARKETING_PAGES"] === "true" && !isReadOnlyBeta();

/** The way back to our mail: undo, the offer on /confirmed and its POST. */
export const mailRestartEnabled = () =>
  mailPagesEnabled() && process.env["EGGHEAD_MARKETING_CONFIRM"] === "true";
