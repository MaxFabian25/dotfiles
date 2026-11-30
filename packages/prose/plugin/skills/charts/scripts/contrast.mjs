#!/usr/bin/env node
// Measure WCAG contrast between colours as drawn.
//
// Usage:
//   contrast.mjs FG BG [FG BG ...]      each pair, foreground first
//   contrast.mjs --bg BG FG [FG ...]    several foregrounds on one background
// Options:
//   --page COLOUR   what a translucent background sits on (default white)
//   --min RATIO     exit 1 when any pair falls below RATIO, such as 4.5 or 3
//   --json          print one JSON object per pair
//
// Colours: #rgb, #rgba, #rrggbb, #rrggbbaa, rgb()/rgba(), hsl()/hsla(),
// oklch(), white, black, and transparent. A foreground with alpha is composited
// over its background, and a background with alpha over the page, the way a
// browser draws them, before the ratio is measured. oklch() colours outside sRGB
// are clipped, which can differ slightly from a browser's gamut mapping.
//
// Ratios are shown truncated, never rounded up, because WCAG gives no credit for
// rounding: 4.499:1 fails 4.5:1.
//
// Runs on Node.js 22 or later and on Bun, with no dependencies.

import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const PROG = "contrast.mjs";
const USAGE = `usage: ${PROG} [-h] [--bg BG] [--page PAGE] [--min MINIMUM] [--json] colours [colours ...]`;

const NAMED = {
  white: [1, 1, 1, 1],
  black: [0, 0, 0, 1],
  transparent: [0, 0, 0, 0],
};
const FUNCTION = /^(rgba?|hsla?|oklch)\((.*)\)$/;
const SPACE =
  "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const FLOAT =
  /^[+-]?(?:(?:\d(?:_?\d)*)?\.\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?|\d(?:_?\d)*\.?(?:[eE][+-]?\d(?:_?\d)*)?|inf(?:inity)?|nan)$/i;

export class ColourError extends Error {}

const strip = (text) =>
  text.replace(new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, "gu"), "");

/** Python's float(): decimal, exponent, underscores, inf and nan, nothing else. */
const toFloat = (token) => {
  const text = strip(token);
  if (!FLOAT.test(text)) {
    throw new ColourError(`could not convert string to float: '${token}'`);
  }
  const lower = text.toLowerCase().replace(/^\+/, "");
  if (/^-?inf/.test(lower)) return lower.startsWith("-") ? -Infinity : Infinity;
  if (lower.endsWith("nan")) return NaN;
  return Number(text.replace(/_/g, ""));
};

/** The remainder with the divisor's sign, as Python's % gives it. */
const modulo = (value, divisor) => ((value % divisor) + divisor) % divisor;
/** Python's min(1.0, max(0.0, value)), which turns NaN into 0 where Math.max would keep it. */
const clamp = (value) => {
  const low = value > 0 ? value : 0;
  return low < 1 ? low : 1;
};

const parseAlpha = (token) =>
  token.endsWith("%") ? toFloat(token.slice(0, -1)) / 100 : toFloat(token);

const splitArguments = (body) => {
  let alpha = null;
  let channels = body;
  const slash = body.indexOf("/");
  if (slash >= 0) {
    channels = body.slice(0, slash);
    alpha = strip(body.slice(slash + 1));
  }
  const parts = strip(channels)
    .split(new RegExp(`[${SPACE},]+`, "u"))
    .filter(Boolean);
  if (alpha === null && parts.length === 4) alpha = parts.pop();
  return [parts, alpha];
};

export const encode = (linear) =>
  linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;

export const linearise = (channel) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;

const oklchToSrgb = (lightness, chroma, hue) => {
  const radians = (hue * Math.PI) / 180;
  const a = chroma * Math.cos(radians);
  const b = chroma * Math.sin(radians);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((c) => encode(clamp(c)));
};

// Python's colorsys.hls_to_rgb, with hue, lightness and saturation from 0 to 1.
const hueChannel = (m1, m2, turn) => {
  const hue = modulo(turn, 1);
  if (hue < 1 / 6) return m1 + (m2 - m1) * hue * 6;
  if (hue < 0.5) return m2;
  if (hue < 2 / 3) return m1 + (m2 - m1) * (2 / 3 - hue) * 6;
  return m1;
};
const hlsToRgb = (hue, light, saturation) => {
  if (saturation === 0) return [light, light, light];
  const m2 =
    light <= 0.5
      ? light * (1 + saturation)
      : light + saturation - light * saturation;
  const m1 = 2 * light - m2;
  return [
    hueChannel(m1, m2, hue + 1 / 3),
    hueChannel(m1, m2, hue),
    hueChannel(m1, m2, hue - 1 / 3),
  ];
};

