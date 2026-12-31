"""Offline regression tests for the DLL checks. No registry or installer access."""
import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest

verify = runpy.run_path(str(Path(__file__).with_name('test-windows-installer.py')))['verify_runtime']


class Upgrade(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.seed = Path(temp.name)
        self.expected = {}
        for name in ('libcef.dll', 'chrominimum.dll', 'chrome_elf.dll', 'chrominimum.exe'):
            data = name.encode('ascii')
            (self.seed / name).write_bytes(data)
            self.expected[name] = hashlib.sha256(data).hexdigest()
        self.manifest = self.seed / 'installer-seed.json'
        self.manifest.write_text(json.dumps(dict(media_codecs=True, files=self.expected)))
        self.shell_update = {**self.expected, 'chrominimum.dll': hashlib.sha256(b'old').hexdigest()}

    def test_clean_install_and_shell_only_upgrade(self):
        self.assertEqual(verify(self.seed, self.expected), [])
        self.assertEqual(verify(self.seed, self.expected, self.shell_update), ['chrominimum.dll'])

    def test_both_replaced(self):
        previous = {**self.shell_update, 'libcef.dll': hashlib.sha256(b'old engine').hexdigest()}
        self.assertEqual(verify(self.seed, self.expected, previous), ['libcef.dll', 'chrominimum.dll'])

    def test_no_upgrade(self):
        with self.assertRaisesRegex(AssertionError, 'unchanged'):
            verify(self.seed, self.expected, self.expected)

    def test_wrong_file_despite_valid_manifest(self):
        for name in self.expected:
            with self.subTest(name=name):
                f = self.seed / name
                f.write_bytes(b'wrong')
                with self.assertRaises(AssertionError):
                    verify(self.seed, self.expected, self.shell_update)
                f.write_bytes(name.encode('ascii'))

    def test_wrong_manifest_despite_correct_files(self):
        self.manifest.write_text(json.dumps(dict(media_codecs=True, files=self.shell_update)))
        with self.assertRaises(AssertionError):
            verify(self.seed, self.expected, self.shell_update)


if __name__ == '__main__':
    unittest.main()
