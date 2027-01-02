"""Offline QEMU/WHPX test bench for the pinned D112 installation. Requires pycdlib."""
import argparse
import hashlib
import io
import json
import secrets
import subprocess
import time
from pathlib import Path

import pycdlib

WINDOWS = "e4ab2e3535be5748252a8d5d57539a6e59be8d6726345ee10e7afd2cb89fefb5"
HERE = Path(__file__).resolve().parent
ANSWER = r"""<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
 <settings pass="windowsPE">
  <component name="Microsoft-Windows-International-Core-WinPE" ATTRS>
   <SetupUILanguage><UILanguage>en-US</UILanguage></SetupUILanguage>
   <InputLocale>en-US</InputLocale><SystemLocale>en-US</SystemLocale>
   <UILanguage>en-US</UILanguage><UserLocale>en-US</UserLocale>
  </component>
  <component name="Microsoft-Windows-Setup" ATTRS>
   <DiskConfiguration>
    <Disk wcm:action="add"><DiskID>0</DiskID><WillWipeDisk>false</WillWipeDisk>
     <CreatePartitions><CreatePartition wcm:action="add"><Order>1</Order><Type>Primary</Type><Extend>true</Extend></CreatePartition></CreatePartitions>
     <ModifyPartitions><ModifyPartition wcm:action="add"><Order>1</Order><PartitionID>1</PartitionID><Active>true</Active><Format>NTFS</Format><Label>Windows</Label></ModifyPartition></ModifyPartitions>
    </Disk>
   </DiskConfiguration>
   <ImageInstall><OSImage><InstallFrom><MetaData wcm:action="add"><Key>/IMAGE/INDEX</Key><Value>1</Value></MetaData></InstallFrom>
   <InstallTo><DiskID>0</DiskID><PartitionID>1</PartitionID></InstallTo></OSImage></ImageInstall>
   <UserData><AcceptEula>true</AcceptEula><FullName>Test</FullName><Organization>Lab</Organization></UserData>
  </component>
 </settings>
 <settings pass="specialize"><component name="Microsoft-Windows-Shell-Setup" ATTRS><ComputerName>CMD112-VM</ComputerName><TimeZone>UTC</TimeZone></component></settings>
 <settings pass="oobeSystem">
  <component name="Microsoft-Windows-International-Core" ATTRS>
   <InputLocale>en-US</InputLocale><SystemLocale>en-US</SystemLocale>
   <UILanguage>en-US</UILanguage><UserLocale>en-US</UserLocale>
  </component>
  <component name="Microsoft-Windows-Shell-Setup" ATTRS>
   <OOBE><HideEULAPage>true</HideEULAPage><HideOnlineAccountScreens>true</HideOnlineAccountScreens><HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE><ProtectYourPC>3</ProtectYourPC></OOBE>
   <UserAccounts><LocalAccounts><LocalAccount wcm:action="add"><Name>Lab</Name><Group>Administrators</Group><Password><Value>SECRET</Value><PlainText>true</PlainText></Password></LocalAccount></LocalAccounts></UserAccounts>
   <AutoLogon><Enabled>true</Enabled><Username>Lab</Username><LogonCount>3</LogonCount><Password><Value>SECRET</Value><PlainText>true</PlainText></Password></AutoLogon>
   <FirstLogonCommands><SynchronousCommand wcm:action="add"><Order>1</Order><Description>Prepare offline lab</Description>
    <CommandLine>powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -WindowStyle Hidden -Command "foreach($d in 'D:','E:','F:'){if(Test-Path ($d+'\prepare.ps1')){ &amp; ($d+'\prepare.ps1'); break }}"</CommandLine>
   </SynchronousCommand></FirstLogonCommands>
  </component>
 </settings>
</unattend>"""
PREPARE = r"""
$ErrorActionPreference = 'Stop'
if ($env:COMPUTERNAME -ne 'CMD112-VM') { throw 'guest required' }
$port = New-Object System.IO.Ports.SerialPort 'COM1',115200
$port.Open()
try {
    $port.WriteLine('BASE first login')
    $startup = [Environment]::GetFolderPath('Startup')
    $line = '@if exist D:\run.ps1 powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File D:\run.ps1'
    Set-Content -LiteralPath "$startup\D112.cmd" -Value $line -Encoding ASCII
    Start-Sleep 20
    $port.WriteLine('BASE ready')
} catch { $port.WriteLine("PREPARE FAILED $_"); throw } finally { $port.Close() }
shutdown.exe /s /t 5
"""
RUN = r"""
$ErrorActionPreference = 'Stop'
if ($env:COMPUTERNAME -ne 'CMD112-VM') { throw 'guest required' }
$port = New-Object System.IO.Ports.SerialPort 'COM1',115200
$port.Open()
try {
    $port.WriteLine("TEST $([Environment]::OSVersion.Version) $env:COMPUTERNAME")
    Start-Sleep 8
    & "$PSScriptRoot\test-d112-guest.ps1" -Kit $PSScriptRoot -Output C:\D112Result -DisposableVM |
        ForEach-Object { $port.WriteLine([string]$_) }
} catch {
    $port.WriteLine("FAIL $_ $($_.ScriptStackTrace)")
    Get-ChildItem -Path 'C:\D112Result\*.log' -ErrorAction SilentlyContinue | ForEach-Object {
        $port.WriteLine($_.Name)
        Get-Content $_.FullName -Tail 6 | ForEach-Object { $port.WriteLine($_) }
    }
    $app = "$env:LOCALAPPDATA\ChroMinimumInstallerTest"
    foreach ($name in 'last-session','smoke.log') {
        if (Test-Path "$app\$name") {
            Get-Content "$app\$name" -Tail 12 | ForEach-Object { $port.WriteLine($_.Substring(0,[Math]::Min(160,$_.Length))) }
        }
    }
} finally {
    if (Test-Path C:\D112Result\result.json) {
        $json = Get-Content C:\D112Result\result.json -Raw | ConvertFrom-Json | ConvertTo-Json -Compress -Depth 6
        $port.WriteLine("RESULT $json")
    }
    $port.Close()
}
Start-Sleep 5
shutdown.exe /s /t 5
"""


