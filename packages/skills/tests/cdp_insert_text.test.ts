import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CdpClient } from "@dotfiles/platform";
import { Effect, Layer, Predicate } from "effect";
import { recordingStdio } from "../src/lib/cli.ts";
import { Processes } from "../src/lib/processes.ts";
import { LISTS_SOCKETS, standInChrome } from "./stand-in-chrome.ts";
import { main } from "../src/browser-and-computer-use/scripts/cdp_insert_text.ts";

interface Page {
  readonly targets: ReadonlyArray<{
    type: string;
    url: string;
    targetId: string;
  }>;
  readonly focus: string; // what the focus script answers
  readonly keeps: boolean; // whether the field keeps the inserted text
}

// A stand-in for Chrome's browser socket that records each message it gets.
const fakeChrome = (page: Page) => {
  const received: Array<Record<string, unknown>> = [];
  let value = "";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, self) {
      return self.upgrade(request)
        ? undefined
        : new Response("upgrade required", { status: 426 });
    },
    websocket: {
      message(socket, raw) {
        const message: unknown = JSON.parse(String(raw));
        if (!Predicate.isObject(message)) {
          return;
        }
        const record = Object.fromEntries(Object.entries(message));
        received.push(record);
        const params = Predicate.isObject(record["params"])
          ? Object.fromEntries(Object.entries(record["params"]))
          : {};
        const reply = (result: unknown) => {
          socket.send(JSON.stringify({ id: record["id"], result }));
        };
        // An event between the calls, which the client must skip.
        socket.send(
          JSON.stringify({ method: "Target.targetCreated", params: {} }),
        );
        switch (record["method"]) {
          case "Target.getTargets":
            reply({ targetInfos: page.targets });
            break;
          case "Target.attachToTarget":
            reply({ sessionId: "S1" });
            break;
          case "Runtime.evaluate": {
            const expression = String(params["expression"]);
            reply({
              result: {
                type: "string",
                value: expression.includes("el.focus()") ? page.focus : value,
              },
            });
            break;
          }
          case "Input.insertText":
            value = page.keeps ? String(params["text"]) : "";
            reply({});
            break;
          default:
            reply({});
        }
      },
    },
  });
  return { server, received };
};

let profile = "";
let chrome: ReturnType<typeof fakeChrome> | undefined;

beforeEach(() => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-insert-"));
  // A Chrome that was never switched on.
  fs.writeFileSync(path.join(profile, "Local State"), "{}");
});

afterEach(async () => {
  await chrome?.server.stop(true);
  chrome = undefined;
  fs.rmSync(profile, { recursive: true, force: true });
});

const TAB = { type: "page", url: "https://example.com/login", targetId: "T1" };

const insert = (
  page: Page,
  stdin: string,
  extra: ReadonlyArray<string> = [],
) => {
  chrome = fakeChrome(page);
  fs.writeFileSync(
    path.join(profile, "DevToolsActivePort"),
    `${String(chrome.server.port)}\n/devtools/browser/abc\n`,
  );
  const stdio = recordingStdio();
  return Effect.runPromise(
    main(
      [
        "--url-prefix",
        "https://example.com/",
        "--field",
        "^Email",
        "--profile",
        profile,
        ...extra,
      ],
      Effect.succeed(stdin),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(stdio.layer, CdpClient.layer, Processes.layer),
      ),
    ),
  ).then((code) => ({
    code,
    out: stdio.text("out"),
    err: stdio.text("err"),
    received: chrome?.received ?? [],
  }));
};

test("puts the text in the one field and says only that it holds it", async () => {
  const run = await insert(
    { targets: [TAB], focus: "focused", keeps: true },
    "s3cret\r\n",
  );
  expect(run).toMatchObject({
    code: 0,
    out: "field: focused\nfield holds the text: True\n",
    err: `cdp_insert_text: remote debugging is off in ${profile}: it was off already\n`,
  });
  expect(run.out).not.toContain("s3cret");
  const methods = run.received.map((message) => [
    message["method"],
    message["sessionId"],
  ]);
  expect(methods).toEqual([
    ["Target.getTargets", undefined],
    ["Target.attachToTarget", undefined],
    ["Runtime.evaluate", "S1"],
    ["Input.insertText", "S1"],
    ["Runtime.evaluate", "S1"],
    ["Target.detachFromTarget", undefined],
  ]);
  const inserted = run.received[3]?.["params"];
  expect(inserted).toEqual({ text: "s3cret" });
});

