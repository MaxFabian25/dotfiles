// RGBA pixels for the imagegen scripts. Bun.Image decodes every format it knows (PNG, JPEG, WebP, GIF, BMP) and
// hands the pixels over as an 8-bit RGBA PNG, which this module reads and writes with node:zlib, so the scripts can
// work on pixels as Pillow's convert("RGBA") gave them. The blends follow Pillow's C code, so they match it exactly.
import * as zlib from "node:zlib";
import { Effect, Schema } from "effect";

export class ImageError extends Schema.TaggedError<
  ImageError,
  { readonly brand: unique symbol }
>()("ImageError", { message: Schema.String }) {}

export interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array; // 4 bytes a pixel, row by row
}

export type Format = "png" | "webp" | "jpeg";

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return c >>> 0;
});

const crc32 = (bytes: Uint8Array) => {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

const chunk = (type: string, body: Uint8Array) => {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
};

// An 8-bit RGBA PNG of the pixels, every row unfiltered.
export const encodePng = (image: Rgba, level = 0) => {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, image.width);
  view.setUint32(4, image.height);
  header.set([8, 6, 0, 0, 0], 8);
  const stride = image.width * 4;
  const raw = new Uint8Array((stride + 1) * image.height);
  for (let y = 0; y < image.height; y += 1) {
    raw.set(
      image.data.subarray(y * stride, (y + 1) * stride),
      y * (stride + 1) + 1,
    );
  }
  const parts = [
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw, { level })),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

// What a PNG row filter adds to a byte, from the byte to its left (a), above (b) and above-left (c).
const predict = (filter: number, a: number, b: number, c: number) => {
  switch (filter) {
    case 0:
      return 0;
    case 1:
      return a;
    case 2:
      return b;
    case 3:
      return (a + b) >> 1;
    default:
      return paeth(a, b, c);
  }
};

// The pixels of a non-interlaced 8-bit RGB or RGBA PNG, the forms Bun.Image writes.
export const decodePng = (bytes: Uint8Array): Rgba => {
  if (
    bytes.length < 8 ||
    !SIGNATURE.every((byte, index) => bytes[index] === byte)
  ) {
    throw new Error("not a PNG");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const data: Array<Uint8Array> = [];
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = new TextDecoder().decode(
      bytes.subarray(offset + 4, offset + 8),
    );
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      const [depth, colour, , , interlace] = body.subarray(8, 13);
      if (depth !== 8 || interlace !== 0 || (colour !== 2 && colour !== 6)) {
        throw new Error(
          `unexpected PNG form: depth ${String(depth)}, colour type ${String(colour)}, interlace ${String(interlace)}`,
        );
      }
      channels = colour === 6 ? 4 : 3;
    } else if (type === "IDAT") {
      data.push(body);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const rows = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = rows.subarray(y * stride, (y + 1) * stride);
    const above =
      y === 0 ? undefined : rows.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? (row[x - channels] ?? 0) : 0;
      const b = above?.[x] ?? 0;
      const c = x >= channels ? (above?.[x - channels] ?? 0) : 0;
      const value = line[x] ?? 0;
      row[x] = (value + predict(filter ?? 0, a, b, c)) & 0xff;
    }
  }
  if (channels === 4) {
    return { width, height, data: rows };
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = rows[i * 3] ?? 0;
    rgba[i * 4 + 1] = rows[i * 3 + 1] ?? 0;
    rgba[i * 4 + 2] = rows[i * 3 + 2] ?? 0;
    rgba[i * 4 + 3] = 255;
  }
  return { width, height, data: rgba };
};

// A Bun.Image pipeline, which runs to its end on a worker thread once started, so it is left uninterruptible.
const run = <A>(what: string, pipeline: () => Promise<A>) =>
  Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- Bun.Image terminals take no AbortSignal
    try: () => {
      // Bun's own codecs and resize on every platform, so macOS and Windows write the bytes Linux writes.
      Bun.Image.backend = "bun";
      return pipeline();
    },
    catch: (error) => new ImageError({ message: `${what}: ${message(error)}` }),
  }).pipe(Effect.uninterruptible);

