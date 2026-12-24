import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CdpClient } from "@dotfiles/platform";
import { Duration, Effect, Predicate, Result } from "effect";
import { runScript, Stdio } from "../../lib/cli.ts";
import { Processes } from "../../lib/processes.ts";
import { numberValue, parseArgs, stringValue } from "../lib/page-argparse.ts";
import type { ParserSpec } from "../lib/page-argparse.ts";
import { field, pyJsonDumps } from "../lib/page-format.ts";
import {
  finish,
  holding,
  mine,
  profileAt,
  sentence,
  stoppable,
} from "../lib/remote-debugging.ts";

export const DESCRIPTION = `Put text from standard input into one field of an open tab in the user's own Chrome, over DevTools.

For a Chrome whose fields take no text through accessibility, such as Chrome on WSLg's display :0. The user first
switches on remote debugging at chrome://inspect/#remote-debugging; connecting then makes Chrome ask "Allow remote
debugging?", and the script waits up to --wait seconds for that answer. It attaches only to the one page tab whose
address starts with --url-prefix, finds the one input, textarea or editable element whose placeholder, aria-label,
name or id matches --field, focuses it, inserts the text, and reads the field back. It prints only whether the field
holds the text, so a secret on standard input never reaches the output.

At the end it switches remote debugging off again over its connection, also when the text did not go in, reads the
setting back and says so on stderr. The setting stays on while another connection is open, such as a session of
ab_session.mjs that you hold while you fill several fields.

  bun --no-env-file --config=/dev/null cdp_insert_text.mjs --url-prefix https://example.com/ --field '^Email' < value
Exit status 1 means no single tab or field, or a connection that failed or was stopped, 2 that the field does not hold
the text afterwards, and 5 that it does and remote debugging is or may be still on. On 1 the script says so on stderr
when the text may be in the field already.
`;

export const SPEC: ParserSpec = {
  prog: "cdp_insert_text.mjs",
  description: DESCRIPTION,
  positionals: [],
  options: [
    {
      flag: "--url-prefix",
      kind: "string",
      required: true,
      help: "start of the tab's web address, with its whole host, such as https://example.com/",
    },
    {
      flag: "--field",
      kind: "string",
      required: true,
      help: "regular expression for the field's placeholder, aria-label, name or id",
    },
    {
      flag: "--profile",
      kind: "string",
      default: "~/.config/google-chrome",
      help: "Chrome user data directory holding DevToolsActivePort",
    },
    {
      flag: "--wait",
      kind: "int",
      default: 180,
      help: "seconds to wait for the user to allow the connection",
    },
  ],
};

const FIND = `((source) => {
  const re = new RegExp(source, 'i');
  const keys = e => [e.placeholder, e.getAttribute('aria-label'), e.getAttribute('name'), e.id];
  return [...document.querySelectorAll('input, textarea, [contenteditable="true"]')].filter(e => keys(e).some(k => k && re.test(k)));
})`;

export const focusScript = (field: string) => `(() => {
  const found = ${FIND}(${pyJsonDumps(field)});
  if (found.length !== 1) return 'fields: ' + found.length;
  const el = found[0]; el.focus(); if (el.select) el.select();
  return document.activeElement === el ? 'focused' : 'not focused';
})()`;

export const readScript = (field: string) =>
  `(() => { const el = ${FIND}(${pyJsonDumps(field)})[0]; return el ? (el.value ?? el.textContent) : null; })()`;

// Path.expanduser for a leading ~.
const expandUser = (folder: string) =>
  folder === "~" || folder.startsWith("~/") || folder.startsWith("~\\")
    ? path.join(os.homedir(), folder.slice(1))
    : folder;

const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

// Python's repr of what Runtime.evaluate returned, as print showed it.
const shown = (value: unknown) =>
  value === undefined || value === null
    ? "None"
    : Predicate.isString(value)
      ? value
      : JSON.stringify(value);

