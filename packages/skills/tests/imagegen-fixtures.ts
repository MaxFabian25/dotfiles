// Small images, input files and a fake Images API for the imagegen tests, drawn with arithmetic only so every
// platform makes the same pixels. The expected values in the tests came from running the Python scripts on these.
import * as fs from "node:fs";
import * as path from "node:path";
import { encodePng } from "../src/imagegen/lib/image.ts";
import type { Rgba } from "../src/imagegen/lib/image.ts";

type Color = readonly [number, number, number];

// A fixed pseudo-random sequence, so the noise is the same everywhere.
const noise = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
};

const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value)));

// A subject (a gradient disc crossed by a bar) on a flat key colour, with edges blended `soft` pixels wide, noise of
// `jitter` levels on the key, and key-colour spill added to the subject's edge.
export const scene = (
  width: number,
  height: number,
  key: Color,
  options: {
    soft?: number;
    jitter?: number;
    spill?: number;
    seed?: number;
  } = {},
): Rgba => {
  const { soft = 0, jitter = 0, spill = 0, seed = 1 } = options;
  const random = noise(seed);
  const data = new Uint8Array(width * height * 4);
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * 0.35;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const disc = radius - Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const bar = width * 0.06 - Math.abs(x + 0.5 - cx);
      const inside = Math.max(
        disc,
        bar > 0 && y > 1 && y < height - 2 ? bar : -99,
      );
      const cover =
        soft === 0
          ? inside > 0
            ? 1
            : 0
          : Math.max(0, Math.min(1, inside / soft + 0.5));
      const subject: Color =
        disc >= bar
          ? [200 - (x * 90) / width, 60 + (y * 80) / height, 40]
          : [30, 140, 220];
      const k = [0, 1, 2].map(
        (c) => (key[c] ?? 0) + (random() - 0.5) * 2 * jitter,
      );
      const i = (y * width + x) * 4;
      for (let c = 0; c < 3; c += 1) {
        const mixed = (subject[c] ?? 0) * cover + (k[c] ?? 0) * (1 - cover);
        const leak = cover > 0 && cover < 1 && (key[c] ?? 0) >= 128 ? spill : 0;
        data[i + c] = clamp(mixed + leak);
      }
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
};

// The scene with its alpha falling from 255 at the left edge to 31 at the right.
export const fading = (image: Rgba): Rgba => {
  const data = new Uint8Array(image.data);
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      data[(y * image.width + x) * 4 + 3] = clamp(
        255 - (x * 224) / Math.max(1, image.width - 1),
      );
    }
  }
  return { ...image, data };
};

// A red block in the middle of a key of green 250 in the top half and 255 in the bottom half, so the border's median
// green falls between two samples.
const splitKey = (width: number, height: number): Rgba => {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const block =
        Math.abs(x + 0.5 - width / 2) < width / 6 &&
        Math.abs(y + 0.5 - height / 2) < height / 6;
      const colour = block ? [200, 60, 40] : [0, y < height / 2 ? 250 : 255, 0];
      data.set([...colour, 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
};

export const CHROMA_FIXTURES: Readonly<Record<string, () => Rgba>> = {
  "split_green.png": () => splitKey(36, 24),
  "soft_green.png": () =>
    scene(48, 36, [0, 255, 0], { soft: 2.5, jitter: 3, spill: 40, seed: 3 }),
  "hard_green.png": () => scene(30, 20, [0, 255, 0]),
  "magenta.png": () =>
    scene(40, 30, [255, 0, 255], { soft: 2, jitter: 2, spill: 30, seed: 5 }),
  "dark.png": () => scene(24, 18, [32, 32, 32], { soft: 1.5, seed: 7 }),
  "partial.png": () => fading(scene(32, 24, [0, 255, 0], { soft: 2, seed: 9 })),
  "thin.png": () => scene(3, 40, [0, 255, 0], { soft: 1 }),
  "one.png": () => scene(1, 1, [0, 255, 0]),
};

// The PNG the fake Images API returns: a soft-edged RGBA disc over a gradient, or the gradient alone, opaque.
export const apiImage = (width = 120, height = 80, opaque = false): Rgba => {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const d = Math.hypot(x - width / 2, y - height / 2);
      const i = (y * width + x) * 4;
      data[i] = Math.floor((x * 255) / width);
      data[i + 1] = Math.floor((y * 255) / height);
      data[i + 2] = (x * y) % 256;
      data[i + 3] =
        opaque || d < height / 3
          ? 255
          : Math.max(0, 255 - Math.floor(d - height / 3) * 20);
    }
  }
  return { width, height, data };
};

