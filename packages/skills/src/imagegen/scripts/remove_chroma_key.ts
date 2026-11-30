// Remove a solid chroma-key background from an image.
//
// This helper supports the imagegen skill's built-in-first transparent workflow: generate an image on a flat key
// color, then convert that key color to alpha.
/*! remove_chroma_key: a modified version of the imagegen skill's remove_chroma_key.py, licensed under the Apache
License 2.0 (see LICENSE.txt in the skill folder). Changed: ported to TypeScript; pixels go through Bun.Image and
node:zlib instead of Pillow, with Pillow's MinFilter and GaussianBlur arithmetic repeated so the output matches. */
import * as fs from "node:fs";
import { Effect, Result, Schema } from "effect";
import { runScript, Stdio } from "../../lib/cli.ts";
import * as argparse from "../lib/argparse.ts";
import { decode, encode, ImageError, pyRound } from "../lib/image.ts";
import type { Rgba } from "../lib/image.ts";
import * as pypath from "../lib/pypath.ts";

type Color = readonly [number, number, number];

const KEY_DOMINANCE_THRESHOLD = 16.0;
const ALPHA_NOISE_FLOOR = 8;

export const HELP = `usage: remove_chroma_key.mjs [-h] --input INPUT --out OUT
                             [--key-color KEY_COLOR] [--tolerance TOLERANCE]
                             [--auto-key {none,corners,border}] [--soft-matte]
                             [--transparent-threshold TRANSPARENT_THRESHOLD]
                             [--opaque-threshold OPAQUE_THRESHOLD]
                             [--edge-feather EDGE_FEATHER]
                             [--edge-contract EDGE_CONTRACT] [--spill-cleanup]
                             [--despill] [--force]

Remove a solid chroma-key background and write an image with alpha.

options:
  -h, --help            show this help message and exit
  --input INPUT         Input image path.
  --out OUT             Output .png or .webp path.
  --key-color KEY_COLOR
                        Hex RGB key color to remove, for example #00ff00.
  --tolerance TOLERANCE
                        Hard-key per-channel tolerance for matching the key
                        color, 0-255.
  --auto-key {none,corners,border}
                        Sample the key color from image corners or border
                        instead of --key-color.
  --soft-matte          Use a smooth alpha ramp between transparent and opaque
                        thresholds.
  --transparent-threshold TRANSPARENT_THRESHOLD
                        Soft-matte distance at or below which pixels become
                        fully transparent.
  --opaque-threshold OPAQUE_THRESHOLD
                        Soft-matte distance at or above which pixels become
                        fully opaque.
  --edge-feather EDGE_FEATHER
                        Optional alpha blur radius for softened edges, 0-64.
  --edge-contract EDGE_CONTRACT
                        Shrink the visible alpha matte by this many pixels
                        before feathering.
  --spill-cleanup       Reduce obvious key-color spill on opaque pixels.
  --despill             Alias for --spill-cleanup; decontaminate key-color
                        edge spill.
  --force               Overwrite an existing output file.
`;

const PARSER: argparse.Parser = {
  prog: "remove_chroma_key.mjs",
  help: HELP,
  actions: [
    { flags: ["--input"], dest: "input", kind: "store", required: true },
    { flags: ["--out"], dest: "out", kind: "store", required: true },
    { flags: ["--key-color"], dest: "key_color", kind: "store" },
    { flags: ["--tolerance"], dest: "tolerance", kind: "store", type: "int" },
    {
      flags: ["--auto-key"],
      dest: "auto_key",
      kind: "store",
      choices: ["none", "corners", "border"],
    },
    { flags: ["--soft-matte"], dest: "soft_matte", kind: "true" },
    {
      flags: ["--transparent-threshold"],
      dest: "transparent_threshold",
      kind: "store",
      type: "float",
    },
    {
      flags: ["--opaque-threshold"],
      dest: "opaque_threshold",
      kind: "store",
      type: "float",
    },
    {
      flags: ["--edge-feather"],
      dest: "edge_feather",
      kind: "store",
      type: "float",
    },
    {
      flags: ["--edge-contract"],
      dest: "edge_contract",
      kind: "store",
      type: "int",
    },
    { flags: ["--spill-cleanup"], dest: "spill_cleanup", kind: "true" },
    { flags: ["--despill"], dest: "spill_cleanup", kind: "true" },
    { flags: ["--force"], dest: "force", kind: "true" },
  ],
  defaults: {
    key_color: "#00ff00",
    tolerance: 12,
    auto_key: "none",
    soft_matte: false,
    transparent_threshold: 12.0,
    opaque_threshold: 96.0,
    edge_feather: 0.0,
    edge_contract: 0,
    spill_cleanup: false,
    force: false,
  },
};