const withoutSuffix = (text, suffix) =>
  suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;

/** A colour as [r, g, b, alpha], each from 0 to 1. */
export const parseColour = (text) => {
  const value = strip(text).toLowerCase();
  if (Object.hasOwn(NAMED, value)) return NAMED[value];
  if (value.startsWith("#")) {
    let digits = value.slice(1);
    if (digits.length === 3 || digits.length === 4) {
      digits = [...digits].map((d) => d + d).join("");
    }
    if (![6, 8].includes(digits.length) || !/^[0-9a-f]+$/.test(digits)) {
      throw new ColourError(`not a hex colour: ${text}`);
    }
    const channels = [];
    for (let i = 0; i < digits.length; i += 2) {
      channels.push(parseInt(digits.slice(i, i + 2), 16) / 255);
    }
    if (channels.length === 3) channels.push(1);
    return channels;
  }
  const match = FUNCTION.exec(value);
  if (!match) throw new ColourError(`unrecognised colour: ${text}`);
  const [, kind, body] = match;
  const [parts, alphaToken] = splitArguments(body);
  if (parts.length !== 3)
    throw new ColourError(`expected three channels: ${text}`);
  const alpha = alphaToken ? parseAlpha(alphaToken) : 1;
  let rgb;
  if (kind.startsWith("rgb")) {
    rgb = parts.map((p) =>
      p.endsWith("%") ? toFloat(p.slice(0, -1)) / 100 : toFloat(p) / 255,
    );
  } else if (kind.startsWith("hsl")) {
    const hue = modulo(toFloat(withoutSuffix(parts[0], "deg")), 360) / 360;
    const [saturation, light] = parts
      .slice(1)
      .map((p) => toFloat(p.replace(/%+$/, "")) / 100);
    rgb = hlsToRgb(hue, light, saturation);
  } else {
    const lightness = parts[0].endsWith("%")
      ? toFloat(parts[0].slice(0, -1)) / 100
      : toFloat(parts[0]);
    const chroma = parts[1].endsWith("%")
      ? toFloat(parts[1].slice(0, -1)) * 0.004
      : toFloat(parts[1]);
    const hue =
      parts[2] === "none" ? 0 : toFloat(withoutSuffix(parts[2], "deg"));
    rgb = oklchToSrgb(lightness, chroma, hue);
  }
  return [...rgb.map(clamp), clamp(alpha)];
};

const over = (top, below) => {
  const alpha = top[3];
  return [0, 1, 2].map((i) => alpha * top[i] + (1 - alpha) * below[i]);
};

