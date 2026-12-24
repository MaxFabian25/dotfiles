/** What JSON text can't hold. `undefined` and a function give no text, a bigint throws, and the others lose their content. */
type NotJson =
  | bigint
  | symbol
  | undefined
  | Error
  | ReadonlyMap<unknown, unknown>
  | ReadonlySet<unknown>
  | ((...args: never) => unknown);

type IsAny<A> = 0 extends 1 & A ? true : false;

/** `A`, or `never` when a value of that type may have no JSON text. That includes `any` and `unknown`. */
export type PlainJson<A> =
  IsAny<A> extends true
    ? never
    : unknown extends A
      ? never
      : [Extract<A, NotJson>] extends [never]
        ? A
        : never;

/**
 * The JSON text of plain data. Its type refuses what `JSON.stringify` answers
 * with `undefined` or an error, so a caller needs no Effect for it. Only a value
 * that contains itself can still throw.
 */
export const jsonText = <A>(value: A & PlainJson<A>, space?: number): string =>
  JSON.stringify(value, null, space);
