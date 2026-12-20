import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Option, Result } from "effect";
import {
  connect,
  DBusErrorReply,
  socketPath,
} from "../src/browser-and-computer-use/lib/dbus-connection.ts";
import {
  decodeMessage,
  encodeMessage,
  marshal,
  MessageType,
  unmarshal,
  Variant,
} from "../src/browser-and-computer-use/lib/dbus-wire.ts";
import { fakeBus } from "./dbus-fake-bus.ts";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const bytes = (text: string) => new TextEncoder().encode(text);

// The bytes jeepney 0.9 wrote for these messages, so the port's marshalling is held to the Python client's.
const JEEPNEY = {
  unlock:
    "6c0100017300000007000000c700000001016f00180000002f6f72672f667265656465736b746f702f73656372657473000000000000000002017300390000006f72672e676e6f6d652e6b657972696e672e496e7465726e616c556e737570706f727465644775696c7452696464656e496e74657266616365000000000000000301730018000000556e6c6f636b576974684d617374657250617373776f7264000000000000000006017300170000006f72672e667265656465736b746f702e736563726574730008016700096f286f6179617973290000290000002f6f72672f667265656465736b746f702f736563726574732f636f6c6c656374696f6e2f6c6f67696e000000230000002f6f72672f667265656465736b746f702f736563726574732f73657373696f6e2f7331000000000002000000707700000a000000746578742f706c61696e00",
  open: "6c01000115000000080000009000000001016f00180000002f6f72672f667265656465736b746f702f736563726574730000000000000000020173001e0000006f72672e667265656465736b746f702e5365637265742e536572766963650000030173000b0000004f70656e53657373696f6e000000000006017300170000006f72672e667265656465736b746f702e7365637265747300080167000273760005000000706c61696e000173000000000000000000",
  action:
    "6c01000104000000090000007700000001016f001c0000002f6f72672f613131792f61747370692f61636365737369626c652f310000000002017300150000006f72672e613131792e61747370692e416374696f6e0000000301730008000000446f416374696f6e000000000000000006017300040000003a312e3500000000080167000169000000000000",
  children:
    "6c020001370000000300000013000000050175000900000008016700056128736f290000000000002f00000000000000040000003a312e3500000000020000002f61000000000000040000003a312e3600000000060000002f6f72672f6200",
};

describe("the wire format", () => {
  test("a method call is the bytes jeepney sends", () => {
    expect(
      hex(
        encodeMessage({
          type: MessageType.methodCall,
          flags: 0,
          serial: 7,
          fields: {
            path: "/org/freedesktop/secrets",
            interface:
              "org.gnome.keyring.InternalUnsupportedGuiltRiddenInterface",
            member: "UnlockWithMasterPassword",
            destination: "org.freedesktop.secrets",
            signature: "o(oayays)",
          },
          body: [
            "/org/freedesktop/secrets/collection/login",
            [
              "/org/freedesktop/secrets/session/s1",
              new Uint8Array(0),
              bytes("pw"),
              "text/plain",
            ],
          ],
        }),
      ),
    ).toBe(JEEPNEY.unlock);
    expect(
      hex(
        encodeMessage({
          type: MessageType.methodCall,
          flags: 0,
          serial: 8,
          fields: {
            path: "/org/freedesktop/secrets",
            interface: "org.freedesktop.Secret.Service",
            member: "OpenSession",
            destination: "org.freedesktop.secrets",
            signature: "sv",
          },
          body: ["plain", new Variant("s", "")],
        }),
      ),
    ).toBe(JEEPNEY.open);
    expect(
      hex(
        encodeMessage({
          type: MessageType.methodCall,
          flags: 0,
          serial: 9,
          fields: {
            path: "/org/a11y/atspi/accessible/1",
            interface: "org.a11y.atspi.Action",
            member: "DoAction",
            destination: ":1.5",
            signature: "i",
          },
          body: [0],
        }),
      ),
    ).toBe(JEEPNEY.action);
  });

  test("a reply jeepney wrote reads back as its values", () => {
    const message = decodeMessage(Buffer.from(JEEPNEY.children, "hex"));
    expect(message.type).toBe(MessageType.methodReturn);
    expect(message.fields.replySerial).toBe(9);
    expect(message.body).toEqual([
      [
        [":1.5", "/a"],
        [":1.6", "/org/b"],
      ],
    ]);
    const call = decodeMessage(Buffer.from(JEEPNEY.unlock, "hex"));
    expect(call.fields.member).toBe("UnlockWithMasterPassword");
    expect(call.body[0]).toBe("/org/freedesktop/secrets/collection/login");
  });

  test("every type survives a round trip, big-endian bodies included", () => {
    const signature = "ybnqiuxtdsogva{sv}a(si)ab";
    const values = [
      255,
      true,
      -2,
      65535,
      -70000,
      4294967295,
      -(2n ** 62n),
      2n ** 63n,
      1.5,
      "s ø",
      "/o",
      "a(so)",
      new Variant("as", ["x", "y"]),
      [["k", new Variant("i", 3)]],
      [
        ["a", 1],
        ["b", 2],
      ],
      [],
    ];
    expect(unmarshal(signature, marshal(signature, values))).toEqual(values);
    // A big-endian sender's u32 7 followed by the string "hi".
    expect(
      unmarshal(
        "us",
        Uint8Array.from([0, 0, 0, 7, 0, 0, 0, 2, 104, 105, 0]),
        false,
      ),
    ).toEqual([7, "hi"]);
  });

  test("a value that does not fit its signature is refused", () => {
    expect(() => marshal("s", [5])).toThrow("s cannot hold number");
    expect(() => marshal("(ss)", [["one"]])).toThrow("cannot hold");
    expect(() => marshal("a", [[]])).toThrow("ends early");
    expect(() => unmarshal("s", Uint8Array.from([9, 0, 0, 0, 1]))).toThrow(
      "ends before",
    );
  });

  test("a bus address names its socket as jeepney read it", () => {
    expect(socketPath("unix:path=/run/user/1000/bus")).toEqual(
      Option.some("/run/user/1000/bus"),
    );
    expect(
      socketPath("tcp:host=x;unix:abstract=/tmp/dbus-a%2cb,guid=1"),
    ).toEqual(Option.some("\0/tmp/dbus-a,b"));
    expect(socketPath("tcp:host=x,port=1")).toEqual(Option.none());
  });
});

