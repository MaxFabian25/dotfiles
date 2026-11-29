import { Effect, Predicate, Schema } from "effect";

export class CanonicalJsonError extends Schema.TaggedError<
  CanonicalJsonError,
  { readonly brand: unique symbol }
>()("CanonicalJsonError", {
  message: Schema.String,
}) {}

function compareCodeUnits(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) {
      return diff;
    }
  }
  return a.length - b.length;
}

function serializeValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(
        `Non-finite number cannot be serialized: ${String(value)}`,
      );
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => serializeValue(item));
    return `[${items.join(",")}]`;
  }
  if (Predicate.isObject(value)) {
    const entries = Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([keyA], [keyB]) => compareCodeUnits(keyA, keyB));
    const pairs = entries.map(
      ([key, entryValue]) =>
        `${JSON.stringify(key)}:${serializeValue(entryValue)}`,
    );
    return `{${pairs.join(",")}}`;
  }
  throw new TypeError(`Unsupported canonical JSON value type: ${typeof value}`);
}

export const encodeCanonicalJson = Effect.fn("encodeCanonicalJson")(function* (
  value: unknown,
) {
  return yield* Effect.try({
    try: () => serializeValue(value),
    catch: (error) =>
      new CanonicalJsonError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });
});