test("attaches only to a page tab under the prefix", async () => {
  const run = await insert(
    {
      targets: [
        { type: "page", url: "https://other.example/", targetId: "T2" },
        { type: "iframe", url: "https://example.com/frame", targetId: "T3" },
      ],
      focus: "focused",
      keeps: true,
    },
    "x",
  );
  expect(run).toMatchObject({ code: 1, out: "tabs matching the prefix: 0\n" });
  const two = await insert(
    {
      targets: [TAB, { ...TAB, targetId: "T4" }],
      focus: "focused",
      keeps: true,
    },
    "x",
  );
  expect(two).toMatchObject({ code: 1, out: "tabs matching the prefix: 2\n" });
});

test("stops when no single field matches", async () => {
  const run = await insert(
    { targets: [TAB], focus: "fields: 2", keeps: true },
    "x",
  );
  expect(run).toMatchObject({ code: 1, out: "field: fields: 2\n" });
  expect(
    run.received.some((message) => message["method"] === "Input.insertText"),
  ).toBe(false);
});

test("exits 2 when the field does not hold the text afterwards", async () => {
  const run = await insert(
    { targets: [TAB], focus: "focused", keeps: false },
    "x",
  );
  expect(run).toMatchObject({
    code: 2,
    out: "field: focused\nfield holds the text: False\n",
  });
});

test.skipIf(!LISTS_SOCKETS)(
  "switches remote debugging off at the end, also when the text did not go in",
  async () => {
    const folder = path.join(profile, "stand-in");
    const standIn = standInChrome(folder);
    const stdio = recordingStdio();
    const code = await Effect.runPromise(
      main(
        [
          "--url-prefix",
          "https://example.com/",
          "--field",
          "x",
          "--profile",
          folder,
        ],
        Effect.succeed("text"),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(stdio.layer, CdpClient.layer, Processes.layer),
        ),
      ),
    );
    expect([code, stdio.text("out")]).toEqual([
      1,
      "tabs matching the prefix: 0\n",
    ]);
    expect(stdio.text("err")).toBe(
      `cdp_insert_text: remote debugging is off in ${folder}: read back as off, and the port refuses connections\n`,
    );
    expect(standIn.savedOn()).toBe(false);
  },
);

test("exits 5 when the text is in and the setting could not be read back as off", async () => {
  fs.writeFileSync(path.join(profile, "Local State"), "{");
  const run = await insert(
    { targets: [TAB], focus: "focused", keeps: true },
    "x",
  );
  expect(run.code).toBe(5);
  expect(run.out).toEndWith("field holds the text: True\n");
  expect(run.err).toContain(`remote debugging is STILL ON in ${profile}: `);
  fs.rmSync(path.join(profile, "Local State"));
  const nothingRead = await insert(
    { targets: [TAB], focus: "focused", keeps: true },
    "x",
  );
  expect(nothingRead.code).toBe(5);
  expect(nothingRead.err).toContain(
    `remote debugging may still be on in ${profile}: `,
  );
});

test("needs text on standard input", async () => {
  const run = await insert(
    { targets: [TAB], focus: "focused", keeps: true },
    "\n\r\n",
  );
  expect(run).toMatchObject({
    code: 1,
    out: "",
    err: "no text on standard input\n",
  });
  expect(run.received).toEqual([]);
});

test("needs --url-prefix and --field", async () => {
  const stdio = recordingStdio();
  const code = await Effect.runPromise(
    main(["--profile", profile], Effect.succeed("x")).pipe(
      Effect.provide(
        Layer.mergeAll(stdio.layer, CdpClient.layer, Processes.layer),
      ),
    ),
  );
  expect(code).toBe(2);
  expect(stdio.text("err")).toEndWith(
    "cdp_insert_text.mjs: error: the following arguments are required: --url-prefix, --field\n",
  );
});