export const main = (
  argv: ReadonlyArray<string>,
  stdin: Effect.Effect<string>,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const cdp = yield* CdpClient;
    const parsed = parseArgs(SPEC, argv);
    if (parsed.kind === "exit") {
      yield* stdio.out(parsed.stdout);
      yield* stdio.err(parsed.stderr);
      return parsed.code;
    }
    // Chrome reports a tab's address in this normal form. Its slash after the host keeps
    // https://example.com from matching https://example.com.evil.test/. Only web addresses
    // get that slash, so blob:https://example.com would still match.
    const address = URL.parse(stringValue(parsed.values, "--url-prefix") ?? "");
    const prefix =
      address?.protocol === "https:" || address?.protocol === "http:"
        ? address.href
        : undefined;
    const wanted = stringValue(parsed.values, "--field") ?? "";
    const profile = stringValue(parsed.values, "--profile") ?? "";
    const wait = numberValue(parsed.values, "--wait");
    // Python read standard input as text, which turns each \r\n and \r into \n.
    const text = (yield* stdin).replace(/\r\n?/g, "\n").replace(/[\r\n]+$/, "");
    if (text === "") {
      yield* stdio.err("no text on standard input\n");
      return 1;
    }
    if (prefix === undefined) {
      yield* stdio.err(
        "--url-prefix must be a whole web address, such as https://example.com/\n",
      );
      return 1;
    }
    const portFile = path.join(expandUser(profile), "DevToolsActivePort");
    const active = yield* Effect.result(
      Effect.try({
        try: () =>
          fs.readFileSync(portFile, "utf8").split(/\s+/).filter(Boolean),
        catch: (error) => describe(error),
      }),
    );
    if (Result.isFailure(active) || active.success.length < 2) {
      yield* stdio.err(
        `cdp_insert_text: ${Result.isFailure(active) ? active.failure : `${portFile} holds no port and path`}\n`,
      );
      return 1;
    }
    const [port = "", socketPath = ""] = active.success;
    const chrome = profileAt(path.dirname(portFile));
    let connected = false;
    let sent = false;
    return yield* stoppable((stopped) =>
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* Effect.raceFirst(
            cdp.openSession(`ws://127.0.0.1:${port}${socketPath}`, {
              openTimeout: Duration.seconds(wait),
              callTimeout: Duration.seconds(30),
            }),
            stopped,
          );
          connected = true;
          const insert = Effect.gen(function* () {
            const targets = field(
              yield* session.send("Target.getTargets"),
              "targetInfos",
            );
            const tabs = (Array.isArray(targets) ? targets : []).filter(
              (target) =>
                field(target, "type") === "page" &&
                String(field(target, "url")).startsWith(prefix),
            );
            if (tabs.length !== 1) {
              yield* stdio.out(
                `tabs matching the prefix: ${String(tabs.length)}\n`,
              );
              return 1;
            }
            const attached = field(
              yield* session.send("Target.attachToTarget", {
                targetId: field(tabs[0], "targetId"),
                flatten: true,
              }),
              "sessionId",
            );
            const sessionId = Predicate.isString(attached) ? attached : "";
            const evaluate = (expression: string) =>
              session
                .send(
                  "Runtime.evaluate",
                  { expression, returnByValue: true },
                  sessionId,
                )
                .pipe(
                  Effect.map((reply) => field(field(reply, "result"), "value")),
                );
            const state = yield* evaluate(focusScript(wanted));
            yield* stdio.out(`field: ${shown(state)}\n`);
            if (state !== "focused") {
              return 1;
            }
            sent = true;
            yield* session.send("Input.insertText", { text }, sessionId);
            const holds = (yield* evaluate(readScript(wanted))) === text;
            yield* stdio.out(
              `field holds the text: ${holds ? "True" : "False"}\n`,
            );
            yield* session.send("Target.detachFromTarget", { sessionId });
            return holds ? 0 : 2;
          });
          const inserted = yield* Effect.result(
            Effect.raceFirst(insert, stopped),
          );
          const setting = yield* finish(holding(chrome, session));
          yield* stdio.err(
            `cdp_insert_text: ${sentence(setting, chrome.folder)}\n`,
          );
          const status = yield* Effect.fromResult(inserted);
          return status === 0 &&
            (setting.state === "on" || setting.state === "unknown")
            ? 5
            : status;
        }),
      ).pipe(
        Effect.catchTag("CdpError", (error) =>
          Effect.gen(function* () {
            yield* stdio.err(
              `cdp_insert_text: ${error.method}: ${error.message}\n`,
            );
            if (sent) {
              yield* stdio.err(
                "cdp_insert_text: the text may be in the field already, so read the field before you put it in again\n",
              );
            }
            if (!connected) {
              const setting = yield* finish({
                profile: chrome,
                own: mine,
                end: Effect.void,
              });
              yield* stdio.err(
                `cdp_insert_text: ${sentence(setting, chrome.folder)}\n`,
              );
            }
            return 1;
          }),
        ),
      ),
    );
  });

if (import.meta.main) {
  runScript(
    main(
      process.argv.slice(2),
      Effect.promise(() => Bun.stdin.text()),
    ).pipe(
      Effect.provide([
        CdpClient.layer,
        Processes.layer,
        Stdio.layerOutlivingReader,
      ]),
    ),
  );
}
