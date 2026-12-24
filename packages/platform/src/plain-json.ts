/** A bigint throws, and the others give no text. */
type NotJson =
  | bigint
  | symbol
  | undefined
  | void
  | ((...args: never) => unknown)
  | (abstract new (...args: never) => unknown);

type AnyJson =
  string | number | boolean | null | AnyJson[] | { [key: string]: AnyJson };
type ReadonlyJson =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<ReadonlyJson>
  | { readonly [key: string]: ReadonlyJson | undefined };

/**
 * `A`, or a type that `A` doesn't fit when a value may throw, have no JSON text
 * or lose a part of its content. It looks at every property, so it also refuses
 * an error, a `Map`, a promise and data with a part of the type `unknown`.
 */
export type PlainJson<A> =
  // `any`, `unknown` and `{}` take a bigint too.
  [bigint] extends [A]
    ? never
    : // So does a record whose values are loose.
      [{ [key: string]: bigint }] extends [A]
      ? never
      : // A type for all JSON contains itself, so looking at each part never ends.
        [AnyJson] extends [A]
        ? [A] extends [ReadonlyJson]
          ? A
          : never
        : A extends string | number | boolean | null
          ? A
          : A extends NotJson
            ? never
            : A extends Date
              ? A
              : [keyof A] extends [never]
                ? never
                : { [K in keyof A]: PlainProperty<A[K]> };

/** `JSON.stringify` leaves a property out when it's `undefined`. */
type PlainProperty<A> = [bigint] extends [A]
  ? never
  : PlainJson<Exclude<A, undefined>> | Extract<A, undefined>;

/**
 * The JSON text of plain data. Its type refuses what `JSON.stringify` answers
 * with `undefined` or an error, so a caller needs no Effect for it. A type can't
 * show everything: a value that contains itself still throws, and so does a
 * bigint in a private field or in a `Record<string, unknown>` that was spread
 * into the value.
 */
export const jsonText = <A>(value: A & PlainJson<A>, space?: 1 | 2): string =>
  JSON.stringify(value, null, space);