test("wraps its help as Python's argparse did", async () => {
  // textwrap breaks a line after the hyphen in "aria-label".
  const stdio = recordingStdio();
  const code = await Effect.runPromise(
    main(["--help"], Effect.succeed("")).pipe(
      Effect.provide(
        Layer.mergeAll(stdio.layer, CdpClient.layer, Processes.layer),
      ),
    ),
  );
  expect(code).toBe(0);
  expect(stdio.text("out")).toContain(
    [
      "  --field FIELD         regular expression for the field's placeholder, aria-",
      "                        label, name or id",
    ].join("\n"),
  );
});

const runAt = (port: string, wait = "180") => {
  fs.writeFileSync(
    path.join(profile, "DevToolsActivePort"),
    `${port}\n/devtools/browser/x\n`,
  );
  const stdio = recordingStdio();
  return Effect.runPromise(
    main(
      [
        "--url-prefix",
        "https://example.com/",
        "--field",
        "x",
        "--profile",
        profile,
        "--wait",
        wait,
      ],
      Effect.succeed("x"),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(stdio.layer, CdpClient.layer, Processes.layer),
      ),
    ),
  ).then((code) => ({ code, err: stdio.text("err") }));
};

test("says why it could not connect", async () => {
  const closed = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = String(closed.port);
  await closed.stop(true);
  const refused = await runAt(port);
  expect(refused.code).toBe(1);
  expect(refused.err).toStartWith("cdp_insert_text: connect: ");
  fs.rmSync(path.join(profile, "DevToolsActivePort"));
  const missing = await Effect.runPromise(
    main(
      [
        "--url-prefix",
        "https://example.com/",
        "--field",
        "x",
        "--profile",
        profile,
      ],
      Effect.succeed("x"),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          recordingStdio().layer,
          CdpClient.layer,
          Processes.layer,
        ),
      ),
    ),
  );
  expect(missing).toBe(1);
});

test("waits --wait seconds for the user to allow the connection", async () => {
  // A Chrome asking "Allow remote debugging?" holds the socket's upgrade until the user answers.
  const silent = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  try {
    const started = performance.now();
    const run = await runAt(String(silent.port), "1");
    expect(run.code).toBe(1);
    expect(run.err).toContain("did not open within 1s");
    expect(performance.now() - started).toBeLessThan(4000);
  } finally {
    silent.stop(true);
  }
});

const insertAt = (prefix: string, url: string) =>
  insert(
    { targets: [{ ...TAB, url }], focus: "focused", keeps: true },
    "s3cret",
    ["--url-prefix", prefix],
  );

test.each([
  ["https://example.com", "https://example.com.evil.test/login"],
  ["https://example.com", "https://example.community/login"],
  ["https://example.com", "https://example.com@evil.test/login"],
  ["https://example.com", "https://example.com:8443/login"],
  ["https://example.com", "https://example.com./login"],
])("%s does not reach %s", async (prefix, url) => {
  const run = await insertAt(prefix, url);
  expect(run).toMatchObject({ code: 1, out: "tabs matching the prefix: 0\n" });
  expect(run.received.map((message) => message["method"])).not.toContain(
    "Input.insertText",
  );
});

test.each([
  ["https://example.com", "https://example.com/login"],
  ["https://EXAMPLE.com:443/log", "https://example.com/login"],
  ["https://example.com/login?next=", "https://example.com/login?next=/a"],
  ["http://localhost:3000", "http://localhost:3000/login"],
])("%s still reaches %s", async (prefix, url) => {
  expect((await insertAt(prefix, url)).code).toBe(0);
});

test.each([
  ["example.com", TAB.url],
  ["localhost:3000", "http://localhost:3000/login"],
  ["blob:https://example.com", "blob:https://example.com.evil.test/1f0c"],
  ["file:///home/me/", "file:///home/me/form.html"],
  ["chrome://settings", "chrome://settings/passwords"],
])("refuses %s, which is no whole web address", async (prefix, url) => {
  const run = await insertAt(prefix, url);
  expect(run).toMatchObject({ code: 1, out: "", received: [] });
  expect(run.err).toContain("--url-prefix must be a whole web address");
});
