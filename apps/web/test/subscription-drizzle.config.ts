import config from "../drizzle.config";

// Keep the manual suppression and team history fixtures out of Drizzle's removal plan
// on repeat runs. The parent config still enforces local-only schema tools.
export default { ...config, tablesFilter: ["egghead_!(ErasureSuppression|TeamSeatHistory)"] };
