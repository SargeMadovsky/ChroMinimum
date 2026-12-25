// Windows CEF 160 release gate. Requires public component servers.
// Usage: node scripts/test-certificate-updates.cjs <isolated-exe> <new-directory>
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {observeChild, waitForTestPort, waitForExit, requireRunning} = require('./diagnose-media.cjs');

const components = {
  hfnkpimlhhgieaddgfemjhofmfblmnib: 'CertificateRevocation',
  efniojlnjndmcbiieegkicadnoecjjef: 'PKIMetadata',
  giekcmmlnklenlaomppkphknjmnnpneh: 'SSLErrorAssistant',
};
const ids = Object.keys(components);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

// Only inspect the built-in component page, never a web page or a user profile.
function inspect(ids, click) {
  if (location.href !== 'chrome://components/') return null;
  const buttons = ids.map(id => document.getElementById(id));
  if (buttons.some(b => !b?.classList.contains('button-check-update'))) return null;
  const versions = ids.map(id => document.getElementById('version-' + id)?.innerText.trim());
  if (click) {
    const b = buttons[ids.indexOf(click)];
    if (!b || b.disabled) return null;
    b.click();
  }
  return versions;
}

async function checkPage(port, state) {
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    requireRunning(state);
    const list = await fetch('http://127.0.0.1:' + port + '/json/list', {signal: AbortSignal.timeout(2500)});
    target = (await list.json()).find(t => t.type === 'page' && t.url === 'about:blank');
    if (!target) await delay(100);
  }
  assert(target, 'Missing isolated test tab');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  let serial = 0;
  function call(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => reject(Error('Timeout: ' + method)), 4000);
      socket.onmessage = e => {
        const message = JSON.parse(e.data);
        if (message.id !== id) return;
        clearTimeout(timer);
        if (message.error || message.result?.exceptionDetails) reject(Error('CDP failed: ' + method));
        else resolve(message.result);
      };
      socket.send(JSON.stringify({id, method, params}));
    });
  }
  async function versions(click = null) {
    const {result} = await call('Runtime.evaluate', {
      expression: '(' + inspect.toString() + ')(' + JSON.stringify(ids) + ',' + JSON.stringify(click) + ')',
      returnByValue: true,
    });
    return result.value;
  }
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Cannot connect to test tab')), 4000);
      socket.onopen = () => { clearTimeout(timer); resolve(); };
      socket.onerror = () => { clearTimeout(timer); reject(Error('CDP connection failed')); };
    });
    await call('Page.navigate', {url: 'chrome://components/'});
    let before;
    for (let i = 0; i < 40 && !before; i++) {
      await delay(130);
      before = await versions().catch(() => null);
    }
    assert.deepEqual(before, ids.map(() => '0.0.0.0'), 'Expected three uninstalled components on a fresh profile');
    for (const id of ids) {
      assert(await versions(id), 'Check button unavailable for ' + components[id]);
      await delay(600);
    }
    for (let i = 0; i < 36; i++) {
      const after = await versions();
      if (after?.length === ids.length && after.every(v => /^\d+(\.\d+)*$/.test(v) && /[1-9]/.test(v))) return after;
      await delay(500);
    }
    throw Error('Not all certificate components installed in time');
  } finally {
    socket.close();
  }
}

async function main() {
  const [binary, directory] = process.argv.slice(2);
  assert(binary && directory, 'Specify the isolated executable and a new output directory');
  const exe = path.resolve(binary), out = path.resolve(directory);
  assert(fs.statSync(exe).isFile());
  fs.mkdirSync(out);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CHROMINIMUM_/i.test(k)));
  env.CHROMINIMUM_DATA_DIR = out;
  const profile = path.join(out, 'profile-smoke');
  const child = spawn(exe, ['--smoke-test', '--test-cdp', '--test-net-log', '--url=about:blank'], {env, stdio: 'ignore'});
  const state = observeChild(child);
  let after;
  try {
    const port = await waitForTestPort(child, state, path.join(profile, 'DevToolsActivePort'), 18000);
    after = await checkPage(port, state);
  } finally {
    assert.equal(await waitForExit(state, 50000), 0);
    assert(fs.readFileSync(path.join(out, 'smoke.log'), 'utf8').includes('shutdown_complete'));
  }
  const installed = read(path.join(profile, 'Local State')).updateclientdata.apps;
  // A fresh profile should fetch authenticated network time, and the
  // certificate verifier should actually use it, not just contact the server.
  const log = read(path.join(out, 'netlog.json'));
  const types = log.constants.logEventTypes;
  const clock = new Set();
  let response = false, attempts = 0;
  for (const event of log.events) {
    const p = event.params || {};
    if (event.type === types.URL_REQUEST_START_JOB && p.url) {
      const url = new URL(p.url);
      if (url.hostname === 'clients2.google.com' && url.pathname === '/time/1/current') {
        clock.add(event.source.id);
      }
    }
    if (event.type === types.HTTP_TRANSACTION_READ_RESPONSE_HEADERS && clock.has(event.source.id)
        && /^HTTP\/[0-9.]+ 200/.test(p.headers?.[0])) response = true;
    if (event.type === types.CERT_VERIFY_PROC_PATH_BUILD_ATTEMPT && p.is_network_time_attempt) attempts++;
  }
  assert(response, 'No successful network time response');
  assert(attempts > 0, 'No certificate path built using network time');
  const result = {networkTimeAttempts: attempts};
  for (const [i, id] of ids.entries()) {
    const folder = components[id], version = after[i];
    assert.equal(installed[id]?.pv, version, folder + ' version not committed');
    const dir = path.join(profile, folder, version);
    assert.equal(read(path.join(dir, 'manifest.json')).version, version);
    assert(fs.statSync(path.join(dir, '_metadata', 'verified_contents.json')).size > 0);
    result[folder] = version;
  }
  fs.writeFileSync(path.join(out, 'installed.json'), JSON.stringify(result, null, 2) + '\n', {flag: 'wx'});
  console.log(result);
}

main().catch(error => {console.error(error); process.exitCode = 1;});
