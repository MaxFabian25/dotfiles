import * as fs from "node:fs";
import * as path from "node:path";
import { Schema } from "effect";

// A stand-in for the Chrome that plain_page starts: it takes Chrome's flags and answers the calls that load and read a
// page. The address's path says what the page does.
const flag = (name: string) =>
  process.argv
    .find((argument) => argument.startsWith(`--${name}=`))
    ?.slice(name.length + 3);

// oxlint-disable-next-line anti-slop/require-excess-property-error -- a call holds more than this stand-in reads
const readCall = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Finite,
      method: Schema.String,
      params: Schema.Struct({ url: Schema.optionalKey(Schema.String) }),
      sessionId: Schema.optionalKey(Schema.String),
    }),
  ),
  { onExcessProperty: "ignore" },
);

if (process.env["STAND_IN_IGNORES_TERM"] === "1") {
  process.on("SIGTERM", () => {});
  fs.writeFileSync(path.join(flag("user-data-dir") ?? "", "ignores-term"), "");
}

let url = "about:blank";
let reads = 0;
const CHECK = { title: "Just a moment...", status: 403, text: "Wait" };
const ARTICLE = {
  title: "An article",
  status: 200,
  text: "The text of the article.",
};
const shown = () => {
  reads += 1;
  switch (new URL(url).pathname) {
    case "/check":
      return CHECK;
    case "/passes":
      return reads < 2 ? CHECK : ARTICLE;
    case "/empty":
      return { title: "", status: 200, text: "" };
    default:
      return ARTICLE;
  }
};
const results: Readonly<Record<string, (to?: string) => unknown>> = {
  "Target.createTarget": () => ({ targetId: "tab" }),
  "Target.attachToTarget": () => ({ sessionId: "session" }),
  "Target.closeTarget": () => ({ success: true }),
  "Page.navigate": (to = "") => {
    url = to;
    reads = 0;
    return to.endsWith("/dead")
      ? { frameId: "frame", errorText: "net::ERR_NAME_NOT_RESOLVED" }
      : { frameId: "frame" };
  },
  "Runtime.evaluate": () => ({
    result: { type: "string", value: JSON.stringify({ url, ...shown() }) },
  }),
};

const port = Number(flag("remote-debugging-port"));
Bun.serve<undefined>({
  hostname: "127.0.0.1",
  port,
  fetch: (request, serving) =>
    new URL(request.url).pathname === "/json/version"
      ? Response.json({
          Browser: "Chrome/159",
          webSocketDebuggerUrl: `ws://127.0.0.1:${String(port)}/devtools`,
        })
      : serving.upgrade(request, { data: undefined })
        ? undefined
        : new Response("not found", { status: 404 }),
  websocket: {
    message: (socket, message) => {
      const { id, method, params } = readCall(String(message));
      socket.send(
        JSON.stringify({ id, result: results[method]?.(params.url) }),
      );
    },
  },
});
