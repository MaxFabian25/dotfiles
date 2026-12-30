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
        background: Schema.optionalKey(Schema.Boolean),
        newWindow: Schema.optionalKey(Schema.Boolean),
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

// Like Chrome, it has a helper with the same flags, which it ends itself. The helper leaves a file when it gets a signal.
const helper = Bun.spawn([
  "sh",
  "-c",
  'trap "touch \\"$HOME/helper-signalled\\"" TERM; for _ in $(seq 36000); do sleep 0.1; done',
  "helper",
  `--user-data-dir=${flag("user-data-dir") ?? ""}`,
]);
if (process.env["STAND_IN_IGNORES_TERM"] !== "1") {
  process.on("SIGTERM", () => {
    setTimeout(() => {
      helper.kill("SIGKILL");
      process.exit(0);
    }, 400);
  });
}

let url = "about:blank";
let reads = 0;
let blips = 0;
let downloads = "default";
const CHECK = {
  title: "Just a moment...",
  status: 403,
  type: "text/html",
  loaded: true,
  text: "Wait",
};
const ARTICLE = {
  title: "An article",
  status: 200,
  type: "text/html",
  loaded: true,
  text: "The text of the article. ".repeat(40),
};
const HALF = {
  ...ARTICLE,
  loaded: false,
  text: "The text of the article. ".repeat(24),
};
// Like Chrome, it opens a draft for a page that jumps to a mailto: address, unless the profile blocks such addresses.
const mailBlocked = () => {
  const file = path.join(flag("user-data-dir") ?? "", "Default/Preferences");
  return (
    fs.existsSync(file) &&
    fs.readFileSync(file, "utf8").includes('"url_blocklist":["mailto:*"]')
  );
};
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
    case "/late":
      return reads < 5 ? { ...ARTICLE, text: "Loading" } : ARTICLE;
    case "/mails":
      if (!mailBlocked()) {
        fs.writeFileSync(
          path.join(process.env["HOME"] ?? "", "mail-draft"),
          "",
        );
        return ARTICLE;
      }
      return {
        ...ARTICLE,
        url: "chrome-error://chromewebdata/",
        text: "This page is blocked",
      };
    case "/gone":
      return { ...ARTICLE, status: 404 };
    case "/moves":
      return {
        ...ARTICLE,
        url: "chrome-error://chromewebdata/",
        text: "This site can’t be reached",
      };
    case "/empty":
      return {
        ...ARTICLE,
        title: "",
        type: "application/pdf",
        text: "",
      };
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
  readonly background?: boolean;
  readonly newWindow?: boolean;
}
// A call without a result here gets no answer.
const results: Readonly<Record<string, (params: Params) => unknown>> = {
  "Browser.setDownloadBehavior": ({ behavior = "" }) => {
    downloads = behavior;
    return {};
  },
  // On macOS, Chrome comes to the front for a window that isn't opened in the background.
  "Target.createTarget": ({ background, newWindow }) => {
    if (background !== true || newWindow !== true) {
      fs.writeFileSync(path.join(process.env["HOME"] ?? "", "in-front"), "");
    }
    return { targetId: "tab" };
  },
  "Target.attachToTarget": () => ({ sessionId: "session" }),
  "Target.closeTarget": () => ({ success: true }),
  "Page.navigate": ({ url: to = "" }) => {
    url = to;
    reads = 0;
    const frameId = "frame";
    switch (new URL(to).pathname) {
      case "/dead":
        return { frameId, errorText: "net::ERR_NAME_NOT_RESOLVED" };
      case "/blips":
        blips += 1;
        return blips === 1
          ? { frameId, errorText: "net::ERR_CONNECTION_CLOSED" }
          : { frameId };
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
