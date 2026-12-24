// A stand-in for a D-Bus message bus on a Unix socket, for tests: it accepts SASL EXTERNAL, answers Hello, and
// answers every other method call from a handler, whatever service the call names. Both the session bus and the
// accessibility bus can be this one socket, because GetAddress can answer with its own address.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  decodeMessage,
  encodeMessage,
  MessageType,
  messageLength,
  Variant,
} from "../src/browser-and-computer-use/lib/dbus-wire.ts";
import type {
  DBusValue,
  Message,
} from "../src/browser-and-computer-use/lib/dbus-wire.ts";

export type Answer =
  | { readonly signature: string; readonly body: ReadonlyArray<DBusValue> }
  | { readonly error: string; readonly message: string };

export interface Call {
  readonly destination: string;
  readonly path: string;
  readonly interface: string;
  readonly member: string;
  readonly body: ReadonlyArray<DBusValue>;
}

export interface FakeBus {
  readonly address: string;
  readonly calls: Array<Call>;
  readonly stop: () => void;
}

export const fakeBus = (
  handler: (call: Call, bus: { readonly address: string }) => Answer,
): FakeBus => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "fake-bus-"));
  const socketFile = path.join(folder, "bus");
  const address = `unix:path=${socketFile},guid=0123456789abcdef0123456789abcdef`;
  const calls: Array<Call> = [];
  let clients = 0;
  interface Client {
    buffer: Uint8Array;
    binary: boolean;
    name: string;
    serial: number;
    unsent: Uint8Array;
  }
  // A socket takes only a part of a write when many replies wait at once. The rest goes out when it drains.
  const send = (
    socket: { readonly write: (bytes: Uint8Array) => number },
    client: Client,
    bytes: Uint8Array,
  ) => {
    const all = new Uint8Array(client.unsent.length + bytes.length);
    all.set(client.unsent);
    all.set(bytes, client.unsent.length);
    client.unsent = all.slice(Math.max(socket.write(all), 0));
  };
  const states = new Map<object, Client>();
  const server = Bun.listen({
    unix: socketFile,
    socket: {
      open: (socket) => {
        clients += 1;
        states.set(socket, {
          buffer: new Uint8Array(0),
          binary: false,
          name: `:1.${String(clients)}`,
          serial: 0,
          unsent: new Uint8Array(0),
        });
      },
      drain: (socket) => {
        const client = states.get(socket);
        if (client !== undefined && client.unsent.length > 0) {
          send(socket, client, new Uint8Array(0));
        }
      },
      data: (socket, data) => {
        const client = states.get(socket);
        if (client === undefined) {
          return;
        }
        const joined = new Uint8Array(client.buffer.length + data.length);
        joined.set(client.buffer);
        joined.set(data, client.buffer.length);
        client.buffer = joined;
        while (!client.binary) {
          const end = client.buffer.indexOf(0x0a);
          if (end === -1) {
            return;
          }
          const line = new TextDecoder()
            .decode(client.buffer.subarray(0, end))
            .replace(/^\0/, "")
            .trim();
          client.buffer = client.buffer.slice(end + 1);
          if (line.startsWith("AUTH EXTERNAL")) {
            socket.write("OK 0123456789abcdef0123456789abcdef\r\n");
          } else if (line === "NEGOTIATE_UNIX_FD") {
            socket.write("AGREE_UNIX_FD\r\n");
          } else if (line === "BEGIN") {
            client.binary = true;
          } else {
            socket.write("ERROR\r\n");
          }
        }
        for (;;) {
          const length = messageLength(client.buffer);
          if (length === undefined || client.buffer.length < length) {
            return;
          }
          const message = decodeMessage(client.buffer.slice(0, length));
          client.buffer = client.buffer.slice(length);
          if (message.type !== MessageType.methodCall) {
            continue;
          }
          const call: Call = {
            destination: message.fields.destination ?? "",
            path: message.fields.path ?? "",
            interface: message.fields.interface ?? "",
            member: message.fields.member ?? "",
            body: message.body,
          };
          const answer: Answer =
            call.member === "Hello" &&
            call.destination === "org.freedesktop.DBus"
              ? { signature: "s", body: [client.name] }
              : (() => {
                  calls.push(call);
                  try {
                    return handler(call, { address });
                  } catch (error) {
                    return {
                      error: "org.freedesktop.DBus.Error.Failed",
                      message: String(error),
                    };
                  }
                })();
          client.serial += 1;
          const reply: Message =
            "error" in answer
              ? {
                  type: MessageType.error,
                  flags: 0,
                  serial: client.serial,
                  fields: {
                    errorName: answer.error,
                    replySerial: message.serial,
                    destination: client.name,
                    sender: "org.freedesktop.DBus",
                    signature: "s",
                  },
                  body: [answer.message],
                }
              : {
                  type: MessageType.methodReturn,
                  flags: 0,
                  serial: client.serial,
                  fields: {
                    replySerial: message.serial,
                    destination: client.name,
                    sender: "org.freedesktop.DBus",
                    signature: answer.signature,
                  },
                  body: answer.body,
                };
          send(socket, client, encodeMessage(reply));
        }
      },
      close: (socket) => {
        states.delete(socket);
      },
    },
  });
  return {
    address,
    calls,
    stop: () => {
      server.stop(true);
      fs.rmSync(folder, { recursive: true, force: true });
    },
  };
};

