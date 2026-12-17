// The S5 runner's value-free rule (s5-runner-scoping.svx §4): receipts, desk
// cases, alerts and printed lines carry ids, codes, counts and times only.
// Tests run every emitted line and file through this, against fixtures seeded
// with recognizable fake values.

const SHAPES = [
  ["email", /[^\s"@]+@[^\s"@]+\.[a-z]{2,}/i],
  ["card", /\b(?:\d[ -]?){13,19}\b/],
  ["amount", /\$\s?\d|\b\d+\.\d{2}\b|"(?:amount|amount_due|amount_paid|total|unit_amount)"/i],
  // The fixtures' seeded person.
  ["name", /Ada Lovelace|Lovelace/],
] as const;

/** The value shapes found in a text; empty means value-free. */
export function valueShapes(text: string): readonly string[] {
  return SHAPES.filter(([, shape]) => shape.test(text)).map(([label]) => label);
}
