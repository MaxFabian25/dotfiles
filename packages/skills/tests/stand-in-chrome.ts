import * as fs from "node:fs";
import * as path from "node:path";
import { Schema } from "effect";

const readCall = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({ id: Schema.Finite, method: Schema.String }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
  { onExcessProperty: "error" },
);

// A stand-in for a running Chrome whose user switched on remote debugging, without a browser: a profile folder with
// Chrome's own files, and a DevTools port that answers the calls that open the inspect page. Pressing the setting
// there does what Chrome does: it closes the port, cuts every connection, and saves the change a little later. A Chrome
// whose prompt is cancelled answers each connection as a real one does when the user presses Cancel, and one whose
// prompt is left unanswered keeps each connection waiting.
export const standInChrome = (
  folder: string,
  answers: ReadonlyArray<string> = ["pressed"],
  prompt: "allowed" | "cancelled" | "unanswered" = "allowed",
) => {
  const route = "/devtools/browser/stand-in";
  const called: Array<string> = [];
  const silent = new Set<string>();
  const tabs: Array<Record<string, string>> = [];
  let prompts = 0;
  // As Chrome does, it puts a finished file in place, so that nobody reads a half-written one.
  const save = (on: boolean) => {
    const file = path.join(folder, "Local State");
    fs.writeFileSync(
      `${file}.new`,
      JSON.stringify({
        devtools: { remote_debugging: { "user-enabled": on } },
      }),
    );
    fs.renameSync(`${file}.new`, file);
  };
  const left = [...answers];
  const results: Readonly<Record<string, () => unknown>> = {
    "Target.getTargets": () => ({ targetInfos: tabs }),
    "Target.createTarget": () => ({ targetId: "inspect" }),
    "Target.attachToTarget": () => ({ sessionId: "session" }),
    "Runtime.evaluate": () => ({
      result: { type: "string", value: left.shift() ?? "pressed" },
    }),
  };
  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0, // a prompt waits for the user however long that takes
    fetch: (request, serving) => {
      if (new URL(request.url).pathname !== route) {
        return new Response("not found", { status: 404 });
      }
      prompts += 1;
      if (prompt === "unanswered") {
        return Promise.withResolvers<Response>().promise;
      }
      return prompt === "cancelled" ||
        !serving.upgrade(request, { data: undefined })
        ? new Response("", { status: 403 })
        : undefined;
    },
    websocket: {
      message(ws, message) {
        const { id, method } = readCall(String(message));
        called.push(method);
        if (silent.has(method)) {
          return;
        }
        if (
          method === "Runtime.evaluate" &&
          (left[0] ?? "pressed") === "pressed"
        ) {
          void server.stop(true);
          setTimeout(() => {
            save(false);
          }, 300);
          return;
        }
        ws.send(JSON.stringify({ id, result: results[method]?.() ?? {} }));
      },
    },
  });
  fs.mkdirSync(folder, { recursive: true });
  save(true);
  fs.symlinkSync(
    `host-${String(process.pid)}`,
    path.join(folder, "SingletonLock"),
  );
  const portFile = path.join(folder, "DevToolsActivePort");
  fs.writeFileSync(portFile, `${String(server.port)}\n${route}`);
  return {
    portFile,
    port: server.port ?? 0,
    called,
    silent, // the calls that get no answer
    tabs, // the open tabs, none at first
    // How many connections asked to get in. Chrome shows the user a prompt for each.
    prompts: () => prompts,
    savedOn: () =>
      fs
        .readFileSync(path.join(folder, "Local State"), "utf8")
        .includes('"user-enabled":true'),
    // A client of the port that stays open until it is closed, as another task's would.
    connect: async () => {
      const other = new WebSocket(
        `ws://127.0.0.1:${String(server.port)}${route}`,
      );
      const { promise, resolve } = Promise.withResolvers<unknown>();
      other.addEventListener("open", resolve, { once: true });
      await promise;
      return other;
    },
    stop: () => server.stop(true),
  };
};

// The tests that list real sockets need the system's own tool for it.
export const LISTS_SOCKETS =
  process.platform === "darwin" ||
  (process.platform === "linux" && Bun.which("ss") !== null);
