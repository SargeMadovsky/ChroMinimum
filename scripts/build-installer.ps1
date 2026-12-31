param(
    [Parameter(Mandatory=$true)][string]$Iscc,
    [string]$Runtime,
    [string]$Baseline,
    [string]$Launcher,
    [string]$OutputDirectory,
    [switch]$TestInstall,
    [switch]$ExtensionsLab,
    [string]$IconTool
)
$ErrorActionPreference = 'Stop'
if ($ExtensionsLab -and (!$TestInstall -or $Baseline)) {
    throw 'The extensions lab requires -TestInstall and its fixed pair of DLLs.'
}
$taskRoot = Split-Path $PSScriptRoot -Parent
if (-not $Runtime) {
    throw 'Pass -Runtime with the validated, patched media CEF runtime matching the installer baseline.'
}
$taskWork = Join-Path $taskRoot ('.local/installer-build-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $taskWork | Out-Null
Push-Location $taskRoot
try {
    # The CI prototype does not contain the patched Windows runtime. Verify
    # the complete release input locally before staging its smaller subset.
    if (-not ($TestInstall -and ($Baseline -or $ExtensionsLab))) {
        python -B "$PSScriptRoot/verify-integrated160.py" --runtime $Runtime
        if ($LASTEXITCODE -ne 0) { throw 'Integrated Windows runtime verification failed' }
    }
    $taskPayload = "$taskWork/payload"
    if (-not $Launcher) { $Launcher = "$taskRoot/updater/target/release/cm-update.exe" }
    if (-not $OutputDirectory) { $OutputDirectory = "$taskRoot/dist" }
    $taskStageArgs = @("$PSScriptRoot/stage-installer.py", '--runtime', $Runtime, '--launcher', $Launcher, '--output', $taskPayload)
    if ($Baseline) { $taskStageArgs += @('--baseline', $Baseline) }
    if ($IconTool) { $taskStageArgs += @('--icon-tool', $IconTool) }
    if ($ExtensionsLab) { $taskStageArgs += '--extensions-lab' }
    python @taskStageArgs
    if ($LASTEXITCODE -ne 0) { throw 'Installer staging failed' }
    $taskCompilerArgs = @("/DPayloadDir=$taskPayload", "/DOutputDir=$OutputDirectory")
    if ($TestInstall) { $taskCompilerArgs += '/DTestInstall=1' }
    if ($ExtensionsLab) { $taskCompilerArgs += '/DExtensionsLab=1' }
    & $Iscc @taskCompilerArgs "$taskRoot/installer/windows.iss"
    if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed' }
    Write-Output "Payload audit: $taskPayload/payload-inspection.json"
} finally { Pop-Location }
