# What changed in how a REF reads

[ref-parsing.md](ref-parsing.md) says how a `REF` reads. This record keeps what the releases of 12 and 13 November 2026 changed for callers, and the cases through real Excel and on stand-ins that showed it. The stand-in cases ran in `scripts/test-read-guard.ps1`, with no Excel. [incidents.md](incidents.md) says what became of the Python scripts named here.

## Quoted sheet names, 12 November 2026

- The `quoted` cases of `test_fixtures.py` took `'It''s'!B2` from the `errors` of a job through real Excel, read it back, set a cell on that sheet, and read back the `address` that read gave, `'It''s'!$B$2`. On the script as released before, every one of those reads and the set failed with `Exception from HRESULT: 0x800A03EC`, because that script took no apostrophe inside a quoted sheet name and looked such a `REF` up as a workbook name.
- A read through a workbook name that points at such a sheet gave its `address` with the apostrophe single on that script, which no `REF` accepted: one `excel.py` job on the case's workbook gave `'It's'!$C$3` for its name `Tripled`, where the `quoted` case gets `'It''s'!$C$3`.
- `'It's'!B2` is refused since then with `'It's'!B2 is no sheet name in single quotes with a range after it: double each apostrophe inside the quotes, as in 'It''s'!B2`. The released script had failed that read with `0x800A03EC` and no hint. `'It's'` is not taken for the sheet `It's`, because `'It''s'` would then name two sheets. The refused read and the refused set were shown through real Excel, and the reads, the addresses and the refusals on a stand-in workbook too (`quoted`).
- The stand-in case also refuses a `REF` whose quoted sheet name ended early, at an apostrophe before a `!`, as in `'A'!B'C'!D1`. Its table columns `'My sheet'!T[Owner''s share]` and `S!T['#Items]`, which hold an apostrophe elsewhere in the range, reach their sheets. It takes an unquoted sheet name with a space or a hyphen for a workbook name, which fails as a missing name does.

## Letters outside A to Z, 13 November 2026

- The `letters` case of `test_fixtures.py` read `Økonomi!A1` through real Excel with the same result as `'Økonomi'!A1`, read a workbook name with such a letter, and set a cell with the `REF` `'a=b'!$A$1`, which is the `address` a read gives for a cell on a sheet named `a=b`. On the scripts as released before, the same case failed the read of `Økonomi!A1` with `Exception from HRESULT: 0x800A03EC` and no hint, because the job took an unquoted sheet name of the letters A to Z only and looked the `REF` up as a name. Its set ended the job with the hint to double an apostrophe, because `excel.py` cut `REF=VALUE` at its first `=`, into the `REF` `'a`.
- The `mixed-formula` case showed through real Excel that `--set REF==0.1` still writes the formula `=0.1`.
- Unquoted stand-in sheet names with a letter outside A to Z, with a digit and an underscore, and with an accent written as a combining mark, reached their sheets.

## Sheet or name first, 13 November 2026

The order in which the sheet and the name lookup are asked was chosen so that every `REF` reads what it read before that day.

- The released script looked a `REF` up as a name when its unquoted sheet name held a letter outside A to Z, and did nothing else with it. `İ` (U+0130) and the Kelvin sign (U+212A) went to the sheet on the released script as after it, as a probe on stand-in workbooks showed.
- One `excel.py` job on each pair of scripts read 43 references on a synthetic workbook, among them a workbook name, names scoped to a sheet with their cells on that sheet and on another, such names spelt as a cell's address, a name made with `OFFSET` and an intersection. Each of the 24 that read on the released scripts read the same on the changed ones, apart from the 5 of several rectangles, which now fail. Three that failed on the released scripts read now: `Økonomi!A1`, `Økonomi!FY2024:FY2025`, and `Økonomi!Beløb`, which asks the sheet for the workbook name `Beløb` that points at it. `S!Away`, a name scoped to a sheet whose cells lie on another sheet, failed with `Exception from HRESULT: 0x800A03EC` in both jobs.
- A stand-in workbook showed both orders, and that the name lookup is asked for no `REF` whose sheet is named in quotes or in A to Z.

A later release that day made the read go on to the sheet only when the lookup fails with `0x800A03EC`.

- `Names.Item` gave that error in a probe in real Excel for all nine missing names it was asked, such as `Økonomi!A1` and `Øl!A1` on a sheet the workbook lacks. An `excel.py` job read an intersection, table columns and a spilled range behind `Økonomi!` the same on the scripts before and after.
- Stand-in lookups that a busy Excel refused or that failed with `0x800AC472`, `0x800706BA`, `0x80010105` or no COM error failed the read, where the script before read the cell `'Økonomi'!$FY$2024` for `Økonomi!FY2024` after all but the refusal.
- The `letters` case read through real Excel `Økonomi!Elsewhere`, scoped to that sheet with its cell on `S`, as `'S'!$A$1`, and `Økonomi!FY2024` as the name's cell `'Økonomi'!$B$1`. Before, no case read a sheet-scoped name through real Excel, and a planted defect that skipped the lookup failed only checks on stand-ins.
- The job of 43 references read and failed the same on the scripts before and after, apart from the counts in the errors of `Pairs` and `Long8`.

## Several rectangles, 13 November 2026

- The `areas` case of `test_fixtures.py` got `range has 2 rectangles; read each rectangle by its own REF` through real Excel for `S!A1:A2,C1:C2`, for `S!A1,C1:C2` and for a workbook name of two rectangles, and read `S!A1:A2` and `S!C1:C2` by their own `REF` in the same job. On the script as released before, that case read `S!A1:A2,C1:C2` and the name as the two values of `A1:A2` under the `address` of both rectangles, with no sign that two were missing, and failed `S!A1,C1:C2`, whose first rectangle is one cell, with `Excel gave no answer for the values`.
- `--set` on several rectangles ended the job with `set target S!A1:A2,C1:C2 is not one cell` before and after (`areas-set`). Stand-in ranges of two rectangles gave the read's error too (`two_areas`, `one_cell_first`).

## Names that Excel cuts short, 12 and 13 November 2026

- For a name that lists many rectangles, Excel gives a shorter range or none, with no error. In a probe in real Excel on 12 November 2026 a name of 40 rectangles gave a range of 17, two names of 8 rectangles on a sheet with a long name gave 5 and 4, and a name of 150 single cells gave no range. Neither did a name that refers to no cells, such as the constant `=5`, nor a name of two rectangles on two sheets.
- Since 13 November 2026 the job also asks for the text of each name it reads or sets through, which Excel gives whole, at one more call per name, and counts the references it lists: one more than its commas outside quotes, brackets and parentheses. A read fails when the text lists more rectangles than the range has, and a `--set` ends also where Excel gave one cell. That day the `areas` case got `range has 40 rectangles` through real Excel for its name of 40, where the script before said 17. Stand-ins showed the rest (`cut_to_one`, `cut_short`, `sets`, the comma cases, and `no_text`, for which a refused text fails the read).
- A probe in real Excel that day kept rectangles that touch or repeat separate in the range. The count gave 8 for `Far8` and 40 for `Økonomi!LongAway`, of 40 rectangles on `S`, in one `excel.py` job, where the script before said 4 and 17.
- `AREAS(name)` is not used, because it takes a name spelt as a cell's address, as `Far8` is, for that cell. The sheet's `Range` is not used either, because it fails for a name whose cells lie on another sheet.

## Names with no range, 13 November 2026

- A name with no range fails its read since then with `Excel gave no range for the name Singles, whose text has 1297 characters: it has none for a name that refers to no cells, to cells on several sheets, or to more rectangles than it gives as one range, so give each rectangle as a REF of its own`. A `--set` through such a name ends the job with that error, where the released script said `set target Fixed is not one cell` (`no-range-set`).
- In the job of 43 references on the changed scripts, `Økonomi!LocalConst`, a constant scoped to that sheet, got the new error, where the released script said `Excel gave no answer for the range`. `'Økonomi'!LocalConst` and `S!SConst`, which are asked of the sheet, failed with `Exception from HRESULT: 0x800A03EC` on both pairs of scripts.
- The released script reported the name of 150 cells and the constant of the `areas` case as `Excel gave no answer for the range`, which is what a call that a busy Excel refused gives. On stand-ins, a name that gives its text and twice no range gets the new error, one that gives neither keeps the old one, and one whose range comes on the second ask reads (`long_name`, `no_range`, `late_range`).
