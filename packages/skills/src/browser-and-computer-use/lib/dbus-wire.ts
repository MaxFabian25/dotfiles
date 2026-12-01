// The D-Bus wire format: type signatures, the marshalling of values, and whole messages, as the D-Bus
// specification's "Message Protocol" section defines them. Values travel as plain TypeScript values: numbers for
// the integer and double types (bigint for the 64-bit integers), booleans, strings for s, o and g, a Uint8Array
// for ay, an array for every other array and for a struct, a two-element array for a dict entry, and a Variant.
import { Schema } from "effect";

export class Variant {
  readonly signature: string;
  readonly value: DBusValue;
  constructor(signature: string, value: DBusValue) {
    this.signature = signature;
    this.value = value;
  }
}

export type DBusValue =
  | number
  | bigint
  | boolean
  | string
  | Uint8Array
  | Variant
  | ReadonlyArray<DBusValue>;

// A value that does not fit its signature, or bytes that are no D-Bus message.
export class WireError extends Schema.TaggedError<
  WireError,
  { readonly brand: unique symbol }
>()("WireError", { message: Schema.String }) {}

const wireError = (message: string) => new WireError({ message });

type Type =
  | { readonly kind: "basic"; readonly code: string }
  | { readonly kind: "array"; readonly element: Type }
  | { readonly kind: "struct"; readonly fields: ReadonlyArray<Type> }
  | { readonly kind: "dict"; readonly key: Type; readonly value: Type }
  | { readonly kind: "variant" };

const BASIC = "ybnqiuxtdsogh";
const ALIGN: Readonly<Record<string, number>> = {
  y: 1,
  b: 4,
  n: 2,
  q: 2,
  i: 4,
  u: 4,
  x: 8,
  t: 8,
  d: 8,
  s: 4,
  o: 4,
  g: 1,
  h: 4,
};

const alignment = (type: Type): number => {
  switch (type.kind) {
    case "basic":
      return ALIGN[type.code] ?? 1;
    case "array":
      return 4;
    case "struct":
    case "dict":
      return 8;
    case "variant":
      return 1;
  }
};

// The complete types a signature lists, in order.
export const parseSignature = (signature: string): ReadonlyArray<Type> => {
  let at = 0;
  const one = (): Type => {
    const code = signature[at];
    at += 1;
    if (code === undefined) {
      throw wireError(`signature ${signature} ends early`);
    }
    if (BASIC.includes(code)) {
      return { kind: "basic", code };
    }
    if (code === "v") {
      return { kind: "variant" };
    }
    if (code === "a") {
      if (signature[at] === "{") {
        at += 1;
        const key = one();
        const value = one();
        if (key.kind !== "basic" || signature[at] !== "}") {
          throw wireError(`signature ${signature} has a bad dict entry`);
        }
        at += 1;
        return { kind: "dict", key, value };
      }
      return { kind: "array", element: one() };
    }
    if (code === "(") {
      const fields: Array<Type> = [];
      while (signature[at] !== ")") {
        if (at >= signature.length) {
          throw wireError(`signature ${signature} has an open struct`);
        }
        fields.push(one());
      }
      at += 1;
      if (fields.length === 0) {
        throw wireError(`signature ${signature} has an empty struct`);
      }
      return { kind: "struct", fields };
    }
    throw wireError(
      `signature ${signature} holds the unknown type code ${code}`,
    );
  };
  const types: Array<Type> = [];
  while (at < signature.length) {
    types.push(one());
  }
  return types;
};

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder("utf-8", { fatal: true });

class Writer {
  private bytes = new Uint8Array(256);
  private view = new DataView(this.bytes.buffer);
  length = 0;

  private room(more: number) {
    if (this.length + more <= this.bytes.length) {
      return;
    }
    let size = this.bytes.length * 2;
    while (size < this.length + more) {
      size *= 2;
    }
    const grown = new Uint8Array(size);
    grown.set(this.bytes.subarray(0, this.length));
    this.bytes = grown;
    this.view = new DataView(grown.buffer);
  }

  pad(to: number) {
    const gap = (to - (this.length % to)) % to;
    this.room(gap);
    this.bytes.fill(0, this.length, this.length + gap);
    this.length += gap;
  }