export interface Options {
  readonly input: string;
  readonly out: string;
  readonly keyColor: string;
  readonly tolerance: number;
  readonly autoKey: string;
  readonly softMatte: boolean;
  readonly transparentThreshold: number;
  readonly opaqueThreshold: number;
  readonly edgeFeather: number;
  readonly edgeContract: number;
  readonly spillCleanup: boolean;
  readonly force: boolean;
}

// What _die raised: "Error: message" on stderr and exit status 1.
class Die extends Schema.TaggedError<Die, { readonly brand: unique symbol }>()(
  "Die",
  { message: Schema.String },
) {}

const parseKeyColor = (raw: string) => {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(raw.trim());
  const hex = match?.[1];
  if (hex === undefined) {
    return Effect.fail(
      new Die({ message: "key color must be a hex RGB value like #00ff00." }),
    );
  }
  return Effect.succeed<Color>([
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
  ]);
};

const exists = (file: string) => fs.existsSync(file);

const validate = (options: Options) => {
  const problem = (() => {
    if (options.tolerance < 0 || options.tolerance > 255) {
      return "--tolerance must be between 0 and 255.";
    }
    if (
      options.transparentThreshold < 0 ||
      options.transparentThreshold > 255
    ) {
      return "--transparent-threshold must be between 0 and 255.";
    }
    if (options.opaqueThreshold < 0 || options.opaqueThreshold > 255) {
      return "--opaque-threshold must be between 0 and 255.";
    }
    if (
      options.softMatte &&
      options.transparentThreshold >= options.opaqueThreshold
    ) {
      return "--transparent-threshold must be lower than --opaque-threshold.";
    }
    if (options.edgeFeather < 0 || options.edgeFeather > 64) {
      return "--edge-feather must be between 0 and 64.";
    }
    if (options.edgeContract < 0 || options.edgeContract > 16) {
      return "--edge-contract must be between 0 and 16.";
    }
    if (!exists(options.input)) {
      return `Input image not found: ${pypath.normalize(options.input)}`;
    }
    if (exists(options.out) && !options.force) {
      return `Output already exists: ${pypath.normalize(options.out)} (use --force to overwrite)`;
    }
    if (![".png", ".webp"].includes(pypath.suffix(options.out).toLowerCase())) {
      return "--out must end in .png or .webp so the alpha channel is preserved.";
    }
    return undefined;
  })();
  return problem === undefined
    ? Effect.void
    : Effect.fail(new Die({ message: problem }));
};

const channelDistance = (a: Color, b: Color) =>
  Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

const clampChannel = (value: number) =>
  Math.max(0, Math.min(255, pyRound(value)));

const smoothstep = (raw: number) => {
  const value = Math.max(0.0, Math.min(1.0, raw));
  return value * value * (3.0 - 2.0 * value);
};

const softAlpha = (
  distance: number,
  transparentThreshold: number,
  opaqueThreshold: number,
) => {
  if (distance <= transparentThreshold) {
    return 0;
  }
  if (distance >= opaqueThreshold) {
    return 255;
  }
  const ratio =
    (distance - transparentThreshold) /
    (opaqueThreshold - transparentThreshold);
  return clampChannel(255.0 * smoothstep(ratio));
};

export const spillChannels = (key: Color) => {
  const keyMax = Math.max(...key);
  if (keyMax < 128) {
    return [];
  }
  return [0, 1, 2].filter((index) => {
    const value = key[index] ?? 0;
    return value >= keyMax - 16 && value >= 128;
  });
};

// The key channels' strength over the strongest other channel, from _dominance_alpha and _key_channel_dominance.
const strengths = (rgb: Color, spill: ReadonlyArray<number>) => {
  const keyStrength = Math.min(...spill.map((index) => rgb[index] ?? 0));
  const nonSpill = [0, 1, 2].filter((index) => !spill.includes(index));
  const nonKeyStrength =
    nonSpill.length === 0
      ? 0.0
      : Math.max(...nonSpill.map((index) => rgb[index] ?? 0));
  return { keyStrength, nonKeyStrength };
};

const dominanceAlpha = (rgb: Color, key: Color) => {
  const spill = spillChannels(key);
  if (spill.length === 0) {
    return 255;
  }
  const { keyStrength, nonKeyStrength } = strengths(rgb, spill);
  const dominance = keyStrength - nonKeyStrength;
  if (dominance <= 0) {
    return 255;
  }
  const denominator = Math.max(1.0, Math.max(...key) - nonKeyStrength);
  const alpha = 1.0 - Math.min(1.0, dominance / denominator);
  return clampChannel(alpha * 255.0);
};

