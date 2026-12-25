# PowerShell 7.4+ on Windows. Keep the API key out of argv, logs and the parent environment.
#Requires -Version 7.4
[CmdletBinding(DefaultParameterSetName='Packaged')]
param(
    [Parameter(Mandatory)][string]$Runtime,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [Parameter(ParameterSetName='Project', Mandatory)][switch]$ProjectKey,
    [Parameter(ParameterSetName='Control', Mandatory)][switch]$Control
)

$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Use PowerShell 7.4+ on Windows.' }
$root = (Resolve-Path -LiteralPath $Runtime).ProviderPath
$report = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
if (Test-Path -LiteralPath $report) { throw 'Choose a new output directory.' }
$recipe = Get-Content -LiteralPath "$PSScriptRoot/../patches/chromium/cef160/recipe.json" -Raw | ConvertFrom-Json
$pins = $recipe.local_candidate_pins.files
if (!$pins.'chrominimum.exe' -or !$pins.'chrominimum.dll' -or !$pins.'libcef.dll') {
    throw 'Missing CEF 160 runtime pins.'
}
foreach ($pin in $pins.PSObject.Properties) {
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $root $pin.Name)).Hash
    if ($actual -ne $pin.Value) { throw "Unverified runtime file: $($pin.Name)" }
}

$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$launch = [Diagnostics.ProcessStartInfo]::new()
$launch.FileName = Join-Path $root 'chrominimum.exe'
$launch.WorkingDirectory = $root
$launch.UseShellExecute = $false
# This existing smoke option gives the browser 10 min instead of 30 s.
# No native download commands are issued. Never use --test-net-log here.
$launch.Arguments = '--smoke-test --test-cdp --test-chrome-downloads --url=about:blank'
foreach ($name in @($launch.Environment.Keys)) {
    if ($name -like 'CHROMINIMUM_*' -or $name -like 'GOOGLE_API_KEY*') {
        [void]$launch.Environment.Remove($name)
    }
}
# Default to the same key-free environment as a user's fresh installation.
# A successful developer run must never be mistaken for a packaged build.
$secret = $null
if ($ProjectKey) {
    $secret = Import-Clixml -LiteralPath (Join-Path $env:LOCALAPPDATA 'ChroMinimum-SafeBrowsing.xml')
    if ($secret -isnot [Security.SecureString] -or !$secret.Length) {
        throw 'Expected a non-empty SecureString.'
    }
}
$work = [IO.Directory]::CreateTempSubdirectory('CM-safe-').FullName
$launch.Environment['CHROMINIMUM_DATA_DIR'] = $work
try {
    New-Item -ItemType Directory -Path $report | Out-Null
    try {
        if ($ProjectKey) {
            $launch.Environment['GOOGLE_API_KEY'] = ([Net.NetworkCredential]::new('', $secret)).Password.Trim()
            if (!$launch.Environment['GOOGLE_API_KEY']) { throw 'Empty API key.' }
        }
        $browser = [Diagnostics.Process]::Start($launch)
    } finally {
        [void]$launch.Environment.Remove('GOOGLE_API_KEY')
        if ($secret) { $secret.Dispose() }
    }

    $mode = if ($Control) { 'control' } elseif ($ProjectKey) { 'project' } else { 'packaged' }
    & $node "$PSScriptRoot/test-safe-browsing.cjs" $work $report $mode
    $passed = $LASTEXITCODE -eq 0
    if (!$browser.WaitForExit(15000) -or $browser.ExitCode -ne 0 -or
        !(Select-String -LiteralPath "$work/smoke.log" -Pattern '^shutdown_complete$' -Quiet)) {
        throw 'Unclean browser shutdown.'
    }
    if (!$passed) { throw 'Safe Browsing check failed. See the sanitized report.' }
    Write-Output "Safe Browsing ($mode): passed"
} finally {
    if ($browser -and !$browser.HasExited) {
        [void]$browser.CloseMainWindow()
        if (!$browser.WaitForExit(10000)) { $browser.Kill(); $browser.WaitForExit() }
    }
    # Only remove the disposable directory created by this invocation.
    $tmp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    $dest = (Resolve-Path -LiteralPath $work).ProviderPath
    if ($dest -eq $work -and (Split-Path -Leaf $dest) -like 'CM-safe-*' -and
        [IO.Path]::GetRelativePath($tmp, $dest) -eq (Split-Path -Leaf $dest)) {
        Remove-Item -LiteralPath $dest -Force -Recurse
    }
}
