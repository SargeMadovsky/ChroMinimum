// End-to-end test for on-demand release check in the About window (D065):
// no release requests before About opens, prerelease detection while ignoring
// drafts, up-to-date status, unusable responses, and clean close.
// Usage: node scripts/test-about-updates.cjs <exe> <new-output-dir>
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {observeChild, requireRunning, waitForExit, waitForTestPort} = require('./diagnose-media.cjs');

const delay = ms => new Promise(r => setTimeout(r, ms));
const UNSAFE_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
const transient = /Inspected target navigated or closed|Execution context was destroyed|Cannot find context/;

async function listenSafe(handler) {
  for (let i = 0; i < 10; i++) {
    const server = http.createServer(handler);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    if (!UNSAFE_PORTS.has(port)) return server;
    await new Promise(r => server.close(r));
  }
  throw Error('could not acquire safe ephemeral port');
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((r, j) => { socket.onopen = r; socket.onerror = j; });
  let serial = 0;
  const pending = new Map();
  socket.onmessage = e => {
    const m = JSON.parse(e.data);
    const p = pending.get(m.id);
    if (p) {
      pending.delete(m.id);
      m.error ? p.reject(Error(JSON.stringify(m.error))) : p.resolve(m.result);
    }
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    const t = setTimeout(() => { pending.delete(id); reject(Error(`timeout ${method}`)); }, 15000);
    pending.set(id, {
      resolve: v => { clearTimeout(t); resolve(v); },
      reject: e => { clearTimeout(t); reject(e); },
    });
    socket.send(JSON.stringify({id, method, params}));
  });
  const evaluate = async expression => {
    for (let i = 0; ; i++) {
      try {
        const r = await call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
        if (r.exceptionDetails) {
          throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        }
        return r.result.value;
      } catch (err) {
        if (!transient.test(err.message) || i > 40) throw err;
        await delay(100);
      }
    }
  };
  return {call, evaluate, close: () => socket.close()};
}

async function launch(exe, data, output, name, pageUrl, apiUrl) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHROMINIMUM_')));
  env.CHROMINIMUM_DATA_DIR = data;
  const portFile = path.join(data, 'profile-smoke', 'DevToolsActivePort');
  if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  const smokePath = path.join(data, 'smoke.log');
  const logStart = fs.existsSync(smokePath) ? fs.readFileSync(smokePath, 'utf8').length : 0;

  const child = spawn(
    exe,
    ['--smoke-test', '--test-cdp', '--test-tabs', '--test-menu', `--url=${pageUrl}`, `--test-release-api=${apiUrl}`],
    {env, stdio: 'ignore'}
  );
  const state = observeChild(child);
  const sockets = [];
  const log = () => fs.existsSync(smokePath) ? fs.readFileSync(smokePath, 'utf8').slice(logStart).split(/\r?\n/) : [];
  const count = prefix => log().filter(l => l.startsWith(prefix)).length;
  const last = prefix => log().filter(l => l.startsWith(prefix)).at(-1);

  const port = await waitForTestPort(child, state, portFile);
  const pages = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter(p => p.type === 'page');
  const until = async (what, test, ms = 20000) => {
    for (let t = 0; t < ms; t += 100) {
      requireRunning(state);
      const v = await test().catch(() => false);
      if (v) return v;
      await delay(100);
    }
    throw Error(`${name}: timed out: ${what}`);
  };
  const open = async targetUrl => {
    const target = await until(`page ${targetUrl}`, async () => (await pages()).find(p => p.url === targetUrl || p.url.startsWith(targetUrl)));
    const s = await connect(target.webSocketDebuggerUrl);
    sockets.push(s);
    return s;
  };
  let seq = 0;
  const openAbout = async page => {
    // Wait for both the actual fixture and its load notification in the shell.
    // A newly created document can already report "complete" before navigation.
    await until('fixture title and main frame', async () =>
      count('main_frame_loaded; status=200') > 0 &&
      await page.evaluate("document.readyState==='complete' && document.title==='About fixture'"));
    const before = count('about_window_opened');
    await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test menu run:2#${++seq}`)}`);
    await until('about_window_opened', async () => count('about_window_opened') > before, 5000);
  };
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const s of sockets) { try { s.close(); } catch {} }
    if (!state.finished) { try { child.kill(); } catch {} }
    state.detach();
    fs.writeFileSync(path.join(output, `smoke-${name}.log`), log().join('\n') + '\n');
  };
  const finish = async page => {
    try {
      // The target can disappear before DevTools sends a reply.
      page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test tabs close_window#${++seq}`)}`).catch(() => {});
      assert.equal(await waitForExit(state, 20000), 0);
      assert.equal(count('tabs_probe; close_window;'), 1, `${name}: missing close command`);
      assert(log().includes('shutdown_complete'), `${name}: missing shutdown_complete`);
    } finally {
      cleanup();
    }
  };
  return {until, open, openAbout, count, last, finish, cleanup};
}

