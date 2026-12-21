export type FieldPath = ReadonlyArray<string>;

export type FieldEntry =
  | readonly [path: FieldPath, value: unknown]
  | readonly [path: FieldPath, value: null, operation: "remove"];

export interface FieldLookupResult {
  readonly present: boolean;
  readonly value?: unknown;
}
