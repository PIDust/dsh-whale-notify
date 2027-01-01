# helper.ps1 - helper process (foreground check + bottom-right WPF dialog + whale sound)
#
# Spawned by the plugin: powershell.exe -NoLogo -NoProfile -NonInteractive -STA
#   -ExecutionPolicy Bypass -File helper.ps1
# Talks JSON-lines protocol over stdin/stdout with the plugin:
#   request: { "id": "req-1", "op": "ping|foreground-check|notify|quit", ... }
#   reply:   { "id": "req-1", "ok": true, ... } or { "id": "req-1", "ok": false, "error": "..." }
#
# Notes:
#  - The DSH host runs cordis plugins inside a plain Node child process
#    (ELECTRON_RUN_AS_NODE=1), and the host Electron exe refuses to run any
#    other GUI app (single-instance lock). So the helper is PowerShell + WPF.
#  - Foreground check: GetForegroundWindow -> owning process name must be
#    "DeepSeek Harness.exe" (minimized / covered / unfocused means the
#    foreground window belongs to another process -> not foreground).
#  - All display text (title/body/permission/buttons) is passed in via JSON
#    so this script stays pure ASCII (PowerShell 5.1 reads .ps1 as ANSI
#    unless a BOM is present).
#  - Whale sound: System.Media.SoundPlayer over assets/whale.wav; silent
#    fallback when the file is missing.

$ErrorActionPreference = 'Stop'

# pipes must be UTF-8 both ways: requests carry Chinese text, replies too
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$HelperRoot = Split-Path -Parent $PSScriptRoot   # plugin root
$WhaleWav = Join-Path $HelperRoot 'assets\whale.wav'

function Send-Json($obj) {
    try { [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 8)) } catch {}
}
function Reply($id, $obj) { Send-Json (@{ id = $id; ok = $true } + $obj) }
function Fail($id, $error) { Send-Json (@{ id = $id; ok = $false; error = "$error" }) }

# ---------- Win32 interop (foreground check) ----------
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Win32 {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr h, uint f, StringBuilder s, ref uint size);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
    public static string ProcessName(uint pid) {
        IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (h == IntPtr.Zero) return "";
        try {
            var sb = new StringBuilder(1024); uint size = 1024;
            if (!QueryFullProcessImageName(h, 0, sb, ref size)) return "";
            string full = sb.ToString();
            int slash = Math.Max(full.LastIndexOf('\\'), full.LastIndexOf('/'));
            return slash >= 0 ? full.Substring(slash + 1) : full;
        } finally { CloseHandle(h); }
    }
}
'@ -Language CSharp

$script:DshProcessName = 'DeepSeek Harness.exe'

function Test-DshForeground {
    $hwnd = [Win32]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) { return $false }
    $pid32 = 0
    [void][Win32]::GetWindowThreadProcessId($hwnd, [ref]$pid32)
    if ($pid32 -eq 0) { return $false }
    return ([Win32]::ProcessName($pid32) -ieq $script:DshProcessName)
}

# ---------- Dialog (WPF) ----------
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Xaml

$script:Dialog = $null

# Decision settlement (top-level function; ctx is a reference-type hashtable so
# closures capture it safely): record decision -> close window -> shut down the
# WPF dispatcher (Dispatcher.Run() only returns after InvokeShutdown) -> release waiter
function Settle($ctx, $d) {
    if (-not $ctx.Done) {
        $ctx.Done = $true
        $ctx.Decision.Value = $d
        try { $ctx.Window.Close() } catch { }
        try { [System.Windows.Threading.Dispatcher]::CurrentDispatcher.InvokeShutdown() } catch { }
        $ctx.Evt.Set()
    }
}

