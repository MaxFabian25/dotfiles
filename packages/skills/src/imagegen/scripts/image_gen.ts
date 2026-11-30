// Fallback CLI for explicit image generation or editing with GPT Image models.
//
// Used only when the user explicitly opts into CLI fallback mode, or when explicit transparent output requires the
// `gpt-image-1.5` fallback path. Defaults to gpt-image-2 and a structured prompt augmentation workflow.
/*! image_gen: a modified version of the imagegen skill's image_gen.py, licensed under the Apache License 2.0 (see
LICENSE.txt in the skill folder). Changed: ported to TypeScript; it calls the Images API over HTTP as the openai
Python SDK did, with its retries and error lines, and downscales through Bun.Image instead of Pillow. */
import * as fs from "node:fs";
import * as net from "node:net";
import {
  Clock,
  Config,
  Duration,
  Effect,
  Option,
  Random,
  Redacted,
  Result,
  Schema,
  Semaphore,
} from "effect";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
} from "effect/http";
import { runScript, splitLines, Stdio } from "../../lib/cli.ts";
import * as argparse from "../lib/argparse.ts";
import {
  decode,
  encode,
  flattenOnWhite,
  premultiply,
  pyRound,
  resize,
  size as imageSize,
  unpremultiply,
} from "../lib/image.ts";
import type { Format } from "../lib/image.ts";
import * as pypath from "../lib/pypath.ts";

const DEFAULT_MODEL = "gpt-image-2";
const DEFAULT_SIZE = "auto";
const DEFAULT_QUALITY = "medium";
const DEFAULT_OUTPUT_FORMAT = "png";
const DEFAULT_CONCURRENCY = 5;
const DEFAULT_DOWNSCALE_SUFFIX = "-web";
const DEFAULT_OUTPUT_PATH = "output/imagegen/output.png";
const GPT_IMAGE_MODEL_PREFIX = "gpt-image-";

const ALLOWED_LEGACY_SIZES = new Set([
  "1024x1024",
  "1536x1024",
  "1024x1536",
  "auto",
]);
const ALLOWED_QUALITIES = new Set(["low", "medium", "high", "auto"]);
const ALLOWED_BACKGROUNDS = new Set(["transparent", "opaque", "auto"]);
const ALLOWED_INPUT_FIDELITIES = new Set(["low", "high"]);

const GPT_IMAGE_2_MODEL = "gpt-image-2";
const GPT_IMAGE_2_MIN_PIXELS = 655_360;
const GPT_IMAGE_2_MAX_PIXELS = 8_294_400;
const GPT_IMAGE_2_MAX_EDGE = 3840;
const GPT_IMAGE_2_MAX_RATIO = 3.0;

const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_BATCH_JOBS = 500;

// What the openai SDK did: its default host, two retries of a failed request and a ten-minute limit on each.
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const SDK_MAX_RETRIES = 2;
const SDK_TIMEOUT = Duration.seconds(600);
const SDK_CONNECT_TIMEOUT = Duration.seconds(5);
const INITIAL_RETRY_DELAY = 0.5;
const MAX_RETRY_DELAY = 8.0;
const MAX_RETRY_AFTER_DELAY = 120;

const MAIN_HELP = `usage: image_gen.mjs [-h] {generate,generate-batch,edit} ...

Fallback CLI for explicit image generation or editing via GPT Image models

positional arguments:
  {generate,generate-batch,edit}
    generate            Create a new image
    generate-batch      Generate multiple prompts concurrently (JSONL input)
    edit                Edit an existing image

options:
  -h, --help            show this help message and exit
`;

const GENERATE_USAGE = `usage: image_gen.mjs generate [-h] [--model MODEL] [--prompt PROMPT]
                              [--prompt-file PROMPT_FILE] [--n N]
                              [--size SIZE] [--quality QUALITY]
                              [--background BACKGROUND]
                              [--output-format OUTPUT_FORMAT]
                              [--output-compression OUTPUT_COMPRESSION]
                              [--moderation MODERATION] [--out OUT]
                              [--out-dir OUT_DIR] [--force] [--dry-run]
                              [--augment] [--no-augment] [--use-case USE_CASE]
                              [--scene SCENE] [--subject SUBJECT]
                              [--style STYLE] [--composition COMPOSITION]
                              [--lighting LIGHTING] [--palette PALETTE]
                              [--materials MATERIALS] [--text TEXT]
                              [--constraints CONSTRAINTS]
                              [--negative NEGATIVE]
                              [--downscale-max-dim DOWNSCALE_MAX_DIM]
                              [--downscale-suffix DOWNSCALE_SUFFIX]
`;

const BATCH_USAGE = `usage: image_gen.mjs generate-batch [-h] [--model MODEL] [--prompt PROMPT]
                                    [--prompt-file PROMPT_FILE] [--n N]
                                    [--size SIZE] [--quality QUALITY]
                                    [--background BACKGROUND]
                                    [--output-format OUTPUT_FORMAT]
                                    [--output-compression OUTPUT_COMPRESSION]
                                    [--moderation MODERATION] [--out OUT]
                                    [--out-dir OUT_DIR] [--force] [--dry-run]
                                    [--augment] [--no-augment]
                                    [--use-case USE_CASE] [--scene SCENE]
                                    [--subject SUBJECT] [--style STYLE]
                                    [--composition COMPOSITION]
                                    [--lighting LIGHTING] [--palette PALETTE]
                                    [--materials MATERIALS] [--text TEXT]
                                    [--constraints CONSTRAINTS]
                                    [--negative NEGATIVE]
                                    [--downscale-max-dim DOWNSCALE_MAX_DIM]
                                    [--downscale-suffix DOWNSCALE_SUFFIX]
                                    --input INPUT [--concurrency CONCURRENCY]
                                    [--max-attempts MAX_ATTEMPTS]
                                    [--fail-fast]
`;

const EDIT_USAGE = `usage: image_gen.mjs edit [-h] [--model MODEL] [--prompt PROMPT]
                          [--prompt-file PROMPT_FILE] [--n N] [--size SIZE]
                          [--quality QUALITY] [--background BACKGROUND]
                          [--output-format OUTPUT_FORMAT]
                          [--output-compression OUTPUT_COMPRESSION]
                          [--moderation MODERATION] [--out OUT]
                          [--out-dir OUT_DIR] [--force] [--dry-run]
                          [--augment] [--no-augment] [--use-case USE_CASE]
                          [--scene SCENE] [--subject SUBJECT] [--style STYLE]
                          [--composition COMPOSITION] [--lighting LIGHTING]
                          [--palette PALETTE] [--materials MATERIALS]
                          [--text TEXT] [--constraints CONSTRAINTS]
                          [--negative NEGATIVE]
                          [--downscale-max-dim DOWNSCALE_MAX_DIM]
                          [--downscale-suffix DOWNSCALE_SUFFIX] --image IMAGE
                          [--mask MASK] [--input-fidelity INPUT_FIDELITY]
`;

const value = (flag: string, extra: Partial<argparse.Action> = {}) =>
  ({
    flags: [flag],
    dest: flag.slice(2).replaceAll("-", "_"),
    kind: "store",
    ...extra,
  }) satisfies argparse.Action;

const SHARED: ReadonlyArray<argparse.Action> = [
  value("--model"),
  value("--prompt"),
  value("--prompt-file"),
  value("--n", { type: "int" }),
  value("--size"),
  value("--quality"),
  value("--background"),
  value("--output-format"),
  value("--output-compression", { type: "int" }),
  value("--moderation"),
  value("--out"),
  value("--out-dir"),
  value("--force", { kind: "true" }),
  value("--dry-run", { kind: "true" }),
  { flags: ["--augment"], dest: "augment", kind: "true" },
  { flags: ["--no-augment"], dest: "augment", kind: "false" },
  value("--use-case"),
  value("--scene"),
  value("--subject"),
  value("--style"),
  value("--composition"),
  value("--lighting"),
  value("--palette"),
  value("--materials"),
  value("--text"),
  value("--constraints"),
  value("--negative"),
  value("--downscale-max-dim", { type: "int" }),
  value("--downscale-suffix"),
];

