// End-to-end test for shell startup modes and lazy session restoration (D058),
// using a disposable TEMP data dir and a loopback HTTP fixture.
// Usage: node scripts/test-startup-session.cjs <exe> <new-output-dir> [--recovery-only]
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const {execFileSync, spawn} = require('node:child_process');
const {observeChild, requireRunning, waitForExit, waitForTestPort} = require('./diagnose-media.cjs');

const delay = ms => new Promise(r => setTimeout(r, ms));
const DEEP = `const deep=(sel,root=document)=>{const f=root.querySelector(sel);if(f)return f;for(const e of root.querySelectorAll('*'))if(e.shadowRoot){const r=deep(sel,e.shadowRoot);if(r)return r}return null};`;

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
    const r = await call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (r.exceptionDetails) {
      throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result.value;
  };
  return {call, evaluate, close: () => socket.close()};
}

async function launchPhase(exe, data, output, phaseName) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHROMINIMUM_')));
  env.CHROMINIMUM_DATA_DIR = data;
  const portFile = path.join(data, 'profile-smoke', 'DevToolsActivePort');
  if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  const smokePath = path.join(data, 'smoke.log');
  const logStart = fs.existsSync(smokePath) ? fs.readFileSync(smokePath, 'utf8').length : 0;

  const child = spawn(exe, ['--smoke-test', '--test-cdp', '--test-tabs', '--test-menu'], {env, stdio: 'ignore'});
  const state = observeChild(child);
  const sockets = [];

  const log = () => {
    if (!fs.existsSync(smokePath)) return [];
    return fs.readFileSync(smokePath, 'utf8').slice(logStart).split(/\r?\n/);
  };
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
    throw Error(`${phaseName}: timed out: ${what}`);
  };
  const open = async url => {
    const target = await until(`page ${url}`, async () => (await pages()).find(p => p.url === url || p.url.startsWith(url)));
    const s = await connect(target.webSocketDebuggerUrl);
    sockets.push(s);
    return s;
  };
  let seq = 0;
  const probe = async (page, command) => {
    const before = count('tabs_probe');
    await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test tabs ${command}#${++seq}`)}`);
    await until(`probe ${command}`, async () => count('tabs_probe') > before, 5000);
    return last('tabs_probe');
  };
  const menuSettings = async page => {
    const before = count('menu_command');
    for (let i = 0; ; i++) {
      await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test menu run:32#${++seq}`)}`);
      try { await until('menu command', async () => count('menu_command') > before, 3000); break; }
      catch (e) { if (i === 3) throw e; }
    }
  };
  const middleClick = async (page, id) => {
    await page.call('Page.bringToFront');
    await page.evaluate("if (!window.__l) { window.__l = 1; window.__downs = 0; addEventListener('mousedown', () => window.__downs++, true); } true");
    const box = await page.evaluate(`(()=>{const r=document.getElementById('${id}').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
    const e = {x: box[0], y: box[1], button: 'middle', clickCount: 1};
    const before = await page.evaluate('window.__downs');
    for (let a = 0; a < 5; a++) {
      await page.call('Input.dispatchMouseEvent', {type: 'mouseMoved', x: e.x, y: e.y});
      await page.call('Input.dispatchMouseEvent', {type: 'mousePressed', ...e});
      await page.call('Input.dispatchMouseEvent', {type: 'mouseReleased', ...e});
      for (let t = 0; t < 10; t++) {
        if (await page.evaluate('window.__downs') > before) return;
        await delay(100);
      }
    }
    throw Error(`middle click ${id} not delivered`);
  };
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const s of sockets) s.close();
    if (!state.finished) { try { child.kill(); } catch {} }
    state.detach();
    try { fs.writeFileSync(path.join(output, `smoke-${phaseName}.log`), log().join('\n') + '\n'); } catch {}
  };
  const finish = async activePage => {
    try {
      await probe(activePage, 'close_window');
      assert.equal(await waitForExit(state, 20000), 0);
      assert(log().includes('shutdown_complete'), `${phaseName}: missing shutdown_complete`);
    } finally {
      dispose();
    }
  };
  const firstStrip = (size, active, label, address) => {
    const lines = log();
    const strip = lines.filter(l => l.startsWith('first_strip;'));
    assert.deepEqual(strip, [`first_strip; count=${size}; active=Some(${active}); slots=${size}; label=${label}; address=${address}`]);
    const show = lines.filter(l => l.startsWith('startup; stage=window_show_call;'));
    assert.equal(show.length, 1);
    assert(lines.indexOf(strip[0]) < lines.indexOf(show[0]), 'restore the strip before showing the window');
    return strip[0];
  };
  const closePending = async () => {
    // Exercise the native window close without changing the initial document's title.
    requireRunning(state);
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $p = Get-Process -Id $env:CM_TEST_PID
      if ($p.Path -ne $env:CM_TEST_EXE -or !$p.CloseMainWindow()) { throw 'Test window did not close' }
    `], {windowsHide: true, timeout: 10000, env: {...env, CM_TEST_PID: String(child.pid), CM_TEST_EXE: exe}});
    assert.equal(await waitForExit(state, 20000), 0, phaseName);
    assert(log().includes('shutdown_complete'), `${phaseName}: missing shutdown_complete`);
    dispose();
  };
  return {pages, until, open, probe, menuSettings, middleClick, count, last, finish, dispose, firstStrip, closePending};
}

