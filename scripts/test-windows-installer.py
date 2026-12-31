"""Real install/uninstall test for the separate TestInstall identity only."""
if not __debug__:
    raise SystemExit('TestInstall requires assertions. Disable Python optimization (-O or PYTHONOPTIMIZE).')

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import winreg

ROOT = Path(__file__).resolve().parents[1]
KEY = 'ChroMinimumInstallerTest'
LAUNCHER = 'chrominimum-installer-test.exe'
DLLS = ('libcef.dll', 'chrominimum.dll')


def sha256(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def verify_runtime(seed_dir, expected, previous=None):
    """Check the actual files, including an unchanged CEF during a shell update."""
    seed = json.loads((seed_dir / 'installer-seed.json').read_bytes())
    assert seed['media_codecs'] is True
    assert seed['files'] == expected
    assert all(name in expected for name in DLLS)
    installed = {name: sha256(seed_dir / name) for name in expected}
    for name, digest in expected.items():
        assert installed[name] == digest, name
    if previous is None:
        return []
    changed = [name for name in DLLS if previous[name] != installed[name]]
    assert changed, 'Upgrade left both DLLs unchanged'
    return changed


def prewarm_registration(product):
    # Compare only the two named values, without enumerating autostart data.
    result = []
    for subkey in ('Run', r'Explorer\StartupApproved\Run'):
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                                fr'Software\Microsoft\Windows\CurrentVersion\{subkey}') as key:
                result.append(winreg.QueryValueEx(key, f'{product} Prewarm'))
        except FileNotFoundError:
            result.append(None)
    return result


def read_values(path):
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, path) as key:
            values = []
            index = 0
            while True:
                try:
                    values.append(winreg.EnumValue(key, index))
                    index += 1
                except OSError:
                    return sorted(values)
    except FileNotFoundError:
        return None


def defaults():
    snapshot = {ext: read_values(fr'Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\{ext}\UserChoice')
                for ext in ('.html', '.htm', '.pdf')}
    for scheme in ('http', 'https'):
        snapshot[scheme] = read_values(fr'Software\Microsoft\Windows\Shell\Associations\UrlAssociations\{scheme}\UserChoice')
    return snapshot


def application_registration():
    """Snapshot only the owner's public file-handler registration, never a profile."""
    base = r'Software\Classes\Applications\chrominimum.exe'
    result = {}
    def visit(path):
        values = read_values(path)
        result[path] = values
        if values is None:
            return
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, path) as key:
            children = [winreg.EnumKey(key, i) for i in range(winreg.QueryInfoKey(key)[0])]
        for child in children:
            visit(path + '\\' + child)
    visit(base)
    return result