const SHARED_DEFAULTS = {
  model: DEFAULT_MODEL,
  n: 1,
  size: DEFAULT_SIZE,
  quality: DEFAULT_QUALITY,
  out: DEFAULT_OUTPUT_PATH,
  force: false,
  dry_run: false,
  augment: true,
  downscale_suffix: DEFAULT_DOWNSCALE_SUFFIX,
};

// argparse's help for a subcommand: its usage, then one line for each option, as none of the shared ones has help.
const helpFor = (
  usage: string,
  actions: ReadonlyArray<argparse.Action>,
  described: Readonly<Record<string, string>> = {},
) => {
  const lines = actions.map((action) => {
    const flag = action.flags[0] ?? "";
    const invocation =
      action.kind === "true" || action.kind === "false"
        ? flag
        : `${flag} ${action.dest.toUpperCase()}`;
    const help = described[flag];
    return help === undefined
      ? `  ${invocation}`
      : `  ${invocation.padEnd(20)}  ${help}`;
  });
  return `${usage}\noptions:\n  -h, --help            show this help message and exit\n${lines.join("\n")}\n`;
};

const BATCH_ONLY: ReadonlyArray<argparse.Action> = [
  value("--input", { required: true }),
  value("--concurrency", { type: "int" }),
  value("--max-attempts", { type: "int" }),
  value("--fail-fast", { kind: "true" }),
];

const EDIT_ONLY: ReadonlyArray<argparse.Action> = [
  value("--image", { kind: "append", required: true }),
  value("--mask"),
  value("--input-fidelity"),
];

const SUBCOMMANDS = {
  generate: {
    prog: "image_gen.mjs generate",
    help: helpFor(GENERATE_USAGE, SHARED),
    actions: SHARED,
    defaults: SHARED_DEFAULTS,
  },
  "generate-batch": {
    prog: "image_gen.mjs generate-batch",
    help: helpFor(BATCH_USAGE, [...SHARED, ...BATCH_ONLY], {
      "--input": "Path to JSONL file (one job per line)",
    }),
    actions: [...SHARED, ...BATCH_ONLY],
    defaults: {
      ...SHARED_DEFAULTS,
      concurrency: DEFAULT_CONCURRENCY,
      max_attempts: 3,
      fail_fast: false,
    },
  },
  edit: {
    prog: "image_gen.mjs edit",
    help: helpFor(EDIT_USAGE, [...SHARED, ...EDIT_ONLY]),
    actions: [...SHARED, ...EDIT_ONLY],
    defaults: SHARED_DEFAULTS,
  },
} satisfies Record<string, argparse.Parser>;

type Command = keyof typeof SUBCOMMANDS;

// Each parser's whole help, as -h prints it.
export const HELPS: Readonly<Record<"main" | Command, string>> = {
  main: MAIN_HELP,
  generate: SUBCOMMANDS.generate.help,
  "generate-batch": SUBCOMMANDS["generate-batch"].help,
  edit: SUBCOMMANDS.edit.help,
};

const MAIN: argparse.Parser = {
  prog: "image_gen.mjs",
  help: MAIN_HELP,
  actions: [],
  defaults: {},
};

// What _die raised: "Error: message" on stderr and exit status 1.
class Die extends Schema.TaggedError<Die, { readonly brand: unique symbol }>()(
  "Die",
  { message: Schema.String },
) {}

// An exception the Python script let through, such as an openai.RateLimitError: it printed a traceback whose last
// line is "exception: message" and exited 1. A batch job catches these and goes on.
class PythonError extends Schema.TaggedError<
  PythonError,
  { readonly brand: unique symbol }
>()("PythonError", { exception: Schema.String, message: Schema.String }) {}

const die = (message: string) => Effect.fail(new Die({ message }));

const className = (error: PythonError) =>
  error.exception.split(".").at(-1) ?? error.exception;

// Python's str.strip(), which strips what str.isspace() calls whitespace.
const SPACE = "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0                　";
export const pyStrip = (text: string) => {
  let start = 0;
  let end = text.length;
  while (start < end && SPACE.includes(text.charAt(start))) {
    start += 1;
  }
  while (end > start && SPACE.includes(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(start, end);
};

// Python's format(x, ".1f"): the nearest one-decimal number, an exact tie going to the even digit.
export const fixed1 = (x: number) => {
  const quarters = x * 4;
  if (Number.isInteger(quarters) && Math.abs(quarters % 2) === 1) {
    const down = Math.floor(x * 10);
    return ((down % 2 === 0 ? down : down + 1) / 10).toFixed(1);
  }
  return x.toFixed(1);
};

// A JSON value as json.loads gave it to the script.
type Json = Schema.Json;

const JSON_TEXT = Schema.fromJsonString(Schema.Json);

const isObject = (item: Json | undefined): item is Record<string, Json> =>
  typeof item === "object" && item !== null && !Array.isArray(item);

const truthy = (item: Json | undefined) => {
  if (item === undefined || item === null) {
    return false;
  }
  if (Array.isArray(item)) {
    return item.length > 0;
  }
  if (isObject(item)) {
    return Object.keys(item).length > 0;
  }
  return item !== "" && item !== 0 && item !== false;
};

// Python's repr and str of a JSON value.
const pyRepr = (item: Json): string => {
  if (item === null) {
    return "None";
  }
  if (typeof item === "boolean") {
    return item ? "True" : "False";
  }
  if (typeof item === "string") {
    return argparse.repr(item);
  }
  if (typeof item === "number") {
    return String(item);
  }
  if (Array.isArray(item)) {
    return `[${item.map(pyRepr).join(", ")}]`;
  }
  return `{${Object.entries(item)
    .map(([key, entry]) => `${argparse.repr(key)}: ${pyRepr(entry)}`)
    .join(", ")}}`;
};

const pyStr = (item: Json) => (typeof item === "string" ? item : pyRepr(item));

// Python's int() of a JSON value.
const pyInt = (item: Json) => {
  if (typeof item === "number") {
    return Effect.succeed(Math.trunc(item));
  }
  if (typeof item === "boolean") {
    return Effect.succeed(item ? 1 : 0);
  }
  if (typeof item === "string") {
    const parsed = argparse.parseInt(item);
    return parsed === undefined
      ? Effect.fail(
          new PythonError({
            exception: "ValueError",
            message: `invalid literal for int() with base 10: ${argparse.repr(item)}`,
          }),
        )
      : Effect.succeed(parsed);
  }
  return Effect.fail(
    new PythonError({
      exception: "TypeError",
      message: `int() argument must be a string, a bytes-like object or a real number, not '${item === null ? "NoneType" : Array.isArray(item) ? "list" : "dict"}'`,
    }),
  );
};

// json.dumps(value, indent=2, sort_keys=True), which escapes every character outside printable ASCII.
const dumpString = (text: string) => {
  let out = '"';
  for (let i = 0; i < text.length; i += 1) {
    const character = text.charAt(i);
    const code = text.charCodeAt(i);
    if (character === '"' || character === "\\") {
      out += `\\${character}`;
    } else if (character === "\n") {
      out += "\\n";
    } else if (character === "\r") {
      out += "\\r";
    } else if (character === "\t") {
      out += "\\t";
    } else if (character === "\b") {
      out += "\\b";
    } else if (character === "\f") {
      out += "\\f";
    } else if (code < 0x20 || code > 0x7e) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += character;
    }
  }
  return `${out}"`;
};

export const dumps = (item: Json, depth = 0): string => {
  const pad = "  ".repeat(depth + 1);
  const close = "  ".repeat(depth);
  if (item === null) {
    return "null";
  }
  if (typeof item === "boolean") {
    return item ? "true" : "false";
  }
  if (typeof item === "number") {
    return Number.isFinite(item)
      ? String(item)
      : Number.isNaN(item)
        ? "NaN"
        : item > 0
          ? "Infinity"
          : "-Infinity";
  }
  if (typeof item === "string") {
    return dumpString(item);
  }
  if (!isObject(item)) {
    return item.length === 0
      ? "[]"
      : `[\n${item.map((entry) => pad + dumps(entry, depth + 1)).join(",\n")}\n${close}]`;
  }
  const keys = Object.keys(item).toSorted();
  return keys.length === 0
    ? "{}"
    : `{\n${keys.map((key) => `${pad}${dumpString(key)}: ${dumps(item[key] ?? null, depth + 1)}`).join(",\n")}\n${close}}`;
};

// What each run reads from the environment, the API key hidden from every log.
interface Environment {
  readonly apiKey: Option.Option<Redacted.Redacted<string>>;
  readonly baseUrl: string;
  readonly organization: Option.Option<string>;
  readonly project: Option.Option<string>;
  readonly proxy: Proxy;
}

// The proxy settings fetch follows, by the URL scheme they apply to, and the hosts NO_PROXY leaves out.
interface Proxy {
  readonly https: Option.Option<string>;
  readonly http: Option.Option<string>;
  readonly noProxy: string;
}

const firstSet = (names: ReadonlyArray<string>) =>
  Effect.map(
    Effect.forEach(
      names,
      (name) =>
        Config.option(Config.String(name)).pipe(
          Effect.map(Option.filter((value) => value !== "")),
        ),
      { concurrency: 1 },
    ),
    Option.firstSomeOf,
  );

const environment = Effect.gen(function* () {
  const apiKey = yield* Config.option(Config.Redacted("OPENAI_API_KEY"));
  const baseUrl = yield* Config.String("OPENAI_BASE_URL").pipe(
    Config.withDefault(DEFAULT_BASE_URL),
  );
  const organization = yield* Config.option(Config.String("OPENAI_ORG_ID"));
  const project = yield* Config.option(Config.String("OPENAI_PROJECT_ID"));
  const http = yield* firstSet(["HTTP_PROXY", "http_proxy"]);
  const https = yield* firstSet(["HTTPS_PROXY", "https_proxy"]);
  const noProxy = yield* firstSet(["NO_PROXY", "no_proxy"]);
  return {
    // os.getenv returned "" for a key set to nothing, which the script took as unset.
    apiKey: Option.filter(apiKey, (key) => Redacted.value(key) !== ""),
    baseUrl,
    organization,
    project,
    proxy: {
      https: Option.orElse(https, () => http),
      http,
      noProxy: Option.getOrElse(noProxy, () => ""),
    },
  } satisfies Environment;
}).pipe(
  Effect.mapError(
    (error) =>
      new Die({ message: `could not read the environment: ${String(error)}` }),
  ),
);

const ensureApiKey = (env: Environment, dryRun: boolean) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    if (Option.isSome(env.apiKey)) {
      yield* stdio.err("OPENAI_API_KEY is set.\n");
      return;
    }
    if (dryRun) {
      yield* stdio.err("Warning: OPENAI_API_KEY is not set; dry-run only.\n");
      return;
    }
    return yield* die("OPENAI_API_KEY is not set. Export it before running.");
  });

