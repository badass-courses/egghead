/** Reporting boundary only. Executable plans keep their private typed ids;
 * human receipts/stdout must never expose an erased person's ids or suffixes.
 */
export interface AccessReportPrivacy {
  readonly railsUserIds: ReadonlySet<string>;
  readonly cbUserIds: ReadonlySet<string>;
  readonly reference?: (domain: string, value: string) => string;
}

export function redactAccessReport(value: unknown, privacy: AccessReportPrivacy): unknown {
  const reference = (domain: string, raw: string) =>
    `opaque:${privacy.reference?.(domain, raw) ?? "erasure_subject"}`;
  const privateDomain = (raw: string) =>
    privacy.railsUserIds.has(raw) ? "rails-user" : privacy.cbUserIds.has(raw) ? "cb-user" : null;
  const walk = (input: unknown, property: string): unknown => {
    if (typeof input === "string") {
      // A requested --user query is not permission to echo a recipient/id.
      if (property === "query") return reference("requested-subject", input);
      const domain = privateDomain(input);
      if (domain) return reference(domain, input);
      if (
        ["sourceId", "idempotencyKey", "key"].includes(property) &&
        input.split(":").some((part) => privateDomain(part))
      )
        return reference("identity-bearing-reference", input);
      return input;
    }
    if (Array.isArray(input)) return input.map((item: unknown) => walk(item, property));
    if (input instanceof Date) return input.toISOString();
    if (typeof input !== "object" || input === null) return input;
    return Object.fromEntries(
      Object.keys(input).map((key) => {
        const domain = privateDomain(key);
        const item: unknown = Reflect.get(input, key);
        return [domain ? reference(domain, key) : key, walk(item, key)];
      }),
    );
  };
  return walk(value, "");
}
