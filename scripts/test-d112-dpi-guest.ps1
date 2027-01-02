# Invoked only by the disposable offline guest's startup script.
param(
    [Parameter(Mandatory)][ValidateSet('prepare','check')][string]$Phase,
    [switch]$DisposableVM,
    [switch]$Larger,
    [switch]$Drag,
    [switch]$Visual,
    [ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ShellSha256
)
$ErrorActionPreference = 'Stop'
if (!$DisposableVM -or [Environment]::MachineName -ne 'CMD112-VM' -or
    (Get-ItemProperty -LiteralPath 'HKLM:\HARDWARE\DESCRIPTION\System\BIOS').SystemManufacturer -ne 'QEMU' -or
    [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0 -or $env:CHROMINIMUM_DATA_DIR) {
    throw 'Only the dedicated QEMU guest can run this test'
}
foreach ($adapter in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
    if ($adapter.OperationalStatus -eq 'Up' -and $adapter.NetworkInterfaceType -ne 'Loopback') {
        throw 'Offline guest required'
    }
}
$port = New-Object System.IO.Ports.SerialPort 'COM1',115200
$port.Open()
$result = [ordered]@{ phase=$Phase; os=[Environment]::OSVersion.Version.ToString(); passed=$false }
$profileDir = "$env:LOCALAPPDATA\ChroMinimumInstallerTest"
$installed = "$env:LOCALAPPDATA\Programs\ChroMinimumInstallerTest"
$appDir = if ($ShellSha256) { "$env:LOCALAPPDATA\Programs\D112Candidate" } else { $installed }
$originalShell = "$installed\core\seed\chrominimum.dll"
$dllPin = '10d096d463423f97f493cfab9f705e510690e112ea53f0d141c5b36679668b41'

# Test a development build in a separate copy on a child of the installed
# disk. Keep the real installation, registry and Start menu link untouched.
function Install-CandidateShell {
    if ($Phase -ne 'check' -or (Test-Path -LiteralPath $profileDir) -or
        (Test-Path -LiteralPath $appDir)) { throw 'fresh check child required' }
    New-Item -ItemType Directory -Path "$appDir\core" | Out-Null
    Copy-Item -LiteralPath "$installed\core\seed" -Destination "$appDir\core\seed" -Recurse
    foreach ($name in 'chrominimum-installer-test.exe', 'installation.json', 'core-state.json') {
        Copy-Item -LiteralPath "$installed\$name" -Destination "$appDir\$name"
    }
    $source = "$PSScriptRoot\candidate.dll"
    $seed = "$appDir\core\seed\installer-seed.json"
    $shell = "$appDir\core\seed\chrominimum.dll"
    $launcher = "$appDir\chrominimum-installer-test.exe"
    if ((Get-FileHash -LiteralPath $launcher).Hash -ne '89dfdddf56216e725239e3aa8ea91f5579e5b225611e3bb105b5f1a8ae67a03a' -or
        (Get-FileHash -LiteralPath $seed).Hash -ne '966d182d828529c4ca6d9734e18bb525bff5072185604c0f0757c51a71d69035' -or
        (Get-FileHash -LiteralPath $source).Hash -ne $ShellSha256) { throw 'candidate input pins' }
    $candidateSeed = "$env:TEMP\D112-candidate.json"
    [IO.File]::WriteAllText($candidateSeed, [IO.File]::ReadAllText($seed).Replace($dllPin, $ShellSha256))
    $check = @('--installer-preflight', ('"' + $appDir + '"'), ('"' + $candidateSeed + '"'))
    $p = Start-Process -FilePath $launcher -ArgumentList $check -WindowStyle Hidden -PassThru -Wait
    if ($p.ExitCode -ne 0) { throw "preflight exit $($p.ExitCode)" }
    [IO.File]::WriteAllBytes($shell, [IO.File]::ReadAllBytes($source))
    [IO.File]::WriteAllBytes($seed, [IO.File]::ReadAllBytes($candidateSeed))
    & icacls.exe "$appDir\core" /grant '*S-1-15-2-1:(OI)(CI)(RX)' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'application container read/execute grant' }
    $migrate = @('--migrate-installation', ('"' + $appDir + '"'))
    $p = Start-Process -FilePath $launcher -ArgumentList $migrate -WindowStyle Hidden -PassThru -Wait
    if ($p.ExitCode -ne 0) { throw "migration exit $($p.ExitCode)" }
    $state = Get-Content -LiteralPath "$appDir\core-state.json" -Raw | ConvertFrom-Json
    $result.baselineShell = $result.shell
    $result.shell = (Get-FileHash -LiteralPath $shell).Hash.ToLowerInvariant()
    $result.seed = (Get-FileHash -LiteralPath $seed).Hash.ToLowerInvariant()
    if ($state.active -ne 0 -or $state.min_safe -ne 1 -or $state.seed_policy_sha256 -ne $result.seed -or
        !$state.media_codecs_required -or $result.shell -ne $ShellSha256) { throw 'candidate migration' }
    $port.WriteLine("CANDIDATE $($result.shell)")
}

function Wait-Front($Stage, $TitlePattern, $ClassPattern = '*', $Previous = [IntPtr]::Zero) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 250
        $window = [DisplayD112]::GetForegroundWindow()
        if ($window -eq [IntPtr]::Zero -or [DisplayD112]::IsWindowVisible($Previous)) { continue }
        if ([DisplayD112]::Title($window) -notlike $TitlePattern -or [DisplayD112]::Class($window) -notlike $ClassPattern) {
            continue
        }
        $process = Get-Process -Id ([DisplayD112]::Owner($window)) -ErrorAction SilentlyContinue
        if ($process.Path -eq "$appDir\core\seed\chrominimum.exe") { return $window }
    } while ($timer.Elapsed.TotalSeconds -lt 45)
    $port.WriteLine("SHOT timeout$Stage")
    Start-Sleep 1
    throw "No matching foreground browser window at $Stage"
}