async function main() {
  const [exe, output] = process.argv.slice(2).map(p => path.resolve(p));
  assert(exe && output, 'Usage: <exe> <new-output-dir>');
  fs.mkdirSync(output);

  const manifest = fs.readFileSync(path.join(__dirname, '..', 'Cargo.toml'), 'utf8');
  const version = manifest.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  assert(version, 'Missing package version in Cargo.toml');
  const responses = {
    available: [
      {
        tag_name: 'v99.0.0',
        draft: true,
        html_url: 'https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v99.0.0',
        author: {html_url: 'https://github.com/other'},
      },
      {
        tag_name: 'v9.9.9-beta.1',
        draft: false,
        prerelease: true,
        html_url: 'https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v9.9.9-beta.1',
      },
    ],
    current: [{tag_name: `v${version}`, draft: false}],
    older: [{tag_name: 'v0.0.0', draft: false}],
    empty_list: [],
    drafts: [{tag_name: 'v99.0.0', draft: true}],
    unusable_tags: [{tag_name: 'nightly', draft: false}, {draft: false}],
  };
  let mode = 'available';
  let releaseRequests = 0;
  const server = await listenSafe((req, res) => {
    if (req.url === '/releases') {
      releaseRequests++;
      if (mode === 'error') {
        res.writeHead(500, {'Content-Type': 'text/plain'});
        res.end('server error');
        return;
      }
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
      if (mode.startsWith('bytes_')) {
        // A valid release + unused metadata, exactly N bytes including the brackets.
        const count = Number(mode.slice(6));
        const sample = [{tag_name: 'v' + version, draft: false, body: ''}];
        sample[0].body = 'x'.repeat(count - Buffer.byteLength(JSON.stringify(sample)));
        const json = JSON.stringify(sample);
        assert.equal(Buffer.byteLength(json), count);
        res.end(json);
      } else {
        res.end(mode === 'empty_body' ? '' : JSON.stringify(responses[mode]));
      }
      return;
    }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end('<!doctype html><title>About fixture</title>fixture');
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-about-updates-'));
  const results = {};

  try {
    // Phase 1: zero requests before opening About -> open About -> available prerelease reported.
    mode = 'available';
    releaseRequests = 0;
    {
      const p = await launch(exe, data, output, 'phase1', `${base}/`, `${base}/releases`);
      try {
        const page = await p.open(`${base}/`);
        await p.until('fixture loaded', async () => await page.evaluate("document.readyState==='complete'"));
        await delay(1000);
        assert.equal(releaseRequests, 0, 'must not make any release check requests before About is opened');

        await p.openAbout(page);
        await p.until('about check completed', async () => p.count('about_update_check;') > 0, 10000);
        assert.equal(releaseRequests, 1, 'opening About must issue exactly one release request');
        const line1 = p.last('about_update_check;');
        assert.equal(
          line1,
          'about_update_check; status=available; version=9.9.9-beta.1; url=https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v9.9.9-beta.1',
          line1
        );
        await p.finish(page);
        results.phase1 = {line1, releaseRequests};
      } finally {
        p.cleanup();
      }
    }

    for (const [scenario, expected] of [
      ['bytes_262144', 'up_to_date'],
      ['bytes_262145', 'up_to_date'],
      ['bytes_1048576', 'up_to_date'],
      ['bytes_1048577', 'failed'],
      ['current', 'up_to_date'],
      ['error', 'failed'],
      ['empty_list', 'failed'],
      ['drafts', 'failed'],
      ['unusable_tags', 'failed'],
      ['empty_body', 'failed'],
      ['older', 'up_to_date'],
    ]) {
      mode = scenario;
      releaseRequests = 0;
      const p = await launch(exe, data, output, scenario, `${base}/`, `${base}/releases`);
      try {
        const page = await p.open(`${base}/`);
        await p.openAbout(page);
        await p.until('about check completed', async () => p.count('about_update_check;') > 0, 10000);
        const line = p.last('about_update_check;');
        await p.finish(page);
        // The CEF 160 URL request retries a 5xx twice, with one completion.
        assert.equal(releaseRequests, scenario === 'error' ? 3 : 1, `${scenario}: unexpected request count`);
        assert.equal(p.count('about_update_check;'), 1, `${scenario}: expected a single result`);
        assert.equal(line, `about_update_check; status=${expected}`, `${scenario}: ${line}`);
        results[scenario] = {line, releaseRequests};
      } finally {
        p.cleanup();
      }
    }

    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify({passed: true, results}, null, 2));
    console.log('about-updates: passed');
  } finally {
    server.closeAllConnections();
    server.close();
    try { fs.rmSync(data, {recursive: true, force: true}); } catch {}
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });
