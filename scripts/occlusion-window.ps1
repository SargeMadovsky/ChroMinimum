# Native occlusion fixture. Only operate on the isolated test process. No desktop capture.
param(
    [Parameter(Mandatory)][int]$BrowserId,
    [Parameter(Mandatory)][string]$OutDir
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Send-Reply($value) {
    [Console]::WriteLine(($value | ConvertTo-Json -Compress))
}
$browser = Get-Process -Id $BrowserId
$process = Get-CimInstance Win32_Process -Filter "ProcessId=$BrowserId"
if ($browser.HasExited -or $process.Name -ne 'chrominimum.exe' -or
    $browser.ProcessName -ne 'chrominimum' -or
    $process.CommandLine -cnotmatch '(?:^|\s)(?:--smoke-test|"--smoke-test")(?=\s|$)' -or
    $process.CommandLine -match '(?:^|\s)"?--type=') {
    throw 'Expected a live ChroMinimum smoke-test browser'
}
if (![IO.Path]::IsPathFullyQualified($OutDir)) { throw 'Expected an absolute output path' }
$dir = [IO.Directory]::CreateDirectory($OutDir)
if ($dir.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -or $dir.GetFileSystemInfos().Length) {
    throw 'Expected an empty snapshot directory'
}

Add-Type -AssemblyName System.Drawing
$refs = @('System.Drawing.Primitives','System.Drawing.Common','System.Threading','System.Threading.Thread')
foreach ($lib in 'System.Private.Windows.GdiPlus','System.Private.Windows.Core') {
    if (Test-Path -LiteralPath (Join-Path $PSHOME "$lib.dll")) { $refs += $lib }
}
Add-Type -ReferencedAssemblies $refs -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CmOcclusion {
    delegate bool Each(IntPtr h, IntPtr data);
    [DllImport("user32")] static extern bool EnumWindows(Each f, IntPtr data);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32")] static extern IntPtr GetWindow(IntPtr h, int cmd);
    [DllImport("user32")] static extern int GetWindowLongW(IntPtr h, int index);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder text, int size);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr h, out Rectangle r);
    [DllImport("user32")] static extern bool GetClientRect(IntPtr h, out Rectangle r);
    [DllImport("user32")] static extern bool ClientToScreen(IntPtr h, ref Point pt);
    [DllImport("user32")] static extern IntPtr WindowFromPoint(Point pt);
    [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr h, int kind);
    [DllImport("user32")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32")] static extern bool ShowWindow(IntPtr h, int mode);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, int flags);
    [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowExW(
        uint ex, string cls, string title, uint style, int x, int y, int w, int height,
        IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32")] static extern int GetMessageW(IntPtr msg, IntPtr h, uint lo, uint hi);
    [DllImport("user32")] static extern IntPtr DispatchMessageW(IntPtr msg);
    [DllImport("user32")] static extern bool PostThreadMessageW(uint thread, uint msg, IntPtr w, IntPtr l);
    [DllImport("kernel32")] static extern uint GetCurrentThreadId();
    [DllImport("user32")] static extern bool DestroyWindow(IntPtr h);

    static IntPtr browser, mask;
    static readonly IntPtr Topmost = new IntPtr(-1);
    static Thread thread;
    static uint threadId;
    public static bool Valid(int pid) {
        GetWindowThreadProcessId(browser, out int owner);
        return pid == owner && IsWindowVisible(browser);
    }
    public static void Find(int pid) {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        int count = 0;
        EnumWindows((h, unused) => {
            GetWindowThreadProcessId(h, out int id);
            if (pid == id && IsWindowVisible(h) && GetWindow(h, 4) == IntPtr.Zero) {
                var name = new StringBuilder(128);
                GetClassNameW(h, name, name.Capacity);
                if (name.ToString().StartsWith("Chrome_WidgetWin_")) {
                    browser = h;
                    ++count;
                }
            }
            return true;
        }, IntPtr.Zero);
        if (count != 1 || !Valid(pid)) throw new Exception("Expected exactly one visible test browser");
    }

    // Chromium ignores tool windows, transparent overlays and ordinary popup
    // windows. Use an opaque overlapped STATIC (SS_BLACKRECT), WS_EX_NOACTIVATE.
    static void StartMask() {
        var ready = new ManualResetEventSlim();
        thread = new Thread(() => {
            SetThreadDpiAwarenessContext(new IntPtr(-4));
            threadId = GetCurrentThreadId();
            mask = CreateWindowExW(0x08000008, "STATIC", "ChroMinimum occlusion test", 0x104,
                0,0,1,1,browser,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero);
            ready.Set();
            if (mask == IntPtr.Zero) return;
            IntPtr msg = Marshal.AllocHGlobal(64);
            try {
                while (GetMessageW(msg, IntPtr.Zero, 0, 0) > 0) DispatchMessageW(msg);
            } finally {
                Marshal.FreeHGlobal(msg);
                DestroyWindow(mask);
            }
        });
        thread.IsBackground = true;
        thread.Start();
        if (!ready.Wait(5000) || mask == IntPtr.Zero) throw new Exception("Could not create test cover");
    }
    static Rectangle Bounds(IntPtr h) {
        if (!GetWindowRect(h, out var r)) throw new Exception("No window bounds");
        return Rectangle.FromLTRB(r.X, r.Y, r.Width, r.Height);
    }
    static Point Center() {
        if (!GetClientRect(browser, out var r)) throw new Exception("No client bounds");
        var pt = new Point(r.Width / 2, r.Height / 2);
        if (!ClientToScreen(browser, ref pt)) throw new Exception("No client center");
        return pt;
    }
    public static bool Minimized() => IsIconic(browser);
    public static bool Top() => (GetWindowLongW(browser, -20) & 8) != 0;
    public static bool Visible() => !Minimized() && GetAncestor(WindowFromPoint(Center()), 2) == browser;
    public static bool Covered() => mask != IntPtr.Zero && IsWindowVisible(mask) && !Minimized()
        && Bounds(mask).Contains(Bounds(browser)) && GetAncestor(WindowFromPoint(Center()), 2) == mask;
    public static Rectangle Size() => Bounds(browser);
    static void Hide() {
        if (mask != IntPtr.Zero) ShowWindow(mask, 0);
    }
    public static void Show() {
        Hide();
        if (Minimized()) ShowWindow(browser, 9);
        if (!SetWindowPos(browser, Topmost, 80,80,960,640,0x50))
            throw new Exception("Test window positioning failed");
        for (int i=0; i<40 && (Minimized() || !Top() || !Visible()); i++) Thread.Sleep(50);
        if (Minimized() || !Top() || !Visible())
            throw new Exception($"Visibility failed: rect={Bounds(browser)} center={Center()} minim={Minimized()} top={Top()} visible={Visible()} hit={WindowFromPoint(Center())!=IntPtr.Zero}");
    }
    public static void Cover(bool extension = false) {
        if (Minimized()) throw new Exception("Test browser is minimized");
        if (thread == null) StartMask();
        var r = Bounds(browser);
        int margin = extension ? 60 : 20;
        if (!SetWindowPos(mask, Topmost, r.X-margin,r.Y-margin,r.Width+2*margin,r.Height+2*margin,0x50))
            throw new Exception("Could not position test cover");
        for (int i=0; i<40 && !Covered(); i++) {
            Thread.Sleep(50);
            if (i%5 == 0) SetWindowPos(mask, Topmost, 0,0,0,0,0x53);
        }
        if (!Covered())
            throw new Exception($"Cover failed: browser={Bounds(browser)} mask={Bounds(mask)} maskTop={(GetWindowLongW(mask,-20)&8)!=0} shown={IsWindowVisible(mask)} top={Top()} visible={Visible()} maskhit={GetAncestor(WindowFromPoint(Center()),2)==mask}");
        // Chromium filters SHOW/HIDE of a non-activating cover. Send a real
        // native location change in both directions without taking focus.
        if (!SetWindowPos(browser, IntPtr.Zero, r.X+2,r.Y,0,0,0x15) || !Covered())
            throw new Exception("Covered position check failed");
    }
    public static bool WarningCovered(int pid) {
        var windows = 0;
        EnumWindows((h, unused) => {
            GetWindowThreadProcessId(h, out int id);
            if (id != pid || h == browser || !IsWindowVisible(h)) return true;
            var rect = Bounds(h);
            if (rect.Width < 300 || rect.Height < 200) return true;
            var middle = new Point(rect.X + rect.Width/2, rect.Y + rect.Height/2);
            if (Bounds(mask).Contains(rect) && GetAncestor(WindowFromPoint(middle),2) == mask)
                windows++;
            return true;
        }, IntPtr.Zero);
        return windows == 1;
    }
    public static void Minimize() {
        Hide();
        ShowWindow(browser, 7);
        if (!Minimized()) throw new Exception("Test browser did not minimize");
    }
    public static int[] Snap(string path) {
        if (Minimized()) throw new Exception("Refusing minimized window capture");
        var r = Bounds(browser);
        var pt = Center();
        using var b = new Bitmap(r.Width, r.Height, PixelFormat.Format24bppRgb);
        using (var g = Graphics.FromImage(b)) {
            var dc = g.GetHdc();
            try {
                if (!PrintWindow(browser, dc, 2)) throw new Exception("PrintWindow failed");
            } finally { g.ReleaseHdc(dc); }
        }
        var pixel = b.GetPixel(pt.X - r.X, pt.Y - r.Y);
        b.Save(path, ImageFormat.Png);
        return new int[] { pixel.R, pixel.G, pixel.B };
    }
    public static void Stop(int pid) {
        if (thread != null && thread.IsAlive) {
            PostThreadMessageW(threadId, 0x12, IntPtr.Zero, IntPtr.Zero);
            thread.Join(2000);
        }
        if (Valid(pid)) SetWindowPos(browser, new IntPtr(-2), 0,0,0,0,0x13);
    }
}
'@

[CmOcclusion]::Find($BrowserId)
try {
    Send-Reply @{ok=$true; ready=$true}
    while ($null -ne ($command = [Console]::ReadLine())) {
        if ($command -ceq 'quit') { Send-Reply @{ok=$true}; break }
        try {
            if ($browser.HasExited -or ![CmOcclusion]::Valid($BrowserId)) { throw 'Test browser closed' }
            $result = @{ok=$true}
            switch -CaseSensitive -Regex ($command) {
                '^(show|uncover)$' { [CmOcclusion]::Show() }
                '^cover$' { [CmOcclusion]::Cover($false) }
                '^cover-extension$' { [CmOcclusion]::Cover($true) }
                '^verify-warning$' {
                    if (![CmOcclusion]::WarningCovered($BrowserId)) { throw 'Warning window is not covered' }
                }
                '^minimize$' { [CmOcclusion]::Minimize() }
                '^probe$' {
                    # Sample only live members of this test tree. Another test
                    # can share the same executable, so also follow parent IDs.
                    $tree = @{}
                    $exe = $browser.Path
                    if (!$exe) { throw 'Missing test browser path' }
                    foreach ($item in Get-Process -Name chrominimum) {
                        try {
                            if ($item.Path -ne $exe -or $item.StartTime -lt $browser.StartTime) { continue }
                            $tree[$item.Id] = @{
                                parent = $item.Parent.Id
                                cpu = $item.TotalProcessorTime.TotalMilliseconds
                                bytes = $item.PrivateMemorySize64
                            }
                        } catch {
                            # A child may disappear between enumeration and sampling.
                            if (!$item.HasExited) { throw }
                        }
                    }
                    if (!$tree.ContainsKey($BrowserId)) { throw 'Test browser unavailable' }
                    $result.cpuMs = 0.0
                    $result.privateBytes = 0L
                    $result.processes = 0
                    foreach ($id in $tree.Keys) {
                        $ancestor = $id
                        while ($ancestor -and $ancestor -ne $BrowserId) {
                            $ancestor = $tree[$ancestor].parent
                        }
                        if ($ancestor -eq $BrowserId) {
                            $result.cpuMs += $tree[$id].cpu
                            $result.privateBytes += $tree[$id].bytes
                            $result.processes++
                        }
                    }
                }
                '^snap-([a-z0-9-]+)$' {
                    $file = Join-Path $dir.FullName ($Matches[1] + '.png')
                    if (Test-Path -LiteralPath $file) { throw 'Snapshot already exists' }
                    $result.center = [CmOcclusion]::Snap($file)
                }
                default { throw 'Unexpected window command' }
            }
            $bounds = [CmOcclusion]::Size()
            $result.width = $bounds.Width
            $result.height = $bounds.Height
            $result.minimized = [CmOcclusion]::Minimized()
            $result.topmost = [CmOcclusion]::Top()
            $result.covered = [CmOcclusion]::Covered()
            $result.centerVisible = [CmOcclusion]::Visible()
            Send-Reply $result
        } catch {
            Send-Reply @{ok=$false; error=$_.Exception.Message}
        }
    }
} finally {
    [CmOcclusion]::Stop($BrowserId)
}
