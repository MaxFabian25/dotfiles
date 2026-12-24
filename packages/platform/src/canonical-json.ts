import { Effect, Predicate, Schema } from "effect";
import { jsonText } from "./plain-json.ts";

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

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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
    return Object.is(value, -0) ? "0" : jsonText(value);
  }
  if (typeof value === "string") {
    return jsonText(value);
  }
  if (Array.isArray(value)) {
    const items: Array<string> = [];
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) {
        throw new TypeError(
          `Sparse array hole at index ${String(i)} cannot be serialized`,
        );
      }
      const elem: unknown = value[i];
      if (elem === undefined) {
        throw new TypeError(
          `Array element undefined at index ${String(i)} cannot be serialized`,
        );
      }
      items.push(serializeValue(elem));
    }
    return `[${items.join(",")}]`;
  }
  if (Predicate.isObject(value)) {
    if (!isPlainObject(value)) {
      const ctorName =
        typeof value.constructor === "function" && value.constructor.name !== ""
          ? value.constructor.name
          : "non-plain object";
      throw new TypeError(
        `Non-plain object (${ctorName}) cannot be serialized`,
      );
    }
    const entries = Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([keyA], [keyB]) => compareCodeUnits(keyA, keyB));
    const pairs = entries.map(
      ([key, entryValue]) => `${jsonText(key)}:${serializeValue(entryValue)}`,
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