// One node of an AT-SPI tree: its role, name, children's paths, and what it offers.
export interface Node {
  readonly role: string;
  readonly name?: string;
  readonly children?: ReadonlyArray<string>;
  readonly actions?: ReadonlyArray<string>;
  readonly uri?: string;
  // What DoAction answers, true unless given.
  readonly done?: boolean;
}

export const ROOT = "/org/a11y/atspi/accessible/root";
export const ABSENT = "/org/a11y/atspi/null";

// A handler that serves AT-SPI trees, one per bus name, with the registry's root listing each application. Every
// path a tree names belongs to that tree's bus name, ABSENT among children too, as Chrome sends it.
export const atspi =
  (
    applications: ReadonlyArray<{
      readonly bus: string;
      readonly pid: number;
      readonly root: string;
      readonly nodes: Readonly<Record<string, Node>>;
    }>,
    pressed: Array<string> = [],
  ) =>
  (call: Call, bus: { readonly address: string }): Answer => {
    if (call.member === "GetAddress") {
      return { signature: "s", body: [bus.address] };
    }
    if (call.member === "GetConnectionUnixProcessID") {
      const app = applications.find((one) => one.bus === call.body[0]);
      return app === undefined
        ? {
            error: "org.freedesktop.DBus.Error.NameHasNoOwner",
            message: `no ${JSON.stringify(call.body[0])}`,
          }
        : { signature: "u", body: [app.pid] };
    }
    if (call.destination === "org.a11y.atspi.Registry" && call.path === ROOT) {
      if (call.member === "GetChildren") {
        return {
          signature: "a(so)",
          body: [applications.map((app) => [app.bus, app.root])],
        };
      }
      if (call.member === "GetRoleName") {
        return { signature: "s", body: ["desktop frame"] };
      }
    }
    const app = applications.find((one) => one.bus === call.destination);
    const node = app?.nodes[call.path];
    if (app === undefined || node === undefined) {
      return {
        error: "org.freedesktop.DBus.Error.UnknownObject",
        message: `no ${call.path}`,
      };
    }
    const property = call.body[1];
    switch (call.member) {
      case "GetChildren":
        return {
          signature: "a(so)",
          body: [(node.children ?? []).map((child) => [app.bus, child])],
        };
      case "GetRoleName":
        return { signature: "s", body: [node.role] };
      case "Get":
        if (property === "Name") {
          return { signature: "v", body: [new Variant("s", node.name ?? "")] };
        }
        if (property === "NActions" && node.actions !== undefined) {
          return {
            signature: "v",
            body: [new Variant("i", node.actions.length)],
          };
        }
        break;
      case "GetName": {
        const index = call.body[0];
        const name =
          typeof index === "number" ? node.actions?.[index] : undefined;
        if (name !== undefined) {
          return { signature: "s", body: [name] };
        }
        break;
      }
      case "DoAction":
        pressed.push(call.path);
        return { signature: "b", body: [node.done ?? true] };
      case "GetAttributeValue":
        if (node.uri !== undefined) {
          return { signature: "s", body: [node.uri] };
        }
        break;
    }
    return {
      error: "org.freedesktop.DBus.Error.UnknownMethod",
      message: `no ${call.member} on ${call.path}`,
    };
  };
