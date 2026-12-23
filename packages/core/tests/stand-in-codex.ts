import * as fs from "node:fs";
import * as path from "node:path";
import { Schema } from "effect";

const Asked = Schema.Struct({
  method: Schema.String,
  params: Schema.Unknown,
  args: Schema.Array(Schema.String),
  pid: Schema.Finite,
});
const readAsked = Schema.decodeUnknownSync(Schema.fromJsonString(Asked), {
  onExcessProperty: "error",
});

/** Write a program that answers like `codex app-server`, and return its path and the questions it was asked. A question
 * gets the next answer listed for its method, or a refusal once there is none. An answer `{ refusal }` refuses with
 * that text and the code of an internal error. */
export function writeStandInCodex(
  dir: string,
  answers: Readonly<Record<string, ReadonlyArray<unknown>>>,
): {
  readonly cli: string;
  readonly asked: () => ReadonlyArray<typeof Asked.Type>;
} {
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "stand-in-codex.ts");
  const log = path.join(dir, "asked.jsonl");
  fs.writeFileSync(log, "");
  fs.writeFileSync(
    script,
    `import * as fs from "node:fs";
import * as readline from "node:readline";
const answers = ${JSON.stringify(answers)};
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") { console.log(JSON.stringify({ id, result: {} })); continue; }
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method, params, args: process.argv.slice(2), pid: process.pid }) + "\\n");
  const result = answers[method]?.shift();
  console.log(JSON.stringify(result === undefined ? { id, error: { code: -32600, message: "no answer listed" } }
    : result.refusal === undefined ? { id, result } : { id, error: { code: -32603, message: result.refusal } }));
}
`,
  );
  const windows = process.platform === "win32";
  const cli = path.join(dir, windows ? "codex.cmd" : "codex");
  fs.writeFileSync(
    cli,
    windows
      ? `@echo off\r\n"${process.execPath}" --no-env-file "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${script}" "$@"\n`,
  );
  fs.chmodSync(cli, 0o755);
  return {
    cli,
    asked: () =>
      fs
        .readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => readAsked(line)),
  };
}
