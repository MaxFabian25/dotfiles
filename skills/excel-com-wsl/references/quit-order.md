# Quitting Excel over COM

## Release order

Close the workbooks. Release the workbook objects held by variables with `FinalReleaseComObject`, then clear those variables and any arrays that retain them. In `excel-job.ps1`, `$opened` retains the last workbook after `$wb` has been cleared. Clear PowerShell's error records after copying the job's error into its result.

Run `[GC]::Collect()` and `[GC]::WaitForPendingFinalizers()` twice before calling `Quit()`. Then release the application, clear its variable, and collect again. Keep the existing process-ID check and time limit. Release only objects from the instance that this script owns.

## Why the order matters, and how the suite checks it

The child wrappers have to be released before `Quit()`, because Excel can crash in `combase.dll` during COM shutdown when the application is released before them. [incidents.md](incidents.md) has the runs that showed it and what they leave open.

A crash during shutdown can leave a successful job result because the calculations and reads already finished. The suite therefore reads Application Error event 1000 after its cases and matches Excel process IDs to its job results. Failure to read the log fails the check. Readable results from other jobs do not substitute for that check.

## Busy test helper

`test-busy.ps1` is a second COM client. It can miss the brief interval in which the job reopens and closes its saved copy. It releases its objects after observing that copy close, or after observing no open workbook for a second following the saved copy's close. The second condition is a test-helper fallback, not proof that the job reached a particular step. The suite records when rebuilds did not reach the reopened copy.

Only the helper uses this fallback, not the job itself. The runs that tested it are in [incidents.md](incidents.md).