const keyChannelDominance = (rgb: Color, key: Color) => {
  const spill = spillChannels(key);
  if (spill.length === 0) {
    return 0.0;
  }
  const { keyStrength, nonKeyStrength } = strengths(rgb, spill);
  return keyStrength - nonKeyStrength;
};

const looksKeyColored = (rgb: Color, key: Color, distance: number) => {
  if (distance <= 32) {
    return true;
  }
  if (spillChannels(key).length === 0) {
    return true;
  }
  return keyChannelDominance(rgb, key) >= KEY_DOMINANCE_THRESHOLD;
};

const cleanupSpill = (rgb: Color, key: Color, alpha: number): Color => {
  if (alpha >= 252) {
    return rgb;
  }
  const spill = spillChannels(key);
  if (spill.length === 0) {
    return rgb;
  }
  const channels = [rgb[0], rgb[1], rgb[2]];
  const nonSpill = [0, 1, 2].filter((index) => !spill.includes(index));
  if (nonSpill.length > 0) {
    const anchor = Math.max(...nonSpill.map((index) => channels[index] ?? 0));
    const cap = Math.max(0.0, anchor - 1.0);
    for (const index of spill) {
      if ((channels[index] ?? 0) > cap) {
        channels[index] = cap;
      }
    }
  }
  return [
    clampChannel(channels[0] ?? 0),
    clampChannel(channels[1] ?? 0),
    clampChannel(channels[2] ?? 0),
  ];
};

// Sets each pixel's alpha from its distance to the key, in place, and returns how many became fully transparent.
export const applyAlpha = (image: Rgba, key: Color, options: Options) => {
  const pixels = image.data;
  let transparent = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const rgb: Color = [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0];
    const alpha = pixels[i + 3] ?? 0;
    const distance = channelDistance(rgb, key);
    const keyLike = looksKeyColored(rgb, key, distance);
    let outputAlpha =
      options.softMatte && keyLike
        ? Math.min(
            softAlpha(
              distance,
              options.transparentThreshold,
              options.opaqueThreshold,
            ),
            dominanceAlpha(rgb, key),
          )
        : distance <= options.tolerance
          ? 0
          : 255;
    outputAlpha = pyRound(outputAlpha * (alpha / 255.0));
    if (outputAlpha > 0 && outputAlpha <= ALPHA_NOISE_FLOOR) {
      outputAlpha = 0;
    }
    if (outputAlpha === 0) {
      pixels.set([0, 0, 0, 0], i);
      transparent += 1;
      continue;
    }
    const [red, green, blue] =
      options.spillCleanup && keyLike
        ? cleanupSpill(rgb, key, outputAlpha)
        : rgb;
    pixels.set([red, green, blue, outputAlpha], i);
  }
  return transparent;
};

const alphaChannel = (image: Rgba) => {
  const alpha = new Uint8Array(image.width * image.height);
  for (let i = 0; i < alpha.length; i += 1) {
    alpha[i] = image.data[i * 4 + 3] ?? 0;
  }
  return alpha;
};

const putAlpha = (image: Rgba, alpha: Uint8Array) => {
  for (let i = 0; i < alpha.length; i += 1) {
    image.data[i * 4 + 3] = alpha[i] ?? 0;
  }
};

// Pillow's MinFilter(3) on one band: the smallest value in each 3x3 window, the edge pixels repeated outwards.
export const minFilter3 = (band: Uint8Array, width: number, height: number) => {
  const out = new Uint8Array(band.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let lowest = 255;
      for (let dy = -1; dy <= 1; dy += 1) {
        const row = Math.min(height - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx += 1) {
          const column = Math.min(width - 1, Math.max(0, x + dx));
          lowest = Math.min(lowest, band[row * width + column] ?? 0);
        }
      }
      out[y * width + x] = lowest;
    }
  }
  return out;
};

// Pillow's _gaussian_blur_radius: the extended box radius whose passes approximate a Gaussian, in C float steps.
export const boxRadius = (radius: number, passes: number) => {
  const f = Math.fround;
  const r = f(radius);
  const sigma2 = f(f(r * r) / passes);
  const L = f(Math.sqrt(12.0 * sigma2 + 1.0));
  const l = f(Math.floor((L - 1.0) / 2.0));
  const l1 = f(l + 1);
  let a = f(f(f(2 * l) + 1) * f(f(l * l1) - f(3 * sigma2)));
  a = f(a / f(6 * f(sigma2 - f(l1 * l1))));
  return f(l + a);
};