  u8(value: number) {
    this.room(1);
    this.view.setUint8(this.length, value);
    this.length += 1;
  }

  u32(value: number) {
    this.pad(4);
    this.room(4);
    this.view.setUint32(this.length, value, true);
    this.length += 4;
  }

  setU32(at: number, value: number) {
    this.view.setUint32(at, value, true);
  }

  raw(data: Uint8Array) {
    this.room(data.length);
    this.bytes.set(data, this.length);
    this.length += data.length;
  }

  fixed(code: string, value: number | bigint) {
    const size = ALIGN[code] ?? 1;
    this.pad(size);
    this.room(size);
    const at = this.length;
    switch (code) {
      case "y":
        this.view.setUint8(at, Number(value));
        break;
      case "n":
        this.view.setInt16(at, Number(value), true);
        break;
      case "q":
        this.view.setUint16(at, Number(value), true);
        break;
      case "i":
        this.view.setInt32(at, Number(value), true);
        break;
      case "u":
      case "h":
        this.view.setUint32(at, Number(value), true);
        break;
      case "x":
        this.view.setBigInt64(at, BigInt(value), true);
        break;
      case "t":
        this.view.setBigUint64(at, BigInt(value), true);
        break;
      case "d":
        this.view.setFloat64(at, Number(value), true);
        break;
      default:
        throw wireError(`${code} is no fixed-size type`);
    }
    this.length += size;
  }

  done() {
    return this.bytes.slice(0, this.length);
  }
}

const mismatch = (type: Type, value: unknown) =>
  wireError(
    `${describe(type)} cannot hold ${value instanceof Uint8Array ? "bytes" : typeof value}`,
  );

const describe = (type: Type): string => {
  switch (type.kind) {
    case "basic":
      return type.code;
    case "variant":
      return "v";
    case "array":
      return `a${describe(type.element)}`;
    case "dict":
      return `a{${describe(type.key)}${describe(type.value)}}`;
    case "struct":
      return `(${type.fields.map(describe).join("")})`;
  }
};

const isList = (value: DBusValue): value is ReadonlyArray<DBusValue> =>
  Array.isArray(value);

const write = (out: Writer, type: Type, value: DBusValue): void => {
  switch (type.kind) {
    case "basic": {
      if (type.code === "b") {
        if (typeof value !== "boolean") {
          throw mismatch(type, value);
        }
        out.u32(value ? 1 : 0);
        return;
      }
      if (type.code === "s" || type.code === "o" || type.code === "g") {
        if (typeof value !== "string") {
          throw mismatch(type, value);
        }
        const bytes = utf8.encode(value);
        if (type.code === "g") {
          out.u8(bytes.length);
        } else {
          out.u32(bytes.length);
        }
        out.raw(bytes);
        out.u8(0);
        return;
      }
      if (typeof value !== "number" && typeof value !== "bigint") {
        throw mismatch(type, value);
      }
      out.fixed(type.code, value);
      return;
    }
    case "variant": {
      if (!(value instanceof Variant)) {
        throw mismatch(type, value);
      }
      const inner = parseSignature(value.signature);
      const [only] = inner;
      if (only === undefined || inner.length !== 1) {
        throw wireError(
          `a variant holds one complete type, not ${value.signature}`,
        );
      }
      write(out, { kind: "basic", code: "g" }, value.signature);
      write(out, only, value.value);
      return;
    }
    case "array":
    case "dict": {
      const element: Type =
        type.kind === "array"
          ? type.element
          : { kind: "struct", fields: [type.key, type.value] };
      out.u32(0);
      const lengthAt = out.length - 4;
      out.pad(alignment(element));
      const start = out.length;
      if (
        type.kind === "array" &&
        element.kind === "basic" &&
        element.code === "y" &&
        value instanceof Uint8Array
      ) {
        out.raw(value);
      } else {
        if (!isList(value)) {
          throw mismatch(type, value);
        }
        for (const item of value) {
          write(out, element, item);
        }
      }
      out.setU32(lengthAt, out.length - start);
      return;
    }
    case "struct": {
      if (!isList(value) || value.length !== type.fields.length) {
        throw mismatch(type, value);
      }
      out.pad(8);
      type.fields.forEach((field, index) => {
        write(out, field, value[index] ?? 0);
      });
      return;
    }
  }
};

