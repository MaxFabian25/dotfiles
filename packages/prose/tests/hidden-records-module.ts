/** The committed module, as the command loads it, with short answers for the tests. */
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import { openModule } from "../records/host/module.ts";

const module = await Effect.runPromise(
  openModule(
    fs.readFileSync(
      path.resolve(
        import.meta.dir,
        "../plugin/skills/prose/scripts/hidden_records.wasm",
      ),
    ),
  ),
);

export const fixture = (name: string) =>
  new Uint8Array(
    fs.readFileSync(
      path.join(import.meta.dir, "fixtures/hidden-records", name),
    ),
  );

export const clean = (file: Uint8Array) =>
  Effect.runPromise(module.clean(file));

/** Why a file is left alone. A file that isn't fails the test. */
export const refused = async (file: Uint8Array) => {
  const { code, message } = await Effect.runPromise(
    Effect.flip(module.clean(file)),
  );
  return `${code}: ${message}`;
};

/** The kinds that were found, with the values that a reader would want to know about. */
export const found = async (file: Uint8Array) => {
  const { report } = await clean(file);
  return report.records.map(({ kind, fields }) =>
    [kind, ...fields.map(({ name, value }) => `${name}=${value}`)].join(" "),
  );
};
