# Rules for your own PowerPoint COM scripts

- **One PowerPoint, one job.** `New-Object -ComObject PowerPoint.Application` attaches to a running
  PowerPoint when there is one, so every job shares the user's instance. Someone who opens PowerPoint
  during a job gets a window in the job's process. Count `POWERPNT` processes before the job, and wait
  until the count is 0 again before the next one.
- **Close your deck and leave out `Quit()`,** which also closes a window that the user opened meanwhile.
  PowerPoint ends by itself once its last deck is closed and each script that held it has ended
  normally. It stays while a window is open, and after a script that was stopped.
- **Record your own PowerPoint, and let `scripts/own-powerpoint.ps1` end it.** That script decides
  whether a PowerPoint may be stopped and which deck is the job's. Copy it beside your own script, and
  start from this, which works on a copy of the deck in a new folder with a random name:

  ```powershell
  param([Parameter(Mandatory = $true)][string]$Source) # the Windows path of the deck
  . "$PSScriptRoot\own-powerpoint.ps1"
  $before = Measure-PowerPoint
  if ($before -ne 0) { exit 3 } # PowerPoint is open, or $null: Windows gave no count
  $dir = Join-Path ([IO.Path]::GetTempPath()) "pptcom-$([guid]::NewGuid().ToString('N'))"
  [void](New-Item -ItemType Directory $dir)
  [Console]::Out.WriteLine("job folder $dir")
  $copy = Join-Path $dir 'deck.pptx'
  Copy-Item -LiteralPath $Source $copy
  $record = New-Record $before
  Save-Record $dir $record
  $app = New-Object -ComObject PowerPoint.Application
  Add-Own $record $app
  Save-Record $dir $record
  try {
    $deck = $app.Presentations.Open($copy, -1, 0, 0)
    # your work
  } finally {
    if ($deck) { try { $deck.Close() } catch { } } # -End closes it when this can't
    $deck = $app = $null # and each other variable that holds a PowerPoint object
    & "$PSScriptRoot\own-powerpoint.ps1" -End $dir
  }
  ```

  `-End` closes the deck if it is still open. It prints one line and exits 0 whatever that says:
  `ended` and `stopped` mean that the job's PowerPoint is gone, so delete `$dir` then. The script's
  header explains the other words. After a time limit that stopped your script, run `-End` from
  another PowerShell, with the job folder that the script printed.
- **The process ID comes from the object that `New-Object` gave.** `Add-Own` reads it from that
  object's `HWND`. An object from `GetActiveObject` gives no `HWND`.
- **End a job's leftover PowerPoint.** A job that was killed can leave PowerPoint running, hidden or in
  a slide show, with the job's temporary deck open. When the job's folder holds a `powerpoint.json`,
  run `own-powerpoint.ps1 -End <folder>`. Otherwise attach with
  `[Runtime.InteropServices.Marshal]::GetActiveObject('PowerPoint.Application')` and `Close()` the
  presentation whose `FullName` is the whole path of the job's deck, and only when its
  `Windows.Count` is 0. The same folder and file name elsewhere can be the user's. A window title that
  names the deck and a start time close to the job's help you find it, but neither proves it, because
  the user may have opened PowerPoint since. If the process then stays, `Stop-Process -Id` it alone,
  and only when it passes each check of `Get-Hold` in `own-powerpoint.ps1`. When `powershell.exe`
  returns nothing for a process count, count once more before you act on it.
- **The user's PowerPoint.** Every job runs in the user's one PowerPoint, so while a job runs, give
  a user who asks to see the deck its PDF. Once the job is done, copy the deck to a folder of its
  own in the Windows user's temp folder and open the copy with `Start-Process`, which keeps the
  build's file free for the next build. Before you close the user's PowerPoint, list each open
  deck's `Name` and `Saved` through `GetActiveObject`. Leave other people's decks open.
  A deck whose `Saved` is 0 rather than -1 holds unsaved work. Use `SaveCopyAs` in a dated
  folder in the Windows user's temp folder and verify that the copy opens with the edits
  before closing the original. If the check fails, leave it open. Report each backup path.
- **PowerPoint judges a repair.** A schema validator and PowerPoint are separate checks, and
  PowerPoint's verdict decides: a file a validator rejects can open cleanly, and a build step that
  repairs what the validator named can leave a file PowerPoint refuses to open. After any repair,
  open the file in PowerPoint again before you report it fixed. A run with alerts turned off, such
  as `DisplayAlerts` set to `ppAlertsNone`, hides the repair prompt a user would see, so it is no
  proof that the file opens without one. Open a copy with `Start-Process`, as the user will, and
  look for that prompt.
- **Open without a window.** `Presentations.Open(path, -1, 0, 0)` opens read-only with no window.
  Without a window, `TextRange.BoundWidth`, `BoundHeight`, `Lines()` and `Lines(i).Text` are right,
  while `BoundLeft` and `BoundTop` are not, so place text from the shape's own `Left` and `Top`.
- **Words broken across lines.** Compare the end of `Lines(i).Text` with the start of
  `Lines(i + 1).Text`. A letter or digit on both sides is a word PowerPoint split, such as a name
  broken as "Alexande" and "r".
- **PDF export.** `SaveAs(path, 32)` writes PowerPoint's PDF. It writes each link's alt text as
  invisible text, alpha 0, at the link's corner. Count words from the .pptx, and drop spans whose
  alpha is 0 from any layout scan of the PDF, such as PyMuPDF spans with `span["alpha"] == 0`.
  `pdffonts` on the PDF names the fonts PowerPoint used.
- **Slide-show link test.** Run `SlideShowSettings.Run()`, move with `View.GotoSlide(n)`, follow a
  link with `Hyperlink.Follow()` or a shape's `ActionSettings(1).Hyperlink.Follow()`, and read
  `View.Slide.SlideIndex`. A layout's links sit on `CustomLayout.Shapes(name)`. A slide link's
  `SubAddress` reads `slideId,slideIndex,title`. The show takes over the screen, so run it only
  when no PowerPoint is open. Ending the show also closes a windowless deck, so wrap the later
  `Close()` in `try`.
- **Fonts.** A font installed for one user, in `%LOCALAPPDATA%\Microsoft\Windows\Fonts` with its
  entry under `HKCU\Software\Microsoft\Windows NT\CurrentVersion\Fonts` and a `WM_FONTCHANGE`
  broadcast, is enough for PowerPoint, though .NET's `InstalledFontCollection` may not list it.
  Confirm a font from PowerPoint's PDF with `pdffonts`.
- **Files and output.** Copy the deck and script into a Windows folder and pass Windows paths. Run
  `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <script>`. Give
  `ConvertTo-Json` a `-Depth` deep enough for the data. Windows PowerShell's own UTF-8 writers, such
  as `Set-Content -Encoding UTF8`, add a byte-order mark, and
  `[IO.File]::WriteAllText(path, text, (New-Object Text.UTF8Encoding $false))` adds none, so read
  the JSON with a decoder that drops the mark and also reads a file without one, such as
  `Bun.file(path).json()` in Bun or `encoding="utf-8-sig"` in Python.
