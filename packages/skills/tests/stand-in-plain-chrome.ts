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
      params: Schema.Struct({
        url: Schema.optionalKey(Schema.String),
        behavior: Schema.optionalKey(Schema.String),
      }),
      sessionId: Schema.optionalKey(Schema.String),
    }),
  ),
  { onExcessProperty: "ignore" },
);

if (process.env["STAND_IN_IGNORES_TERM"] === "1") {
  process.on("SIGTERM", () => {});
  fs.writeFileSync(path.join(flag("user-data-dir") ?? "", "ignores-term"), "");
}

if (process.env["STAND_IN_DIES"] === "1") {
  process.stderr.write("libnss3.so: cannot open shared object file\n");
  process.exit(127);
}

let url = "about:blank";
let reads = 0;
let downloads = "default";
const CHECK = {
  title: "Just a moment...",
  status: 403,
  loaded: true,
  text: "Wait",
};
const ARTICLE = {
  title: "An article",
  status: 200,
  loaded: true,
  text: "The text of the article.",
};
const HALF = { ...ARTICLE, loaded: false, text: "The text" };
const shown = () => {
  reads += 1;
  switch (new URL(url).pathname) {
    case "/check":
      return CHECK;
    case "/passes":
      return reads < 2 ? CHECK : ARTICLE;
    case "/slow":
      return reads < 3 ? HALF : ARTICLE;
    case "/endless":
      return HALF;
    case "/empty":
      return { title: "", status: 200, loaded: true, text: "" };
    default:
      return ARTICLE;
  }
};
const saveFile = () => {
  const folder = path.join(process.env["HOME"] ?? "", "Downloads");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "report.csv"), "a,b\n");
};
interface Params {
  readonly url?: string;
  readonly behavior?: string;
}
// A call without a result here gets no answer.
const results: Readonly<Record<string, (params: Params) => unknown>> = {
  "Browser.setDownloadBehavior": ({ behavior = "" }) => {
    downloads = behavior;
    return {};
  },
  "Target.createTarget": () => ({ targetId: "tab" }),
  "Target.attachToTarget": () => ({ sessionId: "session" }),
  "Target.closeTarget": () => ({ success: true }),
  "Page.navigate": ({ url: to = "" }) => {
    url = to;
    reads = 0;
    const frameId = "frame";
    switch (new URL(to).pathname) {
      case "/dead":
        return { frameId, errorText: "net::ERR_NAME_NOT_RESOLVED" };
      case "/file":
        if (downloads !== "deny") {
          saveFile();
        }
        return { frameId, errorText: "net::ERR_ABORTED", isDownload: true };
      case "/hangs":
        return undefined;
      default:
        return { frameId };
    }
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
      const result = results[method]?.(params);
      if (result !== undefined) {
        socket.send(JSON.stringify({ id, result }));
      }
    },
  },
});
