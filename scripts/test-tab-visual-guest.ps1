# Called only by the guarded, offline test-d112-dpi-guest.ps1 controller.
if (!$DisposableVM -or !$Visual -or [Environment]::MachineName -ne 'CMD112-VM' -or
    $result.systemDpi -ne 144 -or ($result.display -join 'x') -ne '1920x1200') {
    throw 'Expected the prepared 150% QEMU desktop'
}
$result.windows = @()
$result.themes = @()
$personalize = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
if (!(Test-Path -LiteralPath $personalize)) { New-Item -Path $personalize | Out-Null }
foreach ($theme in 'Light', 'Dark') {
    New-ItemProperty -LiteralPath $personalize -Name AppsUseLightTheme -Value ([int]($theme -eq 'Light')) -PropertyType DWord -Force | Out-Null
    $data = (New-Item -ItemType Directory -Path "$env:LOCALAPPDATA\Visual$theme").FullName
    $env:CHROMINIMUM_DATA_DIR = $data
    $records = foreach ($name in 'Maps', 'Inbox', 'Calendar') {
        "tab=file:///D:/$name.html`t$name"
    }
    [IO.File]::WriteAllLines("$data\last-session", (@('version=1','active=0') + $records))
    [IO.File]::WriteAllText("$data\shell-settings", "version=1`nstartup_mode=last`n")
    [IO.File]::WriteAllText("$data\window-size", "1100 740 normal`n")
    Copy-Item -LiteralPath "$PSScriptRoot\icons.bin" -Destination "$data\last-session-icons"
    $browser = Start-Process -FilePath "$appDir\core\seed\chrominimum.exe" -PassThru -ArgumentList '--smoke-test','--test-tabs','--test-menu'
    # Windows may leave the second instance visible behind the desktop focus.
    # Click inside the empty test document before requiring foreground ownership.
    Start-Sleep 4
    if ($browser.HasExited) { throw "early exit $($browser.ExitCode)" }
    $port.WriteLine("CLICK 550 400 $($result.display -join ' ')")
    $main = Wait-Front $theme 'Maps *'
    Save-Window "before$theme" $main
    $frame = [DisplayD112]::Bounds($main)
    if ($frame[0] -ne 0 -or $frame[1] -ne 0 -or $frame[2] -ne 1650 -or $frame[3] -lt 500) {
        throw 'unexpected test window dimensions'
    }
    $port.WriteLine("VISUAL $theme")
    $point = [DisplayD112]::WaitForPress()
    Start-Sleep 16
    Save-Window "after$theme" $main
    $port.WriteLine('KEY alt-f4')
    if (!$browser.WaitForExit(30000) -or $browser.ExitCode -ne 0) { throw 'browser shutdown' }
    $moves = @(foreach ($line in [IO.File]::ReadAllLines("$data\smoke.log")) {
        if ($line -match 'tab_moved; id=(-?\d+); from=(\d+); to=(\d+)') { "$($Matches[1])/$($Matches[2])/$($Matches[3])" }
    })
    $order = @([IO.File]::ReadAllLines("$data\last-session") | Where-Object { $_ -like 'tab=*' } |
        ForEach-Object { (($_ -split "`t")[0] -split '/')[-1] })
    $result.themes += [ordered]@{ theme=$theme; firstPress=$point; moves=$moves; order=$order; exitCode=$browser.ExitCode }
}
foreach ($item in $result.themes) {
    if ($item.moves.Count -lt 2 -or ($item.order -join ',') -ne 'Maps.html,Calendar.html,Inbox.html') {
        throw "Unexpected drag or Escape order for $($item.theme)"
    }
}