// The image's pixels as Pillow's Image.open(...).convert("RGBA") gave them: no EXIF rotation, palette and grey
// expanded, a 16-bit channel scaled to 8 bits.
export const decode = (bytes: Uint8Array, name: string) =>
  run(`cannot identify image file ${name}`, () =>
    new Bun.Image(bytes, { autoOrient: false })
      .png({ compressionLevel: 0 })
      .bytes(),
  ).pipe(
    Effect.flatMap((png) =>
      Effect.try({
        try: () => decodePng(png),
        catch: (error) =>
          new ImageError({ message: `${name}: ${message(error)}` }),
      }),
    ),
  );

// The width and height of an encoded image, as Pillow's Image.open(...).size gave them.
export const size = (bytes: Uint8Array, name: string) =>
  run(`cannot identify image file ${name}`, () =>
    new Bun.Image(bytes, { autoOrient: false }).metadata(),
  );

// The pixels resized with a Lanczos-3 kernel, as Bun.Image does it, which keeps each channel apart.
export const resize = (image: Rgba, width: number, height: number) =>
  run("resize failed", () =>
    new Bun.Image(encodePng(image), { autoOrient: false })
      .resize(width, height, { filter: "lanczos3", fit: "fill" })
      .png({ compressionLevel: 0 })
      .bytes(),
  ).pipe(Effect.map(decodePng));

// The pixels encoded as Pillow's save() did by default: PNG losslessly, WebP at quality 80 and JPEG at quality 75.
export const encode = (image: Rgba, format: Format) =>
  run(`encoding ${format.toUpperCase()} failed`, () => {
    const pipeline = new Bun.Image(encodePng(image), { autoOrient: false });
    switch (format) {
      case "png":
        return pipeline.png().bytes();
      case "webp":
        return pipeline.webp({ quality: 80 }).bytes();
      case "jpeg":
        return pipeline.jpeg({ quality: 75 }).bytes();
    }
  });

// Pillow's ((v + 128) >> 8 + v + 128) >> 8, which divides by 255 with rounding.
const div255 = (v: number) => {
  const t = v + 128;
  return ((t >> 8) + t) >> 8;
};

// Pillow's RGBA -> RGBa: each colour channel multiplied by alpha / 255.
export const premultiply = (image: Rgba): Rgba => {
  const data = new Uint8Array(image.data);
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] ?? 0;
    for (let k = 0; k < 3; k += 1) {
      data[i + k] = div255((data[i + k] ?? 0) * alpha);
    }
  }
  return { ...image, data };
};

// Pillow's RGBa -> RGBA: each colour channel divided by alpha / 255, clipped, where alpha is neither 0 nor 255.
export const unpremultiply = (image: Rgba): Rgba => {
  const data = new Uint8Array(image.data);
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] ?? 0;
    if (alpha === 0 || alpha === 255) {
      continue;
    }
    for (let k = 0; k < 3; k += 1) {
      data[i + k] = Math.min(
        255,
        Math.floor((255 * (data[i + k] ?? 0)) / alpha),
      );
    }
  }
  return { ...image, data };
};

// Pillow's paste of the image onto white through its own alpha, which leaves every pixel opaque.
export const flattenOnWhite = (image: Rgba): Rgba => {
  const data = new Uint8Array(image.data);
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] ?? 0;
    for (let k = 0; k < 3; k += 1) {
      data[i + k] = div255(255 * (255 - alpha) + (data[i + k] ?? 0) * alpha);
    }
    data[i + 3] = 255;
  }
  return { ...image, data };
};

// Python's round(x) for a float: to the nearest whole number, an exact tie going to the even one.
export const pyRound = (x: number) => {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff > 0.5) {
    return floor + 1;
  }
  if (diff < 0.5) {
    return floor;
  }
  return floor % 2 === 0 ? floor : floor + 1;
};
