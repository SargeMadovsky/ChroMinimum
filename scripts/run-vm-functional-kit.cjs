// Runs in the guest's signed-in interactive desktop. Never a host background service.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const args = process.argv.slice(2), kit = path.resolve(args.shift() || '.');
const suite = args.shift() || 'preflight';
const option = (name, fallback) => {const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1];};
const environment = option('--environment', '');
const runs = Number(option('--runs', '5'));
if (!['host', 'vm'].includes(environment)) throw Error('Specify --environment host|vm');
if (!['preflight', 'all', 'recheck', 'measure'].includes(suite)) throw Error('Unknown suite');
if (!Number.isInteger(runs) || runs < 1 || runs > 30) throw Error('runs must be 1..30');
if (environment === 'host' && suite !== 'preflight' && !args.includes('--allow-host-ui')) throw Error('Host GUI launch requires --allow-host-ui; it can interrupt host input');
const manifest = JSON.parse(fs.readFileSync(path.join(kit, 'kit-manifest.json'), 'utf8'));
for (const [name, expected] of Object.entries(manifest.files)) {
  const file = path.resolve(kit, name);
  if (!file.startsWith(kit + path.sep) || !fs.statSync(file).isFile() || fs.statSync(file).size !== expected.bytes || hash(file) !== expected.sha256) throw Error('Kit verification failed: ' + name);
}
if (process.platform !== 'win32' || typeof WebSocket !== 'function') throw Error('Requires Windows with bundled Node supporting WebSocket');
const env = {...process.env, CHROMINIMUM_TEST_OPENSSL: path.join(kit, 'tools/openssl/openssl.exe'), OPENSSL_CONF: path.join(kit, 'tools/openssl/openssl.cnf')};
const openssl = spawnSync(env.CHROMINIMUM_TEST_OPENSSL, ['version'], {env, encoding: 'utf8'});
if (openssl.status !== 0) throw Error('Bundled OpenSSL failed: ' + openssl.stderr);
const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-vm-preflight-'));
try {
  const certificate = spawnSync(env.CHROMINIMUM_TEST_OPENSSL, ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-keyout', path.join(certDir, 'key.pem'), '-out', path.join(certDir, 'cert.pem'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], {env, encoding: 'utf8'});
  if (certificate.status !== 0) throw Error('Bundled TLS fixture generation failed: ' + certificate.stderr);
} finally {
  // Only the two files generated in this preflight's fresh temp directory.
  for (const name of ['key.pem', 'cert.pem']) fs.rmSync(path.join(certDir, name), {force:true});
  fs.rmdirSync(certDir);
}
console.log(`Verified ${Object.keys(manifest.files).length} files; ${openssl.stdout.trim()}`);
if (suite === 'preflight') process.exit(0);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const output = path.join(kit, 'results', `${environment}-${suite}-${stamp}`);
fs.mkdirSync(output, {recursive: true});
// Grant AppContainers read/execute only on disposable test binaries, not profiles.
const acl = spawnSync('icacls.exe', [path.join(kit, 'runtime'), '/grant', '*S-1-15-2-1:(OI)(CI)(RX)', '/T', '/Q'], {encoding: 'utf8'});
if (acl.status !== 0) throw Error('Runtime AppContainer ACL failed: ' + acl.stderr);
const systemScript = '$s=Get-CimInstance Win32_ComputerSystem; $o=Get-CimInstance Win32_OperatingSystem; $g=Get-CimInstance Win32_VideoController; [pscustomobject]@{manufacturer=$s.Manufacturer;model=$s.Model;hypervisor=$s.HypervisorPresent;os=$o.Caption;build=$o.BuildNumber;gpu=@($g|Select-Object Name,DriverVersion)}|ConvertTo-Json -Depth 4';
const system = spawnSync('powershell.exe', ['-NoProfile', '-Command', systemScript], {encoding: 'utf8'});
if (system.status !== 0) throw Error('Cannot collect machine evidence: ' + system.stderr);
const record = {environment, suite, runs, kitManifestSha256: hash(path.join(kit, 'kit-manifest.json')), node: process.version, cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length, memoryBytes: os.totalmem(), system: JSON.parse(system.stdout), checks: []};
fs.writeFileSync(path.join(output, 'environment.json'), JSON.stringify(record, null, 2));
const exe = path.join(kit, 'runtime/chrominimum.exe');
function run(name, scriptArgs) {
  const log = fs.openSync(path.join(output, name + '.log'), 'wx');
  const result = spawnSync(process.execPath, scriptArgs, {cwd: kit, env, stdio: ['ignore', log, log]});
  fs.closeSync(log);
  record.checks.push({name, exitCode: result.status, error: result.error?.message});
  fs.writeFileSync(path.join(output, 'environment.json'), JSON.stringify(record, null, 2));
  console.log(`${name}: ${result.status === 0 ? 'PASS' : 'FAIL'}; ${output}`);
}
if (suite === 'measure') {
  run('startup', [path.join(kit, 'scripts/measure-startup-stages.cjs'), exe, path.join(output, 'startup'), '--runs', String(runs)]);
  run('resources', [path.join(kit, 'scripts/measure-extra-pages.cjs'), 'cm-hosted', exe, path.join(output, 'resources'), '--runs', String(runs)]);
} else {
  run('functional', [path.join(kit, 'scripts/run-cm160-checks.cjs'), suite, '--exe', exe, '--out', path.join(output, 'functional')]);
}
if (record.checks.some(c => c.exitCode !== 0)) process.exitCode = 1;