const warn = (message: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    yield* stdio.err(`Warning: ${message}\n`);
  });

const exists = (file: string) => fs.existsSync(file);

const isDirectory = (file: string) => {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
};

const fileSize = (file: string) => {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
};

const ioError = (error: unknown) =>
  new PythonError({
    exception: "OSError",
    message: error instanceof Error ? error.message : String(error),
  });

const mkdirs = (folder: string) =>
  Effect.try({
    try: () => {
      fs.mkdirSync(folder, { recursive: true });
    },
    catch: ioError,
  });

// Path.read_text(encoding="utf-8"): strict UTF-8, with \r\n and \r read as \n.
const readText = (file: string) =>
  Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true })
        .decode(fs.readFileSync(file))
        .replaceAll(/\r\n?/g, "\n"),
    catch: (error) =>
      error instanceof TypeError
        ? new PythonError({
            exception: "UnicodeDecodeError",
            message: `'utf-8' codec can't decode ${file}`,
          })
        : ioError(error),
  });

const readPrompt = (
  prompt: string | undefined,
  promptFile: string | undefined,
) =>
  Effect.gen(function* () {
    if (
      prompt !== undefined &&
      prompt !== "" &&
      promptFile !== undefined &&
      promptFile !== ""
    ) {
      return yield* die("Use --prompt or --prompt-file, not both.");
    }
    if (promptFile !== undefined && promptFile !== "") {
      if (!exists(promptFile)) {
        return yield* die(
          `Prompt file not found: ${pypath.normalize(promptFile)}`,
        );
      }
      return pyStrip(yield* readText(promptFile));
    }
    if (prompt !== undefined && prompt !== "") {
      return pyStrip(prompt);
    }
    return yield* die("Missing prompt. Use --prompt or --prompt-file.");
  });

const checkImagePaths = (paths: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const raw of paths) {
      if (!exists(raw)) {
        return yield* die(`Image file not found: ${pypath.normalize(raw)}`);
      }
      if (fileSize(raw) > MAX_IMAGE_BYTES) {
        yield* warn(`Image exceeds 50MB limit: ${pypath.normalize(raw)}`);
      }
    }
    return paths;
  });

// _normalize_output_format, for a value that may come from a jobs file.
const normalizeOutputFormat = (format: Json | undefined) => {
  if (!truthy(format)) {
    return Effect.succeed(DEFAULT_OUTPUT_FORMAT);
  }
  if (typeof format !== "string") {
    return Effect.fail(
      new PythonError({
        exception: "AttributeError",
        message: `object has no attribute 'lower'`,
      }),
    );
  }
  const lower = format.toLowerCase();
  if (!["png", "jpeg", "jpg", "webp"].includes(lower)) {
    return die("output-format must be png, jpeg, jpg, or webp.");
  }
  return Effect.succeed(lower === "jpg" ? "jpeg" : lower);
};

const parseSize = (size: string) => {
  const match = /^([1-9][0-9]*)x([1-9][0-9]*)$/.exec(size);
  return match === null
    ? undefined
    : ([Number(match[1]), Number(match[2])] as const);
};

const validateGptImage2Size = (size: string) => {
  if (size === "auto") {
    return Effect.void;
  }
  const parsed = parseSize(size);
  if (parsed === undefined) {
    return die("size must be auto or WIDTHxHEIGHT, for example 1024x1024.");
  }
  const [width, height] = parsed;
  const maxEdge = Math.max(width, height);
  const minEdge = Math.min(width, height);
  const totalPixels = width * height;
  if (maxEdge > GPT_IMAGE_2_MAX_EDGE) {
    return die(
      "gpt-image-2 size maximum edge length must be less than or equal to 3840px.",
    );
  }
  if (width % 16 !== 0 || height % 16 !== 0) {
    return die("gpt-image-2 size width and height must be multiples of 16px.");
  }
  if (maxEdge / minEdge > GPT_IMAGE_2_MAX_RATIO) {
    return die(
      "gpt-image-2 size long edge to short edge ratio must not exceed 3:1.",
    );
  }
  if (
    totalPixels < GPT_IMAGE_2_MIN_PIXELS ||
    totalPixels > GPT_IMAGE_2_MAX_PIXELS
  ) {
    return die(
      "gpt-image-2 size total pixels must be at least 655,360 and no more than 8,294,400.",
    );
  }
  return Effect.void;
};

const validateSize = (size: string, model: string) => {
  if (model === GPT_IMAGE_2_MODEL) {
    return validateGptImage2Size(size);
  }
  return ALLOWED_LEGACY_SIZES.has(size)
    ? Effect.void
    : die(
        "size must be one of 1024x1024, 1536x1024, 1024x1536, or auto for this GPT Image model.",
      );
};

const validateQuality = (quality: string) =>
  ALLOWED_QUALITIES.has(quality)
    ? Effect.void
    : die("quality must be one of low, medium, high, or auto.");

const validateBackground = (background: Json | undefined) =>
  background === undefined ||
  background === null ||
  (typeof background === "string" && ALLOWED_BACKGROUNDS.has(background))
    ? Effect.void
    : die("background must be one of transparent, opaque, or auto.");

const validateInputFidelity = (inputFidelity: string | undefined) =>
  inputFidelity === undefined || ALLOWED_INPUT_FIDELITIES.has(inputFidelity)
    ? Effect.void
    : die("input-fidelity must be one of low or high.");

const validateModel = (model: string) =>
  model.startsWith(GPT_IMAGE_MODEL_PREFIX)
    ? Effect.void
    : die(
        "model must be a GPT Image model (for example gpt-image-1.5, gpt-image-1, or gpt-image-1-mini).",
      );

