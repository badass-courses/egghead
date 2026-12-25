// Test-only process preload. No socket, token or real source is used.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const rows = JSON.parse(readFileSync(process.env.ERASURE_AUTHORITY_FIXTURE, "utf8"));
globalThis.fetch = async (url, options) => {
  assert.equal(typeof url, "string");
  assert.equal(
    url,
    "https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=tabular&nocache=true",
  );
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  const { apl } = JSON.parse(options.body);
  const counted = apl.includes("summarize row_count");
  const fields = counted ? ["row_count"] : ["_time", "event_time", "email", "event", "user_id"];
  const data = counted ? [{ row_count: rows.length }] : rows;
  return Response.json({
    format: "tabular",
    status: { isPartial: false, isEstimate: false },
    tables: [
      {
        fields: fields.map((name) => ({ name })),
        columns: fields.map((name) => data.map((row) => row[name])),
      },
    ],
  });
};
