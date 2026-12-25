import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { recordingStdio } from "../src/lib/cli.ts";
import { decode } from "../src/imagegen/lib/image.ts";
import {
  deriveDownscalePath,
  dumps,
  fixed1,
  HELPS,
  main,
  slugify,
} from "../src/imagegen/scripts/image_gen.ts";
import {
  apiImage,
  fakeImagesApi,
  IMAGE_GEN_CASES,
  png,
  runImageGenCase,
} from "./imagegen-fixtures.ts";
import type { ImageGenCase } from "./imagegen-fixtures.ts";

const REPO = path.resolve(import.meta.dir, "../../..");
const SOURCE = path.join(
  REPO,
  "packages/skills/src/imagegen/scripts/image_gen.ts",
);
const BUNDLE = path.join(REPO, "skills/imagegen/scripts/image_gen.mjs");

// sha256 of each help text that image_gen.py printed, run as image_gen.mjs.
const PYTHON_HELP_SHA256 = {
  main: "fe11420a810be9fe087160e4b47a853a7a97c74363c6c98c794c135a823d001a",
  generate: "78ded2cb71f0df003f5e1edfe467f342bd27c7af27b599ba168969e163805131",
  "generate-batch":
    "8aaa8237daa06fc6e0a415f7561fcd4c10ae17a44c5c825892eea1708d5602eb",
  edit: "82ec76142569967c4db1100ca62cccd6e80ac17855b284d19faa0c8d5111a33f",
};

// What image_gen.py did with the openai SDK and Pillow 13 on each case of imagegen-fixtures.ts, against the same
// fake API: a traceback cut to its last line, {help:X}, {usage:X} and {fixture:X} standing for parser X's help,
// usage and runtime-generated fixture PNG sha256s, each written file as its sha256, and each downscaled copy as
// Pillow's RGBA pixels (or their sha256 where large).
const Golden = Schema.Struct({
  status: Schema.Int,
  stdout: Schema.String,
  stderr: Schema.String,
  requests: Schema.Array(Schema.Unknown),
  files: Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.String,
      Schema.Struct({
        width: Schema.Int,
        height: Schema.Int,
        rgba: Schema.optional(Schema.String),
        sha256: Schema.optional(Schema.String),
      }),
    ]),
  ),
});
const GOLDENS = Schema.decodeUnknownSync(Schema.Record(Schema.String, Golden))(
  JSON.parse(
    fs.readFileSync(
      path.join(import.meta.dir, "image_gen.goldens.json"),
      "utf8",
    ),
  ),
  { onExcessProperty: "error" },
);

const sha256 = (bytes: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

// Why: fixture PNGs use node:zlib level-6 deflate, whose compressed bytes vary across Bun zlib versions while
// decoding to identical RGBA pixels; resolve their hashes from the fixtures generated in this runtime.
const FIXTURE_SHA256 = new Map<string, string>([
  ["api", sha256(png(apiImage(120, 80, false)))],
  ["api-opaque", sha256(png(apiImage(120, 80, true)))],
  ["in", sha256(png(apiImage(8, 8, true)))],
  ["mask", sha256(png(apiImage(8, 8, false)))],
]);

const fillFixture = (text: string) =>
  text.replaceAll(
    /\{fixture:([a-z-]+)\}/g,
    (_, name: string) => FIXTURE_SHA256.get(name) ?? `{no ${name}}`,
  );

const fillFixtures = (value: unknown): unknown =>
  typeof value === "string"
    ? fillFixture(value)
    : Array.isArray(value)
      ? value.map(fillFixtures)
      : typeof value === "object" && value !== null
        ? Object.fromEntries(
            Object.entries(value).map(([key, item]) => [
              key,
              fillFixtures(item),
            ]),
          )
        : value;

const usageOf = (help: string) => help.slice(0, help.indexOf("\n\n") + 1);

const helpOf = (name: string) =>
  new Map<string, string>(Object.entries(HELPS)).get(name) ?? `{no ${name}}`;

const fill = (text: string) =>
  text.replaceAll(
    /\{(help|usage):([a-z-]+)\}/g,
    (_, kind: string, name: string) =>
      kind === "help" ? helpOf(name) : usageOf(helpOf(name)),
  );

// JSON with every object's keys sorted, so requests compare whatever order their keys were sent in.
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : typeof value === "object" && value !== null
      ? `{${Object.entries(value)
          .toSorted(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
          .join(",")}}`
      : JSON.stringify(value);

// Windows paths print with backslashes, as Python's did there; the expected values hold the Linux form.
const posix = (text: string) =>
  process.platform !== "win32"
    ? text
    : text.startsWith("{")
      ? text.replaceAll("\\\\", "/")
      : text.replaceAll("\\", "/");

let api: ReturnType<typeof fakeImagesApi>;
let root = "";

beforeAll(() => {
  api = fakeImagesApi();
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "image-gen-test-")),
  );
});

