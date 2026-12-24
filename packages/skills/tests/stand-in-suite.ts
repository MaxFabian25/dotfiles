// Runs test_fixtures.ts to its end for windows-claim.test.ts, with one recorded job in place of the cases that need a
// real Excel. With THEN=error it ends by an error instead, on a Windows whose PowerShell no longer starts.
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import { main, SuiteExit } from "../src/excel-com-wsl/scripts/test_fixtures.ts";
import { runScript } from "../src/lib/cli.ts";
import { Processes } from "../src/lib/processes.ts";
import { EXCEL_PID } from "./stand-in-windows.ts";

const { PATH = "", THEN } = process.env;
const scripts = path.resolve(
  import.meta.dir,
  "../../../skills/excel-com-wsl/scripts",
);

runScript(
  main(
    process.argv.slice(2),
    scripts,
    path.join(scripts, "test_fixtures.mjs"),
    (_checks, _here, evidence) =>
      Effect.gen(function* () {
        fs.writeFileSync(
          path.join(evidence, "tiny.json"),
          `{"excel": {"pid": ${String(EXCEL_PID)}}}`,
        );
        if (THEN === "error") {
          fs.rmSync(path.join(PATH, "powershell.exe"));
          return yield* new SuiteExit({ message: "the stand-in case failed" });
        }
      }),
  ).pipe(Effect.provide(Processes.layer)),
);
