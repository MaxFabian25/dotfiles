import { Effect, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";

const decodeText = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Json),
  { onExcessProperty: "error" },
);

// Reads JSON text of a known shape and gives the value with its keys in the order they were written. Decoding with the
// shape itself would put the fields that it names first, and the programs print what they read.
export const jsonReader = <T>(shape: Schema.ConstraintDecoder<T>) => {
  const fits = Schema.is(shape);
  const explain = Schema.decodeUnknownEffect(shape, {
    onExcessProperty: "error",
  });
  return Effect.fnUntraced(function* (text: string) {
    const value = yield* decodeText(text);
    return fits(value) ? value : yield* explain(value);
  });
};

// Whether a JSON value holds something, so is not null, false, 0, "", [] or {}.
export const holds = (value: Schema.Json | undefined) =>
  typeof value === "object" && value !== null
    ? Object.keys(value).length > 0
    : Boolean(value);

// A JSON value in a sentence: text as it is, and anything else as JSON.
export const plainly = (value: Schema.Json | undefined) =>
  typeof value === "string" ? value : jsonText<Schema.Json>(value ?? null);

// The value JSON text holds, for callers that check its shape themselves. It throws SchemaError for other text.
export const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Unknown),
  { onExcessProperty: "error" },
);
