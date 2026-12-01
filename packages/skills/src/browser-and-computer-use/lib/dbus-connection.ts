// A D-Bus client for one connection to a message bus over a Unix socket, as jeepney's blocking connection was:
// it authenticates with SASL EXTERNAL, says Hello, and sends method calls, each waiting for its own reply.
// Signals and calls the bus sends this connection are read and dropped, as jeepney dropped them with no filter.
import { Duration, Effect, Option, Schema } from "effect";
import type { Scope } from "effect";
import {
  decodeMessage,
  encodeMessage,
  MessageType,
  messageLength,
  Variant,
} from "./dbus-wire.ts";
import type { DBusValue, Message } from "./dbus-wire.ts";

// The connection failed, or a reply did not fit what the call expected.
export class DBusConnectionError extends Schema.TaggedError<
  DBusConnectionError,
  { readonly brand: unique symbol }
>()("DBusConnectionError", { message: Schema.String }) {}

// The bus or the called service answered with an error, such as org.freedesktop.DBus.Error.UnknownMethod.
export class DBusErrorReply extends Schema.TaggedError<
  DBusErrorReply,
  { readonly brand: unique symbol }
>()("DBusErrorReply", {
  errorName: Schema.String,
  message: Schema.String,
}) {}

export interface MethodCall {
  readonly destination: string;
  readonly path: string;
  readonly interface: string;
  readonly member: string;
  readonly signature?: string;
  readonly body?: ReadonlyArray<DBusValue>;
}

export type CallError = DBusErrorReply | DBusConnectionError;

export interface DBusConnection {
  readonly uniqueName: string;
  readonly call: (
    request: MethodCall,
  ) => Effect.Effect<ReadonlyArray<DBusValue>, CallError>;
}

const AUTH_TIMEOUT = Duration.seconds(1); // jeepney's auth_timeout

const unescape = (value: string) =>
  value.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );

// The socket to reach for a bus address, such as unix:path=/run/user/1000/bus or unix:abstract=/tmp/dbus-x,guid=y.
// The first unix address with a path or an abstract name wins, as in jeepney.
export const socketPath = (address: string) => {
  for (const one of address.split(";")) {
    const colon = one.indexOf(":");
    if (colon === -1 || one.slice(0, colon) !== "unix") {
      continue;
    }
    const pairs = new Map(
      one
        .slice(colon + 1)
        .split(",")
        .map((pair) => {
          const equals = pair.indexOf("=");
          return [
            pair.slice(0, equals),
            unescape(pair.slice(equals + 1)),
          ] as const;
        }),
    );
    const abstract = pairs.get("abstract");
    if (abstract !== undefined) {
      return Option.some(`\0${abstract}`);
    }
    const path = pairs.get("path");
    if (path !== undefined) {
      return Option.some(path);
    }
  }
  return Option.none<string>();
};

const BUS = {
  destination: "org.freedesktop.DBus",
  path: "/org/freedesktop/DBus",
  interface: "org.freedesktop.DBus",
} as const;

const failure = (message: string) => new DBusConnectionError({ message });

const describeError = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

interface Pending {
  readonly done: (message: Message) => void;
  readonly fail: (error: DBusConnectionError) => void;
}

// What one connection holds between the socket's callbacks and the calls waiting on it.
class Wire {
  readonly pending = new Map<number, Pending>();
  serial = 0;
  closed: DBusConnectionError | undefined;
  buffer = new Uint8Array(0);
  authenticated = false;
  onLine: ((line: string) => void) | undefined;
  queued: Array<Uint8Array> = [];
  write: (bytes: Uint8Array) => number = () => 0;

  shut(reason: DBusConnectionError) {
    if (this.closed !== undefined) {
      return;
    }
    this.closed = reason;
    for (const waiting of this.pending.values()) {
      waiting.fail(reason);
    }
    this.pending.clear();
    this.onLine?.("");
  }

  send(bytes: Uint8Array) {
    if (this.queued.length > 0) {
      this.queued.push(bytes);
      return;
    }
    const sent = this.write(bytes);
    if (sent < bytes.length) {
      this.queued = [bytes.subarray(Math.max(sent, 0))];
    }
  }

  drain() {
    while (this.queued.length > 0) {
      const next = this.queued[0] ?? new Uint8Array(0);
      const sent = this.write(next);
      if (sent < next.length) {
        this.queued[0] = next.subarray(Math.max(sent, 0));
        return;
      }
      this.queued.shift();
    }
  }

  take(data: Uint8Array) {
    const joined = new Uint8Array(this.buffer.length + data.length);
    joined.set(this.buffer);
    joined.set(data, this.buffer.length);
    this.buffer = joined;
    if (!this.authenticated) {
      const end = this.buffer.indexOf(0x0a);
      if (end !== -1) {
        const line = new TextDecoder().decode(this.buffer.subarray(0, end + 1));
        this.buffer = this.buffer.slice(end + 1);
        this.onLine?.(line);
      }
      return;
    }
    for (;;) {
      const length = messageLength(this.buffer);
      if (length === undefined || this.buffer.length < length) {
        return;
      }
      const bytes = this.buffer.slice(0, length);
      this.buffer = this.buffer.slice(length);
      let message: Message;
      try {
        message = decodeMessage(bytes);
      } catch (error) {
        this.shut(
          failure(
            `the bus sent a message this cannot read: ${describeError(error)}`,
          ),
        );
        return;
      }
      const replyTo = message.fields.replySerial;
      if (
        replyTo !== undefined &&
        (message.type === MessageType.methodReturn ||
          message.type === MessageType.error)
      ) {
        const waiting = this.pending.get(replyTo);
        this.pending.delete(replyTo);
        waiting?.done(message);
      }
    }
  }