// The stand-in bus listens on a Unix socket, and D-Bus is a Linux and macOS route.
describe.skipIf(process.platform === "win32")("a connection", () => {
  test("calls a stand-in bus and tells an error reply from a failed connection", async () => {
    const bus = fakeBus((call) =>
      call.member === "Echo"
        ? { signature: "s", body: [`echo ${JSON.stringify(call.body[0])}`] }
        : { error: "org.example.Error.Nope", message: "no such thing" },
    );
    try {
      const [echo, nope, name] = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const connection = yield* connect(bus.address);
            const call = {
              destination: "org.example",
              path: "/",
              interface: "org.example",
            };
            const echoed = yield* connection.call({
              ...call,
              member: "Echo",
              signature: "s",
              body: ["hi"],
            });
            const refused = yield* Effect.result(
              connection.call({ ...call, member: "Other" }),
            );
            return [echoed, refused, connection.uniqueName] as const;
          }),
        ),
      );
      expect(echo).toEqual(['echo "hi"']);
      expect(name).toBe(":1.1");
      expect(Result.isFailure(nope)).toBe(true);
      if (Result.isFailure(nope)) {
        expect(nope.failure).toBeInstanceOf(DBusErrorReply);
        expect(nope.failure.message).toBe("no such thing");
        if (nope.failure instanceof DBusErrorReply) {
          expect(nope.failure.errorName).toBe("org.example.Error.Nope");
        }
      }
    } finally {
      bus.stop();
    }
  });

  test("a socket nobody listens on fails as a connection error", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.result(connect(`unix:path=${os.tmpdir()}/no-such-bus-socket`)),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("DBusConnectionError");
    }
  });
});

// A private dbus-daemon, the real bus program, on an abstract socket and on a path.
const DAEMON = Bun.which("dbus-daemon");
describe.skipIf(process.platform !== "linux" || DAEMON === null)(
  "a real dbus-daemon",
  () => {
    let folder = "";
    let stopDaemon = () => {};
    let address = "";
    beforeAll(async () => {
      folder = fs.mkdtempSync(path.join(os.tmpdir(), "dbus-test-"));
      const daemon = Bun.spawn(
        [
          DAEMON ?? "dbus-daemon",
          "--session",
          "--nofork",
          "--print-address=1",
          `--address=unix:path=${folder}/bus`,
        ],
        { stdout: "pipe", stderr: "ignore" },
      );
      stopDaemon = () => {
        daemon.kill();
      };
      const reader = daemon.stdout.getReader();
      let text = "";
      while (!text.includes("\n")) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        text += new TextDecoder().decode(chunk.value);
      }
      reader.releaseLock();
      address = text.trim();
    });
    afterAll(() => {
      stopDaemon();
      fs.rmSync(folder, { recursive: true, force: true });
    });

    test("says Hello, finds this process by its name, reads a property and gets an error reply", async () => {
      const [pid, features, missing] = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const connection = yield* connect(address);
            const bus = {
              destination: "org.freedesktop.DBus",
              path: "/org/freedesktop/DBus",
            };
            const [owner] = yield* connection.call({
              ...bus,
              interface: "org.freedesktop.DBus",
              member: "GetConnectionUnixProcessID",
              signature: "s",
              body: [connection.uniqueName],
            });
            const [got] = yield* connection.call({
              ...bus,
              interface: "org.freedesktop.DBus.Properties",
              member: "Get",
              signature: "ss",
              body: ["org.freedesktop.DBus", "Interfaces"],
            });
            const absent = yield* Effect.result(
              connection.call({
                destination: "org.example.Nobody",
                path: "/",
                interface: "org.example",
                member: "Anything",
              }),
            );
            return [owner, got, absent] as const;
          }),
        ),
      );
      expect(pid).toBe(process.pid);
      expect(features).toBeInstanceOf(Variant);
      expect(Result.isFailure(missing)).toBe(true);
      if (Result.isFailure(missing)) {
        expect(missing.failure).toBeInstanceOf(DBusErrorReply);
        if (missing.failure instanceof DBusErrorReply) {
          expect(missing.failure.errorName).toBe(
            "org.freedesktop.DBus.Error.ServiceUnknown",
          );
        }
      }
    });
  },
);