def run_browser(command, target, work, local_appdata, locale, relaunch=None, require_network=False):
    env = os.environ.copy()
    env.pop('CHROMINIMUM_DATA_DIR', None)
    env['LOCALAPPDATA'] = str(local_appdata)
    data = local_appdata / KEY
    log = data / 'smoke.log'
    start = time.monotonic()
    process = subprocess.Popen(command.replace('%1', str(target)) + ' --smoke-test', env=env)
    if relaunch:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if log.exists() and 'fixture_javascript_ok' in log.read_text(encoding='utf-8'):
                break
            time.sleep(0.05)
        else:
            raise AssertionError('Initial file did not load before relaunch')
        second = subprocess.run(command.replace('%1', str(relaunch)) + ' --smoke-test', env=env, timeout=15)
        assert second.returncode == 0
    if require_network:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if log.exists() and 'main_frame_loaded;' in log.read_text(encoding='utf-8'):
                break
            time.sleep(0.05)
        else:
            raise AssertionError('Initial file did not load before token probe')
        tokens = subprocess.run([shutil.which('pwsh'), '-NoProfile', '-File',
            str(ROOT / 'scripts/inspect-test-process-tokens.ps1'), '-RootProcessId', str(process.pid)],
            capture_output=True, text=True, check=True, timeout=15)
        observed = json.loads(tokens.stdout)
        (work / 'network-tokens.json').write_text(json.dumps(observed, indent=2), encoding='utf-8')
        network = [t for t in observed if t.get('Subtype') == 'network.mojom.NetworkService']
        assert network and all(t['Error'] == 0 and t['SandboxType'] == 'network'
                              and t['AppContainer'] == 1 and t['IntegrityRid'] <= 4096 for t in network)
    process.wait(timeout=75)
    assert not (local_appdata / 'ChroMinimum').exists(), 'TestInstall used the regular data directory'
    evidence = log.read_text(encoding='utf-8')
    (work / f'{target.suffix[1:]}-smoke.log').write_text(evidence, encoding='utf-8')
    assert process.returncode == 0
    assert not (data / 'profile-smoke/DevToolsActivePort').exists(), 'Unexpected debugging listener'
    assert all(marker in evidence for marker in ('sandbox_requested=true', 'main_frame_loaded;',
               'browser_closed', 'shutdown_complete', f'installed_locale={locale}'))
    if target.suffix == '.html':
        assert 'fixture_javascript_ok' in evidence
    assert 'main_frame_error;' not in evidence
    if relaunch:
        lines = evidence.splitlines()
        assert 'app_relaunch_received' in lines
        if 'app_relaunch_tab' in lines:
            assert lines.count('browser_created') == 1
            assert lines.count('toolbar_created') == 1
            assert any(line.startswith('tab_created; background=false;') for line in lines)
        else:
            assert lines.count('browser_created') == 2
            assert lines.count('toolbar_created') == 2
        assert sum(line.startswith('main_frame_loaded;') for line in lines) >= 2
        assert f'main_frame_url={relaunch.resolve().as_uri()}' in lines, 'Second window did not load the requested document'
    assert 'FATAL:' not in (data / 'cef.log').read_text(encoding='utf-8', errors='replace')
    return dict(exit_code=process.returncode, seconds=round(time.monotonic() - start, 3),
                profile_in_localappdata=(data / 'profile-smoke').is_dir(), relaunch_checked=bool(relaunch),
                network_sandbox_checked=require_network)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--installer', type=Path, required=True)
    p.add_argument('--output', type=Path, required=True)
    p.add_argument('--previous-installer', type=Path)
    p.add_argument('--media-fixtures', type=Path)
    p.add_argument('--payload-inspection', type=Path)
    p.add_argument('--require-platform-aac', action='store_true')
    a = p.parse_args()
    if a.previous_installer:
        assert a.previous_installer.name in {
            'ChroMinimum-0.0.1-alpha.8-test-setup-x64.exe',
            'ChroMinimum-0.0.1-alpha.9-test-setup-x64.exe',
            'ChroMinimum-0.0.1-alpha.10-test-setup-x64.exe',
            'ChroMinimum-0.0.1-alpha.11-test-setup-x64.exe',
            'ChroMinimum-0.0.1-alpha.12-test-setup-x64.exe',
            'ChroMinimum-0.0.1-alpha.13-test-setup-x64.exe',
            'ChroMinimum-0.0.1-alpha.14-test-setup-x64.exe',
            'ChroMinimum-0.0.1-alpha.15-test-setup-x64.exe',
            'ChroMinimum-0.0.1-alpha.16-test-setup-x64.exe',
            'ChroMinimum-0.0.1-alpha.17-test-setup-x64.exe',
            'ChroMinimum-0.0.1-alpha.18-test-setup-x64.exe',
        }
    assert a.installer.name in (
        'ChroMinimum-0.0.1-alpha.19-test-setup-x64.exe',
        'ChroMinimum-0.0.1-alpha.19-extensions-test-setup-x64.exe',
    ), 'Only the current TestInstall builds are accepted'
    lab = '-extensions-test-' in a.installer.name
    baseline = 'seed-baseline-alpha15.json' if lab else 'seed-baseline.json'
    expected_seed = json.loads((ROOT / 'installer' / baseline).read_text())['files']
    if lab:
        assert a.payload_inspection and not a.previous_installer
        expected_seed.update(json.loads((ROOT / 'installer/extensions-lab.json').read_text())['replace'])
    assert read_values(fr'Software\{KEY}\Capabilities') is None, 'Existing test registration must not be overwritten'
    assert read_values(fr'Software\Classes\{KEY}.HTML') is None
    assert read_values(r'Software\Classes\Applications\chrominimum-installer-test.exe') is None
    assert prewarm_registration(KEY) == [None, None], 'Existing test prewarm must not be overwritten'
    previous_prewarm = prewarm_registration('ChroMinimum')
    output = a.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    previous_defaults = defaults()
    previous_application = application_registration()
    results = {}
    # Refuse a lower security baseline before any installed files/registry writes.
    refused = output / 'higher-floor'
    refused.mkdir()
    (refused / LAUNCHER).write_bytes(b'keep existing launcher')
    old_state = dict(active=2, pending=None, attempted=True, highest=2, min_safe=2)
    (refused / 'core-state.json').write_text(json.dumps(old_state), encoding='utf-8')
    rejected = subprocess.run([str(a.installer.resolve()), '/VERYSILENT', '/SUPPRESSMSGBOXES',
        '/NORESTART', '/SP-', f'/DIR={refused}', f'/LOG={output / "higher-floor.log"}'], timeout=180)
    assert rejected.returncode != 0
    assert (refused / LAUNCHER).read_bytes() == b'keep existing launcher'
    assert json.loads((refused / 'core-state.json').read_text()) == old_state
    assert not (refused / 'core/seed').exists()
    assert application_registration() == previous_application and defaults() == previous_defaults
    assert prewarm_registration('ChroMinimum') == previous_prewarm
    assert read_values(fr'Software\{KEY}\Capabilities') is None
    results['higher_floor_refused_before_copy'] = True
    for locale in ('en-US', 'ru'):
        work = output / locale
        work.mkdir()
        app = work / 'Installed Browser'
        previous_runtime = None
        if locale == 'en-US' and a.previous_installer:
            previous_digest = sha256(a.previous_installer)
            subprocess.run([str(a.previous_installer.resolve()), '/VERYSILENT', '/SUPPRESSMSGBOXES',
                '/NORESTART', '/SP-', f'/DIR={app}', '/TYPE=custom', '/COMPONENTS=core,english',
                f'/LOG={work / "previous-install.log"}'], check=True, timeout=180)
            previous_runtime = {name: sha256(app / 'core/seed' / name) for name in DLLS}
            (app / 'upgrade-sentinel.txt').write_text('preserve previous test data')
        elif locale == 'en-US':
            legacy = app / 'core/v1'
            legacy.mkdir(parents=True)
            (legacy / 'chrominimum.dll').write_bytes(b'legacy adapter sentinel')
            (app / 'core-state.json').write_text(json.dumps(dict(active=1, pending=None,
                attempted=True, highest=1, min_safe=1)), encoding='utf-8')
        components = 'core,english' + (',russian' if locale == 'ru' else '')
        install = subprocess.run([str(a.installer.resolve()), '/VERYSILENT', '/SUPPRESSMSGBOXES',
            '/NORESTART', '/SP-', f'/DIR={app}', '/TYPE=custom', f'/COMPONENTS={components}',
            f'/LOG={work / "install.log"}'], timeout=180)
        assert install.returncode == 0
        try:
            assert prewarm_registration('ChroMinimum') == previous_prewarm
            if a.payload_inspection:
                inspected = json.loads(a.payload_inspection.read_text())
                for relative, expected in inspected.items():
                    if locale == 'en-US' and relative.startswith('core/seed/locales/ru'):
                        continue
                    installed = app / (LAUNCHER if relative == 'chrominimum.exe' else relative)
                    assert sha256(installed) == expected['sha256'], relative
                assert (app / 'core/seed/CREDITS.html').stat().st_size > 100_000
            migrated = json.loads((app / 'core-state.json').read_text(encoding='utf-8'))
            assert migrated['active'] == 0 and migrated['pending'] is None
            assert migrated['highest'] == migrated['min_safe'] == 1
            assert len(migrated['seed_policy_sha256']) == 64
            changed = verify_runtime(app / 'core/seed', expected_seed, previous_runtime)
            assert migrated['media_codecs_required'] is True
            if previous_runtime:
                assert (app / 'upgrade-sentinel.txt').read_text() == 'preserve previous test data'
            elif locale == 'en-US':
                assert (legacy / 'chrominimum.dll').read_bytes() == b'legacy adapter sentinel'
            config = json.loads((app / 'installation.json').read_text(encoding='utf-8'))
            assert config['ui_locale'] == locale
            packs = sorted(f.name for f in (app / 'core/seed/locales').iterdir())
            assert len(packs) == (8 if locale == 'ru' else 4), packs
            if locale == 'en-US':
                assert not any(p.startswith('ru') for p in packs)
            assert defaults() == previous_defaults
            assert application_registration() == previous_application
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Classes\Applications\chrominimum-installer-test.exe') as key:
                assert winreg.QueryValueEx(key, 'FriendlyAppName')[0] == 'ChroMinimum Installer Test'
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Classes\Applications\chrominimum-installer-test.exe\shell\open\command') as key:
                assert winreg.QueryValueEx(key, '')[0] == f'"{app}\\{LAUNCHER}" --open "%1"'
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Classes\Applications\chrominimum-installer-test.exe\SupportedTypes') as key:
                assert sorted(winreg.EnumValue(key, i)[0] for i in range(winreg.QueryInfoKey(key)[1])) == sorted(['.html', '.htm', '.pdf'])
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\RegisteredApplications') as key:
                assert winreg.QueryValueEx(key, KEY)[0] == fr'Software\{KEY}\Capabilities'
            commands = {}
            for kind in ('HTML', 'PDF'):
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, fr'Software\Classes\{KEY}.{kind}\shell\open\command') as key:
                    commands[kind] = winreg.QueryValueEx(key, '')[0]
                assert commands[kind] == f'"{app}\\{LAUNCHER}" --open "%1"'
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, fr'Software\{KEY}\Capabilities\URLAssociations') as key:
                for scheme in ('http', 'https'):
                    assert winreg.QueryValueEx(key, scheme)[0] == f'{KEY}.URL'
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, fr'Software\Classes\{KEY}.URL\shell\open\command') as key:
                assert winreg.QueryValueEx(key, '')[0] == f'"{app}\\{LAUNCHER}" --open-url "%1"'
            local = work / 'Test LocalAppData'
            # Keep the Unicode fixture spelling independent of shell encoding.
            stem = '\u0422\u0435\u0441\u0442 #100% --file'
            html = work / (stem + '.html')
            pdf = work / (stem + '.pdf')
            shutil.copyfile(ROOT / 'tests/fixtures/smoke.html', html)
            shutil.copyfile(ROOT / 'tests/fixtures/smoke.pdf', pdf)
            browser = {}
            # Different format for each language; both exercise the registered command.
            target, kind = (html, 'HTML') if locale == 'en-US' else (pdf, 'PDF')
            browser[kind] = run_browser(commands[kind], target, work, local, locale, pdf if locale == 'en-US' else None,
                                       require_network=True)
            if a.media_fixtures:
                media_args = ['--visible']
                checker = 'check-media-report.py'
                if a.require_platform_aac:
                    media_args += ['--require-platform-aac', '--native-window', '--extended-smoke', '--audible', '--ssd-profile']
                    checker = 'check-platform-aac-report.py'
                subprocess.run([shutil.which('node'), str(ROOT / 'scripts/diagnose-media.cjs'),
                    str(app / LAUNCHER), str(work / 'media'), str(a.media_fixtures.resolve()), *media_args],
                    check=True, timeout=240)
                subprocess.run([shutil.which('python'), str(ROOT / 'scripts' / checker),
                    str(work / 'media')], check=True, timeout=15)
            assert not (app / 'profile').exists() and not (app / 'profile-smoke').exists()
            sentinel = local / KEY / 'keep-user-data.txt'
            sentinel.write_text('preserve', encoding='utf-8')
            results[locale] = dict(installed=True, locale_paks=packs, registered_commands=True,
                                   installer_seed_migration=migrated,
                                   upgrade_checked=bool(previous_runtime), changed_dlls=changed,
                                   previous_installer=a.previous_installer.name if previous_runtime else None,
                                   previous_installer_sha256=previous_digest if previous_runtime else None,
                                   legacy_core_preserved=locale == 'en-US' and not a.previous_installer,
                                   installed_media_checked=bool(a.media_fixtures),
                                   payload_hashes_checked=bool(a.payload_inspection),
                                   installed_bytes=sum(p.stat().st_size for p in app.rglob('*') if p.is_file()),
                                   browser=browser, defaults_unchanged=True)
        finally:
            uninstaller = app / 'unins000.exe'
            if uninstaller.exists():
                removed = subprocess.run([str(uninstaller), '/VERYSILENT', '/SUPPRESSMSGBOXES',
                    '/NORESTART', f'/LOG={work / "uninstall.log"}'], timeout=120)
                assert removed.returncode == 0
        # The uninstaller spawns its temporary worker: wait for registered files to disappear.
        deadline = time.monotonic() + 15
        while (app / LAUNCHER).exists() and time.monotonic() < deadline:
            time.sleep(0.1)
        assert not (app / LAUNCHER).exists()
        assert not (app / 'installation.json').exists()
        assert read_values(fr'Software\Classes\{KEY}.HTML') is None
        assert read_values(fr'Software\Classes\{KEY}.PDF') is None
        assert read_values(fr'Software\Classes\{KEY}.URL') is None
        assert read_values(r'Software\Classes\Applications\chrominimum-installer-test.exe') is None
        assert read_values(fr'Software\{KEY}\Capabilities') is None
        assert not any(v[0] == KEY for v in read_values(r'Software\RegisteredApplications') or [])
        for ext, kind in (('.html', 'HTML'), ('.htm', 'HTML'), ('.pdf', 'PDF')):
            assert not any(v[0] == f'{KEY}.{kind}' for v in read_values(fr'Software\Classes\{ext}\OpenWithProgids') or [])
        assert defaults() == previous_defaults
        assert application_registration() == previous_application
        assert prewarm_registration('ChroMinimum') == previous_prewarm
        assert prewarm_registration(KEY) == [None, None]
        assert sentinel.read_text(encoding='utf-8') == 'preserve'
        results[locale].update(uninstalled=True, user_data_preserved=True, owner_application_registration_unchanged=True,
                               owner_prewarm_unchanged=True)
    results['installer_sha256'] = sha256(a.installer)
    (output / 'result.json').write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(results, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
