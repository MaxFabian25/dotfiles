# Runs measure.ps1 and own-powerpoint.ps1 against stand-ins for Windows' processes and for PowerPoint, and prints what
# each case did as JSON. own-powerpoint.test.ts starts it once for each part. It touches no real process.
param([string]$Scripts, [string]$Work, [ValidateSet('end', 'measure', 'recipe')][string]$Part)
$ErrorActionPreference = 'Stop'

# PowerPoint as own-powerpoint.ps1 sees it. It is compiled, because Close-OwnDeck asks it beside the script.
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Threading;
namespace PptCom {
  public class Counted { public object Count; }
  public class Deck {
    public string FullName; public Counted Windows = new Counted { Count = 0 };
    public void Close() { if (Win.KeepsDeck) { throw new COMException("the deck stays"); } Win.Closed.Add(FullName); Win.Decks.Remove(this); }
  }
  public class Decks : List<Deck> {
    public Deck Open(string name, int readOnly, int untitled, int window) { Deck d = new Deck { FullName = Win.Spelled ?? name }; Add(d); return d; }
  }
  public class Show { public Deck Presentation; }
  public class Views { public object Count { get { return Win.Views; } } }
  public class App {
    public int HWND = 4242;
    public List<Show> SlideShowWindows { get { return Win.Shows; } }
    public Decks Presentations { get { return Win.Decks; } }
    public Views ProtectedViewWindows { get { return new Views(); } }
    public void Quit() { Win.Quits++; }
  }
  public static class Win {
    public static Decks Decks; public static List<Show> Shows; public static List<string> Closed; public static object Views;
    public static int Quits, Refusals, Code, BusyMs; public static bool KeepsDeck, Hangs, OpensWindow; public static long Window; public static string Spelled;
    public static void Reset(params string[] decks) {
      Shows = new List<Show>(); Decks = new Decks(); foreach (string d in decks) { Decks.Add(new Deck { FullName = d }); }
      Closed = new List<string>(); Views = 0; Quits = 0; Refusals = 0; BusyMs = 0; KeepsDeck = false; Hangs = false; OpensWindow = false; Window = 0; Spelled = null;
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
# A deck with a window, as the user opens one.
function Open-Deck($name, $windows = 1) { $deck = [PptCom.Win]::Decks.Open($name, 0, 0, -1); $deck.Windows.Count = $windows; $deck }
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
function Get-CimInstance { param($ClassName, $Filter, $OperationTimeoutSec) if ($Filter -eq 'ProcessId=4242') { @{ CommandLine = $world.command } } }
function Stop-Process { param($Id, [switch]$Force, $ErrorAction) $world.stopped += $Id; if (-not $world.stuck) { Remove-Stand $Id } }
function Remove-Stand($id) { $world.processes = @($world.processes | Where-Object Id -NE $id) }

# A world: the processes that run, those that end by themselves when waited for, and what happened to them.
function New-World { @{ processes = @(); ends = @(); asked = 0; empty = 0; stopped = @(); stuck = $false; started = 0; closed = 0; quit = 0; command = '"C:\Office\POWERPNT.EXE" /AUTOMATION -Embedding' } }

$results = [ordered]@{}

# Cases of -End for a job in the folder pptcom-1 that recorded the PowerPoint 4242 and the PowerShell 999. $setUp changes
# the world: by default PowerPoint holds the job's deck, the job's PowerShell has ended, and nothing ends by itself.
function Test-End($name, $setUp = {}, $jobShell = 999, $limits = $answers) {
  $Patience = $limits.Patience; $Slack = $limits.Slack
  $script:world = New-World
  $world.processes = @(New-Own)
  $dir = Join-Path $Work "$name/pptcom-1"; [void](New-Item -ItemType Directory $dir)
  $path = Join-Path $dir 'deck.pptx'
  [PptCom.Win]::Reset($path)
  $recorded = @{ pid = 4242; started = (Get-StartTicks (New-Own)) }
  $before = 0
  . $setUp
  $record = @{ before = $before; shell = @{ pid = $jobShell; started = (Get-StartTicks $(if ($jobShell -eq $PID) { $self } else { $shell })) } }
  if ($recorded) { $record.powerpoint = $recorded }
  Save-Record $dir $record
  $said = try { Stop-Own $dir } catch { "threw $($_.Exception.Message)" }
  # The job's own deck reads as "own" in the results, because its path is new in each run.
  $results[$name] = [ordered]@{ said = $said.Replace($path, 'own'); stopped = $world.stopped; closed = @([PptCom.Win]::Closed | ForEach-Object { $_.Replace($path, 'own') }); quits = [PptCom.Win]::Quits }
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
  Test-End 'window' { [PptCom.Win]::Window = 77; [void](Open-Deck 'T:\user\deck.pptx') }
  Test-End 'window-while-busy' { [PptCom.Win]::BusyMs = 300; [PptCom.Win]::OpensWindow = $true }
  Test-End 'window-and-deck-stays' { [PptCom.Win]::Window = 77; [PptCom.Win]::KeepsDeck = $true } -limits $givesUp
  Test-End 'other-deck' { [void](Open-Deck 'T:\pptcom-2\deck.pptx' 0) }
  Test-End 'same-names' { [PptCom.Win]::Window = 77; [void](Open-Deck 'T:\user\pptcom-1\deck.pptx') }
  Test-End 'same-names-without-a-window' { [void](Open-Deck 'https://drive/pptcom-1/deck.pptx' 0) }
  Test-End 'short-folder-name' { [void](Open-Deck 'T:\PPTCOM~1\deck.pptx' 0) }
  Test-End 'own-deck-in-a-window' { [PptCom.Win]::Decks[0].Windows.Count = 1 }
  Test-End 'own-deck-in-a-slide-show' { [PptCom.Win]::Shows.Add([PptCom.Show]@{ Presentation = [PptCom.Win]::Decks[0] }) }
  Test-End 'users-slide-show' { [PptCom.Win]::Shows.Add([PptCom.Show]@{ Presentation = (Open-Deck 'T:\user\talk.pptx' 0) }) }
  Test-End 'unknown-and-ended' { $recorded = $null; $world.processes = @() } -limits $givesUp
  Test-End 'deck-windows-unread' { [PptCom.Win]::Decks[0].Windows.Count = $null } -limits $givesUp
  Test-End 'recorded-as-open-before' { $before = 1; $world.processes += $shell }
  Test-End 'no-answer-at-all' { function Close-OwnDeck { } }
  Test-End 'protected-view' { [PptCom.Win]::Views = 1 }
  Test-End 'second-process' { $world.processes += $user }
  Test-End 'hangs' { [PptCom.Win]::Hangs = $true } -limits $cutOff
  Test-End 'refuses-once' { [PptCom.Win]::Refusals = 1; [PptCom.Win]::Code = 0x80010001 }
  Test-End 'refuses' { [PptCom.Win]::Refusals = 99; [PptCom.Win]::Code = 0x80010001 } -limits $givesUp
  Test-End 'asks-to-retry-later' { [PptCom.Win]::Refusals = 99; [PptCom.Win]::Code = 0x8001010A } -limits $givesUp
  Test-End 'no-usable-answer' { [PptCom.Win]::Refusals = 99; [PptCom.Win]::Code = 0x800401E3 } -limits $givesUp
  Test-End 'views-unread' { [PptCom.Win]::Views = $null } -limits $givesUp
  Test-End 'window-unread' { $world.processes = @(New-Own | Add-Member -Force -PassThru NoteProperty MainWindowHandle $null) }
  Test-End 'no-process-list' { $world.empty = 99 }
  # Windows PowerShell goes on after an error by itself, unlike this script.
  $script:world = New-World
  $results['without-a-record'] = [ordered]@{ said = & { $ErrorActionPreference = 'Continue'; try { Stop-Own $Work } catch { 'threw' } } }
  Test-End 'process-list-lost' { $world.processes = @(New-Own | Add-Member -Force -PassThru ScriptMethod WaitForExit { $world.empty = 99; $false }) }
}

# Cases of measure.ps1: the PowerPoints that ran before, and a PowerPoint that opens a deck of no slides, or fails to open or export it.
function Test-Measure($name, $before, [switch]$AllowRunning, $empty = 0, $fails = '', $command) {
  $script:world = New-World
  if ($command) { $world.command = $command }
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
  Test-Measure 'attached-to-the-users' @() -command '"C:\Office\POWERPNT.EXE" "C:\Users\u\report.pptx"'
  Test-Measure 'empty-counts-and-allowed' @() -AllowRunning -empty 2
}

# The script in own-scripts.md, word by word, for a deck of the user's. In "recipe" the user opens a deck during its work
# whose folder and file have the job's names. In "recipe-show" its work starts a slide show and then fails. In
# "recipe-spelled" PowerPoint gives the deck's path in another spelling, so that only the script's own Close finds it.
if ($Part -eq 'recipe') {
  $notes = [IO.File]::ReadAllText((Join-Path $Scripts '../references/own-scripts.md'))
  $recipe = [regex]::Match($notes, '(?s)```powershell\r?\n(.*?)```').Groups[1].Value
  Copy-Item (Join-Path $Scripts 'own-powerpoint.ps1') $Work
  [IO.File]::WriteAllText((Join-Path $Work 'recipe.ps1'), $recipe.Replace('# your work', '& $yourWork'))
  $source = Join-Path $Work 'report.pptx'; [IO.File]::WriteAllText($source, 'a deck')
  function New-Object {
    param($TypeName, $ArgumentList, $ComObject)
    if (-not $ComObject) { return Microsoft.PowerShell.Utility\New-Object @PSBoundParameters }
    $world.processes = @(New-Own); [PptCom.App]::new()
  }
  function Hide-Paths($text) { $text.Replace($world.users, 'the user''s').Replace((Join-Path $world.dir 'deck.pptx'), 'own').Replace($world.dir, 'its own') }
  function Get-Said($call) {
    $said = [IO.StringWriter]::new(); $out = [Console]::Out; [Console]::SetOut($said)
    try { & $call } catch { $world.problem = $_.Exception.Message } finally { [Console]::SetOut($out) }
    @((Hide-Paths $said.ToString().Trim()) -split '\r?\n')
  }
  function Test-Recipe($name, $yourWork, $spelled) {
    $script:world = New-World
    $world.users = 'none'; $world.problem = ''
    [PptCom.Win]::Reset()
    if ($spelled) { [PptCom.Win]::Spelled = $spelled }
    $said = Get-Said { & (Join-Path $Work 'recipe.ps1') -Source $source }
    $results[$name] = [ordered]@{
      said = $said; problem = $world.problem; folder = Split-Path -Leaf $world.dir; stopped = $world.stopped
      closed = @([PptCom.Win]::Closed | ForEach-Object { Hide-Paths $_ }); left = @([PptCom.Win]::Decks | ForEach-Object { Hide-Paths $_.FullName })
    }
    # The same end again, while Windows gives no process list.
    $world.empty = 99
    $results[$name].fails = Get-Said { & (Join-Path $Work 'own-powerpoint.ps1') -End $world.dir }
    Remove-Item -Recurse -LiteralPath $world.dir
  }
  Test-Recipe 'recipe' {
    $world.dir = $dir
    [PptCom.Win]::Window = 77; $world.users = "T:\user\$(Split-Path -Leaf $dir)\deck.pptx"; [void](Open-Deck $world.users)
  }
  Test-Recipe 'recipe-show' {
    $world.dir = $dir
    [PptCom.Win]::Shows.Add([PptCom.Show]@{ Presentation = $deck }); throw 'the link test failed'
  }
  Test-Recipe 'recipe-spelled' { $world.dir = $dir } 'T:\PPTCOM~1\deck.pptx'
}

$results | ConvertTo-Json -Depth 5 -Compress