export const png = (image: Rgba) => encodePng(image, 6);

// What the fake API answers: each list is used in order and its last reply repeats; `byPrompt` picks a list by a
// part of the request's prompt. A reply without a body sends `images` (by default the request's n) copies of the
// served PNG as b64_json.
export interface Reply {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

export interface Script {
  readonly sequence?: ReadonlyArray<Reply>;
  readonly byPrompt?: Readonly<Record<string, ReadonlyArray<Reply>>>;
}

// A recorded request: method, path, auth and project headers, and its JSON body or multipart fields, each file
// part as its name, file name, content type and sha256.
export type Recorded = Record<string, unknown>;

const sha256 = (bytes: ArrayBuffer | Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

// A local stand-in for the OpenAI Images API, so no test reaches the real one.
export const fakeImagesApi = () => {
  const requests: Array<Recorded> = [];
  const counts = new Map<string, number>();
  let script: Script = {};
  let image: Uint8Array = new Uint8Array();
  const next = (key: string, list: ReadonlyArray<Reply>) => {
    const used = counts.get(key) ?? 0;
    counts.set(key, used + 1);
    return list[Math.min(used, list.length - 1)] ?? { status: 200 };
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const type = request.headers.get("content-type") ?? "";
      const entry: Recorded = {
        method: request.method,
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        organization: request.headers.get("openai-organization"),
        project: request.headers.get("openai-project"),
        contentType: type.split(";")[0],
      };
      let prompt = "";
      let n = 1;
      if (type.startsWith("multipart/form-data")) {
        const fields: Array<unknown> = [];
        for (const [name, value] of (await request.formData()).entries()) {
          const part: unknown = value;
          if (part instanceof File) {
            fields.push({
              name,
              filename: part.name,
              type: part.type,
              sha256: sha256(await part.arrayBuffer()),
            });
          } else {
            const text = String(part);
            fields.push({ name, value: text });
            prompt = name === "prompt" ? text : prompt;
            n = name === "n" ? Number(text) : n;
          }
        }
        entry["fields"] = fields;
      } else {
        const body: unknown = await request.json();
        entry["body"] = body;
        if (typeof body === "object" && body !== null) {
          const fields = new Map(Object.entries(body));
          prompt = String(fields.get("prompt") ?? "");
          n = Number(fields.get("n") ?? 1);
        }
      }
      requests.push(entry);
      const keyed = Object.entries(script.byPrompt ?? {}).find(([part]) =>
        prompt.includes(part),
      );
      const reply = keyed
        ? next(keyed[0], keyed[1])
        : next("", script.sequence ?? [{ status: 200 }]);
      const body = reply.body ?? {
        created: 1,
        usage: { total_tokens: 1 },
        data: Array.from({ length: n }, () => ({
          b64_json: Buffer.from(image).toString("base64"),
          revised_prompt: null,
        })),
      };
      return new Response(
        typeof body === "string" ? body : JSON.stringify(body),
        {
          status: reply.status,
          headers: { "content-type": "application/json", ...reply.headers },
        },
      );
    },
  });
  return {
    url: `http://127.0.0.1:${String(server.port)}/v1`,
    requests,
    // Starts a case: its replies and served image, with no requests or replies counted yet.
    reset: (next: Script, served: Uint8Array) => {
      script = next;
      image = served;
      counts.clear();
      requests.length = 0;
    },
    stop: () => server.stop(true),
  };
};

// The files each image_gen case starts with, in its own folder.
export const writeImageGenFixtures = async (folder: string) => {
  const write = (name: string, bytes: string | Uint8Array) => {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), bytes);
  };
  write("in.png", png(apiImage(8, 8, true)));
  write("mask.png", png(apiImage(8, 8)));
  Bun.Image.backend = "bun";
  write(
    "mask.jpg",
    await new Bun.Image(png(apiImage(8, 8, true))).jpeg().bytes(),
  );
  write("prompt.txt", "  A lighthouse\r\nat dusk, café sign  \n");
  write("outdir/.keep", "");
  write(
    "jobs.jsonl",
    [
      "# a comment",
      "",
      "A red fox in snow",
      '{"prompt": "Blue whale", "n": 2, "fields": {"style": "watercolor"}, "out": "whale.png"}',
      '{"prompt": "  Café über sign!!  ", "scene": "street", "size": "1536x1024", "quality": "high"}',
      `{"prompt": "${"very long prompt words ".repeat(6)}", "output_format": "jpg", "out": "long"}`,
      '{"prompt": "Stamp", "model": "gpt-image-1.5", "background": "transparent", "output_format": "webp", "size": "1024x1024"}',
    ].join("\n") + "\n",
  );
  write(
    "jobs_live.jsonl",
    'A red fox\n{"prompt": "Blue whale", "n": 2}\n{"prompt": "Owl FAIL", "out": "owl.png"}\n',
  );
  write("jobs_rate.jsonl", '{"prompt": "Owl RATE"}\n');
  write("jobs_badsize.jsonl", 'A fox\n{"prompt": "Bad", "size": "999x999"}\n');
  write("jobs_noprompt.jsonl", 'A fox\n{"n": 2}\n');
  write("jobs_nullfields.jsonl", '{"prompt": "x", "fields": null}\n');
};

