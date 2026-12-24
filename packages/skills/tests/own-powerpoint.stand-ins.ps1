# Runs measure.ps1 and own-powerpoint.ps1 against stand-ins for Windows' processes and for PowerPoint, and prints what
# each case did as JSON. own-powerpoint.test.ts starts it once for each part. It touches no real process.
param([string]$Scripts, [string]$Work, [ValidateSet('end', 'measure')][string]$Part)
$ErrorActionPreference = 'Stop'

# PowerPoint as own-powerpoint.ps1 sees it. It is compiled, because Close-OwnDeck asks it beside the script.
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Threading;
namespace PptCom {
  public class Deck {
    public string FullName;
    public void Close() { if (Win.KeepsDeck) { throw new COMException("the deck stays"); } Win.Closed.Add(FullName.Split('\\')[1]); Win.Decks.Remove(this); }
  }
  public class Views { public object Count { get { return Win.Views; } } }
  public class App {
    public List<Deck> Presentations { get { return Win.Decks; } }
    public Views ProtectedViewWindows { get { return new Views(); } }
    public void Quit() { Win.Quits++; }
  }
  public static class Win {
    public static List<Deck> Decks; public static List<string> Closed; public static object Views;
    public static int Quits, Refusals, Code, BusyMs; public static bool KeepsDeck, Hangs, OpensWindow; public static long Window;
    public static void Reset(params string[] decks) {
      Decks = new List<Deck>(); foreach (string d in decks) { Decks.Add(new Deck { FullName = d }); }
      Closed = new List<string>(); Views = 0; Quits = 0; Refusals = 0; BusyMs = 0; KeepsDeck = false; Hangs = false; OpensWindow = false; Window = 0;
    }
    // The window handle of each stand-in is its process ID.
    public static uint GetWindowThreadProcessId(IntPtr h, out uint p) { p = (uint)h.ToInt64(); return 1; }
    public static object Attach() {
      if (Refusals-- > 0) { throw new COMException("refused", Code); }
      if (Hangs) { Thread.Sleep(10000); throw new COMException("answers after its case is over"); }
      Thread.Sleep(BusyMs);
      if (OpensWindow) { Window = 77; }
      return new App();
    }
  }
}
'@

function New-Stand($id, $name, $second, $window = 0) {
  [pscustomobject]@{ Id = $id; ProcessName = $name; StartTime = [DateTime]::new(2026, 1, 1, 0, 0, $second, [DateTimeKind]::Utc); MainWindowHandle = $window } |
    Add-Member -PassThru ScriptMethod WaitForExit { param($ms) if ($this.Id -in $world.ends) { Remove-Stand $this.Id }; -not ($world.processes | Where-Object Id -EQ $this.Id) }
}
# The job's PowerPoint, which shows a window once the stand-in for its COM object says so.
function New-Own { New-Stand 4242 'POWERPNT' 5 | Add-Member -Force -PassThru ScriptProperty MainWindowHandle { [PptCom.Win]::Window } }
$self = New-Stand $PID 'powershell' 0 | Add-Member -Force -PassThru ScriptMethod WaitForExit { $false }

function Get-Process {
  param($Name, $Id, $ErrorAction)
  if ($null -ne $Id) {
    $found = @($self) + $world.processes | Where-Object Id -EQ $Id
    if (-not $found -and $ErrorAction -eq 'Stop') { throw "no process $Id" }
    return $found
  }
  $world.asked++
  if ($world.asked -le $world.empty) { return }
  @($self) + $world.processes
}
function Stop-Process { param($Id, [switch]$Force, $ErrorAction) $world.stopped += $Id; if (-not $world.stuck) { Remove-Stand $Id } }
function Remove-Stand($id) { $world.processes = @($world.processes | Where-Object Id -NE $id) }

# A world: the processes that run, those that end by themselves when waited for, and what happened to them.
function New-World { @{ processes = @(); ends = @(); asked = 0; empty = 0; stopped = @(); stuck = $false; started = 0; closed = 0; quit = 0 } }

$results = [ordered]@{}

