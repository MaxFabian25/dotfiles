// Check a workbook in desktop Excel on Windows from WSL.
//
//     bun --no-env-file --config=/dev/null excel.mjs WORKBOOK.xlsx [--read REF]... [--set REF=VALUE]... [--save OUT.xlsx] [--json OUT.json]
//                                 [--job-timeout 300] [--calc-timeout 120]
//
// REF is a workbook-scoped name or a Sheet!A1 / Sheet!A1:B9 range of one rectangle: a read of several, such as
// Sheet!A1,C1:C2, fails, so read each by its own REF. A sheet name needs single quotes unless it holds only letters of
// any script, digits and underscores, and in quotes has each apostrophe in it doubled, as in 'It''s'!B2, which is how
// errors and a read's address give it. --set REF=VALUE is cut at its first =, or at the first = after the quoted sheet
// name the REF opens with, so 'a=b'!A1=5 sets A1 on the sheet a=b, and REF==0.1 writes the formula =0.1. Excel opens a
// copy in a hidden instance of its own, rebuilds the calculation and reads each REF. With --set it changes those cells,
// recalculates and reads again. It then saves the copy, reopens it and reads once more. Prints the result as JSON, or
// writes it to --json and prints one line. Exits 0 when Excel finished the job, every read gave an answer and the error
// scan could tell for every sheet, 1 otherwise, and 2 for wrong arguments.
import { Effect } from "effect";
import { runScript } from "../../lib/cli.ts";
import { Processes } from "../../lib/processes.ts";
import { main } from "../excel-cli.ts";

if (import.meta.main) {
  runScript(
    main(process.argv.slice(2), import.meta.dir).pipe(
      Effect.provide(Processes.layer),
    ),
  );
}
