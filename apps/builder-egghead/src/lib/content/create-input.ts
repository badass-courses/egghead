import { Either, ParseResult, Schema } from "effect";

// Report the contract's field names without echoing submitted values or extra keys.
export function decodeCreation<A>(schema: Schema.Schema<A>, input: unknown) {
  return Schema.decodeUnknownEither(schema)(input, {
    onExcessProperty: "error",
    errors: "all",
  }).pipe(
    Either.mapLeft((error) => {
      const fields = new Set(
        ParseResult.ArrayFormatter.formatErrorSync(error).map(({ _tag: kind, path }) =>
          kind === "Unexpected" ? "unexpected field" : path.join("."),
        ),
      );
      const key = fields.delete("idempotencyKey");
      return [
        ...(key ? ["Send an idempotencyKey and keep it for retries."] : []),
        ...(fields.size
          ? ["Check missing or invalid fields: " + [...fields].join(", ") + "."]
          : []),
      ].join(" ");
    }),
  );
}