const validateTransparency = (
  background: Json | undefined,
  outputFormat: string,
) =>
  background === "transparent" && !["png", "webp"].includes(outputFormat)
    ? die("transparent background requires output-format png or webp.")
    : Effect.void;

const validateModelSpecificOptions = (
  model: string,
  background: Json | undefined,
  inputFidelity?: string,
) => {
  if (model !== GPT_IMAGE_2_MODEL) {
    return Effect.void;
  }
  if (background === "transparent") {
    return die(
      "transparent backgrounds are not supported in gpt-image-2, the latest model. " +
        "Use --model gpt-image-1.5 --background transparent --output-format png instead.",
    );
  }
  if (inputFidelity !== undefined) {
    return die(
      "input_fidelity is not supported in gpt-image-2 because image inputs always use high fidelity for this model.",
    );
  }
  return Effect.void;
};

const validateGeneratePayload = (payload: Readonly<Record<string, Json>>) =>
  Effect.gen(function* () {
    const model = pyStr(payload["model"] ?? DEFAULT_MODEL);
    yield* validateModel(model);
    const n = yield* pyInt(payload["n"] ?? 1);
    if (n < 1 || n > 10) {
      return yield* die("n must be between 1 and 10");
    }
    const size = pyStr(payload["size"] ?? DEFAULT_SIZE);
    const quality = pyStr(payload["quality"] ?? DEFAULT_QUALITY);
    const background = payload["background"];
    yield* validateSize(size, model);
    yield* validateQuality(quality);
    yield* validateBackground(background);
    yield* validateModelSpecificOptions(model, background);
    const compression = payload["output_compression"];
    if (compression !== undefined && compression !== null) {
      const level = yield* pyInt(compression);
      if (!(level >= 0 && level <= 100)) {
        return yield* die("output_compression must be between 0 and 100");
      }
    }
  });

const buildOutputPaths = (
  out: string,
  outputFormat: string,
  count: number,
  outDir: string | undefined,
) =>
  Effect.gen(function* () {
    const ext = `.${outputFormat}`;
    const numbered = (folder: string) =>
      Array.from({ length: count }, (_, i) =>
        pypath.join(folder, `image_${String(i + 1)}${ext}`),
      );
    if (outDir !== undefined && outDir !== "") {
      yield* mkdirs(outDir);
      return numbered(outDir);
    }
    if (exists(out) && isDirectory(out)) {
      return numbered(out);
    }
    let outPath = pypath.normalize(out);
    const suffix = pypath.suffix(outPath);
    if (suffix === "") {
      outPath = pypath.withSuffix(outPath, ext);
    } else if (suffix.replace(/^\.+/, "").toLowerCase() !== outputFormat) {
      yield* warn(
        `Output extension ${suffix} does not match output-format ${outputFormat}.`,
      );
    }
    if (count === 1) {
      return [outPath];
    }
    const stem = pypath.stem(outPath);
    const kept = pypath.suffix(outPath);
    return Array.from({ length: count }, (_, i) =>
      pypath.withName(outPath, `${stem}-${String(i + 1)}${kept}`),
    );
  });

type Fields = Readonly<Record<string, Json | undefined>>;

const FIELD_NAMES = [
  "use_case",
  "scene",
  "subject",
  "style",
  "composition",
  "lighting",
  "palette",
  "materials",
  "text",
  "constraints",
  "negative",
] as const;

export const augmentPromptFields = (
  augment: boolean,
  prompt: string,
  fields: Fields,
) => {
  if (!augment) {
    return prompt;
  }
  const field = (name: string) => {
    const item = fields[name];
    return item === undefined || !truthy(item) ? undefined : pyStr(item);
  };
  const sections: Array<string> = [];
  const add = (name: string, label: (text: string) => string) => {
    const text = field(name);
    if (text !== undefined) {
      sections.push(label(text));
    }
  };
  add("use_case", (text) => `Use case: ${text}`);
  sections.push(`Primary request: ${prompt}`);
  add("scene", (text) => `Scene/background: ${text}`);
  add("subject", (text) => `Subject: ${text}`);
  add("style", (text) => `Style/medium: ${text}`);
  add("composition", (text) => `Composition/framing: ${text}`);
  add("lighting", (text) => `Lighting/mood: ${text}`);
  add("palette", (text) => `Color palette: ${text}`);
  add("materials", (text) => `Materials/textures: ${text}`);
  add("text", (text) => `Text (verbatim): "${text}"`);
  add("constraints", (text) => `Constraints: ${text}`);
  add("negative", (text) => `Avoid: ${text}`);
  return sections.join("\n");
};

const fieldsFromArgs = (
  values: ReadonlyMap<string, argparse.Value | undefined>,
) => {
  const fields: Record<string, Json> = {};
  for (const name of FIELD_NAMES) {
    fields[name] = argparse.text(values, name) ?? null;
  }
  return fields;
};

const printRequest = (payload: Readonly<Record<string, Json>>) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    yield* stdio.out(`${dumps(payload)}\n`);
  });

export const deriveDownscalePath = (file: string, raw: string) => {
  const suffix =
    raw !== "" && !raw.startsWith("-") && !raw.startsWith("_")
      ? `-${raw}`
      : raw;
  return pypath.withName(
    file,
    `${pypath.stem(file)}${suffix}${pypath.suffix(file)}`,
  );
};

// _downscale_image_bytes: the image fitted within maxDim on its longer edge, never enlarged, with Pillow's LANCZOS
// on premultiplied alpha, re-encoded in the output format; JPEG first gets a white background under any alpha.
export const downscaleImageBytes = (
  imageBytes: Uint8Array,
  maxDim: number,
  outputFormat: string,
) =>
  Effect.gen(function* () {
    const name = "<_io.BytesIO object>";
    const { width, height } = yield* imageSize(imageBytes, name);
    const scale = Math.min(1.0, maxDim / Math.max(width, height));
    const target = [
      Math.max(1, pyRound(width * scale)),
      Math.max(1, pyRound(height * scale)),
    ] as const;
    let pixels = yield* decode(imageBytes, name);
    if (target[0] !== width || target[1] !== height) {
      pixels = unpremultiply(
        yield* resize(premultiply(pixels), target[0], target[1]),
      );
    }
    const format = saveFormat(outputFormat);
    if (format === "jpeg") {
      pixels = flattenOnWhite(pixels);
    }
    return yield* encode(pixels, format);
  });

// The format Pillow saved in for an output format the script had already checked.
const saveFormat = (outputFormat: string): Format => {
  switch (outputFormat.toLowerCase()) {
    case "jpg":
    case "jpeg":
      return "jpeg";
    case "webp":
      return "webp";
    default:
      return "png";
  }
};

const NONE_B64 = new PythonError({
  exception: "TypeError",
  message:
    "argument should be a bytes-like object or ASCII string, not 'NoneType'",
});

// Writes each image of a response, none where its data was null, to its output path, and a downscaled copy beside it.
const decodeWriteAndDownscale = (
  images: ReadonlyArray<string | null> | null,
  outputs: ReadonlyArray<string>,
  options: {
    readonly force: boolean;
    readonly downscaleMaxDim: number | undefined;
    readonly downscaleSuffix: string;
    readonly outputFormat: string;
  },
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    if (images === null) {
      return yield* new PythonError({
        exception: "TypeError",
        message: "'NoneType' object is not iterable",
      });
    }
    for (const [index, image] of images.entries()) {
      const outPath = outputs[index];
      if (outPath === undefined) {
        break;
      }
      if (exists(outPath) && !options.force) {
        return yield* die(
          `Output already exists: ${outPath} (use --force to overwrite)`,
        );
      }
      yield* mkdirs(pypath.parent(outPath));
      if (image === null) {
        return yield* NONE_B64;
      }
      const raw = new Uint8Array(Buffer.from(image, "base64"));
      yield* Effect.try({
        try: () => {
          fs.writeFileSync(outPath, raw);
        },
        catch: ioError,
      });
      yield* stdio.out(`Wrote ${outPath}\n`);
      if (options.downscaleMaxDim === undefined) {
        continue;
      }
      const derived = deriveDownscalePath(outPath, options.downscaleSuffix);
      if (exists(derived) && !options.force) {
        return yield* die(
          `Output already exists: ${derived} (use --force to overwrite)`,
        );
      }
      yield* mkdirs(pypath.parent(derived));
      const resized = yield* downscaleImageBytes(
        raw,
        options.downscaleMaxDim,
        options.outputFormat,
      );
      yield* Effect.try({
        try: () => {
          fs.writeFileSync(derived, resized);
        },
        catch: ioError,
      });
      yield* stdio.out(`Wrote ${derived}\n`);
    }
  });

