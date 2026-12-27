param(
    [string]$Name = 'ChroMinimum-Functional',
    [string]$BaseDirectory = (Join-Path $env:USERPROFILE 'VirtualBox VMs\ChroMinimum-Test'),
    [string]$Iso,
    [int]$MemoryMiB = 6144,
    [int]$Cpus = 4
)
$ErrorActionPreference = 'Stop'
$vbox = 'C:\Program Files\Oracle\VirtualBox\VBoxManage.exe'
if (!(Test-Path -LiteralPath $vbox)) { throw 'Install Oracle VirtualBox first' }
if (!$Iso -or !(Test-Path -LiteralPath $Iso)) { throw 'Specify the completed official Windows ISO using -Iso' }
if ($Name -notmatch '^[a-zA-Z0-9-]+$') { throw 'Use a simple VM name' }
if ($MemoryMiB -lt 4096 -or $MemoryMiB -gt 8192 -or $Cpus -lt 2 -or $Cpus -gt 4) { throw 'Review VM resource budget before increasing it' }
function Invoke-VBox([string[]]$Arguments) {
    & $vbox @Arguments
    if ($LASTEXITCODE -ne 0) { throw "VBoxManage failed: $($Arguments[0])" }
}
$existing = & $vbox list vms
if ($LASTEXITCODE -ne 0) { throw 'Cannot enumerate VMs' }
if ($existing -match ('^"' + [regex]::Escape($Name) + '"')) { throw 'VM already exists; refusing to modify it' }
$base = [IO.Path]::GetFullPath($BaseDirectory)
$vmDirectory = Join-Path $base $Name
if (Test-Path -LiteralPath $vmDirectory) { throw 'VM directory already exists; inspect it before continuing' }
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($base))
if ($drive.AvailableFreeSpace -lt 60GB) { throw 'Keep at least 60 GiB free before creating the VM' }
New-Item -ItemType Directory -Path $base -Force | Out-Null
Invoke-VBox -Arguments @('createvm', '--name', $Name, '--ostype', 'Windows11_64', '--basefolder', $base, '--register')
Invoke-VBox -Arguments @('modifyvm', $Name, '--memory', "$MemoryMiB", '--cpus', "$Cpus", '--cpu-execution-cap', '80', '--firmware', 'efi', '--tpm-type', '2.0', '--ioapic', 'on', '--graphicscontroller', 'vboxsvga', '--vram', '128', '--accelerate-3d', 'off', '--nic1', 'nat', '--nat-localhostreachable1', 'off', '--clipboard-mode', 'disabled', '--drag-and-drop', 'disabled', '--audio-enabled', 'on', '--audio-controller', 'hda', '--audio-driver', 'null', '--audio-in', 'off', '--audio-out', 'on', '--boot1', 'dvd', '--boot2', 'disk', '--boot3', 'none', '--boot4', 'none', '--vm-process-priority', 'low')
$disk = Join-Path $vmDirectory 'Windows-Test.vdi'
Invoke-VBox -Arguments @('createmedium', 'disk', '--filename', $disk, '--size', '65536', '--format', 'VDI', '--variant', 'Standard')
Invoke-VBox -Arguments @('storagectl', $Name, '--name', 'SATA', '--add', 'sata', '--controller', 'IntelAhci', '--portcount', '4')
Invoke-VBox -Arguments @('storageattach', $Name, '--storagectl', 'SATA', '--port', '0', '--device', '0', '--type', 'hdd', '--medium', $disk)
Invoke-VBox -Arguments @('storageattach', $Name, '--storagectl', 'SATA', '--port', '1', '--device', '0', '--type', 'dvddrive', '--medium', ([IO.Path]::GetFullPath($Iso)))
Invoke-VBox -Arguments @('modifynvram', $Name, 'inituefivarstore')
Invoke-VBox -Arguments @('modifynvram', $Name, 'enrollmssignatures')
Invoke-VBox -Arguments @('modifynvram', $Name, 'enrollorclpk')
Invoke-VBox -Arguments @('modifynvram', $Name, 'secureboot', '--enable')
# These are guest firmware settings. Never alter the host's TPM/BIOS/UEFI.
$template = Get-Content 'C:\Program Files\Oracle\VirtualBox\UnattendedTemplates\win_nt6_unattended.xml' -Raw
$strictTemplate = [regex]::Replace($template, '(?s)\s*<!-- Apply registry tweaks.*?</RunAsynchronous>', '')
if ($strictTemplate -match 'LabConfig|Bypass(CPU|RAM|TPM|SecureBoot|Storage)Check') { throw 'Hardware-check bypass found in Windows template' }
[IO.File]::WriteAllText((Join-Path $vmDirectory 'windows-strict-template.xml'), $strictTemplate, [Text.UTF8Encoding]::new($false))
# Creation only. Windows license acceptance and installation are separate actions.
Invoke-VBox -Arguments @('showvminfo', $Name, '--machinereadable')