// Pillow's ImagingLineBoxBlur8 on one line read through `at`, written back through `put`.
const lineBoxBlur = (
  line: Uint8Array,
  radius: number,
  ww: number,
  fw: number,
) => {
  const lastx = line.length - 1;
  const edgeA = Math.min(radius + 1, line.length);
  const edgeB = Math.max(line.length - radius - 1, 0);
  const out = new Uint8Array(line.length);
  const at = (index: number) => line[index] ?? 0;
  let acc = at(0) * (radius + 1);
  for (let x = 0; x < edgeA - 1; x += 1) {
    acc += at(x);
  }
  acc += at(lastx) * (radius - edgeA + 1);
  const save = (x: number, left: number, right: number) => {
    const bulk = acc * ww + (at(left) + at(right)) * fw;
    out[x] = Math.floor((bulk + 2 ** 23) / 2 ** 24) & 0xff;
  };
  if (edgeA <= edgeB) {
    for (let x = 0; x < edgeA; x += 1) {
      acc += at(x + radius) - at(0);
      save(x, 0, x + radius + 1);
    }
    for (let x = edgeA; x < edgeB; x += 1) {
      acc += at(x + radius) - at(x - radius - 1);
      save(x, x - radius - 1, x + radius + 1);
    }
    for (let x = edgeB; x <= lastx; x += 1) {
      acc += at(lastx) - at(x - radius - 1);
      save(x, x - radius - 1, lastx);
    }
  } else {
    for (let x = 0; x < edgeB; x += 1) {
      acc += at(x + radius) - at(0);
      save(x, 0, x + radius + 1);
    }
    for (let x = edgeB; x < edgeA; x += 1) {
      acc += at(lastx) - at(0);
      save(x, 0, lastx);
    }
    for (let x = edgeA; x <= lastx; x += 1) {
      acc += at(lastx) - at(x - radius - 1);
      save(x, x - radius - 1, lastx);
    }
  }
  return out;
};

// Pillow's GaussianBlur(radius) on one band: three extended box blurs along the rows, then three down the columns.
export const gaussianBlur = (
  band: Uint8Array,
  width: number,
  height: number,
  radius: number,
) => {
  const f = Math.fround;
  const box = boxRadius(radius, 3);
  const whole = Math.trunc(box);
  const ww = Math.trunc(f(2 ** 24 / f(f(box * 2) + 1)));
  const fw = Math.floor((2 ** 24 - (whole * 2 + 1) * ww) / 2);
  const out = new Uint8Array(band);
  if (box === 0 || width === 0 || height === 0) {
    return out;
  }
  for (let y = 0; y < height; y += 1) {
    let line = out.slice(y * width, (y + 1) * width);
    for (let pass = 0; pass < 3; pass += 1) {
      line = lineBoxBlur(line, whole, ww, fw);
    }
    out.set(line, y * width);
  }
  for (let x = 0; x < width; x += 1) {
    let line = new Uint8Array(height);
    for (let y = 0; y < height; y += 1) {
      line[y] = out[y * width + x] ?? 0;
    }
    for (let pass = 0; pass < 3; pass += 1) {
      line = lineBoxBlur(line, whole, ww, fw);
    }
    for (let y = 0; y < height; y += 1) {
      out[y * width + x] = line[y] ?? 0;
    }
  }
  return out;
};

const alphaCounts = (image: Rgba) => {
  let transparent = 0;
  let partial = 0;
  for (let i = 3; i < image.data.length; i += 4) {
    const alpha = image.data[i] ?? 0;
    if (alpha === 0) {
      transparent += 1;
    } else if (alpha < 255) {
      partial += 1;
    }
  }
  return { total: image.width * image.height, transparent, partial };
};

// statistics.median of whole numbers: the middle one, or the mean of the middle two.
const median = (values: Array<number>) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};

