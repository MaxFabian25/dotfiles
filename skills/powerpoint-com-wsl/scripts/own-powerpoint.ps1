# Tells the PowerPoint that a job started from every other one. measure.ps1 loads these functions to count and to
# record it, and powerpoint.mjs runs this script with -End after a job without a result.
param([string]$End)

if (-not ('PptCom.Win' -as [type])) {
  Add-Type -Namespace PptCom -Name Win -MemberDefinition '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);'
}

# How many POWERPNT processes run, or $null when Windows gave no process list twice. A real list holds this PowerShell.
function Measure-PowerPoint {
  foreach ($ask in 1, 2) {
    $all = @(Get-Process -ErrorAction SilentlyContinue)
    if (@($all | ForEach-Object { $_.Id }) -contains $PID) { return @($all | Where-Object { $_.ProcessName -eq 'POWERPNT' }).Count }
  }
  return $null
}

function Get-WindowProcess($window) { $id = [uint32]0; [void][PptCom.Win]::GetWindowThreadProcessId([IntPtr]$window, [ref]$id); [int]$id }

# Whether a process shows a window. The window of a hidden PowerPoint doesn't count.
function Test-Window([int]$id) { [int64](Get-Process -Id $id -ErrorAction SilentlyContinue).MainWindowHandle -ne 0 }

function Save-Record([string]$dir, $record) { [IO.File]::WriteAllText((Join-Path $dir 'powerpoint.json'), ($record | ConvertTo-Json -Compress)) }

function Get-StartTicks($process) { $process.StartTime.ToUniversalTime().Ticks.ToString() }

# What a job records before it starts PowerPoint: how many it found, and the job's own PowerShell.
function New-Record($before) { @{ before = $before; shell = @{ pid = $PID; started = (Get-StartTicks (Get-Process -Id $PID)) } } }

# Adds the PowerPoint behind $app to the record, for a job that found none running.
function Add-Own($record, $app) {
  try {
    $process = Get-Process -Id (Get-WindowProcess $app.HWND) -ErrorAction Stop
    if ($process.ProcessName -ne 'POWERPNT') { throw "its window belongs to $($process.ProcessName)" }
    $record.powerpoint = @{ pid = $process.Id; started = (Get-StartTicks $process) }
  } catch { $record.reason = $_.Exception.Message }
}

# The recorded process, or nothing once it has ended, also when its ID belongs to another process by now.
function Find-Recorded($recorded, [string]$name) {
  $process = Get-Process -Id $recorded.pid -ErrorAction SilentlyContinue
  if ($process -and $process.ProcessName -eq $name -and (Get-StartTicks $process) -eq $recorded.started) { $process }
}

# Closes the job's deck and quits a PowerPoint that it leaves without decks. Gives how many decks are left. Gives $null
# when no deck was open, and when PowerPoint did not answer within 20 s, because a call to one that hangs never returns.
# The object it attaches to has no window handle to compare, so the deck's path is what proves that it is the job's.
function Close-OwnDeck([string]$dir) {
  $shell = [PowerShell]::Create().AddScript({
      param($folder)
      $app = [Runtime.InteropServices.Marshal]::GetActiveObject('PowerPoint.Application')
      $own = @($app.Presentations | Where-Object { $_.FullName -like "*\$folder\deck.pptx" })
      $own | ForEach-Object { $_.Close() }
      $left = $app.Presentations.Count
      if ($own -and $left -eq 0) { $app.Quit() }
      if ($own -or $left -gt 0) { $left }
    }).AddArgument((Split-Path -Leaf $dir))
  $asked = $shell.BeginInvoke()
  if (-not $asked.AsyncWaitHandle.WaitOne(20000)) { return $null }
  try { $shell.EndInvoke($asked) | Select-Object -First 1 } catch { $null }
}

# Ends the job's PowerShell, which would go on with the deck, and then the recorded PowerPoint. Someone who opens
# PowerPoint while the job runs gets a window in this same process, so a PowerPoint with a window stays, and so does
# one that holds another deck.
function Stop-Own([string]$dir) {
  $record = Get-Content -Raw -LiteralPath (Join-Path $dir 'powerpoint.json') | ConvertFrom-Json
  $shell = Find-Recorded $record.shell 'powershell'
  if ($shell) { Stop-Process -Id $shell.Id -Force -ErrorAction SilentlyContinue; [void]$shell.WaitForExit(10000) }
  if (-not $record.powerpoint) { return 'unknown' }
  $process = Find-Recorded $record.powerpoint 'POWERPNT'
  if (-not $process) { return 'gone' }
  if (Test-Window $process.Id) { return 'window' }
  $decks = Close-OwnDeck $dir
  if ($decks -gt 0) { return 'decks' }
  if ($null -ne $decks -and $process.WaitForExit(5000)) { return 'quit' }
  $process = Find-Recorded $record.powerpoint 'POWERPNT'
  if (-not $process) { return 'quit' }
  if (Test-Window $process.Id) { return 'window' }
  Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
  if ($process.WaitForExit(60000)) { 'stopped' } else { 'running' }
}

if ($End) {
  [Console]::Out.WriteLine((Stop-Own $End))
  # A call that still waits for PowerPoint must not go on after this answer.
  [Environment]::Exit(0)
}
