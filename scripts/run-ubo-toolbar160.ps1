#Requires -Version 7.0
# Windows x64. Verify the local runtime before the test creates a new profile.
[CmdletBinding(DefaultParameterSetName='Inspect')]
param(
    [Parameter(Mandatory)][string]$Runtime,
    [Parameter(Mandatory)][string]$Packages,
    [Parameter(Mandatory)][string]$Trials,
    [ValidatePattern('^[0-9a-f]{64}$')][string]$EngineSha256 = '681f9e1f9004839f400206b50cdb84c2a9563722f0a1a8b31fc5d4ff27848751',
    [ValidatePattern('^[0-9a-f]{64}$')][string]$ShellSha256 = '321dcd3387b7bc0adb095c3d9719ebc8e4ddbc1bad1548e0c19b7d08c8829e51',
    [ValidatePattern('^[0-9a-f]{64}$')][string]$ResourcesSha256,
    [Parameter(ParameterSetName='Check')][switch]$Check,
    [Parameter(ParameterSetName='CheckMenu')][switch]$CheckMenu,
    [Parameter(ParameterSetName='Inspect')][switch]$Inspect,
    [Parameter(ParameterSetName='Brief')][switch]$Brief,
    [Parameter(ParameterSetName='VerifyOnly',Mandatory)][switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$tree = Split-Path -Parent $PSScriptRoot
$bin = (Get-Item -LiteralPath $Runtime -Force).FullName
$pkg = (Get-Item -LiteralPath $Packages -Force).FullName
$runner = Join-Path $PSScriptRoot 'test-extensions160.cjs'
$manifest = Get-Content -LiteralPath (Join-Path $tree 'patches\chromium\cef160\recipe.json') -Raw -Encoding utf8 | ConvertFrom-Json -AsHashtable
$files = $manifest.local_candidate_pins.files
if ($files.Count -ne 236) { throw 'Unexpected runtime manifest' }
$files['libcef.dll'] = $EngineSha256
$files['chrominimum.dll'] = $ShellSha256
if ($PSBoundParameters.ContainsKey('ResourcesSha256')) {
    $files['resources.pak'] = $ResourcesSha256
}
$seen = 0
foreach ($entry in Get-ChildItem -LiteralPath $bin -Recurse -Force) {
    if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw 'Unexpected link in runtime'
    }
    if ($entry.PSIsContainer) { continue }
    $name = [IO.Path]::GetRelativePath($bin,$entry.FullName).Replace('\','/')
    # core_updates::runtime_lease creates this empty, root-level file. Apply
    # the same exception as scripts/smoke-component-bundle.py, never a glob.
    if ($name -ceq 'core-running.lock' -and $entry.Length -eq 0 -and !$entry.LinkType) { continue }
    if (!$files.ContainsKey($name)) { throw "Unexpected file in runtime: $name" }
    $seen++
}
if ($seen -ne $files.Count) { throw 'Unexpected runtime file count' }
foreach ($file in $files.Keys) {
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $bin $file)).Hash -ne $files[$file]) {
        throw "Runtime mismatch in $file"
    }
}
if ($VerifyOnly) {
    Write-Output "Verified all $seen runtime files"
    return
}
$lab = (New-Item -Path $Trials -ItemType Directory -Force).FullName
$mode = if ($CheckMenu) { 'ubo-toolbar-menu' } elseif ($Check) { 'ubo-toolbar' } else { 'ubo-toolbar-demo' }
$runFlags = @('--check-shell')
if ($Check -or $CheckMenu) { $runFlags += '--ru' }
elseif (!$Brief) { $runFlags += '--inspect' }
Write-Output 'Одноразовый профиль. uBO может загрузить списки фильтров из сети. Стенд сам выберет каталог проверенного пакета.'
if (!$Check -and !$CheckMenu) {
    Write-Output 'После установки откроется локальная страница. Кнопка uBO находится слева от меню. Щёлкните средней кнопкой по ссылке «Второй сайт», чтобы открыть ещё одну вкладку.'
    if (!$Brief) { Write-Output 'Окно закроется через 10 минут или при закрытии вручную.' }
}
for ($attempt = 1; $attempt -le 2; $attempt++) {
    $trial = Join-Path $lab ($mode + '-' + [guid]::NewGuid().ToString('N'))
    Write-Output $trial
    node $runner (Join-Path $bin 'chrominimum.exe') $trial $pkg $mode @runFlags | Set-Content -LiteralPath ($trial+'.log') -Encoding utf8
    if ($LASTEXITCODE -eq 0) { break }
    $raw = Join-Path $trial 'results.json'
    if (Test-Path -LiteralPath $raw) {
        $outcome = Get-Content -LiteralPath $raw -Raw -Encoding utf8 | ConvertFrom-Json
        $failures = @($outcome.failedChecks | ForEach-Object { $_.phase } | Where-Object { $_ })
        if ($failures.Count) { Write-Warning ('Не пройдены проверки ' + ($failures -join ', ')) }
        $unclean = @($outcome.runs | Where-Object { -not $_.shutdown -or $_.exit -ne 0 })
        if ($attempt -eq 1 -and $outcome.runs.Count -and $outcome.runs[-1].rejectedDebugPort -and
            $outcome.error -eq 'Node rejected the assigned CDP port. Repeat in a new test directory.' -and
            -not $unclean.Count -and -not $failures.Count) {
            Write-Warning "Node отклонил локальный порт диагностики. Данные в $trial. Повторяю один раз в новом профиле."
            continue
        }
    }
    throw "Проверка не пройдена. Данные сохранены в $trial"
}
if ($Check -or $CheckMenu) { Write-Output "Проверка пройдена. Результаты и снимки сохранены в $trial" }