export const sampleBorderKey = (image: Rgba, mode: string): Color => {
  const { width, height, data } = image;
  const samples: Array<Color> = [];
  const sample = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    samples.push([data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0]);
  };
  if (mode === "corners") {
    const patch = Math.max(1, Math.min(width, height, 12));
    const boxes = [
      [0, 0, patch, patch],
      [width - patch, 0, width, patch],
      [0, height - patch, patch, height],
      [width - patch, height - patch, width, height],
    ] as const;
    for (const [left, top, right, bottom] of boxes) {
      for (let y = top; y < bottom; y += 1) {
        for (let x = left; x < right; x += 1) {
          sample(x, y);
        }
      }
    }
  } else {
    const band = Math.max(1, Math.min(width, height, 6));
    const step = Math.max(1, Math.floor(Math.min(width, height) / 256));
    for (let x = 0; x < width; x += step) {
      for (let y = 0; y < band; y += 1) {
        sample(x, y);
        sample(x, height - 1 - y);
      }
    }
    for (let y = 0; y < height; y += step) {
      for (let x = 0; x < band; x += 1) {
        sample(x, y);
        sample(width - 1 - x, y);
      }
    }
  }
  return [
    pyRound(median(samples.map((s) => s[0]))),
    pyRound(median(samples.map((s) => s[1]))),
    pyRound(median(samples.map((s) => s[2]))),
  ];
};

const hex2 = (value: number) => value.toString(16).padStart(2, "0");

const removeChromaKey = (options: Options) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const bytes = yield* Effect.try({
      try: () => new Uint8Array(fs.readFileSync(options.input)),
      catch: (error) =>
        new ImageError({
          message: error instanceof Error ? error.message : String(error),
        }),
    });
    const rgba = yield* decode(bytes, argparse.repr(options.input));
    const key =
      options.autoKey === "none"
        ? yield* parseKeyColor(options.keyColor)
        : sampleBorderKey(rgba, options.autoKey);
    const transparent = applyAlpha(rgba, key, options);
    let alpha = alphaChannel(rgba);
    for (let pass = 0; pass < options.edgeContract; pass += 1) {
      alpha = minFilter3(alpha, rgba.width, rgba.height);
    }
    if (options.edgeFeather !== 0) {
      alpha = gaussianBlur(alpha, rgba.width, rgba.height, options.edgeFeather);
    }
    putAlpha(rgba, alpha);
    const counts = alphaCounts(rgba);
    const out = pypath.normalize(options.out);
    const encoded = yield* encode(
      rgba,
      pypath.suffix(options.out).toLowerCase() === ".png" ? "png" : "webp",
    );
    yield* Effect.try({
      try: () => {
        fs.mkdirSync(pypath.parent(options.out), { recursive: true });
        fs.writeFileSync(options.out, encoded);
      },
      catch: (error) =>
        new ImageError({
          message: error instanceof Error ? error.message : String(error),
        }),
    });
    yield* stdio.out(
      `Wrote ${out}\n` +
        `Key color: #${hex2(key[0])}${hex2(key[1])}${hex2(key[2])}\n` +
        `Transparent pixels: ${String(counts.transparent)}/${String(counts.total)}\n` +
        `Partially transparent pixels: ${String(counts.partial)}/${String(counts.total)}\n`,
    );
    if (transparent === 0) {
      yield* stdio.err(
        "Warning: no pixels matched the key color before feathering.\n",
      );
    }
  });

export const main = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const parsed = argparse.parse(PARSER, argv);
    if (Result.isFailure(parsed)) {
      yield* stdio.out(parsed.failure.out);
      yield* stdio.err(parsed.failure.err);
      return parsed.failure.status;
    }
    const values = parsed.success.values;
    const options: Options = {
      input: argparse.text(values, "input") ?? "",
      out: argparse.text(values, "out") ?? "",
      keyColor: argparse.text(values, "key_color") ?? "",
      tolerance: argparse.number(values, "tolerance") ?? 0,
      autoKey: argparse.text(values, "auto_key") ?? "none",
      softMatte: argparse.flag(values, "soft_matte"),
      transparentThreshold:
        argparse.number(values, "transparent_threshold") ?? 0,
      opaqueThreshold: argparse.number(values, "opaque_threshold") ?? 0,
      edgeFeather: argparse.number(values, "edge_feather") ?? 0,
      edgeContract: argparse.number(values, "edge_contract") ?? 0,
      spillCleanup: argparse.flag(values, "spill_cleanup"),
      force: argparse.flag(values, "force"),
    };
    return yield* validate(options).pipe(
      Effect.andThen(removeChromaKey(options)),
      Effect.as(0),
      Effect.catchTags({
        Die: (failure) =>
          stdio.err(`Error: ${failure.message}\n`).pipe(Effect.as(1)),
        ImageError: (failure) =>
          stdio.err(`Error: ${failure.message}\n`).pipe(Effect.as(1)),
      }),
    );
  });

if (import.meta.main) {
  runScript(main(process.argv.slice(2)));
}
