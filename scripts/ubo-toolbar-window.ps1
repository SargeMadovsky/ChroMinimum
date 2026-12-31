# Inspect only native CM windows launched by the extension tests.
# No global input, desktop capture, or changes to the user's mouse position.
param(
    [Parameter(Mandatory=$true)][int]$BrowserId,
    [Parameter(Mandatory=$true)][string]$Exe,
    [Parameter(Mandatory=$true)][string]$Output,
    [switch]$Regular,
    [switch]$Preview
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$browser = Get-Process -Id $BrowserId
function Assert-TestBrowser {
    if ($browser.HasExited -or $browser.Path -ne $Exe -or $browser.ProcessName -ne 'chrominimum') {
        throw 'Expected the same test browser'
    }
}
Assert-TestBrowser
$process = Get-CimInstance Win32_Process -Filter "ProcessId=$BrowserId"
$cmd = $process.CommandLine
if ($Regular) {
    # Only accept a direct child of the local restart test, in its own fresh
    # output directory. No smoke, debugging, or arbitrary launch arguments.
    $runner = Get-CimInstance Win32_Process -Filter "ProcessId=$($process.ParentProcessId)"
    $helper = Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
    if ($Preview -or $helper.ParentProcessId -ne $runner.ProcessId -or $runner.Name -ne 'node.exe' -or
        $runner.CommandLine -notmatch 'regular-extensions160\.cjs\b' -or
        $Output -ne (Split-Path $Exe -Parent) -or
        (Split-Path $Output -Leaf) -notmatch '^regular-[0-9a-f]{32}$' -or
        $cmd -notmatch ('^"?' + [regex]::Escape($Exe) + '"?( --url=http://127\.0\.0\.1:\d+/regular)?$')) {
        throw 'Expected a dedicated ordinary launch by the restart test'
    }
} else {
    foreach ($flag in '--smoke-test','--test-menu') {
        if (!$cmd -or !$cmd.Contains($flag)) { throw 'Expected a CM UI test process' }
    }
    if ($Preview) {
        if ($cmd.Contains('--test-cdp') -or $cmd -notmatch '--url=http://127\.0\.0\.1:\d+/probe\?p=toolbar-demo-ip\b') {
            throw 'Expected the isolated preview without DevTools'
        }
    } elseif (!$cmd.Contains('--test-tabs') -or !$cmd.Contains('--test-cdp')) {
        throw 'Expected the isolated tab test'
    }
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Drawing
$references = @('System.Collections','System.Drawing.Primitives','System.Drawing.Common')
foreach ($lib in 'System.Private.Windows.GdiPlus','System.Private.Windows.Core') {
    if (Test-Path -LiteralPath (Join-Path $PSHOME "$lib.dll")) { $references += $lib }
}
Add-Type -ReferencedAssemblies $references -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Text;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
public static class CmTestWindow {
    delegate bool Each(IntPtr h, IntPtr l);
    [DllImport("user32")] static extern bool EnumWindows(Each f, IntPtr l);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr h, out int id);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, int flags);
    [StructLayout(LayoutKind.Sequential)]
    struct MonitorInfo { public int size; public Rectangle monitor, work; public int flags; }
    [DllImport("user32")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
    [DllImport("user32")] static extern bool GetMonitorInfoW(IntPtr monitor, ref MonitorInfo info);
    public static Rectangle WorkArea(IntPtr h) {
        var info = new MonitorInfo { size = Marshal.SizeOf(typeof(MonitorInfo)) };
        if (!GetMonitorInfoW(MonitorFromWindow(h,2),ref info)) throw new Exception("No monitor");
        var r = info.work;
        return Rectangle.FromLTRB(r.X,r.Y,r.Width,r.Height);
    }
    static Rectangle original;
    public static void Place(IntPtr h, int pid, string layout, int dpi) {
        if (!Valid(h,pid)) throw new Exception("Missing test browser");
        var w = WorkArea(h);
        if (original.IsEmpty) original = Bounds(h);
        int width = Math.Min(w.Width,(int)(660*dpi/96));
        int height = Math.Min(w.Height,(int)(550*dpi/96));
        var r = new Rectangle(w.Right-width,w.Bottom-height,width,height);
        switch (layout) {
            case "center":
                r = original;
                r.X = w.Left+(w.Width-r.Width)/2;
                r.Y = w.Top+(w.Height-r.Height)/2;
                break;
            case "bottom-right": break;
            case "bottom": r.Y = w.Bottom-height/3; break;
            case "left": r.X = w.Left-width/3; r.Y = w.Top; break;
            case "right": r.X += width/3; r.Y = w.Top; break;
            case "restore": r = original; break;
            default: throw new Exception("Unknown placement");
        }
        if (!SetWindowPos(h,IntPtr.Zero,r.X,r.Y,r.Width,r.Height,0x14))
            throw new Exception("Test placement failed");
    }
    public static void Narrow(IntPtr h, int pid) {
        var r = Bounds(h);
        if (!Valid(h,pid) || !SetWindowPos(h,IntPtr.Zero,0,0,(int)(660*GetDpiForWindow(h)/96),r.Height,0x16))
            throw new Exception("Test resize failed");
    }
    [DllImport("user32")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32")] static extern IntPtr WindowFromPoint(Point pt);
    [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr h, int kind);
    [DllImport("user32")] static extern IntPtr GetWindow(IntPtr h, int cmd);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr h, out Rectangle r);
    [DllImport("user32")] static extern bool ScreenToClient(IntPtr h, ref Point p);
    [DllImport("user32")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32")] static extern bool PostMessage(IntPtr h, int m, int w, int l);
    [DllImport("user32")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32")] public static extern uint GetDpiForWindow(IntPtr h);
    public static bool Valid(IntPtr h, int pid) {
        int id;
        GetWindowThreadProcessId(h, out id);
        var s = new StringBuilder(128);
        GetClassName(h,s,s.Capacity);
        return id==pid && IsWindowVisible(h) && s.ToString().StartsWith("Chrome_WidgetWin_");
    }
    public static IntPtr[] Others(IntPtr main, int pid) {
        var a = new List<IntPtr>();
        EnumWindows((h,l) => {
            if (h!=main && Valid(h,pid)) a.Add(h);
            return true;
        },IntPtr.Zero);
        return a.ToArray();
    }
    public static IntPtr[] Owned(IntPtr owner, int pid) {
        var a = new List<IntPtr>();
        EnumWindows((h,l) => {
            if (Valid(h,pid) && GetWindow(h,4)==owner) a.Add(h);
            return true;
        },IntPtr.Zero);
        return a.ToArray();
    }
    public static Rectangle Bounds(IntPtr h) {
        Rectangle r;
        if (!GetWindowRect(h,out r)) throw new Exception("Window bounds missing");
        return Rectangle.FromLTRB(r.X,r.Y,r.Width,r.Height);
    }
    public static bool OnTop(IntPtr h) {
        var r = Bounds(h);
        var p = new Point(r.X+r.Width/2,r.Y+r.Height/2);
        return GetAncestor(WindowFromPoint(p),2)==h;
    }
    static Bitmap Read(IntPtr h, int pid) {
        if (!Valid(h,pid)) throw new Exception("Window closed");
        var r = Bounds(h);
        var b = new Bitmap(r.Width,r.Height,PixelFormat.Format24bppRgb);
        try {
            using (var g = Graphics.FromImage(b)) {
                var dc = g.GetHdc();
                try {
                    if (!PrintWindow(h,dc,2)) throw new Exception("PrintWindow failed");
                } finally {g.ReleaseHdc(dc);}
            }
            return b;
        } catch { b.Dispose(); throw; }
    }
    public static void Save(IntPtr h, int pid, string file, IntPtr popup) {
        using (var b = Read(h,pid)) {
            b.Save(file+".png",ImageFormat.Png);
            if (popup==IntPtr.Zero) return;
            // PrintWindow omits owned windows. Also save both HWNDs in
            // their observed positions without reading the desktop.
            var r = Bounds(h);
            var p = Bounds(popup);
            using (var panel = Read(popup,pid)) {
                panel.Save(file+"-popup.png",ImageFormat.Png);
                using (var g = Graphics.FromImage(b)) {
                    g.DrawImageUnscaled(panel,p.X-r.X,p.Y-r.Y);
                }
            }
            b.Save(file+"-window.png",ImageFormat.Png);
        }
    }
    public static void Click(IntPtr h, int pid, int x, int y, bool middle) {
        var p = new Point(x,y);
        if (!Valid(h,pid) || !Bounds(h).Contains(p) || !ScreenToClient(h,ref p))
            throw new Exception("Bad click target");
        int pos = (p.Y<<16) | (p.X & 65535);
        if (!PostMessage(h,0x200,0,pos) || !PostMessage(h,middle?0x207:0x201,middle?16:1,pos) ||
            !PostMessage(h,middle?0x208:0x202,0,pos))
            throw new Exception("Test click failed");
    }
    public static void MenuKey(IntPtr h, int pid, int key) {
        if (!Valid(h,pid) || !(key==13 || key==27 || key==36 || key==39 || key==40) ||
            !PostMessage(h,0x100,key,1) || !PostMessage(h,0x101,key,unchecked((int)0xc0000001)))
            throw new Exception("Test menu key failed");
    }
    public static void Escape(IntPtr h, int pid) {
        if (!Valid(h,pid) || !PostMessage(h,0x100,27,65537) || !PostMessage(h,0x101,27,unchecked((int)0xc0010001)))
            throw new Exception("Test key failed");
    }
}
'@
[void][CmTestWindow]::SetThreadDpiAwarenessContext([IntPtr](-4))
$browser.Refresh()
$main = $browser.MainWindowHandle
if ($Preview -and [CmTestWindow]::Valid($main,$BrowserId)) {
    # Ask for normal activation once. Windows may refuse it.
    [void][CmTestWindow]::SetForegroundWindow($main)
}
$match = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
$editMatch = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Edit)
function Get-TestBounds($b) {
    return @([int]$b.X,[int]$b.Y,[int]$b.Width,[int]$b.Height)
}
function Invoke-TestAction($request) {
    Assert-TestBrowser
    if (![CmTestWindow]::Valid($main,$BrowserId)) { throw 'Test window closed' }
    $rect = [CmTestWindow]::Bounds($main)
    $windowsDpi = [CmTestWindow]::GetDpiForWindow($main)
    $dpi = if ($cmd -match '--test-ui-scale=(125|150|200)\b') { [int]$Matches[1]*96/100 } else { $windowsDpi }
    # A modal transition can invalidate an automation provider between
    # FromHandle and FindAll. Reacquire only the same test HWND, before input.
    for ($attempt=0; ; $attempt++) {
        try {
            $owner = [Windows.Automation.AutomationElement]::FromHandle($main)
            $elements = $owner.FindAll([Windows.Automation.TreeScope]::Descendants, $match)
            $edits = $owner.FindAll([Windows.Automation.TreeScope]::Descendants, $editMatch)
            break
        } catch {
            if ($attempt -ge 3 -or ![CmTestWindow]::Valid($main,$BrowserId)) { throw }
            Start-Sleep -Milliseconds 180
        }
    }
    $address = $null
    foreach ($edit in $edits) {
        $b = $edit.Current.BoundingRectangle
        if (!$b.IsEmpty -and $b.Width -gt 150 -and $b.Y -lt $rect.Y + 90 * $dpi / 96) {
            $address = Get-TestBounds $b
            break
        }
    }
    $controls = @()
    $extensions = @()
    $mv3 = @()
    $toolbar = @()
    foreach ($item in $elements) {
        $node = $item.Current
        $box = $node.BoundingRectangle
        if ($node.IsOffscreen -or $box.IsEmpty -or $box.Width -lt 1 -or $box.Height -lt 1) { continue }
        $scale = $dpi / 96
        if ($box.Y -gt $rect.Y + 74*$scale -or $box.Y -lt $rect.Y + 34*$scale -or
            $box.Height -gt 41*$scale -or $box.Width -gt 100*$scale) { continue }
        # The two rounded address caps are drawn with unnamed LabelButtons.
        # Exclude only 8 x 32 DIP caps touching the corresponding edit edge.
        if ($address -and !$node.Name -and [Math]::Abs($box.Width - 8*$scale) -le 1 -and
            [Math]::Abs($box.Height - 32*$scale) -le 1 -and
            [Math]::Abs($box.Y + $box.Height/2 - $address[1] - $address[3]/2) -le 2 -and
            ([Math]::Abs($box.Right - $address[0]) -le 1 -or
             [Math]::Abs($box.Left - $address[0] - $address[2]) -le 1)) { continue }
        $info = @{type=$node.ControlType.ProgrammaticName;enabled=$node.IsEnabled
            bounds=(Get-TestBounds $box);name=$node.Name}
        # uBO updates the accessible title when the count changes.
        if ($node.Name -match '^uBlock Origin\b') { $controls += $info }
        if ($node.Name -in 'Extensions','Расширения') { $extensions += $info }
        $toolbar += $info
        if ($node.Name -eq 'CM mv3') { $mv3 += $info }
    }
    $owned = @()
    $children = @()
    foreach ($child in [CmTestWindow]::Owned($main,$BrowserId)) {
        # A transient popup may close after EnumWindows. Never ignore a
        # geometry failure on a window that is still visible in this process.
        try { $bounds = [CmTestWindow]::Bounds($child) }
        catch {
            if ([CmTestWindow]::Valid($child,$BrowserId)) { throw }
            continue
        }
        if ($bounds.Width -lt 160 -or $bounds.Height -lt 120) { continue }
        $owned += $child
        $children += ,(Get-TestBounds $bounds)
    }
    $result = @{main=(Get-TestBounds $rect);dpi=$dpi;windowsDpi=$windowsDpi
        work=(Get-TestBounds ([CmTestWindow]::WorkArea($main)))
        address=$address;controls=$controls;children=$children;extensions=$extensions;mv3=$mv3;toolbar=$toolbar}
    if ($request.action -in 'menus','open-manager','panel-click') {
        $manager = @()
        $panelHits = @()
        $result.menus = @()
        $windows = @([CmTestWindow]::Others($main,$BrowserId))
        $result.foreground = [CmTestWindow]::GetForegroundWindow() -eq $main
        foreach ($w in $windows) {
            $root = [Windows.Automation.AutomationElement]::FromHandle($w)
            $nodes = @()
            $panelRows = @()
            $panelButtons = @()
            foreach ($e in $root.FindAll([Windows.Automation.TreeScope]::Descendants,
                    [Windows.Automation.Condition]::TrueCondition)) {
                $v = $e.Current
                $addressField = $request.frame -like 'created-*' -and
                    $v.ControlType.ProgrammaticName -eq 'ControlType.Edit' -and
                    $v.BoundingRectangle.Width -gt 150 -and
                    $v.BoundingRectangle.Top -lt $root.Current.BoundingRectangle.Top + 90*$dpi/96
                if (!$v.BoundingRectangle.IsEmpty -and ($v.Name -or $addressField)) {
                    $item = @{name=$v.Name;type=$v.ControlType.ProgrammaticName;enabled=$v.IsEnabled}
                    if ($v.ProcessId -eq $BrowserId -and $v.Name -cin 'Автоматически обновлять расширения','Update extensions automatically') {
                        $pattern = $null
                        if ($e.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) {
                            $item.toggle = $pattern.Current.ToggleState.ToString()
                        }
                    }
                    if ($request.action -eq 'open-manager' -and $v.ProcessId -eq $BrowserId -and
                        $item.type -eq 'ControlType.MenuItem' -and $item.enabled -and !$v.IsOffscreen -and
                        $item.name -in 'Управление расширениями','Manage extensions') {
                        $manager += @{h=$w;rect=$v.BoundingRectangle}
                    }
                    if ($v.ProcessId -eq $BrowserId -and $item.type -in 'ControlType.Button','ControlType.CheckBox' -and
                        $item.name -match ' — (CM permission check|Tab Session Manager|Tampermonkey|Reader|Page notes and highlights for long articles)$') {
                        $pattern = $null
                        if ($e.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) {
                            $item.toggle = $pattern.Current.ToggleState.ToString()
                        }
                        $item.offscreen = $v.IsOffscreen
                        if ($request.action -eq 'panel-click' -and $item.name -cmatch ' — (CM permission check|Tab Session Manager|Tampermonkey)$' -and
                            $item.name -ceq $request.point -and
                            $item.enabled -and !$item.offscreen) {
                            $panelButtons += $v.BoundingRectangle
                        }
                    }
                    if ($request.action -eq 'panel-click' -and $v.ProcessId -eq $BrowserId -and
                        $item.type -eq 'ControlType.MenuItem' -and $item.name -cin 'CM permission check','Tab Session Manager','Tampermonkey' -and
                        $item.enabled -and !$v.IsOffscreen) {
                        $panelRows += $v.BoundingRectangle
                    }
                    if ($addressField) {
                        $item.address = $e.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
                    }
                    if ($item.type -in 'ControlType.Button','ControlType.Menu','ControlType.MenuItem',
                        'ControlType.CheckBox','ControlType.RadioButton') {
                        $item.bounds = Get-TestBounds $v.BoundingRectangle
                    }
                    $nodes += $item
                }
            }
            foreach ($row in $panelRows) {
                foreach ($button in $panelButtons) {
                    if ($row.Contains($button)) { $panelHits += @{h=$w;rect=$button} }
                }
            }
            $result.menus += @{title=$root.Current.Name;items=$nodes;bounds=(Get-TestBounds ([CmTestWindow]::Bounds($w)))}
            if ($request.frame -match '^[a-z0-9-]+$') {
                $file = Join-Path $Output ($request.frame+'-'+$result.menus.Count)
                [CmTestWindow]::Save($w,$BrowserId,$file,[IntPtr]::Zero)
            }
        }
    }
    if ($owned.Count -eq 1) {
        $result.popupForeground = [CmTestWindow]::GetForegroundWindow() -eq $owned[0]
    }
    if ($Preview) {
        $result.foreground = [CmTestWindow]::GetForegroundWindow() -eq $main
        $result.centerVisible = [CmTestWindow]::OnTop($main)
        $result.minimized = [CmTestWindow]::IsIconic($main)
    }
    if ($request.frame) {
        if ($request.frame -notmatch '^[a-z0-9-]+$') { throw 'Invalid frame name' }
        $base = Join-Path $Output $request.frame
        $popup = if ($owned.Count -eq 1) { $owned[0] } else { [IntPtr]::Zero }
        [CmTestWindow]::Save($main,$BrowserId,$base,$popup)
    }
    switch ($request.action) {
        'probe' {
            if (!$Regular -and $address -and $request.frame -in 'manager-open','manager-reused') {
                $result.location = $edit.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
            }
        }
        'remember-foreground' {
            if ($Regular -or $Preview) { throw 'Expected isolated tab test' }
            [void][CmTestWindow]::SetForegroundWindow($main)
            Start-Sleep -Milliseconds 250
            $script:priorForeground = [CmTestWindow]::GetForegroundWindow()
            $result.foreground = $script:priorForeground -eq $main
        }
        'menus' {
            if ($null -ne $script:priorForeground) {
                $result.sameForeground = $script:priorForeground -ne [IntPtr]::Zero -and
                    $script:priorForeground -eq [CmTestWindow]::GetForegroundWindow()
            }
        }
        'open-manager' {
            if ($manager.Count -ne 1) { throw 'Expected a unique Manage extensions command' }
            $b = $manager[0].rect
            [CmTestWindow]::Click($manager[0].h,$BrowserId,($b.X+$b.Width/2),($b.Y+$b.Height/2),$false)
        }
        'panel-click' {
            if ($Regular -or $Preview -or $panelHits.Count -ne 1) { throw 'Expected one active button in the MV3 row' }
            $b = $panelHits[0].rect
            [CmTestWindow]::Click($panelHits[0].h,$BrowserId,($b.X+$b.Width/2),($b.Y+$b.Height/2),$false)
        }
        'manage-item' {
            $allowed = @('Pin to toolbar','Закрепить на панели','On click','По нажатию',
                'On this site','На этом сайте','On all sites','На всех сайтах',
                'Разрешения и сведения','Permissions and details','Включить','Enable',
                'Отключить','Disable','Удалить…','Remove…','Пользовательские скрипты','Allow user scripts')
            $reader = !$Regular -and !$Preview -and $request.point.name -ceq 'Reader' -and
                $request.point.command -in 'Отключить','Disable'
            $store = !$Regular -and !$Preview -and $request.point.name -ceq 'Tab Session Manager' -and
                $request.point.command -in 'Удалить…','Remove…'
            if (!$Regular -and !$Preview -and $request.point.name -ceq 'uBlock Origin Lite' -and
                $request.point.command -cin 'On click','По нажатию') { $store = $true }
            if (!$Regular -and !$Preview -and $request.point.name -cin 'Tab Session Manager','Tampermonkey','uBlock Origin Lite' -and
                $request.point.command -cin 'Проверить обновление…','Check for update…') {
                $store = $true
                $allowed += $request.point.command
            }
            if ((!$reader -and !$store -and $request.point.name -notin 'Tampermonkey','uBlock Origin','CM permission check') -or
                $request.point.command -notin $allowed) { throw 'Unexpected extension command' }
            $hits = @()
            foreach ($w in [CmTestWindow]::Others($main,$BrowserId)) {
                $root = [Windows.Automation.AutomationElement]::FromHandle($w)
                $tree = [Windows.Automation.TreeScope]::Descendants
                $everything = [Windows.Automation.Condition]::TrueCondition
                foreach ($menu in $root.FindAll($tree,$everything)) {
                    if ($menu.Current.ControlType -ne [Windows.Automation.ControlType]::Menu -or
                        $menu.Current.Name -ne $request.point.name) { continue }
                    foreach ($e in $menu.FindAll($tree,$everything)) {
                        $node = $e.Current
                        if ($node.ControlType.ProgrammaticName -in 'ControlType.MenuItem','ControlType.CheckBox','ControlType.RadioButton' -and
                            $node.Name -eq $request.point.command -and $node.ProcessId -eq $BrowserId -and
                            $node.IsEnabled -and !$node.IsOffscreen) {
                            $hits += @{element=$e;h=$w;rect=$node.BoundingRectangle}
                        }
                    }
                }
            }
            # Report only a dismissal before invoking anything. Never retry
            # an ambiguous match, a visible menu, or an attempted action.
            if ($hits.Count -eq 0 -and $request.point.retryIfClosed -and
                [CmTestWindow]::Owned($main,$BrowserId).Length -eq 0) {
                $result.menuClosed = $true
                return $result
            }
            if ($hits.Count -ne 1) { throw 'Expected a unique command in the selected submenu' }
            $hit = $hits[0]
            $pattern = $null
            if ($hit.element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) {
                $pattern.Invoke()
            } else {
                $b = $hit.rect
                [CmTestWindow]::Click($hit.h,$BrowserId,($b.X+$b.Width/2),($b.Y+$b.Height/2),$false)
            }
        }
        { $_ -in 'update-item','repair-item' } {
            $label = if ($request.action -eq 'repair-item') {
                '^(Repair from CRX|Восстановить из CRX)'
            } else {
                '^(Update from CRX|Обновить из CRX)'
            }
            $hits = @()
            foreach ($w in [CmTestWindow]::Others($main,$BrowserId)) {
                $root = [Windows.Automation.AutomationElement]::FromHandle($w)
                $entries = $root.FindAll([Windows.Automation.TreeScope]::Descendants,
                    [Windows.Automation.Condition]::TrueCondition)
                $menu = @($entries | Where-Object {
                    $_.Current.ControlType -eq [Windows.Automation.ControlType]::Menu -and
                    $_.Current.Name -eq $request.point
                })
                if ($menu.Count -ne 1) { continue }
                $hits += @($menu[0].FindAll([Windows.Automation.TreeScope]::Descendants,
                    [Windows.Automation.Condition]::TrueCondition) | Where-Object {
                    $_.Current.ControlType -eq [Windows.Automation.ControlType]::MenuItem -and
                    $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and
                    $_.Current.Name -match $label
                })
            }
            if ($hits.Count -ne 1 -or $hits[0].Current.ProcessId -ne $BrowserId) {
                throw 'Expected one update item in the selected extension menu'
            }
            $hits[0].GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
        }
        'confirm-install' {
            $labels = if ($request.point -eq 'accept') { @('Install','Установить') }
                      elseif ($request.point -cin 'webstore','webstore-tm','webstore-lite' -and !$Regular -and !$Preview) {
                          @('Add extension','Установить расширение')
                      }
                      elseif ($request.point -eq 'risk') { @('I accept the risk','Я принимаю риск') }
                      elseif ($request.point -eq 'update') { @('Update','Обновить') }
                      elseif ($request.point -eq 'check' -and !$Regular -and !$Preview) { @('Check','Проверить') }
                      elseif ($request.point -eq 'store-auto' -and !$Regular -and !$Preview) { @('Enable','Включить') }
                      elseif ($request.point -eq 'repair') { @('Repair','Восстановить') }
                      elseif ($request.point -eq 'allow') { @('Allow','Разрешить') }
                      elseif ($request.point -eq 'remove') { @('Remove','Удалить') }
                      elseif ($request.point -eq 'dismiss') { @('OK','ОК') }
                      elseif ($request.point -eq 'cancel') { @('Cancel','Отмена') }
                      elseif ($request.point -eq 'reload' -and !$Regular -and !$Preview) { @('Reload','Перезагрузить') }
                      else { throw 'Invalid confirmation' }
            $matchesFound = @()
            # Match the owner, not a fixed pixel width (924 px at 200%).
            foreach ($dialog in $owned) {
                $top = [Windows.Automation.AutomationElement]::FromHandle($dialog)
                if ($request.point -cin 'webstore','webstore-tm','webstore-lite') {
                    $storeName = if ($request.point -ceq 'webstore-tm') { 'Tampermonkey' }
                                 elseif ($request.point -ceq 'webstore-lite') { 'uBlock Origin Lite' }
                                 else { 'Tab Session Manager' }
                    $expectedTitles = @('Установить "' + $storeName + '"?'; 'Add "' + $storeName + '"?')
                    $titles = @($top.FindAll([Windows.Automation.TreeScope]::Descendants,
                        [Windows.Automation.Condition]::TrueCondition) | Where-Object {
                            $_.Current.ProcessId -eq $BrowserId -and
                            $_.Current.ControlType -eq [Windows.Automation.ControlType]::Window -and
                            $_.Current.Name -cin $expectedTitles
                        })
                    if ($titles.Count -ne 1) { continue }
                }
                $buttons = $top.FindAll([Windows.Automation.TreeScope]::Descendants,$match)
                foreach ($b in $buttons) {
                    $node = $b.Current
                    if ($node.IsEnabled -and !$node.IsOffscreen -and $node.Name -in $labels) {
                        $matchesFound += @{h=$dialog;rect=$node.BoundingRectangle;label=$node.Name}
                    }
                }
            }
            if ($matchesFound.Count -ne 1) { throw 'Expected a unique native consent button' }
            $hit = $matchesFound[0]
            $b = $hit.rect
            [CmTestWindow]::Click($hit.h,$BrowserId,($b.X+$b.Width/2),($b.Y+$b.Height/2),$false)
            $result.choice = $hit.label
        }
        'place' { [CmTestWindow]::Place($main,$BrowserId,$request.point,$dpi) }
        'narrow' { [CmTestWindow]::Narrow($main,$BrowserId) }
        { $_ -in 'picker-item','store-auto' } {
            $allowed = @('Install from CRX…','Установить из CRX…','Choose folder and CRX…','Выбрать папку и CRX…')
            $types = @('ControlType.MenuItem')
            if ($request.action -eq 'store-auto') {
                if ($Regular -or $Preview) { throw 'Expected isolated store test' }
                $allowed = @('Автоматически обновлять расширения','Update extensions automatically')
                $types += 'ControlType.CheckBox'
            }
            if ($request.point -cnotin $allowed) { throw 'Unexpected extension input command' }
            $popup = [CmTestWindow]::Owned($main,$BrowserId)
            if (!$popup.Length) {
                $result.menuClosed = $true
                return $result
            }
            if ($popup.Length -ne 1) { throw 'Expected just the extensions menu' }
            $root = [Windows.Automation.AutomationElement]::FromHandle($popup[0])
            $hits = @($root.FindAll([Windows.Automation.TreeScope]::Descendants,
                [Windows.Automation.Condition]::TrueCondition) | Where-Object {
                $_.Current.ProcessId -eq $BrowserId -and
                $_.Current.ControlType.ProgrammaticName -in $types -and
                $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and
                $_.Current.Name -ceq $request.point
            })
            if ($hits.Count -ne 1) { throw 'Expected one extension input command' }
            $invoke = $null
            if ($hits[0].TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)) {
                $invoke.Invoke()
            } elseif ($request.action -eq 'store-auto') {
                $b = $hits[0].Current.BoundingRectangle
                [CmTestWindow]::Click($popup[0],$BrowserId,($b.X+$b.Width/2),($b.Y+$b.Height/2),$false)
            } else { throw 'Missing picker command pattern' }
        }
        'key' { [CmTestWindow]::MenuKey($main,$BrowserId,[int]$request.point) }
        { $_ -in 'extensions','mv3' } {
            $buttons = $result[$request.action]
            if ($buttons.Count -ne 1 -or !$buttons[0].enabled) { throw 'Expected one active test button' }
            $b = $buttons[0].bounds
            [CmTestWindow]::Click($main,$BrowserId,($b[0]+$b[2]/2),($b[1]+$b[3]/2),$false)
        }
        { $_ -in 'extension-tabs','select-test-tab','select-manager-tab','select-store-tab','manager-location' } {
            $managerProbe = $request.action -in 'select-manager-tab','select-store-tab','manager-location'
            if (!$address -or ($managerProbe -and ($Regular -or $Preview)) -or
                (!$managerProbe -and !$Regular)) { throw 'Wrong test window for tab inspection' }
            $result.otherWindows = @()
            foreach ($w in [CmTestWindow]::Others($main,$BrowserId)) {
                $r = [CmTestWindow]::Bounds($w)
                if ($r.Width -gt 400 -and $r.Height -gt 250) {
                    $result.otherWindows += [Windows.Automation.AutomationElement]::FromHandle($w).Current.Name
                }
            }
            $result.addressFocused = $edit.Current.HasKeyboardFocus
            $result.location = $edit.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
            $result.tabs = @()
            foreach ($item in $elements) {
                $node = $item.Current
                $b = $node.BoundingRectangle
                if ($node.IsOffscreen -or $b.IsEmpty -or $b.Y -ge $rect.Y + 35*$dpi/96 -or
                    $b.Width -lt 60*$dpi/96 -or $node.ProcessId -ne $BrowserId) { continue }
                $result.tabs += @{name=$node.Name;bounds=(Get-TestBounds $b)}
            }
            if ($request.action -in 'select-test-tab','select-manager-tab','select-store-tab') {
                $pattern = if ($request.action -eq 'select-store-tab') {
                    if ($request.point -ceq 'lite') { '^uBlock Origin Lite - (Интернет-магазин Chrome|Chrome Web Store)$' }
                    else { '^Tampermonkey - (Интернет-магазин Chrome|Chrome Web Store)$' }
                } elseif ($managerProbe) {
                    '^(Extensions|Расширения)$'
                } else {
                    switch ($request.point) {
                        'fixture' { '^CM regular$' }
                        'welcome' { 'Tampermonkey' }
                        default { throw 'Unexpected test tab' }
                    }
                }
                $hits = @($result.tabs | Where-Object { $_.name -match $pattern })
                if ($hits.Count -ne 1) { throw 'Expected one matching CM tab' }
                $b = $hits[0].bounds
                [CmTestWindow]::Click($main,$BrowserId,($b[0]+$b[2]/2),($b[1]+$b[3]/2),$false)
            }
        }
        'tm-pinned' {
            if (!$Regular -or $extensions.Count -ne 1 -or !$address -or $controls.Count -ne 1) {
                throw 'Expected both actions'
            }
            $buttons = @($toolbar | Where-Object {
                $_.bounds[0] -ge ($address[0]+$address[2]) -and $_.bounds[0] -lt $extensions[0].bounds[0] -and
                $_.name -notmatch '^uBlock Origin\b'
            })
            if ($buttons.Count -ne 1 -or !$buttons[0].enabled) { throw 'Missing pinned TM action' }
            $b = $buttons[0].bounds
            [CmTestWindow]::Click($main,$BrowserId,($b[0]+$b[2]/2),($b[1]+$b[3]/2),$false)
        }
        'power' {
            if (!$Regular -or $owned.Count -ne 1) { throw 'Expected one extension popup' }
            $h = $owned[0]
            $root = [Windows.Automation.AutomationElement]::FromHandle($h)
            $entries = $root.FindAll([Windows.Automation.TreeScope]::Descendants,
                [Windows.Automation.Condition]::TrueCondition)
            if ($request.point -eq 'ubo') {
                if ('127.0.0.1' -notin $entries.Current.Name) { throw 'Expected uBO on loopback' }
                $r = [CmTestWindow]::Bounds($h)
                [CmTestWindow]::Click($h,$BrowserId,($r.X+$r.Width/2),($r.Y+98*$dpi/96),$false)
            } elseif ($request.point -eq 'tm') {
                $hits = @($entries | Where-Object {
                    $_.Current.Name -in 'Enabled','Включено','Включен','Включён' -and !$_.Current.BoundingRectangle.IsEmpty
                })
                if (!$hits.Count) { throw 'Missing enabled switch in TM' }
                $b = $hits[0].Current.BoundingRectangle
                [CmTestWindow]::Click($h,$BrowserId,($b.X+$b.Width/2),($b.Y+$b.Height/2),$false)
            } else { throw 'Unexpected popup' }
        }
        'tm-only' {
            # Only for the single signed TM test. The action title can change with the page.
            if ($extensions.Count -ne 1 -or !$address -or $controls.Count) { throw 'Unexpected TM toolbar' }
            $buttons = @($toolbar | Where-Object {
                $_.bounds[0] -ge ($address[0]+$address[2]) -and $_.bounds[0] -lt $extensions[0].bounds[0]
            })
            if ($buttons.Count -ne 1 -or !$buttons[0].enabled) { throw 'Expected one pinned TM action' }
            $b = $buttons[0].bounds
            $result.tmAnchor = $b
            [CmTestWindow]::Click($main,$BrowserId,($b[0]+$b[2]/2),($b[1]+$b[3]/2),$false)
        }
        'click' {
            if ($controls.Count -ne 1 -or !$controls[0].enabled) { throw 'Expected one active uBlock Origin toolbar button' }
            $b = $controls[0].bounds
            [CmTestWindow]::Click($main,$BrowserId,($b[0]+$b[2]/2),($b[1]+$b[3]/2),$false)
        }
        'link' {
            $x = $rect.X + $request.point.x
            $y = $rect.Bottom - $request.point.bottom
            if ($y -lt $rect.Y + 77*$result.dpi/96) { throw 'Expected a link within the page' }
            $result.point = @($x,$y)
            [CmTestWindow]::Click($main,$BrowserId,$x,$y,$true)
        }
        'escape' {
            if ($owned.Count -ne 1) { throw 'Expected only the native popup' }
            [CmTestWindow]::Escape($owned[0],$BrowserId)
        }
        default { throw 'Unsupported test action' }
    }
    return $result
}
while ($null -ne ($line = [Console]::ReadLine())) {
    try { $value = Invoke-TestAction ($line | ConvertFrom-Json) }
    catch { $value = @{error=$_.Exception.Message;line=$_.InvocationInfo.ScriptLineNumber} }
    [Console]::WriteLine(($value | ConvertTo-Json -Depth 6 -Compress))
}
