"""Exercise Inno's real upgrade log with files only. Never run a browser installer."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import uuid

ROOT = Path(__file__).resolve().parents[1]


def probe(directory, iscc, mode):
    # The legacy and current deletion commands target different markers.
    # Use a private AppId, no registry entries, shortcuts or file associations.
    directory.mkdir()
    app = directory / 'app'
    app.mkdir()
    env = os.environ.copy()
    for name in ('TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE'):
        env[name] = str(directory)
    app_id = 'CM-Log-Probe-' + uuid.uuid4().hex
    quiet = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-']
    for phase, policy in [('regular', 'append'), ('test', mode)]:
        script = directory / f'{phase}.iss'
        script.write_text(f"""[Setup]
AppId={app_id}
AppName=CM uninstall log probe
AppVersion=1
DefaultDirName={{src}}\\app
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64compatible
CreateUninstallRegKey=no
UsePreviousAppDir=no
CloseApplications=no
RestartApplications=no
UninstallLogMode={policy}
OutputDir=.
OutputBaseFilename={phase}
[UninstallDelete]
Type: files; Name: "{{app}}\\{phase}.marker"
""", encoding='ascii')
        subprocess.run([iscc, '/Q', script], cwd=directory, env=env, check=True, timeout=60)
        subprocess.run([directory / f'{phase}.exe', *quiet, f'/DIR={app}',
                        f'/LOG={directory / (phase + ".log")}'],
                       cwd=directory, env=env, check=True, timeout=60)
        (app / f'{phase}.marker').write_bytes(b'present')
    if sorted(p.name for p in app.glob('unins*.dat')) != ['unins000.dat']:
        raise RuntimeError('Upgrade did not reuse the log')
    (app / 'data.marker').write_bytes(b'keep')
    subprocess.run([app / 'unins000.exe', *quiet, f'/LOG={directory / "uninstall.log"}'],
                   cwd=directory, env=env, check=True, timeout=60)
    return sorted(p.name for p in app.glob('*.marker'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--iscc', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    iscc = args.iscc.resolve(strict=True)
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    setup = (ROOT / 'installer/windows.iss').read_text(encoding='utf-8')
    block = setup.split('[Setup]')[1].split('[Languages]')[0]
    mode = 'overwrite' if re.search(
        r'(?m)^#ifdef TestInstall\n(?:;[^\n]*\n)*UninstallLogMode=overwrite\n#endif$', block
    ) else 'append'
    result = {'mode': mode, 'control': probe(output / 'control', iscc, 'append'),
              'candidate': probe(output / 'candidate', iscc, mode)}
    (output / 'markers.json').write_text(json.dumps(result, indent=2), encoding='utf-8')
    print(result)
    if result['control'] != ['data.marker'] or result['candidate'] != ['data.marker', 'regular.marker']:
        raise SystemExit('Expected only the old log to delete the regular marker')
    if block.count('UninstallLogMode=') != 1 or setup.count(
            'ValueName: "{#ProductKey} Prewarm"; Flags: uninsdeletevalue dontcreatekey') != 2:
        raise SystemExit('Check prewarm cleanup and the scope of the log policy')


if __name__ == '__main__':
    main()