export interface ImageGenCase {
  readonly name: string;
  readonly argv: ReadonlyArray<string>;
  readonly key?: boolean; // whether OPENAI_API_KEY is set, as it is unless false
  readonly script?: Script;
  readonly opaque?: boolean; // whether the served PNG is opaque
  readonly env?: Readonly<Record<string, string>>;
  readonly before?: ReadonlyArray<string>; // files that hold "old" before the run
  readonly unordered?: boolean; // whether stderr lines and requests may come in any order
}

const G = ["generate", "--prompt", "A cat"];
const DRY = [...G, "--dry-run"];
const LIVE_BATCH = [
  "generate-batch",
  "--input",
  "jobs_live.jsonl",
  "--out-dir",
  "out",
];
const FAIL_OWL = {
  byPrompt: {
    FAIL: [{ status: 400, body: { error: { message: "bad owl" } } }],
  },
};
const RATE = (message: string, times: number) => ({
  byPrompt: {
    RATE: [
      ...Array.from({ length: times }, () => ({
        status: 429,
        headers: { "retry-after-ms": "1" },
        body: { error: { message } },
      })),
      { status: 200 },
    ],
  },
});

export const IMAGE_GEN_CASES: ReadonlyArray<ImageGenCase> = [
  { name: "help", argv: ["--help"] },
  { name: "no arguments", argv: [] },
  { name: "unknown command", argv: ["paint"] },
  { name: "subcommand help", argv: ["generate", "--help"] },
  { name: "batch help", argv: ["generate-batch", "-h"] },
  { name: "edit help", argv: ["edit", "--help"] },
  {
    name: "unknown option before the command",
    argv: ["--foo", "generate", "--prompt", "x", "--dry-run"],
  },
  {
    name: "-- before the command",
    argv: ["--", "generate", "--prompt", "x", "--dry-run"],
  },
  { name: "extra argument", argv: [...DRY, "extra"] },
  { name: "ambiguous abbreviation", argv: ["generate", "--s", "1"] },
  {
    name: "abbreviations",
    argv: ["generate", "--prompt=hi", "--dry", "--no-aug", "--out-d", "o"],
  },
  { name: "not a whole number", argv: ["generate", "--n", "two"] },
  { name: "value missing", argv: ["generate", "--prompt"] },
  { name: "flag given a value", argv: ["generate", "--force=1"] },
  { name: "batch needs --input", argv: ["generate-batch", "--out-dir", "o"] },
  { name: "edit needs --image", argv: ["edit", "--prompt", "x"] },
  { name: "n above 10", argv: [...DRY, "--n", "11"] },
  {
    name: "concurrency above 25",
    argv: [
      "generate-batch",
      "--input",
      "jobs.jsonl",
      "--out-dir",
      "o",
      "--concurrency",
      "26",
      "--dry-run",
    ],
  },
  {
    name: "max attempts 0",
    argv: [
      "generate-batch",
      "--input",
      "jobs.jsonl",
      "--out-dir",
      "o",
      "--max-attempts",
      "0",
      "--dry-run",
    ],
  },
  {
    name: "compression above 100",
    argv: [...DRY, "--output-compression", "101"],
  },
  {
    name: "batch needs --out-dir",
    argv: ["generate-batch", "--input", "jobs.jsonl", "--dry-run"],
  },
  { name: "downscale 0", argv: [...DRY, "--downscale-max-dim", "0"] },
  { name: "not a GPT Image model", argv: [...DRY, "--model", "dall-e-3"] },
  { name: "size not multiple of 16", argv: [...DRY, "--size", "1000x1000"] },
  { name: "size edge too long", argv: [...DRY, "--size", "4096x1024"] },
  { name: "size ratio above 3", argv: [...DRY, "--size", "3840x1024"] },
  { name: "size too few pixels", argv: [...DRY, "--size", "512x512"] },
  { name: "size not WxH", argv: [...DRY, "--size", "abc"] },
  {
    name: "legacy size",
    argv: [...DRY, "--model", "gpt-image-1.5", "--size", "1536x1536"],
  },
  { name: "bad quality", argv: [...DRY, "--quality", "ultra"] },
  { name: "bad background", argv: [...DRY, "--background", "white"] },
  {
    name: "transparent on gpt-image-2",
    argv: [...DRY, "--background", "transparent"],
  },
  {
    name: "transparent JPEG",
    argv: [
      ...DRY,
      "--model",
      "gpt-image-1.5",
      "--background",
      "transparent",
      "--output-format",
      "jpeg",
    ],
  },
  {
    name: "input fidelity on gpt-image-2",
    argv: [
      "edit",
      "--image",
      "in.png",
      "--prompt",
      "x",
      "--input-fidelity",
      "high",
      "--dry-run",
    ],
  },
  { name: "bad output format", argv: [...DRY, "--output-format", "gif"] },
  { name: "no key", argv: G, key: false },
  { name: "no key, dry run", argv: DRY, key: false },
  {
    name: "prompt and prompt file",
    argv: [
      "generate",
      "--prompt",
      "x",
      "--prompt-file",
      "prompt.txt",
      "--dry-run",
    ],
  },
  { name: "no prompt", argv: ["generate", "--dry-run"] },
  {
    name: "prompt file missing",
    argv: ["generate", "--prompt-file", "nope.txt", "--dry-run"],
  },
  { name: "dry run", argv: DRY },
  {
    name: "dry run with every field",
    argv: [
      ...DRY,
      "--use-case",
      "ads",
      "--scene",
      "beach",
      "--subject",
      "dog",
      "--style",
      "oil",
      "--composition",
      "wide",
      "--lighting",
      "noon",
      "--palette",
      "warm",
      "--materials",
      "wood",
      "--text",
      'Sale "50%"',
      "--constraints",
      "no logos",
      "--negative",
      "blur",
      "--moderation",
      "low",
      "--output-compression",
      "80",
      "--quality",
      "high",
      "--size",
      "1024x1536",
    ],
  },
  {
    name: "dry run without augmenting",
    argv: [...DRY, "--no-augment", "--scene", "beach"],
  },
  {
    name: "dry run from a prompt file",
    argv: ["generate", "--prompt-file", "prompt.txt", "--dry-run"],
  },
  {
    name: "dry run with non-ASCII",
    argv: ["generate", "--prompt", "Å 猫 \u{1f431} tab\there", "--dry-run"],
  },
  { name: "output without a suffix", argv: [...DRY, "--out", "x/y"] },
  { name: "output suffix not the format", argv: [...DRY, "--out", "x/y.jpg"] },
  {
    name: "output into a folder",
    argv: [...DRY, "--out", "outdir", "--n", "2"],
  },
  {
    name: "output folder",
    argv: [...DRY, "--out-dir", "made/here", "--n", "3"],
  },
  {
    name: "numbered outputs, path tidied",
    argv: [...DRY, "--n", "3", "--out", "./a//b/./c.png"],
  },
  {
    name: "downscale suffix without a dash",
    argv: [
      ...DRY,
      "--downscale-max-dim",
      "64",
      "--downscale-suffix",
      "web",
      "--n",
      "2",
    ],
  },
  {
    name: "downscale suffix with an underscore",
    argv: [...DRY, "--downscale-max-dim", "64", "--downscale-suffix", "_small"],
  },
  {
    name: "edit dry run",
    argv: [
      "edit",
      "--image",
      "in.png",
      "--image",
      "./in.png",
      "--mask",
      "mask.png",
      "--prompt",
      "x",
      "--model",
      "gpt-image-1.5",
      "--input-fidelity",
      "low",
      "--dry-run",
    ],
  },
  {
    name: "edit mask not PNG",
    argv: [
      "edit",
      "--image",
      "in.png",
      "--mask",
      "mask.jpg",
      "--prompt",
      "x",
      "--dry-run",
    ],
  },
  {
    name: "edit image missing",
    argv: ["edit", "--image", "none.png", "--prompt", "x", "--dry-run"],
  },
  {
    name: "batch dry run",
    argv: [
      "generate-batch",
      "--input",
      "jobs.jsonl",
      "--out-dir",
      "o",
      "--dry-run",
      "--downscale-max-dim",
      "100",
      "--style",
      "flat",
    ],
  },
  {
    name: "batch stops at a bad job",
    argv: [
      "generate-batch",
      "--input",
      "jobs_badsize.jsonl",
      "--out-dir",
      "o",
      "--dry-run",
    ],
  },
  {
    name: "batch job without a prompt",
    argv: [
      "generate-batch",
      "--input",
      "jobs_noprompt.jsonl",
      "--out-dir",
      "o",
      "--dry-run",
    ],
  },
  {
    name: "batch fields null",
    argv: [
      "generate-batch",
      "--input",
      "jobs_nullfields.jsonl",
      "--out-dir",
      "o",
      "--dry-run",
    ],
  },
  { name: "generate", argv: [...G, "--out", "out/cat.png"] },
  {
    name: "generate with organization and project",
    argv: [...G, "--out", "out/cat.png"],
    env: { OPENAI_ORG_ID: "org-test", OPENAI_PROJECT_ID: "proj-test" },
  },
  {
    name: "generate two into a folder",
    argv: [
      ...G,
      "--n",
      "2",
      "--out-dir",
      "out",
      "--size",
      "1024x1024",
      "--quality",
      "low",
    ],
  },
  {
    name: "generate onto an existing file",
    argv: [...G, "--out", "outdir/x.png"],
    before: ["outdir/x.png"],
  },
  {
    name: "generate with --force",
    argv: [...G, "--out", "outdir/x.png", "--force"],
    before: ["outdir/x.png"],
  },
  {
    name: "downscale PNG",
    argv: [...G, "--out", "out/cat.png", "--downscale-max-dim", "24"],
  },
  {
    name: "downscale WebP",
    argv: [
      ...G,
      "--out",
      "out/cat.webp",
      "--output-format",
      "webp",
      "--downscale-max-dim",
      "24",
    ],
  },
  {
    name: "downscale JPEG",
    argv: [
      ...G,
      "--out",
      "out/cat.jpeg",
      "--output-format",
      "jpeg",
      "--downscale-max-dim",
      "24",
    ],
  },
  {
    name: "downscale opaque PNG",
    argv: [...G, "--out", "out/cat.png", "--downscale-max-dim", "24"],
    opaque: true,
  },
  {
    name: "downscale larger than the image",
    argv: [...G, "--out", "out/cat.png", "--downscale-max-dim", "4000"],
  },
  {
    name: "API refuses",
    argv: G,
    script: {
      sequence: [
        {
          status: 400,
          body: {
            error: {
              message: "Your prompt was rejected",
              type: "invalid_request_error",
            },
          },
        },
      ],
    },
  },
  {
    name: "API answers text",
    argv: G,
    script: { sequence: [{ status: 401, body: "nope" }] },
  },
  {
    name: "API fails three times",
    argv: G,
    script: {
      sequence: [
        {
          status: 500,
          headers: { "retry-after-ms": "1" },
          body: { error: { message: "boom" } },
        },
      ],
    },
  },
  {
    name: "API rate limits once",
    argv: [...G, "--out", "out/cat.png"],
    script: {
      sequence: [
        { status: 429, headers: { "retry-after-ms": "1" } },
        { status: 200 },
      ],
    },
  },
  {
    name: "API says do not retry",
    argv: G,
    script: {
      sequence: [
        {
          status: 503,
          headers: { "x-should-retry": "false" },
          body: { message: "down" },
        },
      ],
    },
  },
  {
    name: "API answers no data",
    argv: G,
    script: { sequence: [{ status: 200, body: { created: 1 } }] },
  },
  {
    name: "API answers a null image",
    argv: [...G, "--n", "2", "--out", "out/x.png"],
    script: {
      sequence: [
        {
          status: 200,
          body: { data: [{ b64_json: "aGVsbG8=" }, { b64_json: null }] },
        },
      ],
    },
  },
  {
    name: "edit",
    argv: [
      "edit",
      "--image",
      "in.png",
      "--prompt",
      "Edit it",
      "--out",
      "out/e.png",
    ],
  },
  {
    name: "edit two images with a mask",
    argv: [
      "edit",
      "--image",
      "in.png",
      "--image",
      "mask.jpg",
      "--mask",
      "mask.png",
      "--prompt",
      "Edit",
      "--out",
      "out/e.png",
      "--model",
      "gpt-image-1.5",
      "--input-fidelity",
      "high",
      "--background",
      "transparent",
      "--output-compression",
      "50",
      "--n",
      "2",
    ],
  },
  {
    name: "edit with moderation",
    argv: [
      "edit",
      "--image",
      "in.png",
      "--prompt",
      "x",
      "--moderation",
      "low",
      "--out",
      "out/e.png",
    ],
  },
  {
    name: "batch with a failing job",
    argv: [...LIVE_BATCH, "--concurrency", "2", "--downscale-max-dim", "24"],
    script: FAIL_OWL,
    unordered: true,
  },
  {
    name: "batch fail fast",
    argv: [...LIVE_BATCH, "--concurrency", "1", "--fail-fast"],
    script: FAIL_OWL,
  },
  {
    name: "batch rate limited throughout",
    argv: [
      "generate-batch",
      "--input",
      "jobs_rate.jsonl",
      "--out-dir",
      "out",
      "--max-attempts",
      "3",
    ],
    script: RATE("Rate limited, retry after 0", 99),
  },
  {
    name: "batch rate limited, then fine",
    argv: [
      "generate-batch",
      "--input",
      "jobs_rate.jsonl",
      "--out-dir",
      "out",
      "--max-attempts",
      "2",
    ],
    script: RATE("slow down, retry-after: 0", 3),
  },
  // The message names no wait, so the script backs off 2 ** attempt seconds itself.
  {
    name: "batch rate limited with no wait named, then fine",
    argv: [
      "generate-batch",
      "--input",
      "jobs_rate.jsonl",
      "--out-dir",
      "out",
      "--max-attempts",
      "2",
    ],
    script: {
      byPrompt: {
        RATE: [
          ...Array.from({ length: 3 }, () => ({
            status: 429,
            headers: { "retry-after-ms": "1" },
            body: { error: { message: "Too many requests" } },
          })),
          { status: 200 },
        ],
      },
    },
  },
  {
    name: "batch onto an existing file",
    argv: ["generate-batch", "--input", "jobs_rate.jsonl", "--out-dir", "out"],
    before: ["out/001-owl-rate.png"],
  },
];

