# Windows PowerShell 5.1 x64, interactive desktop in a fresh, offline CMD112-VM.
# The regular installation and its login entry remain in the disposable guest.
param(
    [Parameter(Mandatory)][string]$Kit,
    [Parameter(Mandatory)][string]$Output,
    [switch]$DisposableVM,
    [switch]$Wizard
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

function Assert-Check([bool]$Condition, [string]$Check) {
    if (!$Condition) { throw "Check failed: $Check" }
}

Assert-Check ($DisposableVM -and [Environment]::MachineName -eq 'CMD112-VM') 'disposable guest required'
$bios = Get-ItemProperty -LiteralPath 'HKLM:\HARDWARE\DESCRIPTION\System\BIOS'
Assert-Check ($bios.SystemManufacturer -eq 'QEMU' -or $bios.SystemProductName -eq 'VirtualBox') 'virtual hardware'
Assert-Check ([Environment]::Is64BitProcess -and [Environment]::UserInteractive -and
    [Diagnostics.Process]::GetCurrentProcess().SessionId -gt 0) 'interactive 64-bit session'
foreach ($adapter in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
    Assert-Check ($adapter.OperationalStatus -ne 'Up' -or $adapter.NetworkInterfaceType -eq 'Loopback') 'offline guest required'
}
Assert-Check (!$env:CHROMINIMUM_DATA_DIR -and $env:LOCALAPPDATA -eq [Environment]::GetFolderPath('LocalApplicationData')) 'unmodified profile'
Assert-Check ($Kit -match '^[A-Za-z]:\\' -and $Output -match '^[A-Za-z]:\\' -and
    !(Test-Path -LiteralPath $Output)) 'local kit and new output directory'
Assert-Check (!(Get-Process -Name 'chrominimum*' -ErrorAction SilentlyContinue)) 'no running browser'

$normal = 'ChroMinimum'
$test = 'ChroMinimumInstallerTest'
$normalExe = 'chrominimum.exe'
$testExe = 'chrominimum-installer-test.exe'
$normalData = Join-Path $env:LOCALAPPDATA $normal
$testData = Join-Path $env:LOCALAPPDATA $test
$normalApp = Join-Path $env:LOCALAPPDATA "Programs\$normal"
$testApp = Join-Path $env:LOCALAPPDATA "Programs\$test"
$normalLauncher = Join-Path $normalApp $normalExe
$menu = [Environment]::GetFolderPath('Programs')
$testLink = Join-Path $menu 'ChroMinimum Installer Test.lnk'
$runKey = 'Software\Microsoft\Windows\CurrentVersion\Run'
$approvedKey = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$registered = 'Software\RegisteredApplications'
$hkcu = [Microsoft.Win32.Registry]::CurrentUser

# Read only named values from shared keys. Include the type and preserve
# REG_NONE entries (OpenWithProgids) and zero-length strings distinctly.
function Get-Entry($Key, $Name) {
    $node = $hkcu.OpenSubKey($Key)
    if (!$node) { return '-' }
    try {
        if ($node.GetValueNames() -notcontains $Name) { return '-' }
        $kind = $node.GetValueKind($Name)
        $value = $node.GetValue($Name, $null, 'DoNotExpandEnvironmentNames')
        if ($value -is [byte[]]) { $value = [Convert]::ToBase64String($value) }
        return "$kind=$value"
    } finally { $node.Dispose() }
}

function Assert-NoRegistration($Product, $Exe) {
    foreach ($key in @("$Product\Capabilities", "Classes\Applications\$Exe", "Classes\$Product.HTML",
                       "Classes\$Product.PDF", "Classes\$Product.URL")) {
        Assert-Check (!(Test-Path -LiteralPath "HKCU:\Software\$key")) "unexpected $key"
    }
    foreach ($key in @($runKey, $approvedKey)) {
        Assert-Check ((Get-Entry $key "$Product Prewarm") -eq '-') "unexpected $Product Prewarm"
    }
    Assert-Check ((Get-Entry $registered $Product) -eq '-') "unexpected RegisteredApplications $Product"
    foreach ($ext in @('.htm', '.html', '.pdf')) {
        $kind = if ($ext -eq '.pdf') { 'PDF' } else { 'HTML' }
        Assert-Check ((Get-Entry "Software\Classes\$ext\OpenWithProgids" "$Product.$kind") -eq '-') "unexpected $ext handler"
    }
}

function Assert-Registration($Product, $App, $Exe, $DisplayName) {
    $launcher = Join-Path $App $Exe
    $caps = "Software\$Product\Capabilities"
    $classes = 'Software\Classes'
    $application = "$classes\Applications\$Exe"
    $open = 'String="' + $launcher + '" --open "%1"'
    $openUrl = 'String="' + $launcher + '" --open-url "%1"'
    Assert-Check ((Get-Entry $registered $Product) -ceq "String=$caps") 'registered application'
    Assert-Check ((Get-Entry $caps 'ApplicationName') -ceq "String=$DisplayName") 'application name'
    Assert-Check ((Get-Entry $caps 'ApplicationIcon') -ieq "String=$launcher,0") 'application icon'
    Assert-Check ((Get-Entry $application 'FriendlyAppName') -ceq "String=$DisplayName") 'friendly name'
    Assert-Check ((Get-Entry "$application\shell\open\command" '') -ieq $open) 'open file command'
    foreach ($ext in @('.htm', '.html', '.pdf')) {
        $kind = if ($ext -eq '.pdf') { 'PDF' } else { 'HTML' }
        Assert-Check ((Get-Entry "$caps\FileAssociations" $ext) -ceq "String=$Product.$kind") "file association $ext"
        Assert-Check ((Get-Entry "$application\SupportedTypes" $ext) -eq 'String=') "supported type $ext"
        Assert-Check ((Get-Entry "$classes\$Product.$kind\shell\open\command" '') -ieq $open) "open $kind"
    }
    foreach ($scheme in @('http', 'https')) {
        Assert-Check ((Get-Entry "$caps\URLAssociations" $scheme) -ceq "String=$Product.URL") "$scheme association"
    }
    Assert-Check ((Get-Entry "$classes\$Product.URL\shell\open\command" '') -ieq $openUrl) 'open URL command'
}

function Get-Defaults {
    $keys = foreach ($ext in @('.html', '.htm', '.pdf')) {
        "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\$ext\UserChoice"
    }
    foreach ($scheme in @('http', 'https')) {
        $keys += "Software\Microsoft\Windows\Shell\Associations\UrlAssociations\$scheme\UserChoice"
    }
    foreach ($key in $keys) {
        Get-Entry $key 'ProgId'
        Get-Entry $key 'Hash'
    }
}

function Get-OwnerOpenWith {
    # Inno ValueType=none can leave an empty shared key. Compare the owner's
    # actual handler values, including absence, across both uninstalls.
    foreach ($ext in @('.htm', '.html', '.pdf')) {
        $kind = if ($ext -eq '.pdf') { 'PDF' } else { 'HTML' }
        Get-Entry "Software\Classes\$ext\OpenWithProgids" "$normal.$kind"
    }
}

function Enable-Prewarm($Product, $Launcher) {
    # Mirrors src/login_prewarm.rs. No login or Task Manager interaction.
    $name = "$Product Prewarm"
    $approved = $hkcu.OpenSubKey($approvedKey, $true)
    if ($approved) {
        try { $approved.DeleteValue($name, $false) } finally { $approved.Dispose() }
    }
    $run = $hkcu.CreateSubKey($runKey)
    try { $run.SetValue($name, ('"' + $Launcher + '" --prewarm'), 'String') } finally { $run.Dispose() }
    Assert-Check ((Get-Entry $runKey $name) -ceq ('String="' + $Launcher + '" --prewarm')) "$Product login command"
    Assert-Check ((Get-Entry $approvedKey $name) -eq '-') "$Product startup enabled"
}

function Get-Digest($Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-ProfileSnapshot($DataPath) {
    foreach ($file in @('shell-settings', 'last-session', 'profile\vm-marker.txt')) {
        Get-Digest (Join-Path $DataPath $file)
    }
}

function Assert-Owner {
    Assert-Registration $normal $normalApp $normalExe $normal
    Assert-Check (((Get-OwnerOpenWith) -join '|') -ceq $openWithBefore) 'regular OpenWith entries unchanged'
    Assert-Check (((Get-Defaults) -join '|') -ceq $defaults) 'UserChoice unchanged'
    Assert-Check ((Get-Entry $runKey "$normal Prewarm") -ceq ('String="' + $normalLauncher + '" --prewarm')) 'regular prewarm enabled'
    Assert-Check ((Get-Entry $approvedKey "$normal Prewarm") -ceq $approvedBefore) 'regular startup state unchanged'
    Assert-Check (((Get-ProfileSnapshot $normalData) -join '|') -ceq $ownerSnapshot) 'regular profile unchanged'
    Assert-Check ((Get-Digest $normalLauncher) -eq $launcherBefore) 'regular launcher unchanged'
    Assert-Check ((Get-Digest "$normalApp\core\seed\chrominimum.dll") -eq $shellBefore) 'regular shell unchanged'
    Assert-Check (!(Test-Path -LiteralPath "$normalData\profile-smoke")) 'no test smoke profile in regular data'
}

$regularSetup = 'ChroMinimum-0.0.1-alpha.19-setup-x64.exe'
$previousSetup = 'ChroMinimum-0.0.1-alpha.18-test-setup-x64.exe'
$candidate = 'ChroMinimum-alpha19-D112-test-setup-x64.exe'
$pins = [ordered]@{
    $regularSetup = 'd2be2e17a219f62c2ffcce578d2a9bfb6ef0d01aa8d08cbfd43971f3c740ebdd'
    $previousSetup = 'cd271cadfe184acce25a04cc7b9bc40cd1d2e27c1e8ea86067ffeb6ec7c57017'
    $candidate = '1a6b67d3bdf911bc6ddb9fb7231eaa58869e454f5f27c84794165281d5fab882'
    'limits-files.json' = '2e6441fb9dece939a9f5ca4c225ac504aac3b67391dfe6dfd5b90c7e449f0089'
}
foreach ($path in @($normalData, $testData, $normalApp, $testApp, $testLink, "$menu\ChroMinimum.lnk")) {
    Assert-Check (!(Test-Path -LiteralPath $path)) 'existing profile, installation or shortcut'
}
foreach ($id in @('{50721CF3-BB5E-4C4A-97F2-960DE6E8AE01}', '{A2E35663-B679-48AC-B955-93675043DB12}')) {
    Assert-Check (!(Test-Path -LiteralPath "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$($id)_is1")) 'existing installer'
}
Assert-NoRegistration $normal $normalExe
Assert-NoRegistration $test $testExe
$defaults = (Get-Defaults) -join '|'
foreach ($name in $pins.Keys) {
    Assert-Check ((Get-Digest (Join-Path $Kit $name)) -eq $pins[$name]) "SHA-256 $name"
}
$files = Get-Content -LiteralPath "$Kit\limits-files.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$Output = (New-Item -ItemType Directory -Path $Output).FullName
$result = [ordered]@{ passed = $false; os = [Environment]::OSVersion.Version.ToString(); wizard = [bool]$Wizard; pins = $pins; checks = @() }
function Save-Step($Step) {
    $result.checks += $Step
    $result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath "$Output\result.json" -Encoding ASCII
    Write-Output "PASS $Step"
}
Save-Step 'offline VM, clean HKCU, all four SHA256 pins'

function Invoke-Checked($File, $Arguments, $Step) {
    Write-Output "RUN $Step"
    $info = [Diagnostics.ProcessStartInfo]::new($File, ($Arguments -join ' '))
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    if (!$Wizard -or $Step -ne 'clean') { $info.WindowStyle = 'Hidden' }
    $p = [Diagnostics.Process]::Start($info)
    try {
        Assert-Check ($p.WaitForExit(300000)) "$Step timeout"
        Assert-Check ($p.ExitCode -eq 0) "$Step exit $($p.ExitCode)"
    } finally { $p.Dispose() }
}

function Install-Browser($Setup, $Directory, $Locale, $Step) {
    $parts = if ($Locale -eq 'ru') { 'core,english,russian' } else { 'core,english' }
    $options = @('/NORESTART', '/SP-', '/TYPE=custom', "/COMPONENTS=$parts",
        ('/DIR="' + $Directory + '"'), ('/LOG="' + $Output + '\' + $Step + '.log"'))
    if ($Wizard -and $Step -eq 'clean') {
        $options += '/LANG=russian'
    } else {
        $options += @('/VERYSILENT', '/SUPPRESSMSGBOXES')
    }
    Invoke-Checked (Join-Path $Kit $Setup) $options $Step
    $state = Get-Content -LiteralPath "$Directory\core-state.json" -Raw | ConvertFrom-Json
    Assert-Check ($state.active -eq 0 -and $null -eq $state.pending -and $state.min_safe -eq 1 -and
        $state.highest -eq 1 -and $state.media_codecs_required -and $state.seed_policy_sha256.Length -eq 64) 'migrated core'
    $config = Get-Content -LiteralPath "$Directory\installation.json" -Raw | ConvertFrom-Json
    Assert-Check ($config.ui_locale -eq $Locale) 'installed locale'
    $logs = @(Get-ChildItem -LiteralPath $Directory -Filter 'unins*.dat')
    Assert-Check ($logs.Count -eq 1 -and $logs[0].Name -eq 'unins000.dat') 'single uninstall log'
}

function Assert-Candidate($Directory, $Locale) {
    $count = 0
    foreach ($file in $files.PSObject.Properties) {
        $name = $file.Name
        if ($name -eq 'payload-inspection.json') { continue }
        if ($name -eq 'chrominimum.exe') { $name = $testExe }
        if ($name -like 'install-*.json') {
            if ($name -ne "install-$Locale.json") { continue }
            $name = 'installation.json'
        }
        if ($Locale -eq 'en-US' -and $name -like 'core/seed/locales/ru*') {
            Assert-Check (!(Test-Path -LiteralPath "$Directory\$name")) 'no Russian pack in English installation'
            continue
        }
        Assert-Check ((Get-Digest "$Directory\$name") -eq $file.Value) "installed file $name"
        $count++
    }
    Assert-Check ($count -eq $(if ($Locale -eq 'ru') { 33 } else { 29 })) 'full selected payload'
    Assert-Registration $test $Directory $testExe 'ChroMinimum Installer Test'
    Assert-Owner
    Save-Step "D112 $Locale, $count hashes, registration, owner intact"
}

function Wait-BrowserExit {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (Get-Process -Name 'chrominimum*' -ErrorAction SilentlyContinue) {
        Assert-Check ($timer.Elapsed.TotalSeconds -lt 60) 'all browser processes exited'
        Start-Sleep -Milliseconds 250
    }
}

function Test-Shortcut($Directory, $Step) {
    # Only a real document load can set this title, not the saved tab caption.
    $html = "$Output\$Step.html"
    $title = "D112-$Step-".PadRight(900, 'T')
    [IO.File]::WriteAllText($html, "<!doctype html><title>Pending</title><script>document.title='$title'</script>")
    $url = ([uri]$html).AbsoluteUri + '?q=' + ('a' * 9000)
    [IO.File]::WriteAllText("$testData\last-session", "version=1`nactive=0`ntab=$url`tPending`n")
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($testLink)
    Assert-Check ($shortcut.TargetPath -eq "$Directory\$testExe" -and !$shortcut.Arguments) 'Start menu shortcut target'
    Write-Output "RUN $Step shortcut"
    Start-Process -FilePath $testLink
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 300
        $browser = Get-Process -Name 'chrominimum' -ErrorAction SilentlyContinue | Where-Object {
            $_.MainWindowTitle -like "D112-$Step-*" -and $_.Path -eq "$Directory\core\seed\chrominimum.exe"
        } | Select-Object -First 1
        Assert-Check ($timer.Elapsed.TotalSeconds -lt 120) 'visible installed window with JS title'
    } until ($browser)
    Write-Output "VISIBLE $Step"
    Start-Sleep -Seconds 3
    # Get-Process does not retain a process handle by default on Windows PS.
    $null = $browser.Handle
    Assert-Check ($browser.CloseMainWindow()) 'normal window close'
    Assert-Check ($browser.WaitForExit(60000) -and $browser.ExitCode -eq 0) 'browser exit code'
    Wait-BrowserExit
    $session = [IO.File]::ReadAllLines("$testData\last-session")
    Assert-Check ($session -ccontains "tab=$url`t$title") 'full URL and title on close'
    Assert-Owner
    Save-Step "$Step Start menu, JS, close, URL $($url.Length) chars and title 900, owner intact"
}

function Test-Smoke($Directory, $Locale, $Kind) {
    $page = "$Output\smoke-$Locale.$Kind"
    if (Test-Path -LiteralPath "$testData\smoke.log") {
        Move-Item -LiteralPath "$testData\smoke.log" -Destination "$Output\before-$Locale-$Kind.log"
    }
    if ($Kind -eq 'html') {
        [IO.File]::WriteAllText($page, "<!doctype html><title>Pending</title><script>document.title='ChroMinimum smoke JS OK'</script>")
    } else {
        Copy-Item -LiteralPath "$Kit\smoke.pdf" -Destination $page
        Assert-Check ((Get-Digest $page) -eq 'b8c2fd5f69b24ab7476341e480ab0abfb9fc9dddf9378a1e3879e2c0b742906f') 'PDF fixture'
    }
    Invoke-Checked "$Directory\$testExe" @('--open', ('"' + $page + '"'), '--smoke-test') "$Kind $Locale"
    Wait-BrowserExit
    $log = Get-Content -LiteralPath "$testData\smoke.log" -Raw -Encoding UTF8
    if ($Kind -eq 'html') { Assert-Check ($log.Contains('fixture_javascript_ok')) 'fixture JavaScript' }
    foreach ($marker in @('sandbox_requested=true', 'main_frame_loaded;',
                          'browser_closed', 'shutdown_complete', "installed_locale=$Locale")) {
        Assert-Check ($log.Contains($marker)) $marker
    }
    Assert-Check (!$log.Contains('main_frame_error;') -and (Test-Path -LiteralPath "$testData\profile-smoke") -and
        !(Test-Path -LiteralPath "$testData\profile-smoke\DevToolsActivePort")) 'separate smoke profile'
    Assert-Owner
    Save-Step "$Locale $Kind loaded, sandbox requested, shutdown, owner intact"
}

function Remove-Candidate($Directory, $Step) {
    Wait-BrowserExit
    $before = (Get-ProfileSnapshot $testData) -join '|'
    Enable-Prewarm $test "$Directory\$testExe"
    Invoke-Checked "$Directory\unins000.exe" @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART',
        ('/LOG="' + $Output + '\' + $Step + '.log"')) $Step
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ((Test-Path -LiteralPath "$Directory\$testExe") -or (Test-Path -LiteralPath "$Directory\unins000.exe")) {
        Assert-Check ($timer.Elapsed.TotalSeconds -lt 60) 'uninstaller worker finished'
        Start-Sleep -Milliseconds 200
    }
    foreach ($path in @("$Directory\installation.json", "$Directory\core\seed\chrominimum.dll", $testLink)) {
        Assert-Check (!(Test-Path -LiteralPath $path)) 'test files and shortcut removed'
    }
    Assert-NoRegistration $test $testExe
    Assert-Check (((Get-ProfileSnapshot $testData) -join '|') -ceq $before) 'test data retained'
    Assert-Owner
    Save-Step "$Step registration and test prewarm removed, both profiles and owner intact"
}

function New-SyntheticProfile($Data) {
    New-Item -ItemType Directory -Path "$data\profile" | Out-Null
    $label = Split-Path -Leaf $data
    [IO.File]::WriteAllText("$data\profile\vm-marker.txt", $label)
    [IO.File]::WriteAllText("$data\shell-settings", "version=1`nstartup_mode=last`n")
    [IO.File]::WriteAllText("$data\last-session", "version=1`nactive=0`ntab=https://example.invalid/$label`t$label`n")
}
Install-Browser $regularSetup $normalApp 'en-US' 'owner'
Assert-Check (!(Test-Path -LiteralPath $testData)) 'owner installation did not create test profile'
New-SyntheticProfile $normalData
Enable-Prewarm $normal $normalLauncher
$ownerSnapshot = (Get-ProfileSnapshot $normalData) -join '|'
$launcherBefore = Get-Digest $normalLauncher
$shellBefore = Get-Digest "$normalApp\core\seed\chrominimum.dll"
$approvedBefore = Get-Entry $approvedKey "$normal Prewarm"
$openWithBefore = (Get-OwnerOpenWith) -join '|'
$result['owner'] = [ordered]@{ launcher = $launcherBefore; shell = $shellBefore
    profile = @($ownerSnapshot.Split('|')); openWith = @($openWithBefore.Split('|')) }
Assert-Check ($shellBefore -eq '9a368f6a7f7be8792a561c9a75bbe91a6250fe543b3f96169c71ce3ffb5b859a') 'alpha.19 shell'
Assert-Owner
Save-Step 'alpha.19 installed, synthetic profile, login prewarm enabled, defaults unchanged'

$cleanApp = Join-Path $Output 'Clean TestInstall'
Install-Browser $candidate $cleanApp 'ru' 'clean'
Assert-Candidate $cleanApp 'ru'
New-SyntheticProfile $testData
Test-Shortcut $cleanApp 'clean'
if ($Wizard) {
    Remove-Candidate $cleanApp 'remove-clean'
    $result.passed = $true
    Save-Step 'interactive wizard, shortcut and removal completed'
    return
}
Test-Smoke $cleanApp 'ru' 'html'
Test-Smoke $cleanApp 'ru' 'pdf'
Remove-Candidate $cleanApp 'remove-clean'

# Exercise the legacy uninstall log with a nonempty enabled startup entry too.
$approved = $hkcu.CreateSubKey($approvedKey)
try {
    $approved.SetValue("$normal Prewarm", [byte[]](2,0,0,0,0,0,0,0,0,0,0,0), 'Binary')
} finally { $approved.Dispose() }
$approvedBefore = Get-Entry $approvedKey "$normal Prewarm"
Assert-Check ($approvedBefore -ceq 'Binary=AgAAAAAAAAAAAAAA') 'enabled synthetic startup state'
Assert-Owner
Save-Step 'regular Run retained, enabled StartupApproved marker seeded for upgrade'
$testSnapshot = (Get-ProfileSnapshot $testData) -join '|'
Install-Browser $previousSetup $testApp 'en-US' 'legacy'
Assert-Check ((Get-Digest "$testApp\core\seed\chrominimum.dll") -eq 'ae91424796f720e4dae2781dbddc3fb3006e5c2f65b6aa0e7716d2580d8d0403') 'alpha.18 shell'
Assert-Registration $test $testApp $testExe 'ChroMinimum Installer Test'
Assert-Owner
Save-Step 'legacy alpha.18 TestInstall installed without launch, owner intact'
Install-Browser $candidate $testApp 'en-US' 'upgrade'
Assert-Check (((Get-ProfileSnapshot $testData) -join '|') -ceq $testSnapshot) 'test profile retained across install and upgrade'
Assert-Candidate $testApp 'en-US'
Test-Shortcut $testApp 'upgrade'
Test-Smoke $testApp 'en-US' 'html'
Test-Smoke $testApp 'en-US' 'pdf'
Remove-Candidate $testApp 'remove-upgrade'
Invoke-Checked $normalLauncher @('--prewarm') 'owner prewarm'
Assert-Owner
$result.passed = $true
Save-Step 'regular prewarm command succeeded after both removals'
