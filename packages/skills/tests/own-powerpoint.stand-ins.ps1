# Runs measure.ps1 and own-powerpoint.ps1 against stand-ins for Windows' processes and for PowerPoint, and prints what
# each case did as JSON. own-powerpoint.test.ts starts it. It touches no real process.
param([string]$Scripts, [string]$Work)
$ErrorActionPreference = 'Stop'

# The window handle of each stand-in is its process ID.
Add-Type -TypeDefinition 'using System; namespace PptCom { public static class Win { public static uint GetWindowThreadProcessId(IntPtr h, out uint p) { p = (uint)h.ToInt64(); return 1; } } }'

function New-Stand($id, $name, $second, $window = 0) {
  [pscustomobject]@{ Id = $id; ProcessName = $name; StartTime = [DateTime]::new(2026, 1, 1, 0, 0, $second, [DateTimeKind]::Utc); MainWindowHandle = $window } |
    Add-Member -PassThru ScriptMethod WaitForExit { param($ms) $world.waited += $this.Id; -not ($world.processes | Where-Object Id -EQ $this.Id) }
}
$self = New-Stand $PID 'powershell' 0

function Get-Process {
  param($Name, $Id, $ErrorAction)
  if ($null -ne $Id) {
    $found = @($self) + $world.processes | Where-Object Id -EQ $Id
    if (-not $found -and $ErrorAction -eq 'Stop') { throw "no process $Id" }
    return $found
  }
  if ($Name) { return $world.processes | Where-Object ProcessName -EQ $Name }
  $world.asked++
  if ($world.asked -le $world.empty) { return }
  @($self) + $world.processes
}
function Stop-Process { param($Id, [switch]$Force, $ErrorAction) $world.stopped += $Id; if (-not $world.stuck) { Remove-Stand $Id } }
function Start-Sleep { }
function Remove-Stand($id) { $world.processes = @($world.processes | Where-Object Id -NE $id) }

function New-World { @{ processes = @(); asked = 0; empty = 0; stopped = @(); waited = @(); stuck = $false; started = 0; closed = 0; quit = 0 } }

$results = [ordered]@{}

# Cases of -End: a record of the PowerPoint 4242 and of the job's PowerShell 999, the processes that run by then, and what Close-OwnDeck finds.
function Test-End($name, $processes, $decks, $then = {}, $stuck = $false) {
  $script:world = New-World
  $world.processes = @($processes); $world.stuck = $stuck
  . (Join-Path $Scripts 'own-powerpoint.ps1')
  function Close-OwnDeck { $world.closed++; & $then; $decks }
  $dir = Join-Path $Work $name; [void](New-Item -ItemType Directory $dir)
  $record = @{ before = 0; shell = @{ pid = 999; started = (Get-StartTicks $shell) } }
  if ($name -ne 'unknown') { $record.powerpoint = @{ pid = 4242; started = (Get-StartTicks (New-Stand 4242 'POWERPNT' 5)) } }
  Save-Record $dir $record
  $results[$name] = [ordered]@{ outcome = (Stop-Own $dir); stopped = $world.stopped; closed = $world.closed; waited = $world.waited.Count }
}
$own = New-Stand 4242 'POWERPNT' 5
$user = New-Stand 7 'POWERPNT' 1 77
$shell = New-Stand 999 'powershell' 4
Test-End 'shell' @($shell, $own, $user) $null
Test-End 'reused-shell' @((New-Stand 999 'powershell' 8), $own) $null
Test-End 'unknown' @($shell, $own) $null
Test-End 'hangs' @($own, $user) $null
Test-End 'quits' @($own, $user) 0 { Remove-Stand 4242 }
Test-End 'lingers' @($own) 0
Test-End 'stuck' @($own) $null {} $true
Test-End 'gone' @($user) $null
Test-End 'reused-by-another-program' @((New-Stand 4242 'notepad' 5)) $null
Test-End 'reused-by-a-later-powerpoint' @((New-Stand 4242 'POWERPNT' 6)) $null
Test-End 'reused-while-it-closed' @($own) $null { $world.processes = @(New-Stand 4242 'POWERPNT' 9) }
Test-End 'window' @((New-Stand 4242 'POWERPNT' 5 99)) $null
Test-End 'window-meanwhile' @($own) $null { $world.processes = @(New-Stand 4242 'POWERPNT' 5 99) }
Test-End 'other-deck' @($own) 1

# Cases of measure.ps1: the PowerPoints that ran before, and a PowerPoint that opens a deck of no slides, or fails to open or export it.
function Test-Measure($name, $before, [switch]$AllowRunning, $empty = 0, $fails = '', $window = 0) {
  $script:world = New-World
  $world.processes = @($before); $world.empty = $empty; $world.decks = 0
  $dir = Join-Path $Work $name; [void](New-Item -ItemType Directory $dir)
  foreach ($file in 'measure.ps1', 'own-powerpoint.ps1') { Copy-Item (Join-Path $Scripts $file) $dir }
  $opened = [pscustomobject]@{ Slides = @(); SectionProperties = @{ Count = 0 }; PageSetup = @{ SlideWidth = 960; SlideHeight = 540 } } |
    Add-Member -PassThru ScriptMethod Close { $world.closed++; $world.decks-- } |
    Add-Member -PassThru ScriptMethod SaveAs { throw 'the PDF failed' }
  $decks = New-Object psobject | Add-Member -PassThru ScriptProperty Count { $world.decks } |
    Add-Member -PassThru ScriptMethod Open { if ($fails -eq 'open') { throw 'the open failed' }; $world.decks++; $opened }
  $app = [pscustomobject]@{ HWND = $(if ($before) { 7 } else { 4242 }); Version = '16.0'; Build = '1'; Presentations = $decks } |
    Add-Member -PassThru ScriptMethod Quit { $world.quit++; Remove-Stand 4242 }
  function New-Object {
    param($TypeName, $ArgumentList, $ComObject)
    if (-not $ComObject) { return Microsoft.PowerShell.Utility\New-Object @PSBoundParameters }
    $world.started++
    if (-not @($world.processes | Where-Object ProcessName -EQ 'POWERPNT')) { $world.processes = @($world.processes) + (New-Stand 4242 'POWERPNT' 5 $window) }
    $app
  }
  $problem = $null; $global:LASTEXITCODE = 0
  try { [void](& (Join-Path $dir 'measure.ps1') -Name deck -Pdf:($fails -eq 'pdf') -AllowRunning:$AllowRunning) } catch { $problem = $_.Exception.Message }
  $file = Join-Path $dir 'powerpoint.json'
  $record = if (Test-Path $file) { Get-Content -Raw $file | ConvertFrom-Json }
  $results[$name] = [ordered]@{ exit = $LASTEXITCODE; problem = $problem; record = $record; started = $world.started; closed = $world.closed; quit = $world.quit; asked = $world.asked; report = (Test-Path (Join-Path $dir 'deck.json')) }
}
Test-Measure 'measures' @()
Test-Measure 'fails-to-open' @() -fails open
Test-Measure 'fails-to-export' @() -fails pdf
Test-Measure 'open-before' @($user)
Test-Measure 'open-before-and-allowed' @($user) -AllowRunning
Test-Measure 'open-before-and-fails' @($user) -AllowRunning -fails pdf
Test-Measure 'one-empty-count' @() -empty 1
Test-Measure 'empty-counts' @() -empty 2
Test-Measure 'empty-counts-and-allowed' @() -AllowRunning -empty 2
Test-Measure 'opened-meanwhile' @() -window 99

$results | ConvertTo-Json -Depth 5 -Compress
