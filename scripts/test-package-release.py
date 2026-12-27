"""Exercise the actual archive scripts on disposable synthetic bundles."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import unittest
import zipfile


class InstallerVersionTests(unittest.TestCase):
    def test_windows_setup_matches_cargo(self):
        root = Path(__file__).resolve().parents[1]
        version = tomllib.loads((root / 'Cargo.toml').read_text(encoding='utf-8'))['package']['version']
        lines = (root / 'installer/windows.iss').read_text(encoding='utf-8').splitlines()
        recipe = [line.strip() for line in lines]
        self.assertIn(f'AppVersion={version}', recipe)
        base, _, prerelease = version.partition('-')
        revision = prerelease.rsplit('.', 1)[-1] if prerelease else '0'
        self.assertTrue(revision.isdecimal())
        self.assertIn(f'VersionInfoVersion={base}.{revision}', recipe)
        for suffix in ('setup', 'test-setup'):
            self.assertIn(f'#define OutputName "ChroMinimum-{version}-{suffix}-x64"', recipe)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='cm-release-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bundle = self.root / 'target/release-bundle'
        self.seed = self.bundle / 'core/seed'
        (self.seed / 'locales').mkdir(parents=True)
        (self.seed / 'local-protection').mkdir()
        (self.root / 'scripts').mkdir()
        (self.root / 'dist').mkdir()
        (self.root / 'third_party').mkdir()
        for name in ('package.py', 'package-core.py', 'release_files.py'):
            shutil.copyfile(Path(__file__).with_name(name), self.root / 'scripts' / name)
        for name in ('LICENSE', 'README.md', 'THIRD_PARTY.md', 'dist/LICENSES-RUST.html',
                     'dist/LICENSES-UPDATER.html', 'third_party/LICENSE'):
            (self.root / name).write_bytes(b'fixture')
        (self.root / 'Cargo.toml').write_text('[package]\nversion = "1.2.3-alpha.7"\n')
        (self.bundle / 'chrominimum.exe').write_bytes(b'launcher')
        (self.seed / 'CREDITS.html').write_bytes(b'x' * 100001)
        (self.seed / 'chrominimum.dll').write_bytes(b'shell')
        (self.seed / 'locales/ru.pak').write_bytes(b'locale')
        for name in ('last-session', 'last-session.tmp', 'SHELL-SETTINGS', 'shell-settings.tmp',
                     'window-size', 'netlog.json', 'startup-trace.json', 'core-running.lock',
                     'core-health', 'core-update.lock', 'core-last-check', 'core-last-check.new',
                     'core-state.json', 'core-state.new', 'component-state.json', 'component-state.new',
                     'local-protection/consent', 'local-protection/checked', 'local-protection/cache',
                     'locales/smoke.log', 'locales/shell-settings', 'chrominimum.pdb', 'libcef.lib'):
            (self.seed / name).write_bytes(b'private')

    def run_script(self, script, *args):
        return subprocess.run([sys.executable, '-B', 'scripts/' + script, *args],
                              cwd=self.root, capture_output=True, text=True)

    def check_files(self, files):
        self.assertIn(b'shell', files)
        self.assertIn(b'locale', files)
        self.assertNotIn(b'private', files)

    @unittest.skipIf(sys.platform == 'darwin', 'Managed Windows bundle layout')
    def test_portable_archive_and_checksum(self):
        (self.seed / 'profile-smoke').mkdir()
        (self.seed / 'profile-smoke/data').write_bytes(b'private')
        result = self.run_script('package.py', '--name', 'test')
        self.assertEqual(result.returncode, 0, result.stderr)
        archive = self.root / 'dist' / ('test.zip' if sys.platform == 'win32' else 'test.tar.gz')
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        self.assertEqual(Path(str(archive) + '.sha256').read_text().split(), [digest, archive.name])
        if zipfile.is_zipfile(archive):
            with zipfile.ZipFile(archive) as z:
                files = [z.read(name) for name in z.namelist()]
        else:
            with tarfile.open(archive) as tar:
                files = [tar.extractfile(f).read() for f in tar if f.isfile()]
        self.check_files(files)
        self.assertIn(b'launcher', files)

    def test_core_archive(self):
        archive = self.root / 'dist/core.tar.gz'
        result = self.run_script('package-core.py', '--bundle', self.seed, '--output', archive,
                                 '--sequence', '1', '--min-safe-sequence', '1',
                                 '--engine-version', 'test', '--release-tag', 'test')
        self.assertEqual(result.returncode, 0, result.stderr)
        manifest = json.loads(archive.with_suffix('.manifest.json').read_text())
        self.assertEqual(manifest['shell_version'], '1.2.3-alpha.7')
        self.assertEqual(manifest['sha256'], hashlib.sha256(archive.read_bytes()).hexdigest())
        self.assertEqual(manifest['size'], archive.stat().st_size)
        with tarfile.open(archive) as tar:
            self.check_files([tar.extractfile(f).read() for f in tar if f.isfile()])

    def test_bad_sequence_cannot_be_packaged_in_optimized_mode(self):
        archive = self.root / 'dist/bad.tar.gz'
        result = subprocess.run([sys.executable, '-B', '-O', 'scripts/package-core.py',
                                 '--bundle', self.seed, '--output', archive, '--sequence', '1',
                                 '--min-safe-sequence', '2', '--engine-version', 'test',
                                 '--release-tag', 'test'], cwd=self.root, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('minimum safe sequence', result.stderr)
        self.assertFalse(archive.exists())

    @unittest.skipIf(sys.platform == 'darwin', 'Managed Windows bundle layout')
    def test_never_source_credits_from_a_profile(self):
        # In a flat bundle the only credits file must not come from a profile.
        self.seed.rename(self.bundle / 'profile')
        result = self.run_script('package.py', '--name', 'test')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('CREDITS.html missing', result.stderr)


if __name__ == '__main__':
    unittest.main()
