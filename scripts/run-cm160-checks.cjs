// Run cm160-tabs automated acceptance tests and/or hosted-tabs resource
// measurements from a regular Windows terminal without PowerShell policy issues.
// Usage: node scripts/run-cm160-checks.cjs [all|recheck|measure|full] [--exe PATH] [--runs N]
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {takeRuns} = require('./measurement.cjs');

const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const runs = takeRuns(args, 3);
const readOpt = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const suite = args.find(a => ['all', 'recheck', 'measure', 'full'].includes(a)) || 'all';
const runtime = readOpt('--exe', null);
if (!runtime) throw new Error('Specify --exe PATH to an isolated build');
const exe = path.resolve(runtime);

if (!fs.existsSync(exe)) {
  console.error(`Browser executable not found: ${exe}`);
  process.exit(1);
}

const now = new Date();
const pad = n => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const outDir = path.resolve(readOpt('--out', path.join(root, '.local', `cm160-checks-${suite}-${stamp}`)));
fs.mkdirSync(outDir, {recursive: true});
console.log(`Output: ${outDir}`);

const allTests = [
  ['tabs', 'scripts/test-tabs.cjs'],
  ['no-browser-ai', 'scripts/test-no-browser-ai.cjs'],
  ['settings-section', 'scripts/test-settings-section.cjs'],
  ['tab-management', 'scripts/test-tab-management.cjs'],
  ['new-tab-position', 'scripts/test-new-tab-position.cjs'],
  ['startup-session', 'scripts/test-startup-session.cjs'],
  ['search-engine', 'scripts/test-search-engine.cjs'],
  ['about-updates', 'scripts/test-about-updates.cjs'],
  ['ui-language', 'scripts/test-ui-language.cjs'],
  ['shell-reset', 'scripts/test-shell-reset.cjs'],
  ['default-browser', 'scripts/test-default-browser.cjs'],
  ['popups', 'scripts/test-popups.cjs'],
  ['menu', 'scripts/test-menu.cjs'],
  ['indicators', 'scripts/test-indicators.cjs'],
  ['address-input', 'scripts/test-address-input.cjs'],
  ['background-nav', 'scripts/test-background-nav.cjs'],
  ['native-security-panel', 'scripts/test-native-security-panel.cjs'],
  ['fullscreen', 'scripts/test-fullscreen.cjs'],
  ['cookie-persistence', 'scripts/test-cookie-persistence.cjs'],
];
const recheckTests = allTests.filter(([name]) => ['tabs', 'menu', 'indicators', 'fullscreen'].includes(name));
const summary = [];

const runNode = (name, scriptArgs) => {
  console.log(`\n=== ${name} ===`);
  const res = spawnSync(process.execPath, scriptArgs, {cwd: root, stdio: 'inherit'});
  const code = res.status ?? 1;
  console.log(`exit=${code}`);
  summary.push({check: name, exitCode: code, status: code === 0 ? 'PASS' : 'FAIL'});
};

if (['all', 'recheck', 'full'].includes(suite)) {
  const list = suite === 'recheck' ? recheckTests : allTests;
  for (const [name, script] of list) {
    runNode(name, [script, exe, path.join(outDir, name)]);
  }
}

if (['measure', 'full'].includes(suite)) {
  runNode(`cm-hosted(${runs})`, [
    'scripts/measure-extra-pages.cjs', 'cm-hosted', exe, path.join(outDir, 'cm-hosted'), '--runs', String(runs),
  ]);
}

console.log(`\n=== Summary (${outDir}) ===`);
console.table(summary);
fs.writeFileSync(path.join(outDir, 'run-summary.json'), JSON.stringify(summary, null, 2) + '\n');
if (summary.some(s => s.exitCode !== 0)) process.exit(1);
