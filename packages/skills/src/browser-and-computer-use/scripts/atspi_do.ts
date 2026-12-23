import { Effect, Result } from "effect";
import { repr } from "../../lib/py.ts";
import { runScript, Stdio } from "../../lib/cli.ts";
import {
  ACTION,
  atspi,
  openAccessibilityBus,
  REGISTRY_ROOT,
} from "../lib/dbus-atspi.ts";
import type { Atspi, Node } from "../lib/dbus-atspi.ts";
import { asBoolean, asNumber, asString } from "../lib/dbus-connection.ts";
import { integer, parse, pick, text } from "../lib/session-argparse.ts";
import type { Parser } from "../lib/session-argparse.ts";

export const DESCRIPTION = `List or act on elements in one process's AT-SPI tree, such as Chrome on WSLg's display :0.

Without --action it prints each element whose role and name match, with the actions it offers. With --action it
runs that action on the one matching element through org.a11y.atspi.Action.DoAction, and refuses when none or
several elements match, so a click never lands on a lookalike. --frame limits the walk to the window whose frame
has exactly that name, and --skip-documents leaves page content out, for tab-strip work. --uri prints the address
of each matching page document instead, which Chrome's address bar leaves out of the tree on Linux, and with it
--frame takes every window of that name.

Run it with one D-Bus connection for the whole walk:
  bun --no-env-file --config=/dev/null atspi_do.mjs --pid PID --role 'push button' --name '^Save$' --action press
Exit status 1 means, without --uri, no match, more than one for --action, or a refused action; with --uri it means
no frame of that name, and a frame with no page document yet exits 0 and prints nothing.`;

const USAGE = `usage: atspi_do.mjs [-h] --pid PID --role ROLE --name NAME [--action ACTION]
                    [--frame FRAME] [--skip-documents] [--uri] [--limit LIMIT]
`;

const OPTIONS = `options:
  -h, --help        show this help message and exit
  --pid PID         process ID of the app, such as Chrome's browser process
  --role ROLE       regular expression for the role name, such as 'push
                    button'
  --name NAME       regular expression for the accessible name
  --action ACTION   action to run on the single match, such as press, click,
                    check or uncheck
  --frame FRAME     exact name of the window frame to search in
  --skip-documents  do not descend into page documents
  --uri             print the address of each matching page document
  --limit LIMIT     most nodes to visit
`;

const PARSER: Parser = {
  prog: "atspi_do.mjs",
  usage: USAGE,
  help: `${USAGE}\n${DESCRIPTION}\n\n${OPTIONS}`,
  options: [
    { flag: "--pid", convert: integer, required: true },
    { flag: "--role", convert: text, required: true },
    { flag: "--name", convert: text, required: true },
    { flag: "--action", convert: text },
    { flag: "--frame", convert: text },
    { flag: "--skip-documents" },
    { flag: "--uri" },
    { flag: "--limit", convert: integer },
  ],
};

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

// The names of the actions a node offers, none where it offers none or the bus fails to say.
const actions = (bus: Atspi, node: Node) =>
  Effect.gen(function* () {
    const count = yield* asNumber(
      yield* bus.property(node, ACTION, "NActions"),
    );
    const names: Array<string> = [];
    for (let index = 0; index < count; index += 1) {
      const [name] = yield* bus.call(node, ACTION, "GetName", "i", [index]);
      names.push(yield* asString(name));
    }
    return names;
  }).pipe(Effect.orElseSucceed((): Array<string> => []));

const info = (bus: Atspi, node: Node) =>
  Effect.all([bus.roleName(node), bus.name(node)], { concurrency: 1 });

