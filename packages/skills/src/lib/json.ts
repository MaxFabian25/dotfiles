import { Schema } from "effect";

// The value JSON text holds, for callers that check its shape themselves. It throws SchemaError for other text.
export const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Unknown),
  { onExcessProperty: "error" },
);