function Save-Window($Stage, $Handle) {
    Start-Sleep -Milliseconds 800
    if ([DisplayD112]::GetForegroundWindow() -ne $Handle) { throw "Focus changed at $Stage" }
    $bounds = [DisplayD112]::Bounds($Handle)
    $area = [DisplayD112]::WorkArea()
    $inside = $bounds[0] -ge $area[0] -and $bounds[1] -ge $area[1] -and
              $bounds[2] -le $area[2] -and $bounds[3] -le $area[3] -and
              $bounds[2] -gt $bounds[0] -and $bounds[3] -gt $bounds[1]
    $item = [ordered]@{
        stage=$Stage; dpi=[DisplayD112]::GetDpiForWindow($Handle)
        class=[DisplayD112]::Class($Handle); title=[DisplayD112]::Title($Handle)
        bounds=$bounds; workArea=$area; inside=$inside
    }
    $result.windows += $item
    $port.WriteLine("WINDOW $($item | ConvertTo-Json -Compress)")
    $port.WriteLine("SHOT $Stage")
    Start-Sleep 1
}

function Test-EdgeDrag {
    if ($result.systemDpi -ne 144 -or ($result.display -join 'x') -ne '1920x1200') { throw 'unexpected desktop' }
    $result.windows = @()
    $data = (New-Item -ItemType Directory -Path $profileDir).FullName
    $records = foreach ($i in 1..44) {
        $key, $name = if ($i -le 40) { 'pin', "P$i" } else { 'tab', ('M' + ($i - 40)) }
        $file = "$data\$name.html"
        [IO.File]::WriteAllText($file, "<title>$name</title><h1>$name</h1>")
        "$key=$(([uri]$file).AbsoluteUri)`t$name"
    }
    [IO.File]::WriteAllLines("$data\last-session", (@('version=1','active=43') + $records))
    [IO.File]::WriteAllText("$data\shell-settings", "version=1`nstartup_mode=last`n")
    [IO.File]::WriteAllText("$data\window-size", "1100 740 normal`n")
    $env:CHROMINIMUM_DATA_DIR = $data
    $browser = Start-Process -FilePath "$appDir\core\seed\chrominimum.exe" -PassThru -ArgumentList '--smoke-test','--test-tabs','--test-menu'
    $main = Wait-Front 'drag' 'M4 *'
    Save-Window 'before' $main
    $port.WriteLine("DRAG 1110 32 $($result.display -join ' ')")
    $result.firstPress = [DisplayD112]::WaitForPress()
    $port.WriteLine("FIRSTPRESS $($result.firstPress -join ' ')")
    Start-Sleep 10
    Save-Window 'after' $main
    $port.WriteLine('KEY alt-f4')
    if (!$browser.WaitForExit(30000) -or $browser.ExitCode -ne 0) { throw 'drag shutdown' }
    $result.exitCode = $browser.ExitCode
    $result.moves = @(foreach ($line in [IO.File]::ReadAllLines("$data\smoke.log")) {
        if ($line -match 'tab_moved; id=(-?\d+); from=(\d+); to=(\d+)') { "$($Matches[1])/$($Matches[2])/$($Matches[3])" }
    })
    $saved = @([IO.File]::ReadAllLines("$data\last-session") | Where-Object { $_ -match '^(pin|tab)=' })
    $result.savedTabs = $saved.Count
    $result.order = @($saved | ForEach-Object { (($_ -split "`t")[0] -split '/')[-1] })
    $result.sameOrder = ($saved.Count -eq 44)
    for ($i = 0; $i -lt $records.Count; $i++) {
        if (($saved[$i] -split "`t")[0] -cne ($records[$i] -split "`t")[0]) { $result.sameOrder = $false }
    }
    $id = ($result.moves[0] -split '/')[0]
    $expected = @('43/42','42/41','41/40','40/41','41/42','42/43') | ForEach-Object { "$id/$_" }
    if (!$result.sameOrder -or ($result.moves -join ',') -ne ($expected -join ',')) { throw 'incomplete drag or changed order' }
    foreach ($w in $result.windows) {
        if (!$w.inside -or $w.dpi -ne 144 -or $w.title -notlike 'M4 *') { throw 'unexpected drag window' }
    }
}

