// AT-SPI over the session's accessibility bus, as approve_attach and atspi_do reached it with jeepney: one
// connection to the session bus to ask org.a11y.Bus for the accessibility bus's address, and one to that bus.
import { Effect } from "effect";
import type { Scope } from "effect";
import {
  asList,
  asNumber,
  asString,
  connect,
  sessionBusAddress,
  unvariant,
} from "./dbus-connection.ts";
import type {
  CallError,
  DBusConnection,
  DBusConnectionError,
} from "./dbus-connection.ts";
import type { DBusValue } from "./dbus-wire.ts";

// A node: the bus name of the application that holds it, and its object path.
export type Node = readonly [string, string];

export const REGISTRY_ROOT: Node = [
  "org.a11y.atspi.Registry",
  "/org/a11y/atspi/accessible/root",
];
export const ACCESSIBLE = "org.a11y.atspi.Accessible";
export const ACTION = "org.a11y.atspi.Action";

export const openAccessibilityBus = (
  environment: Readonly<Record<string, string | undefined>>,
): Effect.Effect<DBusConnection, CallError, Scope.Scope> =>
  Effect.gen(function* () {
    const session = yield* connect(yield* sessionBusAddress(environment));
    const [address] = yield* session.call({
      destination: "org.a11y.Bus",
      path: "/org/a11y/bus",
      interface: "org.a11y.Bus",
      member: "GetAddress",
    });
    return yield* connect(yield* asString(address));
  });

export interface Atspi {
  readonly call: (
    node: Node,
    iface: string,
    method: string,
    signature?: string,
    body?: ReadonlyArray<DBusValue>,
  ) => Effect.Effect<ReadonlyArray<DBusValue>, CallError>;
  // org.freedesktop.DBus.Properties.Get's value.
  readonly property: (
    node: Node,
    iface: string,
    key: string,
  ) => Effect.Effect<DBusValue, CallError>;
  readonly roleName: (node: Node) => Effect.Effect<string, CallError>;
  // The accessible name, "" where it has none.
  readonly name: (node: Node) => Effect.Effect<string, CallError>;
  // GetChildren's list, absent children included.
  readonly children: (
    node: Node,
  ) => Effect.Effect<ReadonlyArray<Node>, CallError>;
  // The process that owns a bus name.
  readonly busPid: (name: string) => Effect.Effect<number, CallError>;
}

const toNode = (value: DBusValue): Effect.Effect<Node, DBusConnectionError> =>
  Effect.gen(function* () {
    const pair = yield* asList(value);
    return [yield* asString(pair[0]), yield* asString(pair[1])] as const;
  });

export const atspi = (bus: DBusConnection): Atspi => {
  const call: Atspi["call"] = (node, iface, method, signature, body) =>
    bus.call({
      destination: node[0],
      path: node[1],
      interface: iface,
      member: method,
      ...(signature === undefined ? {} : { signature }),
      ...(body === undefined ? {} : { body }),
    });
  const property: Atspi["property"] = (node, iface, key) =>
    Effect.flatMap(
      call(node, "org.freedesktop.DBus.Properties", "Get", "ss", [iface, key]),
      ([value]) => unvariant(value),
    );
  return {
    call,
    property,
    roleName: (node) =>
      Effect.flatMap(call(node, ACCESSIBLE, "GetRoleName"), ([role]) =>
        asString(role),
      ),
    name: (node) =>
      Effect.map(property(node, ACCESSIBLE, "Name"), (value) =>
        typeof value === "string" ? value : "",
      ),
    children: (node) =>
      Effect.gen(function* () {
        const [list] = yield* call(node, ACCESSIBLE, "GetChildren");
        const items = yield* asList(list);
        return yield* Effect.forEach(items, toNode, { concurrency: 1 });
      }),
    busPid: (name) =>
      Effect.flatMap(
        bus.call({
          destination: "org.freedesktop.DBus",
          path: "/org/freedesktop/DBus",
          interface: "org.freedesktop.DBus",
          member: "GetConnectionUnixProcessID",
          signature: "s",
          body: [name],
        }),
        ([pid]) => asNumber(pid),
      ),
  };
};