export const main = (
  argv: ReadonlyArray<string>,
  environment: Readonly<Record<string, string | undefined>>,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const parsed = parse(PARSER, argv);
    if (parsed.kind === "exit") {
      yield* stdio.out(parsed.out);
      yield* stdio.err(parsed.err);
      return parsed.status;
    }
    const { values } = parsed;
    const pid = pick.number(values, "--pid");
    const frame = pick.text(values, "--frame");
    const action = pick.text(values, "--action");
    const uri = pick.flag(values, "--uri");
    const skipDocuments = pick.flag(values, "--skip-documents");
    const limit = pick.number(values, "--limit", 20000);
    const patterns = Result.try(() => [
      new RegExp(pick.text(values, "--role") ?? "", "i"),
      new RegExp(pick.text(values, "--name") ?? "", "i"),
    ]);
    if (Result.isFailure(patterns)) {
      yield* stdio.err(`atspi_do: ${message(patterns.failure)}\n`);
      return 1;
    }
    const [roleRe, nameRe] = patterns.success;
    const stop = (text: string) =>
      Effect.as(stdio.err(`${text}\n`), 1 as const);

    const walked = yield* Effect.result(
      Effect.gen(function* () {
        const bus = atspi(yield* openAccessibilityBus(environment));
        let roots: Array<Node> = [];
        for (const node of yield* bus.children(REGISTRY_ROOT)) {
          const owner = yield* Effect.result(bus.busPid(node[0]));
          if (Result.isSuccess(owner) && owner.success === pid) {
            roots.push(node);
          }
        }
        if (roots.length === 0) {
          return yield* stop(
            `no accessible application for pid ${String(pid)}`,
          );
        }
        if (frame !== undefined) {
          const framed: Array<Node> = [];
          for (const root of roots) {
            for (const node of yield* bus.children(root)) {
              const shown = yield* Effect.result(info(bus, node));
              if (
                Result.isSuccess(shown) &&
                shown.success[0] === "frame" &&
                shown.success[1] === frame
              ) {
                framed.push(node);
              }
            }
          }
          roots = framed;
          // --uri reads; it acts on nothing
          if (roots.length === 0 || (roots.length > 1 && !uri)) {
            return yield* stop(
              `expected one frame named ${repr(frame)}, found ${String(roots.length)}`,
            );
          }
        }
        const matches: Array<readonly [Node, string, string]> = [];
        const queue = [...roots];
        const visited = new Set<string>(); // Chrome lists a prompt both as a window and under the window it belongs to
        let seen = 0;
        while (queue.length > 0 && seen < limit) {
          const node = queue.shift() ?? REGISTRY_ROOT;
          if (visited.has(node.join(" "))) {
            continue;
          }
          visited.add(node.join(" "));
          seen += 1;
          const shown = yield* Effect.result(info(bus, node));
          if (Result.isFailure(shown)) {
            continue;
          }
          const [role, label] = shown.success;
          if (roleRe?.test(role) === true && nameRe?.test(label) === true) {
            matches.push([node, role, label]);
          }
          if (skipDocuments && role === "document web") {
            continue;
          }
          const children = yield* Effect.result(bus.children(node));
          if (Result.isSuccess(children)) {
            queue.push(...children.success);
          }
        }
        for (const [node, role, label] of matches.slice(0, 20)) {
          if (uri) {
            const [address] = yield* bus.call(
              node,
              "org.a11y.atspi.Document",
              "GetAttributeValue",
              "s",
              ["URI"],
            );
            yield* stdio.out(`uri=${yield* asString(address)}\n`);
            continue;
          }
          const offered = yield* actions(bus, node);
          yield* stdio.out(`${role} ${repr(label)} actions=${repr(offered)}\n`);
        }
        if (action === undefined) {
          // --uri's answer may be an empty list, such as a page still loading
          return matches.length > 0 || uri ? 0 : 1;
        }
        const [only] = matches;
        if (only === undefined || matches.length !== 1) {
          return yield* stop(
            `${String(matches.length)} matches after ${String(seen)} nodes; act only on exactly one`,
          );
        }
        const offered = yield* actions(bus, only[0]);
        if (!offered.includes(action)) {
          return yield* stop(`action ${repr(action)} not offered`);
        }
        const [answer] = yield* bus.call(only[0], ACTION, "DoAction", "i", [
          offered.indexOf(action),
        ]);
        const done = yield* asBoolean(answer);
        yield* stdio.out(`${action}: ${done ? "True" : "False"}\n`);
        return done ? 0 : 1;
      }).pipe(Effect.scoped),
    );
    if (Result.isFailure(walked)) {
      const error = walked.failure;
      yield* stdio.err(
        `atspi_do: ${"errorName" in error ? `${error.errorName}: ` : ""}${error.message}\n`,
      );
      return 1;
    }
    return walked.success;
  });

if (import.meta.main) {
  runScript(main(process.argv.slice(2), process.env));
}