function Test-Combination($Command, $VirtualKey) {
    $port.WriteLine("KEY $Command")
    $seen = $false
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.ElapsedMilliseconds -lt 2000) {
        if ([DisplayD112]::GetAsyncKeyState(17) -lt 0 -and [DisplayD112]::GetAsyncKeyState($VirtualKey) -lt 0 -and
            (([DisplayD112]::GetAsyncKeyState(16) -lt 0) -eq ($Command -eq 'ctrl-shift-tab'))) {
            $seen = $true
        }
        Start-Sleep -Milliseconds 20
    }
    $port.WriteLine("CHORD $Command down=$seen")
    return $seen
}

try {
    $port.WriteLine("DPI $Phase login")
    Start-Sleep 8
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DisplayD112 {
    // Fixed DEVMODEW offsets. Select only modes advertised by the guest
    // display driver. CDS_TEST first, followed by a session-only change.
    [StructLayout(LayoutKind.Explicit, Size=220)]
    struct Mode {
        [FieldOffset(68)] public ushort size;
        [FieldOffset(72)] public uint fields;
        [FieldOffset(168)] public uint bpp;
        [FieldOffset(172)] public uint width;
        [FieldOffset(176)] public uint height;
    }
    [DllImport("user32.dll")] static extern bool EnumDisplaySettingsW(string device, int index, ref Mode mode);
    [DllImport("user32.dll")] static extern int ChangeDisplaySettingsW(ref Mode mode, uint flags);
    public static void Larger() {
        var best = new Mode();
        for (int i = 0; ; i++) {
            var m = new Mode { size = 220 };
            if (!EnumDisplaySettingsW(null, i, ref m)) break;
            if (m.bpp != 32 || m.width < 1152 || m.height < 864 || m.width > 1920 || m.height > 1200) continue;
            if (m.width * m.height <= best.width * best.height) continue;
            m.fields = 0x180000; // DM_PELSWIDTH | DM_PELSHEIGHT
            if (ChangeDisplaySettingsW(ref m, 2) == 0) best = m;
        }
        if (best.width == 0 || ChangeDisplaySettingsW(ref best, 0) != 0) throw new Exception("No usable larger guest resolution");
    }
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int len);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int len);
    [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint action, uint size, [Out] int[] value, uint flags);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr window, [Out] int[] rect);
    [DllImport("user32.dll")] static extern bool GetCursorPos([Out] int[] point);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window, [In,Out] int[] point);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attr, [Out] int[] rect, int size);
    public static uint Owner(IntPtr window) {
        uint owner;
        GetWindowThreadProcessId(window, out owner);
        return owner;
    }
    public static string Title(IntPtr window) {
        var text = new StringBuilder(256);
        GetWindowText(window, text, 256);
        return text.ToString();
    }
    public static string Class(IntPtr window) {
        var text = new StringBuilder(128);
        GetClassName(window, text, 128);
        return text.ToString();
    }
    public static int[] WorkArea() {
        int[] work = new int[4];
        if (!SystemParametersInfo(48, 0, work, 0)) throw new Exception("SPI_GETWORKAREA");
        return work;
    }
    public static int[] Bounds(IntPtr window) {
        int[] frame = new int[4];
        if (DwmGetWindowAttribute(window, 9, frame, 16) != 0) throw new Exception("DWM extended frame");
        return frame;
    }
    public static int[] ClientTopRight(IntPtr window) {
        int[] rect = new int[4];
        if (!GetClientRect(window, rect)) throw new Exception("Client rect");
        int[] point = { rect[2], rect[1] };
        if (!ClientToScreen(window, point)) throw new Exception("Screen coords");
        return point;
    }
    public static int[] Cursor() {
        int[] point = new int[2];
        if (!GetCursorPos(point)) throw new Exception("Cursor");
        return point;
    }
    public static int[] WaitForPress() {
        var timer = System.Diagnostics.Stopwatch.StartNew();
        while (timer.ElapsedMilliseconds < 3000) {
            if (GetAsyncKeyState(1) < 0) return Cursor();
            System.Threading.Thread.Sleep(1);
        }
        throw new Exception("No virtual mouse press");
    }
}
'@
    if ([DisplayD112]::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero) { throw 'DPI awareness' }
    if ($Phase -eq 'check' -and $Larger) {
        [DisplayD112]::Larger()
        Start-Sleep 4
    }
    $result.systemDpi = [DisplayD112]::GetDpiForSystem()
    $result.display = @([DisplayD112]::GetSystemMetrics(0), [DisplayD112]::GetSystemMetrics(1))
    $port.WriteLine("Desktop $($result.display -join 'x') DPI $($result.systemDpi)")
    if ($Phase -eq 'prepare') {
        $setup = "$PSScriptRoot\ChroMinimum-alpha19-D112-test-setup-x64.exe"
        $result.setup = (Get-FileHash -LiteralPath $setup).Hash.ToLowerInvariant()
        if ($result.setup -ne '1a6b67d3bdf911bc6ddb9fb7231eaa58869e454f5f27c84794165281d5fab882') { throw 'D112 setup pin' }
        foreach ($path in @($profileDir, $appDir, 'HKCU:\Software\ChroMinimumInstallerTest\Capabilities')) {
            if (Test-Path -LiteralPath $path) { throw 'existing installation or data' }
        }
        $port.WriteLine('Installing D112 in guest')
        $log = "$env:LOCALAPPDATA\D112-install.log"
        $argsSetup = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', '/TYPE=custom',
                       '/COMPONENTS=core,english', ('/DIR="' + $appDir + '"'), ('/LOG="' + $log + '"'))
        $p = Start-Process -FilePath $setup -ArgumentList $argsSetup -WindowStyle Hidden -PassThru -Wait
        if ($p.ExitCode -ne 0) {
            if (Test-Path -LiteralPath $log) {
                Get-Content -LiteralPath $log -Tail 8 | ForEach-Object { $port.WriteLine($_) }
            }
            throw "setup exit $($p.ExitCode)"
        }
    }
    $result.shell = (Get-FileHash -LiteralPath $originalShell).Hash.ToLowerInvariant()
    if ($result.shell -ne $dllPin) { throw 'installed D112 shell pin' }
    if ($ShellSha256) { Install-CandidateShell }
    if ($Phase -eq 'prepare') {
        $deskKey = 'HKCU:\Control Panel\Desktop'
        New-ItemProperty -LiteralPath $deskKey -Name Win8DpiScaling -PropertyType DWord -Value 1 -Force | Out-Null
        New-ItemProperty -LiteralPath $deskKey -Name LogPixels -PropertyType DWord -Value 144 -Force | Out-Null
        $settings = Get-ItemProperty -LiteralPath $deskKey
        $result.logPixels = $settings.LogPixels
        $result.win8DpiScaling = $settings.Win8DpiScaling
        if ($result.logPixels -ne 144 -or $result.win8DpiScaling -ne 1) { throw 'guest settings' }
    } elseif ($Visual) {
        & "$PSScriptRoot\test-tab-visual-guest.ps1"
    } elseif ($Drag) {
        Test-EdgeDrag
    } else {
        if ($result.systemDpi -ne 144) { throw 'Windows did not apply 150 percent' }
        $result.windows = @()
        $session = "version=1`nactive=0`n"
        $data = (New-Item -ItemType Directory -Path $profileDir).FullName
        foreach ($name in 'One', 'Two') {
            $file = "$data\$name.html"
            $html = @"
<!doctype html><meta charset="utf-8"><title>Loading</title>
<style>body {font: 18px Segoe UI; margin: 32px; background:#f4f6f8; color:#233140}</style>
<h2>D112 &middot; Tab $name</h2><p id="scale"></p>
<script>
    function report() {
        document.title = 'D112 $name DPR ' + devicePixelRatio;
        document.getElementById('scale').textContent = 'devicePixelRatio = ' + devicePixelRatio;
    }
    window.onresize = report;
    report();
</script>
"@
            [IO.File]::WriteAllText($file, $html)
            $session += "tab=$(([uri]$file).AbsoluteUri)`tSaved $name`n"
        }
        [IO.File]::WriteAllText("$data\shell-settings", "version=1`nstartup_mode=last`n")
        [IO.File]::WriteAllText("$data\last-session", $session)
        $link = Join-Path ([Environment]::GetFolderPath('Programs')) 'ChroMinimum Installer Test.lnk'
        $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
        if ($shortcut.TargetPath -ne "$installed\chrominimum-installer-test.exe" -or $shortcut.Arguments) {
            throw 'incorrect TestInstall shortcut'
        }
        if ($ShellSha256) {
            Start-Process -FilePath "$appDir\chrominimum-installer-test.exe"
        } else {
            Start-Process -FilePath $link
        }
        $first = 'D112 One DPR 1.5 *'
        $main = Wait-Front 'first' $first
        Save-Window 'first' $main
        $browser = Get-Process -Id ([DisplayD112]::Owner($main))
        $null = $browser.Handle
        # Menu button centre follows the D112 layout, 30 DIP from the right,
        # 36 DIP of tab strip + 20 DIP to the middle of the toolbar.
        $corner = [DisplayD112]::ClientTopRight($main)
        $x = $corner[0] - 45
        $y = $corner[1] + 84
        $port.WriteLine("CLICK $x $y $($result.display -join ' ')")
        Start-Sleep 2
        $port.WriteLine('SHOT menu')
        Start-Sleep 1
        $port.WriteLine('KEY end')
        Start-Sleep 1
        $port.WriteLine('KEY ret')
        $about = Wait-Front 'about' 'About * ChroMinimum'
        Save-Window 'about' $about
        $port.WriteLine('KEY esc')
        if ((Wait-Front 'afterAbout' $first '*' $about) -ne $main) { throw 'About dismissal' }
        $result.aboutClosed = $true

        $port.WriteLine('KEY ctrl-o')
        $dialog = Wait-Front 'open' 'Open*' '#32770'
        Save-Window 'opening' $dialog
        Start-Sleep 4
        Save-Window 'open' $dialog
        Start-Sleep 3
        Save-Window 'settled' $dialog
        $port.WriteLine('KEY esc')
        if ((Wait-Front 'afterOpen' $first '*' $dialog) -ne $main) { throw 'Open dismissal' }
        $result.openClosed = $true
        # Click the page before Ctrl+Tab. Test the strip separately, recording
        # the guest's actual pointer position and the resulting active tab.
        $port.WriteLine("CLICK 480 360 $($result.display -join ' ')")
        Start-Sleep 2
        $result.firstChord = Test-Combination 'ctrl-tab' 9
        Start-Sleep 2
        Save-Window 'keyboard' $main
        $second = 'D112 Two DPR 1.5 *'
        $result.keyboardSelectedSecond = [DisplayD112]::Title($main) -like $second
        $secondX = if ($Larger) { 435 } else { 390 }
        $tabX = if ($result.keyboardSelectedSecond) { 170 } else { $secondX }
        $port.WriteLine("CLICK $tabX 32 $($result.display -join ' ')")
        Start-Sleep 4
        $result.cursor = [DisplayD112]::Cursor()
        Save-Window 'pointer' $main
        $result.clickSelectedOther = if ($result.keyboardSelectedSecond) {
            [DisplayD112]::Title($main) -like $first
        } else {
            [DisplayD112]::Title($main) -like $second
        }
        if ([DisplayD112]::Title($main) -like $second) {
            $port.WriteLine("CLICK 170 32 $($result.display -join ' ')")
            Start-Sleep 3
            Save-Window 'returned' $main
        }
        $result.tabsReturned = ($result.keyboardSelectedSecond -or $result.clickSelectedOther) -and
            ([DisplayD112]::Title($main) -like $first)
        if ($result.tabsReturned) {
            $port.WriteLine("CLICK 480 360 $($result.display -join ' ')")
            Start-Sleep 2
            $result.loadedChord = Test-Combination 'ctrl-tab' 9
            Start-Sleep 2
            Save-Window 'loaded' $main
            $result.keyboardAfterLoad = [DisplayD112]::Title($main) -like $second
            if ($result.keyboardAfterLoad) {
                $port.WriteLine("CLICK 170 32 $($result.display -join ' ')")
                $null = Wait-Front 'reset' $first
            }
            $port.WriteLine("CLICK 480 360 $($result.display -join ' ')")
            Start-Sleep 2
            $result.numericChord = Test-Combination 'ctrl-2' 50
            Start-Sleep 2
            Save-Window 'numeric' $main
            $result.numericSelectedSecond = [DisplayD112]::Title($main) -like $second
            if (!$result.numericSelectedSecond) {
                $port.WriteLine("CLICK $secondX 32 $($result.display -join ' ')")
                $null = Wait-Front 'resetSecond' $second
            }
            $port.WriteLine("CLICK 480 360 $($result.display -join ' ')")
            Start-Sleep 2
            $result.reverseChord = Test-Combination 'ctrl-shift-tab' 9
            Start-Sleep 2
            Save-Window 'reverse' $main
            $result.reverseSelectedFirst = [DisplayD112]::Title($main) -like $first
            if (!$result.reverseSelectedFirst) {
                $port.WriteLine("CLICK 170 32 $($result.display -join ' ')")
                $null = Wait-Front 'resetFirst' $first
            }
            $port.WriteLine("CLICK 480 360 $($result.display -join ' ')")
            Start-Sleep 2
            $result.lastChord = Test-Combination 'ctrl-9' 57
            Start-Sleep 2
            Save-Window 'last' $main
            $result.lastSelectedSecond = [DisplayD112]::Title($main) -like $second
        }
        $port.WriteLine('KEY alt-f4')
        if (!$browser.WaitForExit(30000) -or $browser.ExitCode -ne 0) { throw 'browser shutdown' }
        $result.exitCode = $browser.ExitCode
        if ((Get-FileHash -LiteralPath $originalShell).Hash -ne $dllPin) { throw 'installed shell changed' }
        $result.savedTabs = @([IO.File]::ReadAllLines("$data\last-session") | Where-Object { $_ -like 'tab=*' }).Count
        if (!$result.keyboardSelectedSecond -or !$result.clickSelectedOther -or !$result.tabsReturned -or
            !$result.firstChord -or !$result.loadedChord -or !$result.numericChord -or
            !$result.keyboardAfterLoad -or !$result.numericSelectedSecond -or
            !$result.reverseChord -or !$result.reverseSelectedFirst -or !$result.lastChord -or !$result.lastSelectedSecond -or
            $result.savedTabs -ne 2) { throw 'tab selection or persistence' }
        foreach ($sample in $result.windows) {
            if ($sample.dpi -ne 144 -or !$sample.inside) { throw "DPI or bounds at $($sample.stage)" }
        }
    }
    $result.passed = $true
} catch {
    $port.WriteLine("FAIL $_ $($_.ScriptStackTrace)")
} finally {
    $port.WriteLine("RESULT $($result | ConvertTo-Json -Depth 8 -Compress)")
    $port.Close()
    shutdown.exe /s /t 5
}
