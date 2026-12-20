// End-to-end test for New Tab Position (end / after_active, D063) and CEF
// appearance theme selector presence, plus shell-settings persistence.
// Uses a disposable TEMP data dir and a loopback HTTP fixture.
// Usage: node scripts/test-new-tab-position.cjs <exe> <new-output-dir>
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {observeChild, requireRunning, waitForExit, waitForTestPort} = require('./diagnose-media.cjs');

const delay = ms => new Promise(r => setTimeout(r, ms));
const DEEP = `const deep=(sel,root=document)=>{const f=root.querySelector(sel);if(f)return f;for(const e of root.querySelectorAll('*'))if(e.shadowRoot){const r=deep(sel,e.shadowRoot);if(r)return r}return null};`;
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
  return {call, evaluate, isOpen: () => socket.readyState === WebSocket.OPEN, close: () => socket.close()};
}

async function launch(exe, data, output, name, url) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHROMINIMUM_')));
  env.CHROMINIMUM_DATA_DIR = data;
  const portFile = path.join(data, 'profile-smoke', 'DevToolsActivePort');
  if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  const smokePath = path.join(data, 'smoke.log');
  const logStart = fs.existsSync(smokePath) ? fs.readFileSync(smokePath, 'utf8').length : 0;

  const child = spawn(
    exe,
    ['--smoke-test', '--test-cdp', '--test-tabs', '--test-menu', `--url=${url}`],
    {env, stdio: 'ignore'}
  );
  const state = observeChild(child);
  const sockets = new Map();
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
  const connectPage = async target => {
    const existing = sockets.get(target.id);
    if (existing && existing.isOpen()) return existing;
    const s = await connect(target.webSocketDebuggerUrl);
    sockets.set(target.id, s);
    return s;
  };
  const open = async url => {
    const target = await until(`page ${url}`, async () => (await pages()).find(p => p.url === url || p.url.startsWith(url)));
    return connectPage(target);
  };
  const visiblePage = async preferred => {
    if (preferred && preferred.isOpen() && await preferred.evaluate('document.visibilityState').catch(() => '') === 'visible') {
      return preferred;
    }
    for (const s of sockets.values()) {
      if (s.isOpen() && await s.evaluate('document.visibilityState').catch(() => '') === 'visible') {
        return s;
      }
    }
    for (const target of await pages()) {
      const s = await connectPage(target).catch(() => null);
      if (s && s.isOpen() && await s.evaluate('document.visibilityState').catch(() => '') === 'visible') {
        return s;
      }
    }
    return preferred;
  };
  let seq = 0;
  const probe = async (page, command) => {
    const before = count('tabs_probe');
    const target = await visiblePage(page);
    await target.evaluate(`document.title=${JSON.stringify(`ChroMinimum test tabs ${command}#${++seq}`)}`);
    await until(`probe ${command}`, async () => count('tabs_probe') > before, 5000);
    return last('tabs_probe');
  };
  const middleClick = async (page, id) => {
    await page.evaluate("if (!window.__l) { window.__l = 1; window.__downs = 0; addEventListener('mousedown', () => window.__downs++, true); } true");
    const box = await page.evaluate(`(()=>{const r=document.getElementById('${id}').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
    const e = {x: box[0], y: box[1], button: 'middle', clickCount: 1};
    const before = await page.evaluate('window.__downs');
    for (let a = 0; a < 5; a++) {
      await page.call('Page.bringToFront');
      await delay(150);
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
  const menuSettings = async page => {
    const before = count('menu_command');
    for (let i = 0; ; i++) {
      const target = await visiblePage(page);
      await target.evaluate(`document.title=${JSON.stringify(`ChroMinimum test menu run:32#${++seq}`)}`);
      try { await until('menu command', async () => count('menu_command') > before, 3000); break; }
      catch (e) { if (i === 3) throw e; }
    }
  };
  const cleanup = () => {
    for (const s of sockets.values()) { try { s.close(); } catch {} }
    sockets.clear();
    if (!state.finished) { try { child.kill(); } catch {} }
    state.detach();
    fs.writeFileSync(path.join(output, `smoke-${name}.log`), log().join('\n') + '\n');
  };
  const finish = async activePage => {
    try {
      await probe(activePage, 'close_window');
      assert.equal(await waitForExit(state, 20000), 0);
      assert(log().includes('shutdown_complete'), `${name}: missing shutdown_complete`);
    } finally {
      cleanup();
    }
  };
  return {pages, until, open, probe, middleClick, menuSettings, count, last, finish, cleanup};
}

async function openAndWaitSettings(p, page) {
  await p.menuSettings(page);
  const settings = await p.open('chrome://settings/chrominimum');
  await p.until('tabsSection ready', async () => await settings.evaluate(`(()=>{${DEEP}const sr=deep('settings-chrominimum-page')?.shadowRoot;return !!(sr&&sr.querySelector('#newTabPosition')&&sr.querySelector('#tabsSection')&&sr.querySelector('#version')?.textContent?.trim())})()`));
  return settings;
}

async function main() {
  const [exe, output] = process.argv.slice(2).map(p => path.resolve(p));
  assert(exe && output, 'Usage: <exe> <new-output-dir>');
  fs.mkdirSync(output);

  const server = await listenSafe((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
    if (req.url === '/p1') {
      res.end(`<!doctype html><title>P1</title><style>a{display:block;margin:10px;font:20px sans-serif;width:200px;height:34px}</style>
        <a id="p2" href="/p2">P2</a><a id="p3" href="/p3">P3</a><a id="bg" href="/bg">BG</a>`);
    } else {
      res.end(`<!doctype html><title>${req.url}</title><h1>${req.url}</h1>`);
    }
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-new-tab-pos-'));
  const results = {};

  try {
    // Phase 1: default 'end', verify CEF appearance theme selector intact, switch to 'after_active',
    // verify new tab, pinned clamping, and background middle-click insertion.
    {
      const p = await launch(exe, data, output, 'phase1', `${base}/p1`);
      try {
        const p1 = await p.open(`${base}/p1`);
        await p.until('/p1 ready', async () => await p1.evaluate("document.readyState==='complete'&&!!document.getElementById('bg')"));
        await delay(200);

        for (const id of ['p2', 'p3']) {
          const before = p.count('tab_created');
          await p.middleClick(p1, id);
          await p.until(`tab ${id}`, async () => p.count('tab_created') > before);
        }
        await p.open(`${base}/p2`);
        await p.open(`${base}/p3`);

        let settings = await openAndWaitSettings(p, p1);
        const defaultSelected = await settings.evaluate(`(()=>{${DEEP}return deep('settings-chrominimum-page').shadowRoot.querySelector('#newTabPosition').selected})()`);
        assert.equal(defaultSelected, 'end');

        // Confirm CEF appearance theme selector remains intact and visible.
        await settings.call('Page.navigate', {url: 'chrome://settings/appearance'});
        const colorSchemeVisible = await p.until('colorSchemeModeSelect visible', async () =>
          await settings.evaluate(`(()=>{${DEEP}const s=deep('#colorSchemeModeSelect');return !!(s&&!s.hidden&&s.offsetParent!==null)})()`)
        );
        assert.equal(colorSchemeVisible, true);

        let beforeClosed = p.count('tab_closed');
        await p.probe(settings, 'close:3');
        await p.until('settings closed', async () => p.count('tab_closed') > beforeClosed);
        settings.close();

        // With default 'end', opening from tab 0 appends at the end.
        await p.probe(p1, 'activate:0');
        await p.until('/p1 active', async () => await p1.evaluate("document.visibilityState==='visible'"));
        let beforeCreated = p.count('tab_created');
        await p.probe(p1, 'new');
        await p.until('blank appended', async () => p.count('tab_created') > beforeCreated);
        let blank = await p.open('about:blank');
        await p.until('blank active', async () => await blank.evaluate("location.href==='about:blank'&&document.visibilityState==='visible'"));
        const orderEnd = await p.probe(blank, 'list');
        assert.match(orderEnd, /count=4; active=Some\(3\);.*order=N:.*\/p1,N:.*\/p2,N:.*\/p3,N:about:blank/);

        beforeClosed = p.count('tab_closed');
        await p.probe(blank, 'close:3');
        await p.until('blank closed', async () => p.count('tab_closed') > beforeClosed);
        blank.close();

        // Switch to 'after_active'.
        settings = await openAndWaitSettings(p, p1);
        const beforeApi = p.count('settings_api; call=new_tab_position');
        await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#newTabPosition cr-radio-button[name="after_active"]').click()})()`);
        await p.until('new_tab_position saved', async () => p.count('settings_api; call=new_tab_position') > beforeApi);
        const statusSaved = await p.until('status text', async () => await settings.evaluate(`(()=>{${DEEP}return deep('settings-chrominimum-page').shadowRoot.querySelector('#newTabPositionStatus').textContent.trim()})()`));
        assert(statusSaved.length > 0, 'status text must not be empty');
        const fileAfter = fs.readFileSync(path.join(data, 'shell-settings'), 'utf8');
        assert(fileAfter.includes('new_tab_position=after_active'), fileAfter);

        beforeClosed = p.count('tab_closed');
        await p.probe(settings, 'close:3');
        await p.until('settings closed 2', async () => p.count('tab_closed') > beforeClosed);
        settings.close();

        // With 'after_active', opening from tab 0 (/p1) inserts at index 1.
        await p.probe(p1, 'activate:0');
        await p.until('/p1 active 2', async () => await p1.evaluate("document.visibilityState==='visible'"));
        beforeCreated = p.count('tab_created');
        await p.probe(p1, 'new');
        await p.until('blank inserted after active', async () => p.count('tab_created') > beforeCreated);
        blank = await p.open('about:blank');
        await p.until('blank active 2', async () => await blank.evaluate("location.href==='about:blank'&&document.visibilityState==='visible'"));
        const orderAfterActive = await p.probe(blank, 'list');
        assert.match(orderAfterActive, /count=4; active=Some\(1\);.*order=N:.*\/p1,N:about:blank,N:.*\/p2,N:.*\/p3/);

        beforeClosed = p.count('tab_closed');
        await p.probe(blank, 'close:1');
        await p.until('blank closed 2', async () => p.count('tab_closed') > beforeClosed);
        blank.close();

        // Pin /p1 and activate it -> new tab inserts at index 1 (first unpinned slot).
        await p.probe(p1, 'pin:0');
        await p.probe(p1, 'activate:0');
        await p.until('/p1 active 3', async () => await p1.evaluate("document.visibilityState==='visible'"));
        beforeCreated = p.count('tab_created');
        await p.probe(p1, 'new');
        await p.until('blank inserted after pinned', async () => p.count('tab_created') > beforeCreated);
        blank = await p.open('about:blank');
        await p.until('blank active 3', async () => await blank.evaluate("location.href==='about:blank'&&document.visibilityState==='visible'"));
        const orderAfterPinned = await p.probe(blank, 'list');
        assert.match(orderAfterPinned, /count=4; active=Some\(1\);.*pinned=1; order=P:.*\/p1,N:about:blank,N:.*\/p2,N:.*\/p3/);

        beforeClosed = p.count('tab_closed');
        await p.probe(blank, 'close:1');
        await p.until('blank closed 3', async () => p.count('tab_closed') > beforeClosed);
        blank.close();
        await p.probe(p1, 'unpin:0');

        // Background middle-click link from /p1 (index 0) inserts /bg at index 1.
        await p.probe(p1, 'activate:0');
        await p.until('/p1 active 4', async () => await p1.evaluate("document.visibilityState==='visible'"));
        beforeCreated = p.count('tab_created');
        await p.middleClick(p1, 'bg');
        await p.until('/bg created', async () => p.count('tab_created') > beforeCreated);
        await p.open(`${base}/bg`);
        const orderMiddleClick = await p.probe(p1, 'list');
        assert.match(orderMiddleClick, /count=4; active=Some\(0\);.*order=N:.*\/p1,N:.*\/bg,N:.*\/p2,N:.*\/p3/);

        await p.finish(p1);
        results.phase1 = {defaultSelected, orderEnd, orderAfterActive, orderAfterPinned, orderMiddleClick};
      } finally {
        p.cleanup();
      }
    }

    // Phase 2: persistence across restart, then reset back to 'end'.
    {
      const p = await launch(exe, data, output, 'phase2', `${base}/p1`);
      try {
        const p1 = await p.open(`${base}/p1`);
        await p.until('/p1 ready phase2', async () => await p1.evaluate("document.readyState==='complete'&&!!document.getElementById('p2')"));
        await p1.call('Page.bringToFront');
        await p.until('/p1 focused after restart', () => p1.evaluate("document.visibilityState==='visible' && document.hasFocus()"));

        let beforeCreated = p.count('tab_created');
        await p.probe(p1, 'new');
        await p.until('tab p2 phase2', async () => p.count('tab_created') > beforeCreated);
        const p2 = await p.open('about:blank');
        await p2.call('Page.navigate', {url: `${base}/p2`});
        await p.until('/p2 loaded phase2', async () => await p2.evaluate(`location.href===${JSON.stringify(`${base}/p2`)}&&document.readyState==='complete'`));
        // Page.navigate bypasses the address bar, which can still own focus on a new tab.
        await p.until('/p2 visible phase2', () => p2.evaluate("document.visibilityState==='visible'"));
        if (!await p2.evaluate('document.hasFocus()')) {
          for (const type of ['mousePressed', 'mouseReleased']) {
            await p2.call('Input.dispatchMouseEvent', {type, x: 100, y: 100, button: 'left', clickCount: 1});
          }
        }
        await p.until('/p2 active phase2', () => p2.evaluate("document.visibilityState==='visible' && document.hasFocus()"));

        await p.probe(p2, 'activate:0');
        await p.until('/p1 active before settings phase2', async () => await p1.evaluate("document.visibilityState==='visible'"));
        const settings = await openAndWaitSettings(p, p1);
        const persisted = await settings.evaluate(`(()=>{${DEEP}return deep('settings-chrominimum-page').shadowRoot.querySelector('#newTabPosition').selected})()`);
        assert.equal(persisted, 'after_active');

        let beforeClosed = p.count('tab_closed');
        await p.probe(settings, 'close:1');
        await p.until('settings closed phase2', async () => p.count('tab_closed') > beforeClosed);
        settings.close();

        await p.probe(p1, 'activate:0');
        await p.until('/p1 active phase2', async () => await p1.evaluate("document.visibilityState==='visible'"));
        beforeCreated = p.count('tab_created');
        await p.probe(p1, 'new');
        await p.until('blank inserted phase2', async () => p.count('tab_created') > beforeCreated);
        let blank = await p.open('about:blank');
        await p.until('blank active phase2', async () => await blank.evaluate("location.href==='about:blank'&&document.visibilityState==='visible'"));
        const orderPersisted = await p.probe(blank, 'list');
        assert.match(orderPersisted, /count=3; active=Some\(1\);.*order=N:.*\/p1,N:about:blank,N:.*\/p2/);

        beforeClosed = p.count('tab_closed');
        await p.probe(blank, 'close:1');
        await p.until('blank closed phase2', async () => p.count('tab_closed') > beforeClosed);
        blank.close();

        // Switch back to 'end' from /p1 (index 0), so settings2 opens at index 1.
        await p.probe(p1, 'activate:0');
        await p.until('/p1 active before settings2', async () => await p1.evaluate("document.visibilityState==='visible'"));
        const settings2 = await openAndWaitSettings(p, p1);
        const beforeApi2 = p.count('settings_api; call=new_tab_position');
        await settings2.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#newTabPosition cr-radio-button[name="end"]').click()})()`);
        await p.until('new_tab_position reset', async () => p.count('settings_api; call=new_tab_position') > beforeApi2);
        const fileReset = fs.readFileSync(path.join(data, 'shell-settings'), 'utf8');
        assert(!fileReset.includes('new_tab_position='), fileReset);

        beforeClosed = p.count('tab_closed');
        await p.probe(settings2, 'close:1');
        await p.until('settings2 closed phase2', async () => p.count('tab_closed') > beforeClosed);
        settings2.close();

        await p.probe(p1, 'activate:0');
        await p.until('/p1 active phase2 end', async () => await p1.evaluate("document.visibilityState==='visible'"));
        beforeCreated = p.count('tab_created');
        await p.probe(p1, 'new');
        await p.until('blank appended phase2', async () => p.count('tab_created') > beforeCreated);
        blank = await p.open('about:blank');
        await p.until('blank active phase2 end', async () => await blank.evaluate("location.href==='about:blank'&&document.visibilityState==='visible'"));
        const orderReset = await p.probe(blank, 'list');
        assert.match(orderReset, /count=3; active=Some\(2\);.*order=N:.*\/p1,N:.*\/p2,N:about:blank/);

        await p.finish(blank);
        results.phase2 = {persisted, orderPersisted, orderReset};
      } finally {
        p.cleanup();
      }
    }

    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify({passed: true, results}, null, 2));
    console.log('new-tab-position: passed');
  } finally {
    server.closeAllConnections();
    server.close();
    try { fs.rmSync(data, {recursive: true, force: true}); } catch {}
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });
