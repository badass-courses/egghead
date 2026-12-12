import config from "../drizzle.config";

// Keep the existing manual suppression fixture out of Drizzle's removal plan
// on repeat runs. The parent config still enforces local-only schema tools.
export default { ...config, tablesFilter: ["egghead_!(ErasureSuppression)"] };
