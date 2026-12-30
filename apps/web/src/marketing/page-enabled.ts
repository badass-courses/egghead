import { isReadOnlyBeta } from "../runtime";

export const mailPagesEnabled = () =>
  process.env["EGGHEAD_MARKETING_PAGES"] === "true" && !isReadOnlyBeta();