// The openai SDK's exception for a response with this status.
const statusException = (status: number) => {
  const names: Readonly<Record<number, string>> = {
    400: "BadRequestError",
    401: "AuthenticationError",
    403: "PermissionDeniedError",
    404: "NotFoundError",
    409: "ConflictError",
    422: "UnprocessableEntityError",
    429: "RateLimitError",
  };
  return `openai.${names[status] ?? (status >= 500 ? "InternalServerError" : "APIStatusError")}`;
};

// The SDK's error text: the status, then the response's error message where it has one.
const statusMessage = (status: number, body: string) => {
  const message = `Error code: ${String(status)}`;
  const parsed = Schema.decodeOption(JSON_TEXT)(pyStrip(body), {
    onExcessProperty: "error",
  });
  if (Option.isNone(parsed) || !isObject(parsed.value)) {
    return message;
  }
  const container = parsed.value;
  const error = "error" in container ? container["error"] : container;
  const text = isObject(error) ? error["message"] : undefined;
  return typeof text === "string" && text !== ""
    ? `${message} - ${text}`
    : message;
};

// The SDK's _parse_retry_after_header: seconds to wait from retry-after-ms or retry-after, where either is a number.
const retryAfter = (headers: Readonly<Record<string, string | undefined>>) => {
  for (const [header, divisor] of [
    ["retry-after-ms", 1000],
    ["retry-after", 1],
  ] as const) {
    const raw = headers[header];
    if (raw === undefined) {
      continue;
    }
    const delay = argparse.parseFloat(raw);
    if (delay !== undefined) {
      return delay / divisor;
    }
  }
  return undefined;
};

const shouldRetry = (
  status: number,
  headers: Readonly<Record<string, string | undefined>>,
) => {
  const after = retryAfter(headers);
  if (
    after !== undefined &&
    Number.isFinite(after) &&
    after > MAX_RETRY_AFTER_DELAY
  ) {
    return false;
  }
  const header = headers["x-should-retry"];
  if (header === "true") {
    return true;
  }
  if (header === "false") {
    return false;
  }
  return status === 408 || status === 409 || status === 429 || status >= 500;
};

const retryDelay = (
  retriesTaken: number,
  headers: Readonly<Record<string, string | undefined>>,
) =>
  Effect.gen(function* () {
    const after = retryAfter(headers);
    if (
      after !== undefined &&
      Number.isFinite(after) &&
      after > 0 &&
      after <= MAX_RETRY_AFTER_DELAY
    ) {
      return after;
    }
    const sleepSeconds = Math.min(
      INITIAL_RETRY_DELAY * 2 ** retriesTaken,
      MAX_RETRY_DELAY,
    );
    const jitter = 1 - 0.25 * (yield* Random.next);
    return Math.max(0, sleepSeconds * jitter);
  });

// The host and port a request to url first connects to: its proxy, where one applies, or its own.
const connectTarget = (url: string, proxy: Proxy) => {
  const target = new URL(url);
  const bypassed = proxy.noProxy
    .split(",")
    .map((entry) => entry.trim().replace(/^\./, "").toLowerCase())
    .some(
      (entry) =>
        entry === "*" ||
        (entry !== "" &&
          (target.hostname === entry || target.hostname.endsWith(`.${entry}`))),
    );
  const via = bypassed
    ? Option.none()
    : target.protocol === "https:"
      ? proxy.https
      : proxy.http;
  const hop = Option.match(via, {
    onNone: () => target,
    onSome: (address) =>
      new URL(address.includes("://") ? address : `http://${address}`),
  });
  const port =
    hop.port === "" ? (hop.protocol === "https:" ? 443 : 80) : Number(hop.port);
  return { host: hop.hostname.replace(/^\[|\]$/g, ""), port };
};

// Whether a TCP connection to the request's first hop opens within the SDK's five-second connect timeout.
const reach = (url: string, proxy: Proxy) =>
  Effect.callback<"connected" | "refused">((resume) => {
    const { host, port } = connectTarget(url, proxy);
    const socket = net.connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resume(Effect.succeed("connected"));
    });
    socket.once("error", () => {
      socket.destroy();
      resume(Effect.succeed("refused"));
    });
    return Effect.sync(() => {
      socket.destroy();
    });
  }).pipe(
    Effect.timeoutOption(SDK_CONNECT_TIMEOUT),
    Effect.map(Option.getOrElse(() => "timed out" as const)),
  );

const ImagesResponse = Schema.StructWithRest(
  Schema.Struct({
    data: Schema.optional(
      Schema.NullOr(
        Schema.Array(
          Schema.StructWithRest(
            Schema.Struct({
              b64_json: Schema.optional(Schema.NullOr(Schema.String)),
            }),
            [Schema.Record(Schema.String, Schema.Unknown)],
          ),
        ),
      ),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

// One request as the SDK sent it: retried twice on a dropped connection, a timeout, or a status it retries, and
// raised as the SDK's exception otherwise. Resolves to the response's base64 images, none where one is null.
const callImages = (
  env: Environment,
  apiKey: Redacted.Redacted<string>,
  path: string,
  body: () => HttpBody.HttpBody,
) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const url = `${env.baseUrl.replace(/\/+$/, "")}${path}`;
    let retriesTaken = 0;
    while (true) {
      let request = HttpClientRequest.post(url).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(Redacted.value(apiKey)),
        HttpClientRequest.setBody(body()),
      );
      if (Option.isSome(env.organization)) {
        request = HttpClientRequest.setHeader(
          request,
          "OpenAI-Organization",
          env.organization.value,
        );
      }
      if (Option.isSome(env.project)) {
        request = HttpClientRequest.setHeader(
          request,
          "OpenAI-Project",
          env.project.value,
        );
      }
      // fetch has no connect timeout, so a connection is tried first with the SDK's five seconds for one.
      const reached = yield* reach(url, env.proxy);
      const outcome =
        reached === "connected"
          ? yield* client.execute(request).pipe(
              Effect.flatMap((response) =>
                Effect.map(response.text, (text) => ({ response, text })),
              ),
              Effect.timeoutOption(SDK_TIMEOUT),
              Effect.map((answered) =>
                Option.match(answered, {
                  onNone: () => Result.fail("timed out" as const),
                  onSome: Result.succeed,
                }),
              ),
              Effect.orElseSucceed(() => Result.fail("refused" as const)),
            )
          : Result.fail(reached);
      const remaining = SDK_MAX_RETRIES - retriesTaken;
      if (Result.isFailure(outcome)) {
        if (remaining > 0) {
          yield* Effect.sleep(
            Duration.seconds(yield* retryDelay(retriesTaken, {})),
          );
          retriesTaken += 1;
          continue;
        }
        return yield* outcome.failure === "refused"
          ? new PythonError({
              exception: "openai.APIConnectionError",
              message: "Connection error.",
            })
          : new PythonError({
              exception: "openai.APITimeoutError",
              message: "Request timed out.",
            });
      }
      const { response, text } = outcome.success;
      if (response.status >= 200 && response.status < 300) {
        const decoded = yield* Schema.decodeEffect(
          Schema.fromJsonString(ImagesResponse),
        )(text, { onExcessProperty: "error" }).pipe(
          Effect.mapError(
            () =>
              new PythonError({
                exception: "openai.APIResponseValidationError",
                message: "Data returned by API invalid for expected schema.",
              }),
          ),
        );
        return decoded.data === undefined || decoded.data === null
          ? null
          : decoded.data.map((item) => item.b64_json ?? null);
      }
      if (remaining > 0 && shouldRetry(response.status, response.headers)) {
        yield* Effect.sleep(
          Duration.seconds(yield* retryDelay(retriesTaken, response.headers)),
        );
        retriesTaken += 1;
        continue;
      }
      return yield* new PythonError({
        exception: statusException(response.status),
        message: statusMessage(response.status, text),
      });
    }
  });

const MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
};

