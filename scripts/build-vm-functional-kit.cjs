// Private, portable functional-test kit. No browser profiles or personal files.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const root = path.resolve(__dirname, '..');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function main() {
  const [runtimeArg, outputArg] = process.argv.slice(2);
  if (!runtimeArg || !outputArg) throw Error('Usage: node scripts/build-vm-functional-kit.cjs <runtime> <new-kit-directory>');
  const runtime = fs.realpathSync(runtimeArg), output = path.resolve(outputArg);
  if (fs.existsSync(output)) throw Error('Output exists; refusing to overwrite');
  if (!output.startsWith(root + path.sep)) throw Error('Build kit inside workspace');
  const runtimeNames = [
    'chrominimum.exe', 'chrominimum.exe.manifest', 'chrominimum.dll', 'libcef.dll',
    'chrome_elf.dll', 'icudtl.dat', 'resources.pak', 'v8_context_snapshot.bin',
    'chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll',
    'dxcompiler.dll', 'dxil.dll', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json',
    'vulkan-1.dll', 'CREDITS.html', 'LICENSE.txt', 'LICENSES-RUST.html',
  ];
  for (const required of ['chrominimum.exe', 'chrominimum.dll', 'libcef.dll', 'resources.pak']) {
    if (!fs.statSync(path.join(runtime, required)).isFile()) throw Error('Missing runtime file ' + required);
  }
  const licenseUrl = `https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`;
  const response = await fetch(licenseUrl, {signal: AbortSignal.timeout(30000)});
  if (!response.ok) throw Error('Node license unavailable: ' + response.status);
  const license = await response.text();
  if (!license.includes('Node.js')) throw Error('Unexpected Node license');
  fs.mkdirSync(output);
  const copy = (from, relative) => {
    if (fs.lstatSync(from).isSymbolicLink()) throw Error('Refuse symbolic link: ' + from);
    const target = path.join(output, relative);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.copyFileSync(from, target, fs.constants.COPYFILE_EXCL);
  };
  for (const name of runtimeNames) {
    if (fs.existsSync(path.join(runtime, name))) copy(path.join(runtime, name), 'runtime/' + name);
  }
  // Ship only EN/RU resource packs; never copy profile/cache directories.
  for (const name of fs.readdirSync(path.join(runtime, 'locales'))) {
    if (/^(en-US|ru)(?:_.*)?\.pak$/.test(name)) copy(path.join(runtime, 'locales', name), 'runtime/locales/' + name);
  }
  copy(process.execPath, 'tools/node.exe');
  fs.writeFileSync(path.join(output, 'tools/NODE-LICENSE.txt'), license);
  const gitBin = 'C:/Program Files/Git/usr/bin';
  for (const name of ['openssl.exe', 'msys-2.0.dll', 'msys-crypto-3.dll', 'msys-ssl-3.dll', 'msys-z.dll']) {
    copy(path.join(gitBin, name), 'tools/openssl/' + name);
  }
  copy('C:/Program Files/Git/usr/ssl/openssl.cnf', 'tools/openssl/openssl.cnf');
  // Used privately; retain provenance and the installed Git distribution notice.
  if (fs.existsSync('C:/Program Files/Git/LICENSE.txt')) copy('C:/Program Files/Git/LICENSE.txt', 'tools/openssl/GIT-LICENSE.txt');
  const scripts = new Set(['run-cm160-checks.cjs', 'run-vm-functional-kit.cjs', 'measure-startup-stages.cjs', 'measure-extra-pages.cjs', 'audio-session-peaks.ps1']);
  const runner = fs.readFileSync(path.join(__dirname, 'run-cm160-checks.cjs'), 'utf8');
  for (const m of runner.matchAll(/scripts\/([a-z0-9-]+\.cjs)/g)) scripts.add(m[1]);
  // Resolve all relative CommonJS dependencies recursively.
  const queue = [...scripts];
  while (queue.length) {
    const name = queue.shift(), source = fs.readFileSync(path.join(__dirname, name), 'utf8');
    for (const m of source.matchAll(/require\(['"]\.\/([^'"]+)['"]\)/g)) {
      if (m[1].includes('/') || m[1].includes('..')) throw Error('Review nested dependency: ' + m[1]);
      if (!scripts.has(m[1])) { scripts.add(m[1]); queue.push(m[1]); }
    }
  }
  for (const name of scripts) copy(path.join(__dirname, name), 'scripts/' + name);
  copy(path.join(root, 'tests/fixtures/smoke.html'), 'tests/fixtures/smoke.html');
  fs.writeFileSync(path.join(output, 'START.cmd'), '@echo off\r\nsetlocal\r\n"%~dp0tools\\node.exe" "%~dp0scripts\\run-vm-functional-kit.cjs" "%~dp0." %*\r\nexit /b %errorlevel%\r\n');
  fs.writeFileSync(path.join(output, 'README-RU.txt'), 'Личный тестовый комплект ChroMinimum.\r\nSTART.cmd preflight --environment vm\r\nSTART.cmd all --environment vm\r\nSTART.cmd measure --environment vm --runs 5\r\nНа хосте требуется --environment host --allow-host-ui.\r\nРабочий стол гостя должен быть открыт; запускать внутри гостевого сеанса, не в Session 0.\r\nРезультаты сохраняются в results. Профили синтетические, личные данные не включены.\r\n');
  const files = {};
  function scan(dir) {
    for (const e of fs.readdirSync(dir, {withFileTypes: true})) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) scan(file);
      else files[path.relative(output, file).replaceAll('\\', '/')] = {bytes: fs.statSync(file).size, sha256: hash(file)};
    }
  }
  scan(output);
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();
  fs.writeFileSync(path.join(output, 'kit-manifest.json'), JSON.stringify({schema: 1, privateLocalUse: true, createdUtc: new Date().toISOString(), sourceCommit: commit, sourceRuntime: runtime, node: process.version, files}, null, 2));
  console.log(JSON.stringify({output, files: Object.keys(files).length, bytes: Object.values(files).reduce((a, f) => a + f.bytes, 0)}, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