const luminance = (rgb) => {
  const [r, g, b] = rgb.map(linearise);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** The WCAG contrast ratio of FG drawn on BG, which is drawn on PAGE. */
export const contrast = (fg, bg, page = "white") => {
  const pageRgb = over(parseColour(page), [1, 1, 1]);
  const bgRgb = over(parseColour(bg), pageRgb);
  const fgRgb = over(parseColour(fg), bgRgb);
  const [high, low] = [luminance(fgRgb), luminance(bgRgb)].sort(
    (x, y) => y - x,
  );
  return (high + 0.05) / (low + 0.05);
};

export const truncate = (ratio) => (Math.floor(ratio * 100) / 100).toFixed(2);

/** A number as Python's format(value, "g") writes it. */
export const formatG = (value) => {
  if (!Number.isFinite(value))
    return Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
  if (value === 0) return Object.is(value, -0) ? "-0" : "0";
  const [mantissa, exponentText] = value.toExponential(5).split("e");
  const exponent = Number(exponentText);
  const trim = (digits) =>
    digits.includes(".") ? digits.replace(/\.?0+$/, "") : digits;
  if (exponent >= -4 && exponent < 6) return trim(value.toFixed(5 - exponent));
  const sign = exponent < 0 ? "-" : "+";
  return `${trim(mantissa)}e${sign}${String(Math.abs(exponent)).padStart(2, "0")}`;
};

/** A float as Python's repr() writes it, for the JSON output. */
const pythonFloat = (value) => {
  const text = String(value);
  return /^-?\d+$/.test(text) ? `${text}.0` : text;
};

class UsageError extends Error {}

const parseArgs = (argv) => {
  const options = {
    bg: null,
    page: "white",
    minimum: null,
    json: false,
    colours: [],
  };
  const valued = { "--bg": "bg", "--page": "page", "--min": "minimum" };
  const flags = ["--bg", "--page", "--min", "--json", "--help"];
  let onlyPositional = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (
      onlyPositional ||
      !arg.startsWith("-") ||
      arg === "-" ||
      /^-\d|^-\.\d/.test(arg)
    ) {
      options.colours.push(arg);
      continue;
    }
    if (arg === "--") {
      onlyPositional = true;
      continue;
    }
    if (arg === "-h") return { help: true };
    const [name, inline] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, null];
    const matches = flags.filter((flag) => flag.startsWith(name));
    const flag = flags.includes(name)
      ? name
      : matches.length === 1
        ? matches[0]
        : null;
    if (!name.startsWith("--") || flag === null) {
      throw new UsageError(
        matches.length > 1
          ? `ambiguous option: ${name} could match ${matches.join(", ")}`
          : `unrecognized arguments: ${arg}`,
      );
    }
    if (flag === "--help") return { help: true };
    if (flag === "--json") {
      if (inline !== null)
        throw new UsageError(
          `argument --json: ignored explicit argument '${inline}'`,
        );
      options.json = true;
      continue;
    }
    let value = inline;
    if (value === null) {
      i += 1;
      value = argv[i];
      if (
        value === undefined ||
        (value.startsWith("-") && !/^-\d|^-\.\d/.test(value))
      ) {
        throw new UsageError(`argument ${flag}: expected one argument`);
      }
    }
    if (flag === "--min") {
      try {
        options.minimum = toFloat(value);
      } catch {
        throw new UsageError(`argument --min: invalid float value: '${value}'`);
      }
    } else {
      options[valued[flag]] = value;
    }
  }
  if (options.colours.length === 0) {
    throw new UsageError("the following arguments are required: colours");
  }
  return options;
};

const fail = (message) => {
  process.stderr.write(`${USAGE}\n${PROG}: error: ${message}\n`);
  return 2;
};

export const main = (argv) => {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) return fail(error.message);
    throw error;
  }
  if (args.help) {
    process.stdout.write(
      `${USAGE}\n\nMeasure WCAG contrast between colours.\n`,
    );
    return 0;
  }
  let pairs;
  if (args.bg) {
    pairs = args.colours.map((fg) => [fg, args.bg]);
  } else if (args.colours.length % 2) {
    return fail("give colours in FG BG pairs, or one background with --bg");
  } else {
    pairs = [];
    for (let i = 0; i < args.colours.length; i += 2) {
      pairs.push([args.colours[i], args.colours[i + 1]]);
    }
  }
  let failed = false;
  const lines = [];
  for (const [fg, bg] of pairs) {
    let ratio;
    try {
      ratio = contrast(fg, bg, args.page);
    } catch (error) {
      if (error instanceof ColourError) {
        process.stdout.write(lines.join(""));
        return fail(error.message);
      }
      throw error;
    }
    const textOk = ratio >= 4.5;
    const marksOk = ratio >= 3;
    const below = args.minimum !== null && ratio < args.minimum;
    failed = failed || below;
    if (args.json) {
      const fields = [
        `"fg": ${JSON.stringify(fg)}`,
        `"bg": ${JSON.stringify(bg)}`,
        `"ratio": ${pythonFloat(Number(ratio.toFixed(4)))}`,
        `"text": ${textOk}`,
        `"large_text_and_marks": ${marksOk}`,
        `"below_min": ${below}`,
      ];
      lines.push(`{${fields.join(", ")}}\n`);
    } else {
      const verdict = `text 4.5 ${textOk ? "pass" : "FAIL"}, marks and large text 3 ${marksOk ? "pass" : "FAIL"}`;
      const flag = below ? `  below --min ${formatG(args.minimum)}` : "";
      lines.push(`${fg} on ${bg}: ${truncate(ratio)}:1  ${verdict}${flag}\n`);
    }
  }
  process.stdout.write(lines.join(""));
  return failed ? 1 : 0;
};

const invokedDirectly = () => {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return basename(process.argv[1]) === PROG;
  }
};

if (invokedDirectly()) process.exitCode = main(process.argv.slice(2));