afterAll(async () => {
  await api.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

test("each help is the text image_gen.py printed", () => {
  const hashes = Object.fromEntries(
    Object.entries(HELPS).map(([name, help]) => [
      name,
      sha256(new TextEncoder().encode(help)),
    ]),
  );
  expect(hashes).toEqual(PYTHON_HELP_SHA256);
});

// Bun's Lanczos-3 is not Pillow's, nor its WebP and JPEG encoders, so a downscaled copy is held to a tolerance: the
// largest difference of a colour channel times alpha (what a viewer sees) and of alpha itself, out of 255.
const TOLERANCE = { png: 2, webp: 8, jpeg: 8, alpha: 1 };

const closeTo = async (
  bytes: Uint8Array,
  expected: {
    readonly width: number;
    readonly height: number;
    readonly rgba?: string | undefined;
    readonly sha256?: string | undefined;
  },
  name: string,
) => {
  const pixels = await Effect.runPromise(decode(bytes, name));
  expect([pixels.width, pixels.height]).toEqual([
    expected.width,
    expected.height,
  ]);
  if (expected.sha256 !== undefined) {
    expect(sha256(pixels.data)).toBe(expected.sha256);
    return;
  }
  const want = Buffer.from(expected.rgba ?? "", "base64");
  const limit = name.endsWith(".webp")
    ? TOLERANCE.webp
    : name.endsWith(".jpeg") || name.endsWith(".jpg")
      ? TOLERANCE.jpeg
      : TOLERANCE.png;
  let colour = 0;
  let alpha = 0;
  for (let i = 0; i < want.length; i += 4) {
    const a = pixels.data[i + 3] ?? 0;
    const b = want[i + 3] ?? 0;
    alpha = Math.max(alpha, Math.abs(a - b));
    for (let k = 0; k < 3; k += 1) {
      colour = Math.max(
        colour,
        Math.abs((pixels.data[i + k] ?? 0) * a - (want[i + k] ?? 0) * b) / 255,
      );
    }
  }
  expect({ colour: colour <= limit, alpha: alpha <= TOLERANCE.alpha }).toEqual({
    colour: true,
    alpha: true,
  });
};

const ordered = (text: string, unordered: boolean) =>
  unordered ? text.split("\n").toSorted().join("\n") : text;

describe("as image_gen.py did", () => {
  for (const [index, item] of IMAGE_GEN_CASES.entries()) {
    test(
      item.name,
      async () => {
        const golden = GOLDENS[item.name];
        expect(golden).toBeDefined();
        if (golden === undefined) {
          return;
        }
        const folder = path.join(root, `case${String(index)}`);
        fs.mkdirSync(folder);
        const outcome = await runImageGenCase(api, folder, item, [
          process.execPath,
          "--no-env-file",
          SOURCE,
        ]);
        const unordered = item.unordered === true;
        expect(outcome.status).toBe(golden.status);
        expect(ordered(posix(outcome.stdout), unordered)).toBe(
          ordered(fill(golden.stdout), unordered),
        );
        expect(ordered(posix(outcome.stderr), unordered)).toBe(
          ordered(fill(golden.stderr), unordered),
        );
        const requests = (list: ReadonlyArray<unknown>) => {
          const each = list.map(canonical);
          return unordered ? each.toSorted() : each;
        };
        expect(requests(outcome.requests)).toEqual(
          requests(golden.requests.map(fillFixtures)),
        );
        expect([...outcome.files.keys()].toSorted()).toEqual(
          Object.keys(golden.files).toSorted(),
        );
        for (const [name, expected] of Object.entries(golden.files)) {
          const bytes = outcome.files.get(name) ?? new Uint8Array();
          if (typeof expected === "string") {
            expect([name, sha256(bytes)]).toEqual([
              name,
              fillFixture(expected),
            ]);
          } else {
            await closeTo(bytes, expected, name);
          }
        }
      },
      30_000,
    );
  }
});

describe("unlike image_gen.py", () => {
  const run = (item: ImageGenCase) => {
    const folder = fs.mkdtempSync(path.join(root, "changed-"));
    return runImageGenCase(api, folder, item, [
      process.execPath,
      "--no-env-file",
      SOURCE,
    ]);
  };

  test("gpt-image-2 is asked for a transparent background", async () => {
    const outcome = await run({
      name: "transparent",
      argv: [
        "generate",
        "--prompt",
        "A cat",
        "--background",
        "transparent",
        "--out",
        "out/cat.png",
      ],
    });
    expect(outcome.status).toBe(0);
    expect(outcome.requests).toMatchObject([
      { body: { model: "gpt-image-2", background: "transparent" } },
    ]);
    expect([...outcome.files.keys()]).toEqual(["out/cat.png"]);
  });

  test("a server that sends fewer images than asked for gets a warning", async () => {
    const outcome = await run({
      name: "fewer images",
      argv: [
        "generate",
        "--prompt",
        "A cat",
        "--n",
        "3",
        "--out",
        "out/cat.png",
      ],
      script: {
        sequence: [{ status: 200, body: { data: [{ b64_json: "aGVsbG8=" }] } }],
      },
    });
    expect(outcome.status).toBe(0);
    expect(posix(outcome.stdout)).toBe("Wrote out/cat-1.png\n");
    expect(posix(outcome.stderr)).toContain(
      "Warning: the server sent 1 of the 3 images asked for. Not written: out/cat-2.png, out/cat-3.png\n",
    );
    expect([...outcome.files.keys()]).toEqual(["out/cat-1.png"]);
  });
});

describe("pieces that match Python", () => {
  test("json.dumps(indent=2, sort_keys=True) escapes non-ASCII and sorts keys", () => {
    expect(dumps({ b: [1, "é", null], a: {}, c: [], d: true })).toBe(
      '{\n  "a": {},\n  "b": [\n    1,\n    "\\u00e9",\n    null\n  ],\n  "c": [],\n  "d": true\n}',
    );
  });

  test("format(x, '.1f') rounds an exact tie to the even digit", () => {
    expect([0.25, 0.35, 1.25, 2.5, 0.05].map(fixed1)).toEqual([
      "0.2",
      "0.3",
      "1.2",
      "2.5",
      "0.1",
    ]);
  });

  test("slugs and downscale names", () => {
    expect(slugify("  Café über sign!!  ")).toBe("caf-ber-sign");
    expect(slugify("!!!")).toBe("job");
    expect(slugify("a".repeat(70))).toHaveLength(60);
    expect(deriveDownscalePath("out/cat.png", "web")).toBe(
      path.join("out", "cat-web.png"),
    );
    expect(deriveDownscalePath("out/cat.png", "_small")).toBe(
      path.join("out", "cat_small.png"),
    );
    expect(deriveDownscalePath("cat.png", "")).toBe("cat.png");
  });

  test("a dry run in process prints the request and calls nothing", async () => {
    const recording = recordingStdio();
    const status = await Effect.runPromise(
      main([
        "generate",
        "--prompt",
        "A cat",
        "--dry-run",
        "--out",
        path.join(root, "never", "cat.png"),
      ]).pipe(
        Effect.provide(
          Layer.mergeAll(
            recording.layer,
            FetchHttpClient.layer,
            ConfigProvider.layer(ConfigProvider.fromEnvRecord({})),
          ),
        ),
      ),
    );
    expect(status).toBe(0);
    expect(recording.text("err")).toBe(
      "Warning: OPENAI_API_KEY is not set; dry-run only.\n",
    );
    expect(recording.text("out")).toContain(
      '"prompt": "Primary request: A cat"',
    );
    expect(fs.existsSync(path.join(root, "never"))).toBe(false);
  });
});

test("the shipped bundle answers --help as the source does", async () => {
  const run = Bun.spawn([process.execPath, "--no-env-file", BUNDLE, "--help"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await run.exited).toBe(0);
  expect(await new Response(run.stdout).text()).toBe(HELPS.main);
});
