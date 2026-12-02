// Test-only transport. Production code never reads the fixture socket environment.
import mysql from "mysql2/promise";
import { connect as productionConnect } from "../../erasure-cb-store";
export const fixtureConnect: typeof productionConnect = (raw, mode) => {
  if (!["localhost", "127.0.0.1"].includes(new URL(raw).hostname))
    throw new Error("local fixture required");
  return productionConnect(raw, mode, (options) =>
    mysql.createConnection({
      ...options,
      ...(process.env["ERASURE_MYSQL_FIXTURE_SOCKET"]
        ? { socketPath: process.env["ERASURE_MYSQL_FIXTURE_SOCKET"] }
        : {}),
    }),
  );
};