const filePart = (file: string) =>
  Effect.try({
    try: () =>
      new Blob([new Uint8Array(fs.readFileSync(file))], {
        type:
          MIME[pypath.suffix(file).toLowerCase()] ?? "application/octet-stream",
      }),
    catch: ioError,
  });

const elapsedSince = (started: number) =>
  Effect.map(Clock.currentTimeMillis, (now) => (now - started) / 1000);

const payloadOf = (
  entries: ReadonlyArray<readonly [string, Json | undefined]>,
) => {
  const payload: Record<string, Json> = {};
  for (const [key, item] of entries) {
    if (item !== undefined && item !== null) {
      payload[key] = item;
    }
  }
  return payload;
};

type Values = ReadonlyMap<string, argparse.Value | undefined>;

const generate = (values: Values, env: Environment) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    let prompt = yield* readPrompt(
      argparse.text(values, "prompt"),
      argparse.text(values, "prompt_file"),
    );
    prompt = augmentPromptFields(
      argparse.flag(values, "augment"),
      prompt,
      fieldsFromArgs(values),
    );
    const background = argparse.text(values, "background");
    const payload = payloadOf([
      ["model", argparse.text(values, "model")],
      ["prompt", prompt],
      ["n", argparse.number(values, "n")],
      ["size", argparse.text(values, "size")],
      ["quality", argparse.text(values, "quality")],
      ["background", background],
      ["output_format", argparse.text(values, "output_format")],
      ["output_compression", argparse.number(values, "output_compression")],
      ["moderation", argparse.text(values, "moderation")],
    ]);
    const outputFormat = yield* normalizeOutputFormat(
      argparse.text(values, "output_format"),
    );
    yield* validateTransparency(background, outputFormat);
    payload["output_format"] = outputFormat;
    const outputPaths = yield* buildOutputPaths(
      argparse.text(values, "out") ?? DEFAULT_OUTPUT_PATH,
      outputFormat,
      argparse.number(values, "n") ?? 1,
      argparse.text(values, "out_dir"),
    );
    const downscaleMaxDim = argparse.number(values, "downscale_max_dim");
    const downscaleSuffix =
      argparse.text(values, "downscale_suffix") ?? DEFAULT_DOWNSCALE_SUFFIX;
    const downscaled =
      downscaleMaxDim === undefined
        ? null
        : outputPaths.map((file) => deriveDownscalePath(file, downscaleSuffix));
    if (argparse.flag(values, "dry_run")) {
      return yield* printRequest({
        endpoint: "/v1/images/generations",
        outputs: outputPaths,
        outputs_downscaled: downscaled,
        ...payload,
      });
    }
    yield* stdio.err(
      "Calling Image API (generation). This can take up to a couple of minutes.\n",
    );
    const started = yield* Clock.currentTimeMillis;
    const apiKey = yield* requireKey(env);
    const images = yield* callImages(env, apiKey, "/images/generations", () =>
      HttpBody.jsonUnsafe(payload),
    );
    const elapsed = yield* elapsedSince(started);
    yield* stdio.err(`Generation completed in ${fixed1(elapsed)}s.\n`);
    yield* decodeWriteAndDownscale(images, outputPaths, {
      force: argparse.flag(values, "force"),
      downscaleMaxDim,
      downscaleSuffix,
      outputFormat,
    });
  });

const requireKey = (env: Environment) =>
  Effect.fromOption(env.apiKey).pipe(
    Effect.mapError(
      () =>
        new PythonError({
          exception: "openai.OpenAIError",
          message:
            "The api_key client option must be set either by passing api_key to the client or by setting the OPENAI_API_KEY environment variable",
        }),
    ),
  );

const edit = (values: Values, env: Environment) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    let prompt = yield* readPrompt(
      argparse.text(values, "prompt"),
      argparse.text(values, "prompt_file"),
    );
    prompt = augmentPromptFields(
      argparse.flag(values, "augment"),
      prompt,
      fieldsFromArgs(values),
    );
    const imagePaths = yield* checkImagePaths(
      argparse.list(values, "image") ?? [],
    );
    const mask = argparse.text(values, "mask");
    const maskPath = mask === undefined || mask === "" ? undefined : mask;
    if (maskPath !== undefined) {
      if (!exists(maskPath)) {
        return yield* die(`Mask file not found: ${pypath.normalize(maskPath)}`);
      }
      if (pypath.suffix(maskPath).toLowerCase() !== ".png") {
        yield* warn(
          `Mask should be a PNG with an alpha channel: ${pypath.normalize(maskPath)}`,
        );
      }
      if (fileSize(maskPath) > MAX_IMAGE_BYTES) {
        yield* warn(`Mask exceeds 50MB limit: ${pypath.normalize(maskPath)}`);
      }
    }
    const background = argparse.text(values, "background");
    const inputFidelity = argparse.text(values, "input_fidelity");
    const moderation = argparse.text(values, "moderation");
    const payload = payloadOf([
      ["model", argparse.text(values, "model")],
      ["prompt", prompt],
      ["n", argparse.number(values, "n")],
      ["size", argparse.text(values, "size")],
      ["quality", argparse.text(values, "quality")],
      ["background", background],
      ["output_format", argparse.text(values, "output_format")],
      ["output_compression", argparse.number(values, "output_compression")],
      ["input_fidelity", inputFidelity],
      ["moderation", moderation],
    ]);
    const outputFormat = yield* normalizeOutputFormat(
      argparse.text(values, "output_format"),
    );
    yield* validateTransparency(background, outputFormat);
    payload["output_format"] = outputFormat;
    yield* validateInputFidelity(inputFidelity);
    const outputPaths = yield* buildOutputPaths(
      argparse.text(values, "out") ?? DEFAULT_OUTPUT_PATH,
      outputFormat,
      argparse.number(values, "n") ?? 1,
      argparse.text(values, "out_dir"),
    );
    const downscaleMaxDim = argparse.number(values, "downscale_max_dim");
    const downscaleSuffix =
      argparse.text(values, "downscale_suffix") ?? DEFAULT_DOWNSCALE_SUFFIX;
    const downscaled =
      downscaleMaxDim === undefined
        ? null
        : outputPaths.map((file) => deriveDownscalePath(file, downscaleSuffix));
    if (argparse.flag(values, "dry_run")) {
      return yield* printRequest({
        endpoint: "/v1/images/edits",
        outputs: outputPaths,
        outputs_downscaled: downscaled,
        ...payload,
        image: imagePaths.map((file) => pypath.normalize(file)),
        ...(maskPath === undefined ? {} : { mask: pypath.normalize(maskPath) }),
      });
    }
    yield* stdio.err(
      `Calling Image API (edit) with ${String(imagePaths.length)} image(s).\n`,
    );
    const started = yield* Clock.currentTimeMillis;
    const apiKey = yield* requireKey(env);
    if (moderation !== undefined) {
      // The SDK's images.edit takes no moderation argument, so the script stopped here.
      return yield* new PythonError({
        exception: "TypeError",
        message:
          "Images.edit() got an unexpected keyword argument 'moderation'",
      });
    }
    const images = yield* Effect.forEach(imagePaths, filePart, {
      concurrency: 1,
    });
    const maskPart =
      maskPath === undefined ? undefined : yield* filePart(maskPath);
    const order = [
      "prompt",
      "background",
      "input_fidelity",
      "model",
      "n",
      "output_compression",
      "output_format",
      "quality",
      "size",
    ];
    const form = () => {
      const data = new FormData();
      for (const key of order) {
        const item = payload[key];
        if (item !== undefined && item !== null) {
          data.append(key, pyStr(item));
        }
      }
      for (const [index, blob] of images.entries()) {
        data.append(
          images.length > 1 ? "image[]" : "image",
          blob,
          pypath.name(imagePaths[index] ?? ""),
        );
      }
      if (maskPart !== undefined && maskPath !== undefined) {
        data.append("mask", maskPart, pypath.name(maskPath));
      }
      return HttpBody.formData(data);
    };
    const result = yield* callImages(env, apiKey, "/images/edits", form);
    const elapsed = yield* elapsedSince(started);
    yield* stdio.err(`Edit completed in ${fixed1(elapsed)}s.\n`);
    yield* decodeWriteAndDownscale(result, outputPaths, {
      force: argparse.flag(values, "force"),
      downscaleMaxDim,
      downscaleSuffix,
      outputFormat,
    });
  });