// The body bytes of values under a signature, aligned as from the start of a message body.
export const marshal = (
  signature: string,
  values: ReadonlyArray<DBusValue>,
): Uint8Array => {
  const types = parseSignature(signature);
  if (types.length !== values.length) {
    throw wireError(
      `signature ${signature} takes ${String(types.length)} values, not ${String(values.length)}`,
    );
  }
  const out = new Writer();
  types.forEach((type, index) => {
    write(out, type, values[index] ?? 0);
  });
  return out.done();
};

class Reader {
  readonly view: DataView;
  readonly little: boolean;
  at: number;
  constructor(bytes: Uint8Array, little: boolean, at = 0) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.little = little;
    this.at = at;
  }

  pad(to: number) {
    this.at += (to - (this.at % to)) % to;
  }

  need(size: number) {
    if (this.at + size > this.view.byteLength) {
      throw wireError("a message ends before its last value");
    }
  }

  u8() {
    this.need(1);
    const value = this.view.getUint8(this.at);
    this.at += 1;
    return value;
  }

  u32() {
    this.pad(4);
    this.need(4);
    const value = this.view.getUint32(this.at, this.little);
    this.at += 4;
    return value;
  }

  text(length: number) {
    this.need(length + 1);
    const bytes = new Uint8Array(
      this.view.buffer,
      this.view.byteOffset + this.at,
      length,
    );
    this.at += length + 1;
    return fromUtf8.decode(bytes);
  }

  bytes(length: number) {
    this.need(length);
    const start = this.view.byteOffset + this.at;
    this.at += length;
    return new Uint8Array(this.view.buffer.slice(start, start + length));
  }

  fixed(code: string): number | bigint | boolean {
    const size = ALIGN[code] ?? 1;
    this.pad(size);
    this.need(size);
    const at = this.at;
    this.at += size;
    switch (code) {
      case "y":
        return this.view.getUint8(at);
      case "b":
        return this.view.getUint32(at, this.little) !== 0;
      case "n":
        return this.view.getInt16(at, this.little);
      case "q":
        return this.view.getUint16(at, this.little);
      case "i":
        return this.view.getInt32(at, this.little);
      case "u":
      case "h":
        return this.view.getUint32(at, this.little);
      case "x":
        return this.view.getBigInt64(at, this.little);
      case "t":
        return this.view.getBigUint64(at, this.little);
      case "d":
        return this.view.getFloat64(at, this.little);
      default:
        throw wireError(`${code} is no fixed-size type`);
    }
  }
}

const read = (input: Reader, type: Type): DBusValue => {
  switch (type.kind) {
    case "basic":
      if (type.code === "s" || type.code === "o") {
        return input.text(input.u32());
      }
      if (type.code === "g") {
        return input.text(input.u8());
      }
      return input.fixed(type.code);
    case "variant": {
      const signature = input.text(input.u8());
      const inner = parseSignature(signature);
      const [only] = inner;
      if (only === undefined || inner.length !== 1) {
        throw wireError(`a variant holds one complete type, not ${signature}`);
      }
      return new Variant(signature, read(input, only));
    }
    case "array":
    case "dict": {
      const element: Type =
        type.kind === "array"
          ? type.element
          : { kind: "struct", fields: [type.key, type.value] };
      const length = input.u32();
      input.pad(alignment(element));
      if (element.kind === "basic" && element.code === "y") {
        return input.bytes(length);
      }
      const end = input.at + length;
      const items: Array<DBusValue> = [];
      while (input.at < end) {
        items.push(read(input, element));
      }
      if (input.at !== end) {
        throw wireError("an array's items overrun its length");
      }
      return items;
    }
    case "struct": {
      input.pad(8);
      return type.fields.map((field) => read(input, field));
    }
  }
};

