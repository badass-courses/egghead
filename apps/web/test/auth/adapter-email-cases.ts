/** Synthetic rows returned by an accent-insensitive MySQL candidate lookup.
 * No live DB or copied adapter implementation: both apps feed these to the
 * installed adapter through their normal guarded database boundaries.
 */
export const adapterEmailCases = [
  {
    name: "accent twin",
    input: "resume@example.test",
    emails: ["résumé@example.test"],
    match: null,
  },
  {
    name: "compatibility-width twin",
    input: "user@example.test",
    emails: ["ｕｓｅｒ@example.test"],
    match: null,
  },
  {
    name: "sharp-s collation twin",
    input: "strasse@example.test",
    emails: ["straße@example.test"],
    match: null,
  },
  { name: "exact address", input: "user@example.test", emails: ["user@example.test"], match: 0 },
  {
    name: "exact after accent twin",
    input: "resume@example.test",
    emails: ["résumé@example.test", "resume@example.test"],
    match: 1,
  },
  {
    name: "ambiguous exact candidates",
    input: "user@example.test",
    emails: ["user@example.test", "USER@example.test"],
    match: null,
  },
  {
    name: "upstream trim and case normalization",
    input: " User@Example.test ",
    emails: ["user@example.test"],
    match: 0,
  },
  {
    name: "upstream NFC normalization",
    input: "re\u0301sume\u0301@example.test",
    emails: ["résumé@example.test"],
    match: 0,
  },
  {
    name: "stored candidate needs trim",
    input: "user@example.test",
    emails: ["user@example.test "],
    match: 0,
  },
  {
    name: "stored candidate needs NFC normalization",
    input: "résumé@example.test",
    emails: ["re\u0301sume\u0301@example.test"],
    match: 0,
  },
  { name: "no candidate", input: "user@example.test", emails: [], match: null },
];

export function adapterEmailRows(emails: readonly string[]) {
  return emails.map((email, index) => [
    `synthetic-user-${index}`,
    "Synthetic",
    "user",
    email,
    "{}",
    null,
    null,
    "2030-01-01 00:00:00",
  ]);
}