def media(folder, paths):
    iso = pycdlib.PyCdlib()
    iso.new(joliet=3, vol_ident="CMD112")
    for i, (name, data) in enumerate(paths.items()):
        iso_name = f"/DATA{i}.BIN;1"
        if isinstance(data, str):
            encoded = data.replace("\n", "\r\n").encode("ascii")
            iso.add_fp(io.BytesIO(encoded), len(encoded), iso_path=iso_name, joliet_path="/" + name)
        else:
            iso.add_file(str(data), iso_path=iso_name, joliet_path="/" + name)
    iso.write(str(folder / "kit.iso"))
    iso.close()


def vm(qemu, folder, installing, resume=False, wizard=False):
    # QMP is confined to the subprocess pipes. Only the virtual screen goes out.
    cmd = [qemu / "qemu-system-x86_64.exe", "-machine", "pc", "-accel", "whpx",
           "-smp", "4", "-m", "6144", "-nic", "none", "-display", "none",
           "-serial", "file:guest.txt", "-qmp", "stdio", "-rtc", "base=utc",
           "-drive", "file=disk.qcow2,index=0,format=qcow2,if=ide",
           "-drive", f"file=kit.iso,media=cdrom,index={3 if installing and not resume else 2},readonly=on"]
    if installing and not resume:
        cmd.extend(["-drive", "file=../lt10.iso,media=cdrom,index=2,readonly=on", "-boot", "once=d"])
    with (folder / "qemu.log").open("wb") as log, subprocess.Popen(
            cmd, cwd=folder, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, bufsize=0) as proc:
        def qmp(action, **args):
            body = {"execute": action, "arguments": args}
            proc.stdin.write((json.dumps(body) + "\n").encode())
            while line := proc.stdout.readline():
                if not line.startswith(b"{"):
                    continue
                resp = json.loads(line)
                if "error" in resp:
                    raise RuntimeError(resp)
                if "return" in resp:
                    return resp["return"]

        try:
            qmp("qmp_capabilities")
            started = time.monotonic()
            while proc.poll() is None:
                if time.monotonic() - started > (2100 if installing else 900):
                    raise TimeoutError("guest did not shut down")
                progress = (folder / "guest.txt").read_bytes()
                done = b"BASE ready" if installing else b"RESULT "
                if any(line.startswith((done, b"FAIL ")) for line in progress.splitlines()):
                    # No more QMP writes once the guest is shutting down.
                    proc.wait(timeout=120)
                    break
                qmp("screendump", filename="screen.ppm")
                if resume and (folder / "prepare").exists():
                    # Recovery from an interrupted first user login. Input goes
                    # through the virtual keyboard, never through the host UI.
                    (folder / "prepare").unlink()
                    qmp("human-monitor-command", **{"command-line": "sendkey meta_l-r 90"})
                    time.sleep(2)
                    codes = {" ": "spc", "-": "minus", ":": "shift-semicolon",
                             "\\": "backslash", ".": "dot", "\n": "ret"}
                    for char in "powershell -nop -ep remotesigned -file d:\\prepare.ps1\n":
                        key = codes.get(char, char)
                        qmp("human-monitor-command", **{"command-line": f"sendkey {key} 40"})
                        time.sleep(0.1)
                if (folder / "powerdown").exists():
                    qmp("system_powerdown")
                    (folder / "powerdown").unlink()
                if (folder / "discard").exists():
                    qmp("quit")
                    raise RuntimeError("discarded incomplete run")
                if not installing:
                    keys = folder / "keys"
                    if wizard and keys.is_file() and b"RUN clean" in progress.splitlines() and b"PASS D112" not in progress:
                        sequence = keys.read_text(encoding="ascii").split()
                        keys.unlink()
                        for key in sequence:
                            if key not in {"ret", "up", "down", "tab", "spc", "shift-tab"}:
                                raise ValueError("unsupported wizard key")
                            qmp("human-monitor-command", **{"command-line": f"sendkey {key} 80"})
                            time.sleep(0.6)
                    for step in ("clean", "upgrade"):
                        if f"VISIBLE {step}".encode() in progress and not (folder / f"{step}.ppm").exists():
                            qmp("screendump", filename=f"{step}.ppm")
                time.sleep(4 if installing else 1)
        finally:
            if proc.poll() is None:
                proc.terminate()
        if proc.wait():
            raise RuntimeError("QEMU stopped with an error, see qemu.log")
    lines = (folder / "guest.txt").read_text(encoding="ascii", errors="replace").splitlines()
    if installing:
        if "BASE ready" not in lines:
            raise RuntimeError("base guest not ready")
        (folder / "ready").touch()
    else:
        result = next((json.loads(x[7:]) for x in lines if x.startswith("RESULT ")), None)
        if result:
            (folder / "result.json").write_text(json.dumps(result, indent=2) + "\n", encoding="ascii")
        if not result or result["passed"] is not True or any(x.startswith("FAIL") for x in lines):
            raise RuntimeError("check failed, see guest.txt")


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("lab", type=Path)
    cli.add_argument("--accept-evaluation-license", action="store_true")
    cli.add_argument("--resume-base", action="store_true", help="resume after Windows has applied the image")
    cli.add_argument("--run", help="new directory name for a test run")
    cli.add_argument("--wizard", action="store_true", help="interactively test clean setup via the guest keyboard")
    cli.add_argument("--kit", type=Path, help="directory with the three installers")
    args = cli.parse_args()
    lab = args.lab.resolve(strict=True)
    qemu = lab / "Qemu"
    img = qemu / "qemu-img.exe"
    base = lab / "base"
    if args.wizard and not args.run:
        cli.error("--wizard requires --run")
    if args.resume_base:
        if (base / "ready").exists() or not (base / "disk.qcow2").is_file() or args.run:
            cli.error("can only resume an unfinished base")
        for name in ("kit.iso", "qemu.log", "guest.txt", "screen.ppm"):
            path = base / name
            if path.exists():
                path.rename(base / f"{time.time_ns()}-{name}")
        media(base, {"prepare.ps1": PREPARE})
        vm(qemu, base, True, resume=True)
    elif args.run:
        if not args.run.isalnum() or not args.kit or not (base / "ready").is_file():
            cli.error("need a ready base, an alphanumeric run name and --kit")
        run = lab / args.run
        run.mkdir()
        names = ["ChroMinimum-0.0.1-alpha.19-setup-x64.exe",
                 "ChroMinimum-0.0.1-alpha.18-test-setup-x64.exe",
                 "ChroMinimum-alpha19-D112-test-setup-x64.exe"]
        receipt = HERE.parent / "docs/research/d112-files.json"
        script = RUN.replace("-DisposableVM", "-DisposableVM -Wizard") if args.wizard else RUN
        media(run, {"run.ps1": script, "test-d112-guest.ps1": HERE / "test-d112-guest.ps1",
                    "smoke.pdf": HERE.parent / "tests/fixtures/smoke.pdf",
                    "limits-files.json": json.dumps(json.loads(receipt.read_bytes()), indent=2),
                    **{name: args.kit / name for name in names}})
        subprocess.run([img, "create", "-f", "qcow2", "-F", "qcow2", "-b", "../base/disk.qcow2",
                        "disk.qcow2"], cwd=run, check=True)
        vm(qemu, run, False, wizard=args.wizard)
    else:
        if not args.accept_evaluation_license:
            cli.error("building the base requires permission for the Windows evaluation license")
        with (lab / "lt10.iso").open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != WINDOWS:
                raise ValueError("unexpected Windows ISO")
        base.mkdir()
        attrs = ('processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" '
                 'language="neutral" versionScope="nonSxS"')
        xml = ANSWER.replace("ATTRS", attrs).replace("SECRET", "A7z!" + secrets.token_hex(18))
        media(base, {"Autounattend.xml": xml, "prepare.ps1": PREPARE})
        subprocess.run([img, "create", "-f", "qcow2", "disk.qcow2", "64G"], cwd=base, check=True)
        vm(qemu, base, True)


if __name__ == "__main__":
    main()