# Cases of -End for a job in the folder pptcom-1 that recorded the PowerPoint 4242 and the PowerShell 999. $setUp changes
# the world: by default PowerPoint holds the job's deck, the job's PowerShell has ended, and nothing ends by itself.
function Test-End($name, $setUp = {}, $jobShell = 999, $limits = $answers) {
  $Patience = $limits.Patience; $Slack = $limits.Slack
  $script:world = New-World
  $world.processes = @(New-Own)
  [PptCom.Win]::Reset('T:\pptcom-1\deck.pptx')
  $recorded = @{ pid = 4242; started = (Get-StartTicks (New-Own)) }
  . $setUp
  $dir = Join-Path $Work "$name/pptcom-1"; [void](New-Item -ItemType Directory $dir)
  $record = @{ before = 0; shell = @{ pid = $jobShell; started = (Get-StartTicks $(if ($jobShell -eq $PID) { $self } else { $shell })) } }
  if ($recorded) { $record.powerpoint = $recorded }
  Save-Record $dir $record
  $said = try { Stop-Own $dir } catch { "threw $($_.Exception.Message)" }
  $results[$name] = [ordered]@{ said = $said; stopped = $world.stopped; closed = [PptCom.Win]::Closed; quits = [PptCom.Win]::Quits }
}
. (Join-Path $Scripts 'own-powerpoint.ps1')
$Grace = 1
# No case depends on how fast this machine is. A case that expects an answer waits up to a minute for it, one that
# expects refusals gives up after the first, and only a call that hangs is cut off.
$answers = @{ Patience = 60000; Slack = 0 }; $givesUp = @{ Patience = 0; Slack = 60000 }; $cutOff = @{ Patience = 0; Slack = 200 }
$user = New-Stand 7 'POWERPNT' 1 77
$shell = New-Stand 999 'powershell' 4
if ($Part -eq 'end') {
  Test-End 'lingers'
  Test-End 'ends' { $world.ends = @(4242) }
  Test-End 'stuck' { $world.stuck = $true }
  Test-End 'gone' { $world.processes = @() }
  Test-End 'reused-by-another-program' { $world.processes = @(New-Stand 4242 'notepad' 5) }
  Test-End 'reused-by-a-later-powerpoint' { $world.processes = @(New-Stand 4242 'POWERPNT' 6) }
  Test-End 'shell-ends' { $world.processes += $shell; $world.ends = @(999, 4242) }
  Test-End 'shell-hangs' { $world.processes += $shell }
  Test-End 'shell-reused' { $world.processes += New-Stand 999 'powershell' 8 }
  Test-End 'own-shell' { } $PID
  Test-End 'unknown' { $recorded = $null }
  Test-End 'window' { [PptCom.Win]::Window = 77; [PptCom.Win]::Decks.Add([PptCom.Deck]@{ FullName = 'T:\user\deck.pptx' }) }
  Test-End 'window-while-busy' { [PptCom.Win]::BusyMs = 300; [PptCom.Win]::OpensWindow = $true }
  Test-End 'window-and-deck-stays' { [PptCom.Win]::Window = 77; [PptCom.Win]::KeepsDeck = $true } -limits $givesUp
  Test-End 'other-deck' { [PptCom.Win]::Decks.Add([PptCom.Deck]@{ FullName = 'T:\pptcom-2\deck.pptx' }) }
  Test-End 'protected-view' { [PptCom.Win]::Views = 1 }
  Test-End 'second-process' { $world.processes += $user }
  Test-End 'hangs' { [PptCom.Win]::Hangs = $true } -limits $cutOff
  Test-End 'refuses-once' { [PptCom.Win]::Refusals = 1; [PptCom.Win]::Code = 0x80010001 }
  Test-End 'refuses' { [PptCom.Win]::Refusals = 99; [PptCom.Win]::Code = 0x80010001 } -limits $givesUp
  Test-End 'no-usable-answer' { [PptCom.Win]::Refusals = 99; [PptCom.Win]::Code = 0x800401E3 } -limits $givesUp
  Test-End 'views-unread' { [PptCom.Win]::Views = $null } -limits $givesUp
  Test-End 'window-unread' { $world.processes = @(New-Own | Add-Member -Force -PassThru NoteProperty MainWindowHandle $null) }
  Test-End 'no-process-list' { $world.empty = 99 }
  Test-End 'process-list-lost' { $world.processes = @(New-Own | Add-Member -Force -PassThru ScriptMethod WaitForExit { $world.empty = 99; $false }) }
}

# Cases of measure.ps1: the PowerPoints that ran before, and a PowerPoint that opens a deck of no slides, or fails to open or export it.
function Test-Measure($name, $before, [switch]$AllowRunning, $empty = 0, $fails = '') {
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
    Add-Member -PassThru ScriptMethod Quit { $world.quit++ }
  function New-Object {
    param($TypeName, $ArgumentList, $ComObject)
    if (-not $ComObject) { return Microsoft.PowerShell.Utility\New-Object @PSBoundParameters }
    $world.started++
    if (-not @($world.processes | Where-Object ProcessName -EQ 'POWERPNT')) { $world.processes = @($world.processes) + (New-Stand 4242 'POWERPNT' 5) }
    $app
  }
  $problem = $null; $global:LASTEXITCODE = 0
  try { [void](& (Join-Path $dir 'measure.ps1') -Name deck -Pdf:($fails -eq 'pdf') -AllowRunning:$AllowRunning) } catch { $problem = $_.Exception.Message }
  $file = Join-Path $dir 'powerpoint.json'
  $record = if (Test-Path $file) { Get-Content -Raw $file | ConvertFrom-Json }
  $results[$name] = [ordered]@{ exit = $LASTEXITCODE; problem = $problem; record = $record; started = $world.started; closed = $world.closed; quit = $world.quit; asked = $world.asked; report = (Test-Path (Join-Path $dir 'deck.json')) }
}
if ($Part -eq 'measure') {
  Test-Measure 'measures' @()
  Test-Measure 'fails-to-open' @() -fails open
  Test-Measure 'fails-to-export' @() -fails pdf
  Test-Measure 'open-before' @($user)
  Test-Measure 'open-before-and-allowed' @($user) -AllowRunning
  Test-Measure 'open-before-and-fails' @($user) -AllowRunning -fails pdf
  Test-Measure 'one-empty-count' @() -empty 1
  Test-Measure 'empty-counts' @() -empty 2
  Test-Measure 'empty-counts-and-allowed' @() -AllowRunning -empty 2
}

$results | ConvertTo-Json -Depth 5 -Compress
