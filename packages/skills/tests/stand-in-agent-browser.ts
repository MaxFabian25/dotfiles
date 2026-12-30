// A stand-in for agent-browser that holds a real DevTools connection to a browser, from a process of its own for each
// session, as agent-browser's daemon does. Run it as agent-browser: --session NAME FLAGS... COMMAND... With
// STAND_IN_JOINS it finds that browser folder for --auto-connect, and with STAND_IN_WAITS its first command waits, as
// for an approval, and makes that file, and its close sends the script that called it another stop and waits too.
import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import { Predicate, Schema } from "effect";

const readCommand = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
  { onExcessProperty: "error" },
);

const VALUED = new Set(["--session", "--cdp"]);
const given = process.argv.slice(2);
const flags = new Map<string, string>();
const command: Array<string> = [];
for (let at = 0; at < given.length; at += 1) {
  const word = given[at] ?? "";
  if (VALUED.has(word)) {
    at += 1;
    flags.set(word, given[at] ?? "");
  } else if (!word.startsWith("--")) {
    command.push(word);
  }
}
const name = flags.get("--session") ?? "";
const folder = path.join(process.env["XDG_RUNTIME_DIR"] ?? "", "agent-browser");
const socket = path.join(folder, `${name}.sock`);
const pidFile = path.join(folder, `${name}.pid`);

const field = (value: unknown, key: string): unknown =>
  Predicate.isObject(value) ? Reflect.get(value, key) : undefined;

const address = () => {
  const exact = flags.get("--cdp");
  if (exact !== undefined) {
    return exact;
  }
  const [port = "", route = ""] = fs
    .readFileSync(
      path.join(process.env["STAND_IN_JOINS"] ?? "", "DevToolsActivePort"),
      "utf8",
    )
    .split("\n");
  return `ws://127.0.0.1:${port}${route}`;
};

// The session's process: one connection, and a socket that takes this script's later commands.
const serve = async (url: string) => {
  const chrome = new WebSocket(url);
  const opened = Promise.withResolvers<boolean>();
  chrome.addEventListener("open", () => {
    opened.resolve(true);
  });
  chrome.addEventListener("error", () => {
    opened.resolve(false);
  });
  if (!(await opened.promise)) {
    process.stdout.write("refused\n");
    return;
  }
  let last = 0;
  const waiting = new Map<number, (answer: unknown) => void>();
  chrome.addEventListener("message", ({ data }) => {
    const message = decodeJson(String(data));
    waiting.get(Number(field(message, "id")))?.(field(message, "result"));
  });
  chrome.addEventListener("close", () => {
    for (const answer of waiting.values()) {
      answer(undefined);
    }
  });
  const call = (method: string, params: unknown) => {
    last += 1;
    const { promise, resolve } = Promise.withResolvers<unknown>();
    waiting.set(last, resolve);
    chrome.send(JSON.stringify({ id: last, method, params }));
    return promise;
  };
  Bun.serve({
    unix: socket,
    fetch: async (request) => {
      const [verb = "", noun = "", value = ""] = readCommand(
        await request.text(),
      );
      if (verb === "close") {
        setTimeout(() => process.exit(0), 20);
        return Response.json({});
      }
      if (verb === "get") {
        return Response.json({ cdpUrl: url });
      }
      if (verb === "tab" && noun === "new") {
        const made = await call("Target.createTarget", { url: value });
        return Response.json({ tabId: field(made, "targetId") });
      }
      if (verb === "tab" && noun === "close") {
        await call("Target.closeTarget", { targetId: value });
      }
      if (verb === "eval") {
        const answer = await call("Runtime.evaluate", { expression: noun });
        const result = field(field(answer, "result"), "value");
        return result === undefined
          ? new Response("", { status: 500 })
          : Response.json({ result });
      }
      return Response.json({});
    },
  });
  fs.writeFileSync(pidFile, String(process.pid));
  process.stdout.write("connected\n");
};

const reply = (answer: unknown) => {
  process.stdout.write(`${JSON.stringify(answer)}\n`);
};

if (given[0] === "serve") {
  await serve(address());
} else {
  const waits = process.env["STAND_IN_WAITS"];
  if (!fs.existsSync(pidFile) && command[0] !== "close") {
    fs.mkdirSync(folder, { recursive: true });
    const daemon = Bun.spawn(
      [process.execPath, "--no-env-file", import.meta.path, "serve", ...given],
      {
        env: { ...process.env, AGENT_BROWSER_SESSION: name },
        detached: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    const { value } = await daemon.stdout.getReader().read();
    if (new TextDecoder().decode(value) !== "connected\n") {
      reply({
        success: false,
        error:
          "CDP connection failed: Endpoint authentication failed (HTTP 403)",
      });
      process.exit(1);
    }
    daemon.unref();
    if (waits !== undefined) {
      // The program behind the real one's launcher, which lives on with the output open when only the launcher ends.
      const behind = Bun.spawn(["sleep", "60"], {
        stdio: ["ignore", "inherit", "inherit"],
      });
      fs.writeFileSync(`${waits}.pid`, String(behind.pid));
      fs.writeFileSync(waits, "");
      await behind.exited;
    }
  }
  if (command[0] === "close") {
    if (waits !== undefined) {
      // The stop that a process above passed on, which reaches the script while it cleans up. And the real one's
      // close waits as long as the session's process waits for the prompt.
      process.kill(process.ppid, "SIGTERM");
      await Bun.sleep(3_600_000);
    }
    if (fs.existsSync(pidFile)) {
      await fetch("http://session/", {
        unix: socket,
        method: "POST",
        body: JSON.stringify(command),
      });
      fs.rmSync(pidFile);
    }
  } else {
    const answer = await fetch("http://session/", {
      unix: socket,
      method: "POST",
      body: JSON.stringify(command),
    });
    reply(
      answer.ok
        ? { success: true, data: decodeJson(await answer.text()) }
        : { success: false, error: "the connection is gone" },
    );
  }
  process.exit(0);
}
