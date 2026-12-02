import { describe, expect, it } from "vitest";
import { mysqlConnectionOptionsFromUrl } from "../../src/db/smoke-probe";

describe("builder smoke TLS policy", () => {
  it.each([
    "mysql://aws.connect.psdb.cloud/egghead",
    "mysql://aws.connect.psdb.cloud/egghead?sslaccept=accept_invalid_certs",
    "mysql://localhost/fixture?ssl=true",
    "mysql://localhost/fixture?sslaccept=strict",
  ])("verifies certificate chain, hostname and TLS minimum: %s", (url) => {
    expect(mysqlConnectionOptionsFromUrl(url).ssl).toEqual({
      rejectUnauthorized: true,
      verifyIdentity: true,
      minVersion: "TLSv1.2",
    });
  });
  it("keeps ordinary local Docker connections without TLS", () => {
    expect(mysqlConnectionOptionsFromUrl("mysql://127.0.0.1/fixture").ssl).toBeUndefined();
  });
});