// The values of a body under its signature.
export const unmarshal = (
  signature: string,
  body: Uint8Array,
  little = true,
): ReadonlyArray<DBusValue> => {
  const input = new Reader(body, little);
  const values = parseSignature(signature).map((type) => read(input, type));
  if (input.at !== body.length) {
    throw wireError("a message body holds more than its signature");
  }
  return values;
};

export const MessageType = {
  methodCall: 1,
  methodReturn: 2,
  error: 3,
  signal: 4,
} as const;

// The flag that asks the bus not to wait for a reply.
export const NO_REPLY_EXPECTED = 1;

export interface Fields {
  readonly path?: string;
  readonly interface?: string;
  readonly member?: string;
  readonly errorName?: string;
  readonly replySerial?: number;
  readonly destination?: string;
  readonly sender?: string;
  readonly signature?: string;
}

export interface Message {
  readonly type: number;
  readonly flags: number;
  readonly serial: number;
  readonly fields: Fields;
  readonly body: ReadonlyArray<DBusValue>;
}

// Header field codes and the type each one's variant holds.
const FIELDS: ReadonlyArray<readonly [keyof Fields, number, string]> = [
  ["path", 1, "o"],
  ["interface", 2, "s"],
  ["member", 3, "s"],
  ["errorName", 4, "s"],
  ["replySerial", 5, "u"],
  ["destination", 6, "s"],
  ["sender", 7, "s"],
  ["signature", 8, "g"],
];

export const encodeMessage = (message: Message): Uint8Array => {
  const signature = message.fields.signature ?? "";
  const body = marshal(signature, message.body);
  const out = new Writer();
  out.raw(utf8.encode("l"));
  out.u8(message.type);
  out.u8(message.flags);
  out.u8(1);
  out.u32(body.length);
  out.u32(message.serial);
  const fields: Array<DBusValue> = [];
  for (const [key, code, type] of FIELDS) {
    const value = key === "signature" ? signature : message.fields[key];
    if (value !== undefined && !(key === "signature" && value === "")) {
      fields.push([code, new Variant(type, value)]);
    }
  }
  write(out, parseSignature("a(yv)")[0] ?? { kind: "variant" }, fields);
  out.pad(8);
  out.raw(body);
  return out.done();
};

// The length of the first message in bytes, once enough of it has arrived to tell.
export const messageLength = (bytes: Uint8Array): number | undefined => {
  if (bytes.length < 16) {
    return undefined;
  }
  const little = bytes[0] === 0x6c;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bodyLength = view.getUint32(4, little);
  const fieldsLength = view.getUint32(12, little);
  return Math.ceil((16 + fieldsLength) / 8) * 8 + bodyLength;
};

export const decodeMessage = (bytes: Uint8Array): Message => {
  const order = bytes[0];
  if (order !== 0x6c && order !== 0x42) {
    throw wireError("a message starts with no byte order mark");
  }
  const little = order === 0x6c;
  const input = new Reader(bytes, little);
  input.at = 1;
  const type = input.u8();
  const flags = input.u8();
  input.u8();
  const bodyLength = input.u32();
  const serial = input.u32();
  const raw = read(input, parseSignature("a(yv)")[0] ?? { kind: "variant" });
  const fields: Record<string, DBusValue> = {};
  if (isList(raw)) {
    for (const entry of raw) {
      if (isList(entry) && entry[1] instanceof Variant) {
        const known = FIELDS.find(([, code]) => code === entry[0]);
        if (known !== undefined) {
          fields[known[0]] = entry[1].value;
        }
      }
    }
  }
  input.pad(8);
  const body = bytes.subarray(input.at, input.at + bodyLength);
  const text = (key: keyof Fields) => {
    const value = fields[key];
    return typeof value === "string" ? { [key]: value } : {};
  };
  const replySerial = fields["replySerial"];
  const decoded: Fields = {
    ...text("path"),
    ...text("interface"),
    ...text("member"),
    ...text("errorName"),
    ...text("destination"),
    ...text("sender"),
    ...text("signature"),
    ...(typeof replySerial === "number" ? { replySerial } : {}),
  };
  return {
    type,
    flags,
    serial,
    fields: decoded,
    body: unmarshal(decoded.signature ?? "", body, little),
  };
};
