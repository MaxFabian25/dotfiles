// The engine lives in https://github.com/MaxFabian25/planted-errors, with its tests. Change it there, then move the commit
// that package.json pins.
import { runProgram } from "planted-errors/src/plant.ts";

const noConfig = process.platform === "win32" ? "NUL" : "/dev/null";

runProgram({
  command: `bun --no-env-file --config=${noConfig} plant.mjs`,
  whenBusy:
    "Run this on another machine instead, with omarchy-run where it is installed, or under nice -n 19 with fewer workers beside it.",
});
