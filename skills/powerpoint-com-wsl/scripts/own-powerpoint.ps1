# Tells the PowerPoint that a job started from every other one, and is the one place that decides whether it may be
# stopped. measure.ps1 loads the functions to count and to record it. powerpoint.mjs runs this script with -End after
# each job that recorded one. Nothing here calls Quit(), because that also closes a window that the user opened in the
# same process. PowerPoint ends by itself once its last deck is closed and each script that held it has ended normally.
#
# -End prints what became of the job's PowerPoint: ended, stopped, running (it outlived the stop), or why it was left:
# before (PowerPoint was open before the job), window, second (another POWERPNT process), decks, unread (Windows or
# PowerPoint gave no usable answer) or unknown (the job could not tell which process is its own). After "deck" come the
# paths of decks that may be the job's and were left open. "silent" says that it was stopped without an answer about its
# decks.
param([string]$End)

if (-not ('PptCom.Win' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace PptCom {
  public static class Win {
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    public static object Attach() { return Marshal.GetActiveObject("PowerPoint.Application"); }
  }
}
'@
}

# In milliseconds: how long PowerPoint is asked again, how much longer a call may take, and how long PowerPoint gets to
# end by itself.
$Patience = 20000
$Slack = 2000
$Grace = 5000

# Windows' process list, asked for once more when it is empty. A real list holds this PowerShell.
function Get-Processes {
  foreach ($ask in 1, 2) {
    $all = @(Get-Process -ErrorAction SilentlyContinue)
    if (@($all | ForEach-Object { $_.Id }) -contains $PID) { return $all }
  }
  throw 'Windows gave no process list twice'
}

# How many POWERPNT processes run, or $null when Windows gave no process list.
function Measure-PowerPoint { try { @(Get-Processes | Where-Object { $_.ProcessName -eq 'POWERPNT' }).Count } catch { $null } }

function Save-Record([string]$dir, $record) { [IO.File]::WriteAllText((Join-Path $dir 'powerpoint.json'), ($record | ConvertTo-Json -Compress)) }

function Get-StartTicks($process) { $process.StartTime.ToUniversalTime().Ticks.ToString() }

# What a job records before it starts PowerPoint: how many it found, and the job's own PowerShell.
function New-Record($before) { @{ before = $before; shell = @{ pid = $PID; started = (Get-StartTicks (Get-Process -Id $PID)) } } }

# Adds the PowerPoint behind $app to the record, for a job that found none running. New-Object attaches to a PowerPoint
# that the user opened since the count. Windows starts the one for a script with /AUTOMATION, and the user's without.
function Add-Own($record, $app) {
  try {
    $id = [uint32]0; [void][PptCom.Win]::GetWindowThreadProcessId([IntPtr]$app.HWND, [ref]$id)
    $process = Get-Process -Id ([int]$id) -ErrorAction Stop
    if ($process.ProcessName -ne 'POWERPNT') { throw "its window belongs to $($process.ProcessName)" }
    if ((Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)").CommandLine -notlike '* /AUTOMATION *') { throw 'nothing shows that a script started it' }
    $record.powerpoint = @{ pid = $process.Id; started = (Get-StartTicks $process) }
  } catch { $record.reason = $_.Exception.Message }
}

# The recorded process, or nothing once it has ended, also when its ID belongs to another process by now.
function Find-Recorded($recorded, [string]$name) {
  Get-Processes | Where-Object { $_.Id -eq $recorded.pid -and $_.ProcessName -eq $name -and (Get-StartTicks $_) -eq $recorded.started }
}

# Closes the job's deck. Gives how many other decks are left, with those in Protected View, which PowerPoint keeps apart,
# and the paths of the decks left that may be the job's. A deck is the job's when its whole path is, and when it has no
# window and no slide show, because the job opens its own without. One that only ends like the job's path stays open,
# because it may be the user's, or the job's under another spelling of the folder.
# It asks again while PowerPoint refuses. A call to a PowerPoint that is busy or hangs doesn't return, so the call runs
# beside this script, and no answer in time counts as silent.
function Close-OwnDeck([string]$dir) {
  $path = Join-Path (Convert-Path -LiteralPath $dir) 'deck.pptx'
  $caller = [PowerShell]::Create().AddScript({
      param($path, $ending, $until)
      function Test-Own($deck) {
        $name = $deck.FullName; $windows = $deck.Windows.Count
        if ($null -eq $name -or $null -eq $windows) { throw 'PowerPoint did not say which deck this is' }
        $name -eq $path -and $windows -eq 0 -and $shown -notcontains $name
      }
      while ($true) {
        try {
          $app = [PptCom.Win]::Attach()
          $shows = $app.SlideShowWindows.Count
          $shown = @($app.SlideShowWindows | ForEach-Object { $_.Presentation.FullName })
          foreach ($deck in @($app.Presentations)) { if (Test-Own $deck) { $deck.Close() } }
          $deck = $null
          $count = $app.Presentations.Count
          $rest = @($app.Presentations | ForEach-Object { @{ name = $_.FullName; own = (Test-Own $_) } })
          $views = $app.ProtectedViewWindows.Count
          if ($null -in $shows, $count, $views -or $shown.Count -ne $shows -or $shown -contains $null -or $rest.Count -ne $count) { throw 'PowerPoint gave no list of its decks' }
          $alike = @($rest | Where-Object { $_.own -or $_.name -eq $path -or $_.name.Replace('/', '\').EndsWith($ending, 'OrdinalIgnoreCase') } | ForEach-Object { $_.name })
          return @{ others = @($rest | Where-Object { -not $_.own }).Count + $views; left = $alike }
        } catch {
          $cause = $_.Exception.GetBaseException()
          # 0x80010001 and 0x8001010A are PowerPoint's refusals while it is busy.
          if ([DateTime]::UtcNow -ge $until) { return @{ silent = $cause.HResult -in 0x80010001, 0x8001010A; left = @($path) } }
          Start-Sleep -Milliseconds 250
        }
      }
    }).AddArgument($path).AddArgument("\$(Split-Path -Leaf (Split-Path -Parent $path))\deck.pptx").AddArgument([DateTime]::UtcNow.AddMilliseconds($Patience))
  $asked = $caller.BeginInvoke()
  if (-not $asked.AsyncWaitHandle.WaitOne($Patience + $Slack)) { return @{ silent = $true; left = @($path) } }
  $caller.EndInvoke($asked) | Select-Object -First 1
  $caller.Dispose()
}

# Why the job's PowerPoint has to stay, or 'free' when it may be stopped. Someone who opens PowerPoint while the job
# runs gets a window in the job's process, or, while that is busy, a second process that waits for it.
function Get-Hold($record, $decks) {
  try {
    if ($record.before -ne 0) { return 'before' }
    if (-not $record.powerpoint) { return 'unknown' }
    $process = Find-Recorded $record.powerpoint 'POWERPNT'
    if (-not $process) { return 'ended' }
    if ($null -eq $process.MainWindowHandle) { return 'unread' }
    if ([int64]$process.MainWindowHandle -ne 0) { return 'window' }
    if (@(Get-Processes | Where-Object { $_.ProcessName -eq 'POWERPNT' }).Count -gt 1) { return 'second' }
    if ($decks.others -gt 0) { return 'decks' }
    if ($null -eq $decks.others -and -not $decks.silent) { return 'unread' }
    'free'
  } catch { 'unread' }
}

function Stop-Own([string]$dir) {
  $record = Get-Content -Raw -LiteralPath (Join-Path $dir 'powerpoint.json') | ConvertFrom-Json
  $shell = Find-Recorded $record.shell 'powershell'
  if ($shell) {
    # Without its deck the job's script fails and ends normally. A PowerShell that is stopped keeps PowerPoint alive.
    [void](Close-OwnDeck $dir)
    if ($record.before -eq 0 -and $shell.Id -ne $PID -and -not $shell.WaitForExit($Grace)) { Stop-Process -Id $shell.Id -Force -ErrorAction SilentlyContinue; [void]$shell.WaitForExit($Grace) }
  }
  [GC]::Collect(); [GC]::WaitForPendingFinalizers()
  $process = if ($record.before -eq 0 -and $record.powerpoint) { Find-Recorded $record.powerpoint 'POWERPNT' }
  if ($process -and $process.WaitForExit($Grace)) { return 'ended' }
  $decks = if ($process -or $record.before -ne 0 -or -not $record.powerpoint) { Close-OwnDeck $dir }
  $state = Get-Hold $record $decks
  if ($state -eq 'free') {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    $state = if ($process.WaitForExit(60000)) { 'stopped' } else { 'running' }
  }
  if ($decks.left -and $state -notin 'ended', 'stopped') { $state += " deck $($decks.left -join ', ')" }
  if ($decks.silent -and $state -eq 'stopped') { $state += ' silent' }
  $state
}

if ($End) {
  [Console]::Out.WriteLine($(try { Stop-Own $End } catch { "unread deck $(Join-Path $End 'deck.pptx')" }))
  # A call that still waits for PowerPoint would keep this PowerShell open. The job's own PowerShell goes on.
  $inJob = try { (Get-Content -Raw -LiteralPath (Join-Path $End 'powerpoint.json') | ConvertFrom-Json).shell.pid -eq $PID } catch { $false }
  if (-not $inJob) { [Environment]::Exit(0) }
}
