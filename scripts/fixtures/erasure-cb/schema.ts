// Native fixture files contain CREATE TABLE statements only, not general SQL.
// Both MySQL bootstraps and the regression must use this exact splitter.
export function fixtureStatements(ddl: string): string[] {
  return ddl
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}
