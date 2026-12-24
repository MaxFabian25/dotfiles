/** The only way into the Blood module that finds and removes hidden records. */
import { Effect, Schema } from "effect";

const Field = Schema.Struct({ name: Schema.String, value: Schema.String });
const Report = Schema.Struct({
  version: Schema.Literal(1),
  format: Schema.String,
  records: Schema.Array(
    Schema.Struct({
      kind: Schema.String,
      place: Schema.String,
      bytes: Schema.Finite,
      fields: Schema.Array(Field),
    }),
  ),
  kept: Schema.Array(
    Schema.Struct({ what: Schema.String, value: Schema.String }),
  ),
});
const Refused = Schema.Struct({
  version: Schema.Literal(1),
  code: Schema.String,
  message: Schema.String,
});
const decodeReply = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Union([Report, Refused])),
  { onExcessProperty: "error" },
);

export type Report = typeof Report.Type;

/** A file that is left alone. The code is the module's own, or says that the module itself failed. */
export class Refusal extends Schema.TaggedError<
  Refusal,
  { readonly brand: unique symbol }
>()("Refusal", { code: Schema.String, message: Schema.String }) {}

const EXPORTS = [
  "memory",
  "__wasm_call_ctors",
  "blood_alloc",
  "blood_free",
  "records_report",
  "records_clean",
  "__blood_last_trap_ptr",
] as const;
type Name = (typeof EXPORTS)[number];
/** The first kinds of trap, in Blood's order. */
const TRAPS = [
  "integer overflow",
  "division by zero",
  "shift out of bounds",
  "index out of bounds",
];
const ALIGNMENT = 16;
const REPLY_ROOM = 64 * 1024;

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);
const failure = (code: string) => (cause: unknown) =>
  new Refusal({ code, message: messageOf(cause) });

/** Refuses a module that could reach out of its own memory. */
const load = Effect.fnUntraced(function* (bytes: BufferSource) {
  const { module, imports, names } = yield* Effect.try({
    try: () => {
      const module = new WebAssembly.Module(bytes);
      return {
        module,
        imports: WebAssembly.Module.imports(module),
        names: new Set(
          WebAssembly.Module.exports(module).map(({ name }) => name),
        ),
      };
    },
    catch: failure("MODULE"),
  });
  if (imports.length > 0)
    return yield* failure("MODULE")(
      "The records module must import nothing from its host.",
    );
  const missing = EXPORTS.filter((name) => !names.has(name));
  if (missing.length > 0)
    return yield* failure("MODULE")(
      `The records module must export ${missing.join(", ")}.`,
    );
  return module;
});

const start = Effect.fnUntraced(function* (module: WebAssembly.Module) {
  const { exports } = yield* Effect.try({
    try: () => new WebAssembly.Instance(module, {}),
    catch: failure("MODULE"),
  });
  const { memory } = exports;
  if (!(memory instanceof WebAssembly.Memory))
    return yield* failure("MODULE")("The records module has no memory.");
  const attempt = (name: Name, ...args: ReadonlyArray<number>) => {
    const fn = exports[name];
    return typeof fn === "function"
      ? Effect.try({
          try: () => Number(Reflect.apply(fn, undefined, args)),
          catch: messageOf,
        })
      : Effect.fail(`The records module's ${name} is not a function.`);
  };
  // WebAssembly says only that the module stopped. Blood leaves the kind of its last trap in the memory.
  const call = (name: Name, ...args: ReadonlyArray<number>) =>
    attempt(name, ...args).pipe(
      Effect.catch((message) =>
        attempt("__blood_last_trap_ptr").pipe(
          Effect.map((at) =>
            new DataView(memory.buffer).getUint32(at >>> 0, true),
          ),
          Effect.orElseSucceed(() => 0),
          Effect.flatMap((kind) =>
            Effect.fail(
              failure("STOPPED")(
                `The records module stopped on this file: ${kind === 0 ? message : (TRAPS[kind - 1] ?? `trap ${String(kind)}`)}.`,
              ),
            ),
          ),
        ),
      ),
    );
  // The host of a WebAssembly library runs this once before any other call.
  yield* call("__wasm_call_ctors");
  return { memory, call };
});

/** Gives the operations one instance to share, until a file stops it: after a trap its memory is unreliable. */
const runner = (module: WebAssembly.Module) => {
  let idle: Effect.Success<ReturnType<typeof start>> | undefined;
  return Effect.fnUntraced(function* (
    operation: "records_report" | "records_clean",
    file: Uint8Array,
    room: number,
  ) {
    const instance = idle ?? (yield* start(module));
    idle = undefined;
    const { memory, call } = instance;
    const alloc = Effect.fnUntraced(function* (length: number) {
      // The memory's addresses are unsigned, and WebAssembly gives them to JavaScript as signed numbers.
      const at =
        (yield* call("blood_alloc", Math.max(length, 1), ALIGNMENT)) >>> 0;
      return at === 0
        ? yield* failure("STOPPED")(
            "The file is too large for the records module.",
          )
        : at;
    });
    const from = yield* alloc(file.length);
    new Uint8Array(memory.buffer, from, file.length).set(file);
    for (let size = room; ;) {
      const to = yield* alloc(size);
      const length = yield* call(operation, from, file.length, to, size);
      // A call can grow the memory, which replaces its buffer, so the view is made after it.
      const reply: Uint8Array | undefined =
        length <= size
          ? new Uint8Array(memory.buffer, to, length).slice()
          : undefined;
      yield* call("blood_free", to, Math.max(size, 1));
      if (reply !== undefined) {
        yield* call("blood_free", from, Math.max(file.length, 1));
        idle = instance;
        return reply;
      }
      size = length;
    }
  });
};

/** Takes the module's bytes and gives its two operations. Both fail with a `Refusal` for a file it can't fully read. */
export const openModule = Effect.fn("openModule")(function* (
  bytes: BufferSource,
) {
  const run = runner(yield* load(bytes));
  const report = Effect.fn("report")(function* (file: Uint8Array) {
    const reply = yield* run("records_report", file, REPLY_ROOM);
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(reply),
      catch: failure("INVALID_REPLY"),
    });
    const found = yield* decodeReply(text).pipe(
      Effect.mapError(failure("INVALID_REPLY")),
    );
    if ("records" in found) return found;
    return yield* new Refusal({ code: found.code, message: found.message });
  });
  /** The file without its records. A second look at the result has to find none, and the same things kept. */
  const clean = Effect.fn("clean")(function* (file: Uint8Array) {
    const before = yield* report(file);
    const bytes = yield* run("records_clean", file, file.length + REPLY_ROOM);
    const after = yield* report(bytes).pipe(
      Effect.mapError(({ message }) =>
        failure("SECOND_LOOK")(
          `The result can't be read again, so nothing was written: ${message}`,
        ),
      ),
    );
    const left = after.records.map(({ kind }) => `still holds ${kind}`);
    const lost = before.kept
      .filter(
        (old) =>
          !after.kept.some(
            ({ what, value }) => what === old.what && value === old.value,
          ),
      )
      .map(({ what }) => `lost its ${what}`);
    if (left.length + lost.length > 0)
      return yield* failure("SECOND_LOOK")(
        `The result ${[...left, ...lost].join(", ")}, so nothing was written.`,
      );
    return { report: before, bytes };
  });
  return { report, clean };
});