  call(request: MethodCall) {
    return Effect.callback<ReadonlyArray<DBusValue>, CallError>((resume) => {
      if (this.closed !== undefined) {
        resume(Effect.fail(this.closed));
        return;
      }
      this.serial += 1;
      const mine = this.serial;
      let bytes: Uint8Array;
      try {
        bytes = encodeMessage({
          type: MessageType.methodCall,
          flags: 0,
          serial: mine,
          fields: {
            path: request.path,
            interface: request.interface,
            member: request.member,
            destination: request.destination,
            ...(request.signature === undefined
              ? {}
              : { signature: request.signature }),
          },
          body: request.body ?? [],
        });
      } catch (error) {
        resume(
          Effect.fail(
            failure(
              `${request.member} cannot carry its arguments: ${describeError(error)}`,
            ),
          ),
        );
        return;
      }
      this.pending.set(mine, {
        done: (message) => {
          if (message.type === MessageType.error) {
            const [text] = message.body;
            resume(
              Effect.fail(
                new DBusErrorReply({
                  errorName: message.fields.errorName ?? "unknown error",
                  message: typeof text === "string" ? text : "",
                }),
              ),
            );
            return;
          }
          resume(Effect.succeed(message.body));
        },
        fail: (error) => {
          resume(Effect.fail(error));
        },
      });
      this.send(bytes);
      return Effect.sync(() => {
        this.pending.delete(mine);
      });
    });
  }
}

const AUTH = (uid: number) =>
  new TextEncoder().encode(
    `\0AUTH EXTERNAL ${Buffer.from(String(uid)).toString("hex")}\r\n`,
  );

// Connects to the bus at an address, authenticates as this process's user, and says Hello. The connection
// closes with its scope.
export const connect = (
  address: string,
): Effect.Effect<DBusConnection, DBusConnectionError, Scope.Scope> =>
  Effect.gen(function* () {
    const path = socketPath(address);
    if (Option.isNone(path)) {
      return yield* failure(`no unix socket in the bus address ${address}`);
    }
    const wire = new Wire();
    const socket = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: (signal) => {
          signal.addEventListener("abort", () => {
            wire.shut(failure("the connection was abandoned"));
          });
          return Bun.connect({
            unix: path.value,
            socket: {
              data: (_socket, data) => {
                wire.take(data);
              },
              drain: () => {
                wire.drain();
              },
              close: () => {
                wire.shut(failure("the bus closed the connection"));
              },
              error: (_socket, error) => {
                wire.shut(
                  failure(`the bus connection failed: ${error.message}`),
                );
              },
            },
          });
        },
        catch: (error) =>
          failure(
            `cannot reach the bus at ${address}: ${describeError(error)}`,
          ),
      }),
      (open) =>
        Effect.sync(() => {
          open.end();
          wire.shut(failure("the connection is closed"));
        }),
    );
    wire.write = (bytes) => socket.write(bytes);
    const line = yield* Effect.callback<string>((resume) => {
      wire.onLine = (text) => {
        resume(Effect.succeed(text));
      };
      wire.send(AUTH(process.getuid?.() ?? 0));
    }).pipe(Effect.timeoutOption(AUTH_TIMEOUT));
    wire.onLine = undefined;
    if (Option.isNone(line) || !line.value.startsWith("OK ")) {
      return yield* wire.closed ??
        failure(
          Option.match(line, {
            onNone: () =>
              `the bus at ${address} did not answer the authentication`,
            onSome: (text) =>
              `the bus at ${address} refused the authentication: ${text.trim()}`,
          }),
        );
    }
    wire.send(new TextEncoder().encode("BEGIN\r\n"));
    wire.authenticated = true;
    wire.take(new Uint8Array(0));
    const [name] = yield* wire
      .call({ ...BUS, member: "Hello" })
      .pipe(
        Effect.mapError((error) =>
          failure(`the bus refused Hello: ${error.message}`),
        ),
      );
    if (typeof name !== "string") {
      return yield* failure("the bus answered Hello without a name");
    }
    return {
      uniqueName: name,
      call: (request: MethodCall) => wire.call(request),
    } satisfies DBusConnection;
  });

// The session bus's address, from DBUS_SESSION_BUS_ADDRESS as jeepney read it.
export const sessionBusAddress = (
  environment: Readonly<Record<string, string | undefined>>,
) => {
  const address = environment["DBUS_SESSION_BUS_ADDRESS"];
  return address === undefined
    ? Effect.fail(
        failure(
          "DBUS_SESSION_BUS_ADDRESS is not set, so the session bus cannot be found",
        ),
      )
    : Effect.succeed(address);
};

// Readers for the values of a reply, failing when a reply does not have the expected shape.
const shape = (what: string) => failure(`a reply did not hold ${what}`);

export const asString = (value: DBusValue | undefined) =>
  typeof value === "string"
    ? Effect.succeed(value)
    : Effect.fail(shape("a string"));

export const asNumber = (value: DBusValue | undefined) =>
  typeof value === "number"
    ? Effect.succeed(value)
    : Effect.fail(shape("a number"));

export const asBoolean = (value: DBusValue | undefined) =>
  typeof value === "boolean"
    ? Effect.succeed(value)
    : Effect.fail(shape("a boolean"));

export const asList = (value: DBusValue | undefined) =>
  Array.isArray(value)
    ? Effect.succeed<ReadonlyArray<DBusValue>>(value)
    : Effect.fail(shape("a list"));

export const unvariant = (value: DBusValue | undefined) =>
  value instanceof Variant
    ? Effect.succeed(value.value)
    : Effect.fail(shape("a variant"));