// Closing a recovery window must not discard data the browser could not read.
// Use the same temporary profile, normal window close and on-disk checks as
// the startup-mode tests. Keep all cases in the report, including failures.
async function testRecovery(exe, data, output, base) {
  const settingsPath = path.join(data, 'shell-settings');
  const sessionPath = path.join(data, 'last-session');
  const last = 'version=1\nstartup_mode=last\n';
  const previous = `version=1\nactive=0\npin=${base}/a\tA\ntab=${base}/b\tB\n`;
  const cases = [
    ['invalid-session', last, previous.replace('active=0', 'active=invalid')],
    ['unknown-settings', last.replace('version=1', 'version=9'), previous],
    ['bad-encoding', last, Buffer.from([0xff, 0xfe, 0x01])],
    ['settings-at-close', last, previous],
    ['empty-session', last, 'version=1\nactive=0\n'],
  ];
  const results = {};
  for (const [name, settings, session] of cases) {
    fs.writeFileSync(settingsPath, settings);
    fs.writeFileSync(sessionPath, session);
    const p = await launchPhase(exe, data, output, name);
    const atClose = name === 'settings-at-close';
    const expectedSettings = atClose ? 'version=1\nstartup_mode=unknown\n' : settings;
    try {
      const url = atClose ? base + '/a' : 'about:blank';
      const page = await p.open(url);
      // The DevTools target can already name /a while the initial blank
      // document still reports complete. Send the title-based close command
      // only to the restored fixture, once CEF has seen it load.
      const ready = `location.href===${JSON.stringify(url)} && document.readyState==='complete'`;
      await p.until('main document ready', async () => {
        if (!atClose) return page.evaluate(ready);
        if (!p.count('main_frame_loaded; status=200')) return false;
        return page.evaluate(ready + " && document.title==='Page A' && !!document.getElementById('b')");
      });
      if (atClose) fs.writeFileSync(settingsPath, expectedSettings);
      await p.finish(page);
    } finally {
      p.dispose();
    }
    const exists = fs.existsSync(sessionPath);
    results[name] = {
      settings: fs.readFileSync(settingsPath, 'utf8') === expectedSettings,
      session: name === 'empty-session' ? !exists : exists && fs.readFileSync(sessionPath).equals(Buffer.from(session)),
    };
  }
  const passed = Object.values(results).every(r => r.settings && r.session);
  fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify({passed, results}, null, 2));
  assert(passed, JSON.stringify(results));
  console.log('startup-session recovery: passed');
}

