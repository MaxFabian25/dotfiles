// RGB images for page_check's contact sheet: pdftoppm's PPM pages in, a PNG out through Bun.Image, which encodes
// and decodes but cannot paste one image onto another.

export interface Rgb {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array; // three bytes a pixel, row by row from the top
}

// A binary PPM (P6) with 8-bit samples, as pdftoppm writes by default.
export const readPpm = (bytes: Uint8Array): Rgb => {
  let offset = 0;
  const token = () => {
    for (;;) {
      while (
        offset < bytes.length &&
        /\s/.test(String.fromCharCode(bytes[offset] ?? 0))
      ) {
        offset += 1;
      }
      if (bytes[offset] !== 0x23) {
        break;
      }
      while (offset < bytes.length && bytes[offset] !== 0x0a) {
        offset += 1; // a comment runs to the end of its line
      }
    }
    const start = offset;
    while (
      offset < bytes.length &&
      !/\s/.test(String.fromCharCode(bytes[offset] ?? 0))
    ) {
      offset += 1;
    }
    return new TextDecoder().decode(bytes.subarray(start, offset));
  };
  const magic = token();
  const width = Number(token());
  const height = Number(token());
  const maximum = Number(token());
  offset += 1; // the one whitespace byte before the samples
  if (magic !== "P6" || maximum !== 255 || !(width > 0 && height > 0)) {
    throw new Error(`not an 8-bit binary PPM (${magic} ${String(maximum)})`);
  }
  const pixels = bytes.subarray(offset, offset + width * height * 3);
  if (pixels.length !== width * height * 3) {
    throw new Error("the PPM ends before its last pixel");
  }
  return { width, height, pixels };
};

// The images in a grid of at most `columns` columns on white, each cell as big as the largest image and `gap`
// pixels around and between them, each image at its cell's top left, as the Python page_check's Pillow sheet was.
export const composeSheet = (
  images: ReadonlyArray<Rgb>,
  most: number,
  gap: number,
): Rgb => {
  const columns = Math.min(most, images.length);
  const cellWidth = Math.max(...images.map((image) => image.width));
  const cellHeight = Math.max(...images.map((image) => image.height));
  const rows = Math.ceil(images.length / columns);
  const width = columns * cellWidth + (columns + 1) * gap;
  const height = rows * cellHeight + (rows + 1) * gap;
  const pixels = new Uint8Array(width * height * 3).fill(255);
  images.forEach((image, index) => {
    const left = gap + (index % columns) * (cellWidth + gap);
    const top = gap + Math.floor(index / columns) * (cellHeight + gap);
    for (let y = 0; y < image.height; y += 1) {
      const from = y * image.width * 3;
      pixels.set(
        image.pixels.subarray(from, from + image.width * 3),
        ((top + y) * width + left) * 3,
      );
    }
  });
  return { width, height, pixels };
};

// A top-down 24-bit BMP, which Bun.Image reads.
const bmp = (image: Rgb): Uint8Array => {
  const stride = Math.ceil((image.width * 3) / 4) * 4;
  const size = 54 + stride * image.height;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out[0] = 0x42;
  out[1] = 0x4d;
  view.setUint32(2, size, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, image.width, true);
  view.setInt32(22, -image.height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, stride * image.height, true);
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const from = (y * image.width + x) * 3;
      const to = 54 + y * stride + x * 3;
      out[to] = image.pixels[from + 2] ?? 0;
      out[to + 1] = image.pixels[from + 1] ?? 0;
      out[to + 2] = image.pixels[from] ?? 0;
    }
  }
  return out;
};

export const writePng = (image: Rgb): Promise<Uint8Array> =>
  new Bun.Image(bmp(image), { maxPixels: image.width * image.height + 1 })
    .png()
    .bytes();
