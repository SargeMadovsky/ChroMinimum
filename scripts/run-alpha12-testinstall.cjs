// Run TestInstall EN/RU, higher-floor refusal, upgrade from alpha.11,
// payload SHA-256 verification and NetworkService AppContainer checks
// for the local alpha.12 (CEF 158) installer from a regular Windows terminal.
// Usage: node scripts/run-alpha12-testinstall.cjs [--no-upgrade]
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

const root = path.resolve(__dirname, '..');
const work = path.join(root, '.local', 'alpha12-installer-20261215');
const installer = path.join(work, 'out', 'ChroMinimum-0.0.1-alpha.12-test-setup-x64.exe');
const prev = path.join(root, '.local', 'alpha11-installer-20261214', 'out', 'ChroMinimum-0.0.1-alpha.11-test-setup-x64.exe');
const inspection = path.join(work, 'payload-inspection-test.json');

if (!fs.existsSync(installer)) {
  console.error(`TestInstall setup not found: ${installer}`);
  process.exit(1);
}

const os = require('node:os');
const now = new Date();
const pad = n => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
// Run TestInstall on C: (NVMe) to avoid HDD cold-start timeouts; copy result.json back to .local.
const devRoot = path.join(os.homedir(), 'ChroMinimumDev');
const outDir = fs.existsSync(devRoot)
  ? path.join(devRoot, `alpha12-testinstall-${stamp}`)
  : path.join(work, `testinstall-${stamp}`);

const pyArgs = [
  'scripts/test-windows-installer.py',
  '--installer', installer,
  '--output', outDir,
];
if (!process.argv.includes('--no-upgrade') && fs.existsSync(prev)) {
  pyArgs.push('--previous-installer', prev);
}
if (fs.existsSync(inspection)) {
  pyArgs.push('--payload-inspection', inspection);
}

console.log(`Running: python ${pyArgs.join(' ')}`);
const res = spawnSync('python', pyArgs, {cwd: root, stdio: 'inherit'});
const resultJson = path.join(outDir, 'result.json');
if (fs.existsSync(resultJson)) {
  fs.copyFileSync(resultJson, path.join(work, 'testinstall-result.json'));
  console.log(`Saved copy: ${path.join(work, 'testinstall-result.json')}`);
}
process.exit(res.status ?? 1);