export const slugify = (raw: string) => {
  const slug = pyStrip(raw)
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "job" : slug.slice(0, 60);
};

type Job = Readonly<Record<string, Json>>;

const readJobsJsonl = (file: string) =>
  Effect.gen(function* () {
    if (!exists(file)) {
      return yield* die(`Input file not found: ${pypath.normalize(file)}`);
    }
    const jobs: Array<Job> = [];
    for (const [index, raw] of splitLines(yield* readText(file)).entries()) {
      const lineNo = index + 1;
      const line = pyStrip(raw);
      if (line === "" || line.startsWith("#")) {
        continue;
      }
      if (!line.startsWith("{")) {
        jobs.push({ prompt: line });
        continue;
      }
      const parsed = yield* Schema.decodeEffect(JSON_TEXT)(line, {
        onExcessProperty: "error",
      }).pipe(
        Effect.mapError(
          (error) =>
            new Die({
              message: `Invalid JSON on line ${String(lineNo)}: ${error.message}`,
            }),
        ),
      );
      if (!isObject(parsed)) {
        return yield* die(
          `Invalid job at index ${String(lineNo)}: expected string or object.`,
        );
      }
      const prompt = parsed["prompt"];
      if (prompt === undefined || pyStrip(pyStr(prompt)) === "") {
        return yield* die(`Missing prompt for job ${String(lineNo)}`);
      }
      jobs.push(parsed);
    }
    if (jobs.length === 0) {
      return yield* die("No jobs found in input file.");
    }
    if (jobs.length > MAX_BATCH_JOBS) {
      return yield* die(
        `Too many jobs (${String(jobs.length)}). Max is ${String(MAX_BATCH_JOBS)}.`,
      );
    }
    return jobs;
  });

// _merge_non_null: dst with every key of src whose value is not None.
const mergeNonNull = (
  dst: Readonly<Record<string, Json | undefined>>,
  src: Json | undefined,
) => {
  if (!isObject(src)) {
    return Effect.fail(
      new PythonError({
        exception: "AttributeError",
        message: `'${src === null || src === undefined ? "NoneType" : Array.isArray(src) ? "list" : typeof src}' object has no attribute 'items'`,
      }),
    );
  }
  const merged: Record<string, Json | undefined> = { ...dst };
  for (const [key, item] of Object.entries(src)) {
    if (item !== null) {
      merged[key] = item;
    }
  }
  return Effect.succeed(merged);
};

// {k: job.get(k) for k in keys}.
const pick = (job: Job, keys: ReadonlyArray<string>) => {
  const picked: Record<string, Json> = {};
  for (const key of keys) {
    picked[key] = job[key] ?? null;
  }
  return picked;
};

const jobOutputPaths = (
  outDir: string,
  outputFormat: string,
  idx: number,
  prompt: string,
  n: number,
  explicitOut: Json | undefined,
) =>
  Effect.gen(function* () {
    yield* mkdirs(outDir);
    const ext = `.${outputFormat}`;
    let base: string;
    if (explicitOut !== undefined && truthy(explicitOut)) {
      base = pypath.normalize(pyStr(explicitOut));
      const suffix = pypath.suffix(base);
      if (suffix === "") {
        base = pypath.withSuffix(base, ext);
      } else if (suffix.replace(/^\.+/, "").toLowerCase() !== outputFormat) {
        yield* warn(
          `Job ${String(idx)}: output extension ${suffix} does not match output-format ${outputFormat}.`,
        );
      }
      base = pypath.join(outDir, pypath.name(base));
    } else {
      const slug = slugify(Array.from(prompt).slice(0, 80).join(""));
      base = pypath.join(
        outDir,
        `${String(idx).padStart(3, "0")}-${slug}${ext}`,
      );
    }
    if (n === 1) {
      return [base];
    }
    const stem = pypath.stem(base);
    const suffix = pypath.suffix(base);
    return Array.from({ length: n }, (_, i) =>
      pypath.withName(base, `${stem}-${String(i + 1)}${suffix}`),
    );
  });

const extractRetryAfterSeconds = (error: PythonError) => {
  const match = /retry[- ]after[:= ]+([0-9]+(?:\\.[0-9]+)?)/i.exec(
    error.message,
  );
  const seconds = match?.[1];
  return seconds === undefined ? undefined : Number.parseFloat(seconds);
};

const isRateLimitError = (error: PythonError) => {
  const name = className(error).toLowerCase();
  if (name.includes("ratelimit") || name.includes("rate_limit")) {
    return true;
  }
  const text = error.message.toLowerCase();
  return (
    text.includes("429") ||
    text.includes("rate limit") ||
    text.includes("too many requests")
  );
};

const isTransientError = (error: PythonError) => {
  if (isRateLimitError(error)) {
    return true;
  }
  const name = className(error).toLowerCase();
  if (
    name.includes("timeout") ||
    name.includes("timedout") ||
    name.includes("tempor")
  ) {
    return true;
  }
  const text = error.message.toLowerCase();
  return (
    text.includes("timeout") ||
    text.includes("timed out") ||
    text.includes("connection reset")
  );
};

const generateOneWithRetries = (
  env: Environment,
  apiKey: Redacted.Redacted<string>,
  payload: Readonly<Record<string, Json>>,
  attempts: number,
  jobLabel: string,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    for (let attempt = 1; ; attempt += 1) {
      const outcome = yield* Effect.result(
        callImages(env, apiKey, "/images/generations", () =>
          HttpBody.jsonUnsafe(payload),
        ),
      );
      if (!Result.isFailure(outcome)) {
        return outcome.success;
      }
      const error = outcome.failure;
      if (!isTransientError(error) || attempt >= attempts) {
        return yield* error;
      }
      const sleepSeconds =
        extractRetryAfterSeconds(error) ?? Math.min(60.0, 2.0 ** attempt);
      yield* stdio.err(
        `${jobLabel} attempt ${String(attempt)}/${String(attempts)} failed (${className(error)}); retrying in ${fixed1(sleepSeconds)}s\n`,
      );
      yield* Effect.sleep(Duration.seconds(sleepSeconds));
    }
  });

const BASE_PAYLOAD_KEYS = [
  "model",
  "n",
  "size",
  "quality",
  "background",
  "output_format",
  "output_compression",
  "moderation",
];