export interface Outcome {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string; // with each elapsed time written as X.X
  readonly requests: ReadonlyArray<Recorded>;
  readonly files: ReadonlyMap<string, Uint8Array>; // what the run wrote, by path relative to its folder
}

const listFiles = (root: string, under = ""): Array<string> =>
  fs
    .readdirSync(path.join(root, under), { withFileTypes: true })
    .flatMap((entry) => {
      const relative = under === "" ? entry.name : `${under}/${entry.name}`;
      return entry.isDirectory() ? listFiles(root, relative) : [relative];
    });

// Runs one case's command in a fresh folder of fixtures against the fake API.
export const runImageGenCase = async (
  api: ReturnType<typeof fakeImagesApi>,
  folder: string,
  item: ImageGenCase,
  command: ReadonlyArray<string>,
): Promise<Outcome> => {
  await writeImageGenFixtures(folder);
  for (const file of item.before ?? []) {
    fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    fs.writeFileSync(path.join(folder, file), "old");
  }
  const before = new Map(
    listFiles(folder).map((file) => [
      file,
      fs.readFileSync(path.join(folder, file)),
    ]),
  );
  api.reset(item.script ?? {}, png(apiImage(120, 80, item.opaque === true)));
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "",
    NO_COLOR: "1",
    OPENAI_BASE_URL: api.url,
    ...item.env,
  };
  if (process.platform === "win32") {
    for (const name of ["SYSTEMROOT", "TEMP", "TMP", "USERPROFILE"]) {
      env[name] = process.env[name] ?? "";
    }
  }
  if (item.key !== false) {
    env["OPENAI_API_KEY"] = "sk-dummy-test-key";
  }
  const run = Bun.spawn([...command, ...item.argv], {
    cwd: folder,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  const files = new Map<string, Uint8Array>();
  for (const file of listFiles(folder)) {
    const bytes = fs.readFileSync(path.join(folder, file));
    const was = before.get(file);
    if (was === undefined || !was.equals(bytes)) {
      files.set(file, new Uint8Array(bytes));
    }
  }
  return {
    status,
    stdout,
    stderr: stderr.replaceAll(/completed in \d+\.\ds/g, "completed in X.Xs"),
    requests: [...api.requests],
    files,
  };
};