function Show-Dialog($n) {
    $decision = [ref]$null
    $evt = New-Object System.Threading.ManualResetEvent($false)

    $window = New-Object System.Windows.Window
    $window.WindowStartupLocation = [System.Windows.WindowStartupLocation]::Manual
    $wa = [System.Windows.SystemParameters]::WorkArea
    $w = 380
    $h = if ($n.kind -eq 'approval') { 210 } else { 250 }
    $window.Width = $w
    $window.Height = $h
    $window.Left = $wa.Right - $w - 24
    $window.Top = $wa.Bottom - $h - 24
    $window.Topmost = $true
    $window.ShowInTaskbar = $false
    $window.ResizeMode = [System.Windows.ResizeMode]::NoResize
    $window.Title = $n.title

    $stack = New-Object System.Windows.Controls.StackPanel
    $stack.Margin = New-Object System.Windows.Thickness(16, 14, 16, 14)

    # title row (whale icon passed in via JSON, keeps this file ASCII)
    $titleRow = New-Object System.Windows.Controls.StackPanel
    $titleRow.Orientation = 'Horizontal'
    $icon = New-Object System.Windows.Controls.TextBlock
    $icon.Text = $n.icon
    $icon.FontSize = 18
    $titleText = New-Object System.Windows.Controls.TextBlock
    $titleText.Text = $n.title
    $titleText.FontWeight = [System.Windows.FontWeights]::Bold
    $titleText.FontSize = 15
    $titleRow.Children.Add($icon) | Out-Null
    $titleRow.Children.Add($titleText) | Out-Null
    $stack.Children.Add($titleRow) | Out-Null

    if ($n.kind -eq 'approval') {
        $reason = New-Object System.Windows.Controls.TextBlock
        $reason.Text = $n.body
        $reason.TextWrapping = 'Wrap'
        $reason.FontSize = 13
        $reason.Margin = New-Object System.Windows.Thickness(0, 0, 0, 10)
        $stack.Children.Add($reason) | Out-Null

        $permLabel = New-Object System.Windows.Controls.TextBlock
        $permLabel.Text = $n.permLabel
        $permLabel.FontSize = 12
        $permLabel.Foreground = [System.Windows.Media.Brushes]::Gray
        $permValue = New-Object System.Windows.Controls.TextBlock
        $permValue.Text = $n.permission
        $permValue.FontFamily = New-Object System.Windows.Media.FontFamily('Consolas')
        $permValue.Background = [System.Windows.Media.Brushes]::ControlLightLight
        $permValue.Padding = New-Object System.Windows.Thickness(6, 2, 6, 2)
        $permRow = New-Object System.Windows.Controls.WrapPanel
        $permRow.Children.Add($permLabel) | Out-Null
        $permRow.Children.Add($permValue) | Out-Null
        $stack.Children.Add($permRow) | Out-Null
    } else {
        $report = New-Object System.Windows.Controls.TextBlock
        $report.Text = $n.body
        $report.TextWrapping = 'Wrap'
        $report.FontSize = 13
        $report.Margin = New-Object System.Windows.Thickness(0, 0, 0, 10)
        $stack.Children.Add($report) | Out-Null
    }

    $btnRow = New-Object System.Windows.Controls.StackPanel
    $btnRow.Orientation = 'Horizontal'
    $btnRow.HorizontalAlignment = 'Right'

    function New-Button($text, $isPrimary) {
        $b = New-Object System.Windows.Controls.Button
        $b.Content = $text
        $b.FontSize = 13
        $b.Padding = New-Object System.Windows.Thickness(14, 6, 14, 6)
        $b.Margin = New-Object System.Windows.Thickness(0, 0, 8, 0)
        if ($isPrimary) {
            $b.Background = [System.Windows.Media.Brushes]::MediumBlue
            $b.Foreground = [System.Windows.Media.Brushes]::White
        }
        return $b
    }

    # buttons: labels passed in via JSON (n.buttons array, first = primary)
    for ($i = 0; $i -lt $n.buttons.Count; $i++) {
        $b = New-Button $n.buttons[$i] ($i -eq 0)
        $btnRow.Children.Add($b) | Out-Null
    }

    $stack.Children.Add($btnRow) | Out-Null
    $window.Content = $stack

    $script:Dialog = $window

    # whale sound (played on show; silent fallback when the file is missing)
    if ($n.sound -and (Test-Path $WhaleWav)) {
        try {
            $player = New-Object System.Media.SoundPlayer($WhaleWav)
            $player.Play()
        } catch { }
    }

    $window.Show() | Out-Null
    $window.Activate() | Out-Null

    # decision context (reference type: buttons / auto-decision / close share it)
    $ctx = @{ Done = $false; Decision = $decision; Evt = $evt; Window = $window }

    # user closes the window via the title-bar X (or Alt+F4): settle 'closed'
    $window.Add_Closed({ if (-not $ctx.Done) { Settle $ctx 'closed' } })

    # bind clicks: decision value comes from the buttons payload (n.decisions)
    for ($i = 0; $i -lt $n.buttons.Count; $i++) {
        $d = $n.decisions[$i]
        $b = $btnRow.Children[$i]
        if ($null -ne $b) {
            $b.Add_Click({ Settle $ctx $d }.GetNewClosure())
        }
    }

    # test hook: DSH_NOTIFY_AUTO_DECISION=<decision> auto-clicks (never set in production)
    if ($env:DSH_NOTIFY_AUTO_DECISION) {
        $autoTimer = New-Object System.Windows.Threading.DispatcherTimer
        $autoTimer.Interval = [TimeSpan]::FromMilliseconds(1200)
        $autoDecision = $env:DSH_NOTIFY_AUTO_DECISION
        $autoTimer.Add_Tick({
            param($s, $e)
            $autoTimer.Stop()
            Settle $ctx $autoDecision
        }.GetNewClosure())
        $autoTimer.Start()
    }

    [System.Windows.Threading.Dispatcher]::Run()  # blocks the render frames until the window closes

    if (-not $ctx.Done) { $decision.Value = 'closed' }
    $script:Dialog = $null
    return $decision.Value
}

# ---------- protocol loop ----------
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if (-not $line) { continue }
    try { $msg = $line | ConvertFrom-Json } catch { continue }

    $id = $msg.id
    $op = $msg.op
    try {
        switch ($op) {
            'ping' { Reply $id @{} }
            'foreground-check' { Reply $id @{ foreground = (Test-DshForeground) } }
            'notify' {
                $d = Show-Dialog $msg
                Reply $id @{ decision = $d }
            }
            'quit' { Reply $id @{}; break }
            default { Fail $id "unknown op: $op" }
        }
    } catch {
        Fail $id $_.Exception.Message
    }
    if ($op -eq 'quit') { break }
}
