# Tells the PowerPoint that a job started from every other one, and is the one place that decides whether it may be
# stopped. measure.ps1 loads the functions to count and to record it. powerpoint.mjs runs this script with -End after
# each job that recorded one. Nothing here calls Quit(), because that also closes a window that the user opened in the
# same process. PowerPoint ends by itself once its last deck is closed and each script that held it has ended normally.
#
# -End prints what became of the job's PowerPoint: ended, stopped, running (it outlived the stop), or why it was left:
# window, second (another POWERPNT process), decks, unread (Windows or PowerPoint gave no usable answer) or unknown (the
# job recorded none). "deck" after that says that the job's deck may still be open in it, and "silent" that it was
# stopped without an answer about its decks.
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

# Adds the PowerPoint behind $app to the record, for a job that found none running.
function Add-Own($record, $app) {
  try {
    $id = [uint32]0; [void][PptCom.Win]::GetWindowThreadProcessId([IntPtr]$app.HWND, [ref]$id)
    $process = Get-Process -Id ([int]$id) -ErrorAction Stop
    if ($process.ProcessName -ne 'POWERPNT') { throw "its window belongs to $($process.ProcessName)" }
    $record.powerpoint = @{ pid = $process.Id; started = (Get-StartTicks $process) }
  } catch { $record.reason = $_.Exception.Message }
}

# The recorded process, or nothing once it has ended, also when its ID belongs to another process by now.
function Find-Recorded($recorded, [string]$name) {
  Get-Processes | Where-Object { $_.Id -eq $recorded.pid -and $_.ProcessName -eq $name -and (Get-StartTicks $_) -eq $recorded.started }
}

# Closes the job's deck by its path and counts the decks that are left, those in Protected View too, which PowerPoint
# keeps apart. It asks again while PowerPoint refuses. A call to a PowerPoint that is busy or hangs doesn't return, so
# the call runs beside this script, and no answer in time counts as silent.
function Close-OwnDeck([string]$dir) {
  $caller = [PowerShell]::Create().AddScript({
      param($folder, $until)
      while ($true) {
        try {
          $app = [PptCom.Win]::Attach()
          foreach ($deck in @($app.Presentations)) { if ($deck.FullName -like "*\$folder\deck.pptx") { $deck.Close() } }
          $deck = $null
          $count = $app.Presentations.Count
          $names = @($app.Presentations | ForEach-Object { $_.FullName })
          $views = $app.ProtectedViewWindows.Count
          if ($null -eq $count -or $null -eq $views -or $names.Count -ne $count -or $names -contains $null) { throw 'PowerPoint gave no list of its decks' }
          $own = @($names | Where-Object { $_ -like "*\$folder\deck.pptx" }).Count
          return @{ open = $own -gt 0; others = $count - $own + $views }
        } catch {
          $cause = $_.Exception.GetBaseException()
          # 0x80010001 and 0x8001010A are PowerPoint's refusals while it is busy.
          if ([DateTime]::UtcNow -ge $until) { return @{ open = $true; silent = $cause.HResult -in 0x80010001, 0x8001010A; unread = $true } }
          Start-Sleep -Milliseconds 250
        }
      }
    }).AddArgument((Split-Path -Leaf $dir)).AddArgument([DateTime]::UtcNow.AddMilliseconds($Patience))
  $asked = $caller.BeginInvoke()
  if (-not $asked.AsyncWaitHandle.WaitOne($Patience + $Slack)) { return @{ open = $true; silent = $true } }
  $caller.EndInvoke($asked) | Select-Object -First 1
  $caller.Dispose()
}

# Why the job's PowerPoint has to stay, or 'free' when it may be stopped. Someone who opens PowerPoint while the job
# runs gets a window in the job's process, or, while that is busy, a second process that waits for it.
function Get-Hold($record, $decks) {
  try {
    if (-not $record.powerpoint) { return 'unknown' }
    $process = Find-Recorded $record.powerpoint 'POWERPNT'
    if (-not $process) { return 'ended' }
    if ($null -eq $process.MainWindowHandle) { return 'unread' }
    if ([int64]$process.MainWindowHandle -ne 0) { return 'window' }
    if (@(Get-Processes | Where-Object { $_.ProcessName -eq 'POWERPNT' }).Count -gt 1) { return 'second' }
    if ($decks.others -gt 0) { return 'decks' }
    if ($decks.unread -and -not $decks.silent) { return 'unread' }
    'free'
  } catch { 'unread' }
}

function Stop-Own([string]$dir) {
  $record = Get-Content -Raw -LiteralPath (Join-Path $dir 'powerpoint.json') | ConvertFrom-Json
  $shell = Find-Recorded $record.shell 'powershell'
  if ($shell) {
    # Without its deck the job's script fails and ends normally. A PowerShell that is stopped keeps PowerPoint alive.
    [void](Close-OwnDeck $dir)
    if ($shell.Id -ne $PID -and -not $shell.WaitForExit($Grace)) { Stop-Process -Id $shell.Id -Force -ErrorAction SilentlyContinue; [void]$shell.WaitForExit($Grace) }
  }
  [GC]::Collect(); [GC]::WaitForPendingFinalizers()
  $process = if ($record.powerpoint) { Find-Recorded $record.powerpoint 'POWERPNT' }
  if ($process -and $process.WaitForExit($Grace)) { return 'ended' }
  $decks = if ($process -or -not $record.powerpoint) { Close-OwnDeck $dir }
  $state = Get-Hold $record $decks
  if ($state -eq 'free') {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    $state = if ($process.WaitForExit(60000)) { 'stopped' } else { 'running' }
  }
  if ($decks.open -and $state -notin 'ended', 'stopped') { $state += ' deck' }
  if ($decks.silent -and $state -eq 'stopped') { $state += ' silent' }
  $state
}

if ($End) {
  [Console]::Out.WriteLine($(try { Stop-Own $End } catch { 'unread deck' }))
  # A call that still waits for PowerPoint would keep this PowerShell open. The job's own PowerShell goes on.
  $inJob = try { (Get-Content -Raw -LiteralPath (Join-Path $End 'powerpoint.json') | ConvertFrom-Json).shell.pid -eq $PID } catch { $false }
  if (-not $inJob) { [Environment]::Exit(0) }
}