const generateBatch = (values: Values, env: Environment) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const jobs = yield* readJobsJsonl(argparse.text(values, "input") ?? "");
    const outDir = pypath.normalize(argparse.text(values, "out_dir") ?? "");
    const augment = argparse.flag(values, "augment");
    const baseFields = fieldsFromArgs(values);
    const basePayload: Record<string, Json> = {
      model: argparse.text(values, "model") ?? null,
      n: argparse.number(values, "n") ?? null,
      size: argparse.text(values, "size") ?? null,
      quality: argparse.text(values, "quality") ?? null,
      background: argparse.text(values, "background") ?? null,
      output_format: argparse.text(values, "output_format") ?? null,
      output_compression: argparse.number(values, "output_compression") ?? null,
      moderation: argparse.text(values, "moderation") ?? null,
    };
    const downscaleMaxDim = argparse.number(values, "downscale_max_dim");
    const downscaleSuffix =
      argparse.text(values, "downscale_suffix") ?? DEFAULT_DOWNSCALE_SUFFIX;

    // The job's prompt, augmented with its fields, merged into the base payload; and the payload without nulls.
    const jobPayload = (job: Job) =>
      Effect.gen(function* () {
        const prompt = pyStrip(pyStr(job["prompt"] ?? null));
        let fields = yield* mergeNonNull(
          baseFields,
          "fields" in job ? job["fields"] : {},
        );
        fields = yield* mergeNonNull(fields, pick(job, FIELD_NAMES));
        const augmented = augmentPromptFields(augment, prompt, fields);
        const merged = yield* mergeNonNull(
          { ...basePayload, prompt: augmented },
          pick(job, BASE_PAYLOAD_KEYS),
        );
        const payload = payloadOf(Object.entries(merged));
        return { prompt, payload };
      });

    if (argparse.flag(values, "dry_run")) {
      for (const [index, job] of jobs.entries()) {
        const i = index + 1;
        const { prompt, payload } = yield* jobPayload(job);
        yield* validateGeneratePayload(payload);
        const outputFormat = yield* normalizeOutputFormat(
          payload["output_format"],
        );
        yield* validateTransparency(payload["background"], outputFormat);
        payload["output_format"] = outputFormat;
        const n = yield* pyInt(payload["n"] ?? 1);
        const outputs = yield* jobOutputPaths(
          outDir,
          outputFormat,
          i,
          prompt,
          n,
          job["out"],
        );
        const downscaled =
          downscaleMaxDim === undefined
            ? null
            : outputs.map((file) => deriveDownscalePath(file, downscaleSuffix));
        yield* printRequest({
          endpoint: "/v1/images/generations",
          job: i,
          outputs,
          outputs_downscaled: downscaled,
          ...payload,
        });
      }
      return 0;
    }

    const apiKey = yield* requireKey(env);
    const semaphore = yield* Semaphore.make(
      argparse.number(values, "concurrency") ?? DEFAULT_CONCURRENCY,
    );
    const attempts = argparse.number(values, "max_attempts") ?? 3;
    const failFast = argparse.flag(values, "fail_fast");
    let anyFailed = false;

    const runJob = (job: Job, i: number) =>
      Effect.gen(function* () {
        const jobLabel = `[job ${String(i)}/${String(jobs.length)}]`;
        const { prompt, payload } = yield* jobPayload(job);
        const n = yield* pyInt(payload["n"] ?? 1);
        yield* validateGeneratePayload(payload);
        const outputFormat = yield* normalizeOutputFormat(
          payload["output_format"],
        );
        yield* validateTransparency(payload["background"], outputFormat);
        payload["output_format"] = outputFormat;
        const outputs = yield* jobOutputPaths(
          outDir,
          outputFormat,
          i,
          prompt,
          n,
          job["out"],
        );
        const attempt = Effect.gen(function* () {
          const images = yield* Semaphore.withPermits(
            semaphore,
            1,
          )(
            Effect.gen(function* () {
              yield* stdio.err(`${jobLabel} starting\n`);
              const started = yield* Clock.currentTimeMillis;
              const result = yield* generateOneWithRetries(
                env,
                apiKey,
                payload,
                attempts,
                jobLabel,
              );
              const elapsed = yield* elapsedSince(started);
              yield* stdio.err(
                `${jobLabel} completed in ${fixed1(elapsed)}s\n`,
              );
              return result;
            }),
          );
          yield* decodeWriteAndDownscale(images, outputs, {
            force: argparse.flag(values, "force"),
            downscaleMaxDim,
            downscaleSuffix,
            outputFormat,
          });
        });
        yield* attempt.pipe(
          Effect.catchTags({
            PythonError: (error) => jobFailed(jobLabel, error.message, error),
            ImageError: (error) =>
              jobFailed(
                jobLabel,
                error.message,
                new PythonError({
                  exception: "PIL.UnidentifiedImageError",
                  message: error.message,
                }),
              ),
          }),
        );
      });

    const jobFailed = (jobLabel: string, text: string, error: PythonError) =>
      Effect.gen(function* () {
        anyFailed = true;
        yield* stdio.err(`${jobLabel} failed: ${text}\n`);
        if (failFast) {
          return yield* error;
        }
      });

    yield* Effect.forEach(jobs, (job, index) => runJob(job, index + 1), {
      concurrency: "unbounded",
      discard: true,
    });
    return anyFailed ? 1 : 0;
  });

const COMMANDS: ReadonlyArray<Command> = ["generate", "generate-batch", "edit"];

export const main = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const exit = (parsed: argparse.Exit) =>
      Effect.gen(function* () {
        yield* stdio.out(parsed.out);
        yield* stdio.err(parsed.err);
        return parsed.status;
      });

    // The top parser knows only -h; its first plain argument, or the first after `--`, names the subcommand, which
    // takes every argument after it.
    const before: Array<string> = [];
    let commandIndex = -1;
    let rest = false;
    for (const [index, argument] of argv.entries()) {
      if (!rest && argument === "--") {
        rest = true;
        continue;
      }
      if (rest || argparse.classify(MAIN, argument).kind === "value") {
        commandIndex = index;
        break;
      }
      before.push(argument);
    }
    const head = argparse.parseKnown(MAIN, before);
    if (Result.isFailure(head)) {
      return yield* exit(head.failure);
    }
    const commandName = commandIndex === -1 ? undefined : argv[commandIndex];
    if (commandName === undefined) {
      return yield* exit(
        argparse.error(MAIN, "the following arguments are required: command"),
      );
    }
    const command = COMMANDS.find((name) => name === commandName);
    if (command === undefined) {
      return yield* exit(
        argparse.error(
          MAIN,
          `argument command: invalid choice: ${argparse.repr(commandName)} (choose from ${COMMANDS.map(argparse.repr).join(", ")})`,
        ),
      );
    }
    const sub = argparse.parseKnown(
      SUBCOMMANDS[command],
      argv.slice(commandIndex + 1),
    );
    if (Result.isFailure(sub)) {
      return yield* exit(sub.failure);
    }
    const extras = [...head.success.extras, ...sub.success.extras];
    if (extras.length > 0) {
      return yield* exit(
        argparse.error(MAIN, `unrecognized arguments: ${extras.join(" ")}`),
      );
    }
    const values = sub.success.values;

    const checks = Effect.gen(function* () {
      const n = argparse.number(values, "n") ?? 1;
      if (n < 1 || n > 10) {
        return yield* die("--n must be between 1 and 10");
      }
      const concurrency = argparse.number(values, "concurrency") ?? 1;
      if (concurrency < 1 || concurrency > 25) {
        return yield* die("--concurrency must be between 1 and 25");
      }
      const maxAttempts = argparse.number(values, "max_attempts") ?? 3;
      if (maxAttempts < 1 || maxAttempts > 10) {
        return yield* die("--max-attempts must be between 1 and 10");
      }
      const compression = argparse.number(values, "output_compression");
      if (
        compression !== undefined &&
        !(compression >= 0 && compression <= 100)
      ) {
        return yield* die("--output-compression must be between 0 and 100");
      }
      const outDir = argparse.text(values, "out_dir");
      if (
        command === "generate-batch" &&
        (outDir === undefined || outDir === "")
      ) {
        return yield* die("generate-batch requires --out-dir");
      }
      const maxDim = argparse.number(values, "downscale_max_dim");
      if (maxDim !== undefined && maxDim < 1) {
        return yield* die("--downscale-max-dim must be >= 1");
      }
      const model = argparse.text(values, "model") ?? DEFAULT_MODEL;
      yield* validateModel(model);
      yield* validateSize(argparse.text(values, "size") ?? DEFAULT_SIZE, model);
      yield* validateQuality(
        argparse.text(values, "quality") ?? DEFAULT_QUALITY,
      );
      const background = argparse.text(values, "background");
      yield* validateBackground(background);
      yield* validateModelSpecificOptions(
        model,
        background,
        argparse.text(values, "input_fidelity"),
      );
      const env = yield* environment;
      yield* ensureApiKey(env, argparse.flag(values, "dry_run"));
      if (command === "generate") {
        yield* generate(values, env);
        return 0;
      }
      if (command === "edit") {
        yield* edit(values, env);
        return 0;
      }
      return yield* generateBatch(values, env);
    });

    return yield* checks.pipe(
      Effect.catchTags({
        Die: (failure) =>
          stdio.err(`Error: ${failure.message}\n`).pipe(Effect.as(1)),
        PythonError: (failure) =>
          stdio
            .err(`${failure.exception}: ${failure.message}\n`)
            .pipe(Effect.as(1)),
        ImageError: (failure) =>
          stdio
            .err(`PIL.UnidentifiedImageError: ${failure.message}\n`)
            .pipe(Effect.as(1)),
      }),
    );
  });

if (import.meta.main) {
  runScript(
    main(process.argv.slice(2)).pipe(Effect.provide(FetchHttpClient.layer)),
  );
}
