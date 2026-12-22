import { Schema } from "effect";

/** The value JSON text holds, for callers that check its shape themselves. Throws SchemaError for other text, whose
 * message never repeats that text. */
export const decodeJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Unknown),
  { onExcessProperty: "error" },
);
