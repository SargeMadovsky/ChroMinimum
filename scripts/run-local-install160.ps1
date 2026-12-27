#Requires -Version 7
# Isolated CEF 160 lab. The verified runtime is separate from TestInstall.
[CmdletBinding(DefaultParameterSetName='Inspect')]
param(
    [Parameter(Mandatory)][string]$Runtime,
    [Parameter(Mandatory)][string]$Packages,
    [Parameter(Mandatory)][string]$Trials,
    [switch]$Signed,
    [switch]$Positioned,
    [switch]$Fractional,
    [switch]$Manage,
    [switch]$Redesign,
    [Parameter(ParameterSetName='Check')][ValidateSet(100,125,150,200)][int]$UiScale=100,
    [Parameter(ParameterSetName='Inspect')][switch]$Inspect,
    [Parameter(ParameterSetName='Check',Mandatory)][switch]$Check,
    [Parameter(ParameterSetName='VerifyOnly',Mandatory)][switch]$VerifyOnly
)
$ErrorActionPreference='Stop'
$bin=(Get-Item -LiteralPath $Runtime).FullName
$pkg=(Get-Item -LiteralPath $Packages).FullName
$lab=(New-Item -ItemType Directory -Path $Trials -Force).FullName
if($Redesign){$Manage=$true}
if($Manage){$Fractional=$true}
if($UiScale -ne 100 -and !$Fractional){throw 'A UI scale override requires the fractional DPI test build'}
if($Fractional){$Positioned=$true}
if($Positioned){$Signed=$true}
$pins=if($Redesign){'redesign-install160.json'}
    elseif($Manage){'manage-install160.json'}
    elseif($Fractional){'fractional-install160.json'}
    elseif($Positioned){'positioned-install160.json'}
    elseif($Signed){'signed-install160.json'}
    else{'local-install160.json'}
$pair=Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot $pins) | ConvertFrom-Json -AsHashtable
$extraPins=@{}
if($Redesign){$extraPins['ResourcesSha256']=$pair.resources}
& (Join-Path $PSScriptRoot 'run-ubo-toolbar160.ps1') @extraPins -Runtime $bin -Packages $pkg -Trials $lab -VerifyOnly -EngineSha256 $pair.engine -ShellSha256 $pair.shell
if ($VerifyOnly) {return}
$exe=Join-Path $bin 'chrominimum.exe'
if ($Check) {
    $runner=Join-Path $PSScriptRoot 'test-extensions160.cjs'
    $imports=@('ubo-toolbar-install-crx','ubo-toolbar-install-folder','tm-install-crx','tm-install-folder')
    if($Signed){$imports+='tm-install-update'}
    $cases=if($Signed){@('signed-reject','signed-mv3')+$imports+'signed-pair'}else{@('install-reject')+$imports+'install-both'}
    if($Manage){$cases+='signed-manage'}
    foreach($case in $cases) {
        $dest=Join-Path $lab ($case+'-'+[guid]::NewGuid().ToString('N'))
        $extra=@()
        if($Positioned){$extra+='--check-position'}
        if($UiScale -ne 100){$extra+="--test-ui-scale=$UiScale"}
        if($case.StartsWith('ubo-')){$extra+=@('--ru','--check-shell')}
        if($Signed -and $case -in $imports){$extra+='--signed'}
        if($Manage -and $case -in 'tm-install-crx','ubo-toolbar-install-crx'){$extra+='--manage'}
        if($Redesign -and $case -eq 'tm-install-crx'){$extra+='--check-tm-popup'}
        if($case.StartsWith('signed-')){$extra+='--ru'}
        Write-Output $dest
        node $runner $exe $dest $pkg $case @extra | Set-Content -LiteralPath ($dest+'.log') -Encoding utf8
        if($LASTEXITCODE){throw "Test failed: $dest"}
    }
    return
}
# Never inherit a real profile. Only the child receives these environment variables.
$profile=Join-Path ([IO.Path]::GetTempPath()) ('cm-local-import-'+[guid]::NewGuid().ToString('N'))
$dir=(New-Item -ItemType Directory -Path $profile).FullName
$start=[Diagnostics.ProcessStartInfo]::new($exe)
$start.UseShellExecute=$false
$start.WorkingDirectory=$dir
foreach($key in @($start.Environment.Keys)) {
    if ($key -match '^(CHROMINIMUM_|GOOGLE_API_KEY|GOOGLE_DEFAULT_CLIENT_)') { [void]$start.Environment.Remove($key) }
}
$start.Environment['CHROMINIMUM_DATA_DIR']=$dir
$start.Environment['CHROMINIMUM_MV2_LAB_ROOT']=$dir
foreach($arg in '--smoke-test','--test-extensions-inspect','--test-cef-locale=ru','--url=chrome://extensions/') {
    $start.ArgumentList.Add($arg)
}
Write-Output "Тестовый профиль в $dir"
Write-Output "Проверочные пакеты в $pkg"
if($Signed){
    Write-Output 'Для обновления откройте подменю установленного расширения. Для сверки папки нужен подписанный CRX.'
}
Write-Output 'Откройте меню с пазлом. После подтверждения расширения могут обращаться к сети. Окно работает до десяти минут.'
$process=[Diagnostics.Process]::Start($start)
$process.WaitForExit()
if ($process.ExitCode -ne 0) {throw "Exit code $($process.ExitCode)"}