async function main() {
  const [exe, output] = process.argv.slice(2).map(p => path.resolve(p));
  assert(exe && output, 'Usage: <exe> <new-output-dir> [--recovery-only]');
  fs.mkdirSync(output);

  let requests = {};
  const server = http.createServer((req, res) => {
    requests[req.url] = (requests[req.url] || 0) + 1;
    if (req.url === '/icon.png') {
      res.writeHead(200, {'Content-Type': 'image/png'});
      return res.end(fs.readFileSync(path.join(__dirname, '../assets/chrominimum-16.png')));
    }
    if (req.url === '/pending') return; // Hold headers until browser close or closeAllConnections in finally.
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
    if (req.url === '/a') {
      res.end(`<!doctype html><link rel="icon" href="/icon.png"><title>Page A</title><style>a{display:block;margin:12px;font:20px sans-serif;width:240px;height:36px}</style><a id="b" href="/b">B</a><a id="c" href="/c">C</a>`);
    } else {
      res.end(`<!doctype html><link rel="icon" href="/icon.png"><title>Page ${req.url}</title><h1>${req.url}</h1>`);
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-startup-'));
  const results = {};
  const phases = [];

  try {
    if (process.argv.includes('--recovery-only')) {
      await testRecovery(exe, data, output, base);
      return;
    }
    // Phase 1: default blank startup, switch to 'last', open /a /b /c + settings, activate /b, close window.
    {
      const p = await launchPhase(exe, data, output, 'phase1');
      phases.push(p);
      const blank = await p.open('about:blank');
      await p.until('about:blank ready', async () => await blank.evaluate("location.href==='about:blank'&&document.readyState==='complete'"));
      await blank.call('Page.navigate', {url: `${base}/a`});
      await p.until('/a loaded', async () => await blank.evaluate(`location.href===${JSON.stringify(`${base}/a`)}&&document.readyState==='complete'&&!!document.getElementById('c')`));
      await delay(300);

      for (const id of ['b', 'c']) {
        const before = p.count('tab_created');
        await p.middleClick(blank, id);
        await p.until(`tab ${id}`, async () => p.count('tab_created') > before);
      }
      await p.open(`${base}/b`);
      const tabC = await p.open(`${base}/c`);
      await p.until('/c loaded', async () => await tabC.evaluate("document.readyState==='complete'"));

      await p.menuSettings(blank);
      const settings = await p.open('chrome://settings/chrominimum');
      const mode0 = await p.until('startupMode rendered', async () => {
        return await settings.evaluate(`(()=>{${DEEP}const g=deep('settings-chrominimum-page')?.shadowRoot?.querySelector('#startupMode');return g?.selected||null})()`);
      });
      assert.equal(mode0, 'blank');

      const beforeApi = p.count('settings_api; call=startup');
      await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('cr-radio-button[name="last"]').click()})()`);
      await p.until('startup=last saved', async () => p.count('settings_api; call=startup') > beforeApi);
      assert.match(p.last('settings_api; call=startup'), /mode=last; saved=true/);

      await p.probe(settings, 'activate:1');
      const tabB = await p.open(`${base}/b`);
      await p.until('/b visible', async () => await tabB.evaluate("document.visibilityState==='visible'"));
      await p.finish(tabB);

      const settingsFile = fs.readFileSync(path.join(data, 'shell-settings'), 'utf8');
      assert.equal(fs.statSync(path.join(data, 'last-session-icons')).size, 3 * 5152);
      const sessionFile = fs.readFileSync(path.join(data, 'last-session'), 'utf8');
      assert(settingsFile.includes('startup_mode=last'), settingsFile);
      assert(sessionFile.includes('active=1'), sessionFile);
      assert(sessionFile.includes(`${base}/a`), sessionFile);
      assert(sessionFile.includes(`${base}/b`), sessionFile);
      assert(sessionFile.includes(`${base}/c`), sessionFile);
      assert(!sessionFile.includes('chrome://settings'), sessionFile);
      // The close command used document.title. Give /b a stable saved title distinct from its live title.
      const savedB = `tab=${base}/b`;
      const record = sessionFile.split('\n').find(line => line.split('\t')[0] === savedB);
      assert(record, sessionFile);
      fs.writeFileSync(path.join(data, 'last-session'), sessionFile.replace(record, savedB + '\tSaved B'));
      results.phase1 = {mode0, sessionSaved: true};
    }

    // Phase 2: relaunch without --url -> only /b loads; /a and /c are lazy deferred tabs.
    requests = {};
    {
      const p = await launchPhase(exe, data, output, 'phase2');
      phases.push(p);
      const tabB = await p.open(`${base}/b`);
      await p.until('/b loaded', async () => await tabB.evaluate("document.readyState==='complete' && document.title==='Page /b'"));
      assert.equal(p.count('first_icons; count=3'), 1);
      const firstStrip = p.firstStrip(3, 1, 'Saved B', `${base}/b`);
      await delay(500);
      const initialPages = (await p.pages()).map(x => x.url);
      assert.deepEqual(initialPages, [`${base}/b`], 'only the active restored tab should spawn a renderer');
      assert.equal(requests['/a'] || 0, 0, '/a must not fetch before activation');
      assert.equal(requests['/c'] || 0, 0, '/c must not fetch before activation');
      assert((requests['/b'] || 0) >= 1, '/b should load actively');

      const listBefore = await p.probe(tabB, 'list');
      assert.match(listBefore, /count=3; active=Some\(1\); strip_visible=true; live=1; deferred=2/);

      // Click deferred tab 2 (/c) -> materializes and loads /c, while /a remains deferred.
      await p.probe(tabB, 'activate:2');
      const tabC = await p.open(`${base}/c`);
      await p.until('/c loaded on click', async () => await tabC.evaluate("document.readyState==='complete'&&document.visibilityState==='visible'"));
      assert((requests['/c'] || 0) >= 1, '/c must load once activated');
      assert.equal(requests['/a'] || 0, 0, '/a must still not fetch');
      const listAfter = await p.probe(tabC, 'list');
      assert.match(listAfter, /count=3; active=Some\(2\); strip_visible=true; live=2; deferred=1/);

      // A history update changes the cache key without a new document or icon.
      await tabB.evaluate("history.replaceState(null, '', '/b?changed')");
      await p.finish(tabC);
      const sessionAfter = fs.readFileSync(path.join(data, 'last-session'), 'utf8');
      assert(sessionAfter.includes('active=2'), sessionAfter);
      assert(sessionAfter.includes(`${base}/a`), 'untouched deferred tab must remain saved');
      assert(sessionAfter.includes(`${base}/b?changed`), sessionAfter);
      assert(sessionAfter.includes(`${base}/c`), sessionAfter);
      results.phase2 = {firstStrip, listBefore, listAfter, untouchedA: requests['/a'] || 0};
    }

    // Phase 3: switch to 'urls' mode, add /u1 and /u2 via settings UI, verify last-session deleted.
    requests = {};
    {
      const p = await launchPhase(exe, data, output, 'phase3');
      phases.push(p);
      const tabC = await p.open(`${base}/c`);
      await p.until('/c active', async () => await tabC.evaluate("document.readyState==='complete'"));
      await delay(400);
      await p.menuSettings(tabC);
      const settings = await p.open('chrome://settings/chrominimum');
      assert.equal(p.count('first_icons; count=3'), 1);
      await p.until('saved last-session mode loaded', () => settings.evaluate(`(()=>{${DEEP}return deep('settings-chrominimum-page')?.shadowRoot?.querySelector('#startupMode')?.selected === 'last'})()`));

      let beforeApi = p.count('settings_api; call=startup');
      await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('cr-radio-button[name="urls"]').click()})()`);
      await p.until('startup=urls saved', async () => p.count('settings_api; call=startup') > beforeApi);
      assert(!fs.existsSync(path.join(data, 'last-session-icons')));
      assert(!fs.existsSync(path.join(data, 'last-session')), 'last-session must be deleted when leaving LastSession');
      await p.until('startupUrlInput rendered', async () => await settings.evaluate(`(()=>{${DEEP}return !!deep('settings-chrominimum-page')?.shadowRoot?.querySelector('#startupUrlInput')})()`));

      // The WebUI sends the entire list. Exercise a list larger than 16 KiB
      // and make sure rejection of a malformed replacement preserves it.
      const check = await settings.evaluate(`(async () => {
        const api = 'chrominimum://settings/api/';
        const save = body => fetch(api + 'startup-urls', {method: 'POST', body});
        const mixed = await (await save(['https://', 'http://:8080/', ${JSON.stringify(base)}].join('\\n'))).json();
        const urls = Array.from({length: 48}, (_, i) =>
          ${JSON.stringify(base)} + '/long-' + i + '?' + 'x'.repeat(i === 0 ? 6000 : 1000));
        const saved = await (await save(urls.join('\\n'))).json();
        const oversized = await save('x'.repeat(132000));
        const malformed = await save(new Uint8Array([255]));
        const state = await (await fetch(api + 'state', {method: 'POST'})).json();
        const cleared = await (await save('')).json();
        return {
          mixed: mixed.startupUrls,
          complete: JSON.stringify(saved.startupUrls) === JSON.stringify(urls),
          oversized: oversized.status,
          malformed: malformed.status,
          preserved: JSON.stringify(state.startupUrls) === JSON.stringify(urls),
          cleared: cleared.startupUrls.length,
        };
      })()`);
      assert.deepEqual(check, {mixed: [base], complete: true, oversized: 413, malformed: 400, preserved: true, cleared: 0});

      for (const pathPart of ['/u1', '/u2']) {
        const expected = `${base}${pathPart}`;
        const beforeUrls = p.count('settings_api; call=startup_urls');
        await settings.evaluate(`(()=>{${DEEP}
          const r=deep('settings-chrominimum-page').shadowRoot;
          const inp=r.querySelector('#startupUrlInput');
          inp.value=${JSON.stringify(expected)};
          inp.dispatchEvent(new CustomEvent('value-changed',{detail:{value:inp.value},bubbles:true,composed:true}));
          r.querySelector('#startupUrlAdd').click();
        })()`);
        await p.until(`url ${pathPart} saved`, async () => p.count('settings_api; call=startup_urls') > beforeUrls);
        // The API log precedes the WebUI response. A second click while
        // the list is still rendering is ignored by the disabled button.
        await p.until(`url ${pathPart} rendered`, () => settings.evaluate(`(()=>{${DEEP}
          const r=deep('settings-chrominimum-page').shadowRoot;
          return !r.querySelector('#startupUrlAdd').disabled &&
              [...r.querySelectorAll('.startup-url-text')].some(el=>el.title===${JSON.stringify(expected)});
        })()`));
      }
      await p.finish(settings);
      const settingsFile = fs.readFileSync(path.join(data, 'shell-settings'), 'utf8');
      assert(settingsFile.includes('startup_mode=urls'), settingsFile);
      assert(settingsFile.includes(`startup_url=${base}/u1`), settingsFile);
      assert(settingsFile.includes(`startup_url=${base}/u2`), settingsFile);
      results.phase3 = {urlsSaved: true, requestChecks: check};
    }

    // Phase 4: relaunch in 'urls' mode -> /u1 loads actively, /u2 is deferred; switch back to 'blank' and verify.
    requests = {};
    {
      const p = await launchPhase(exe, data, output, 'phase4');
      phases.push(p);
      const tabU1 = await p.open(`${base}/u1`);
      await p.until('/u1 loaded', async () => await tabU1.evaluate("document.readyState==='complete'"));
      await delay(400);
      assert((requests['/u1'] || 0) >= 1);
      assert.equal(requests['/u2'] || 0, 0, '/u2 must remain deferred until clicked');
      const listUrls = await p.probe(tabU1, 'list');
      assert.match(listUrls, /count=2; active=Some\(0\); strip_visible=true; live=1; deferred=1/);

      await p.menuSettings(tabU1);
      const settings = await p.open('chrome://settings/chrominimum');
      // Before the state response the group still has its initial "blank" value.
      await p.until('saved URLs mode loaded', () => settings.evaluate(`(()=>{${DEEP}return deep('settings-chrominimum-page')?.shadowRoot?.querySelector('#startupMode')?.selected === 'urls'})()`));
      const beforeApi = p.count('settings_api; call=startup');
      await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('cr-radio-button[name="blank"]').click()})()`);
      await p.until('startup=blank saved', async () => p.count('settings_api; call=startup') > beforeApi);
      await p.finish(settings);
      results.phase4 = {listUrls};
    }

    // Phase 5: relaunch in 'blank' mode -> opens about:blank.
    {
      const p = await launchPhase(exe, data, output, 'phase5');
      phases.push(p);
      const blank = await p.open('about:blank');
      await p.until('blank ready', async () => await blank.evaluate("location.href==='about:blank'&&document.readyState==='complete'"));
      assert.deepEqual((await p.pages()).map(x => x.url), ['about:blank']);
      await p.finish(blank);
      results.phase5 = {blankRestored: true};
    }

    // Close the only restored tab before its first response can commit.
    if (process.platform === 'win32') {
      const url = `${base}/pending`;
      const session = `version=1\nactive=0\ntab=${url}\tSaved tab\n`;
      const sessionPath = path.join(data, 'last-session');
      fs.writeFileSync(path.join(data, 'shell-settings'), 'version=1\nstartup_mode=last\n');
      fs.writeFileSync(sessionPath, session);
      const p = await launchPhase(exe, data, output, 'pending');
      phases.push(p);
      await p.until('pending navigation', async () => requests['/pending'] && p.count('startup; stage=window_shown;'));
      const firstStrip = p.firstStrip(1, 0, 'Saved tab', url);
      await p.closePending();
      assert.equal(fs.readFileSync(sessionPath, 'utf8'), session);
      results.pending = {firstStrip, sessionPreserved: true};
    }

    const recovery = path.join(output, 'recovery');
    fs.mkdirSync(recovery);
    await testRecovery(exe, data, recovery, base);
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify({passed: true, results}, null, 2));
    console.log('startup-session: passed');
  } finally {
    for (const p of phases) p.dispose();
    server.closeAllConnections();
    server.close();
    try { fs.rmSync(data, {recursive: true, force: true}); } catch {}
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });
