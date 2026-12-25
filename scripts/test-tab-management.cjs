// End-to-end test for tab pinning (with D058 persistence), in-window tab
// reordering, tab context menu, and pinned-only session preservation.
// Usage: node scripts/test-tab-management.cjs <exe> <new-output-dir>
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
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
    if (socket.readyState !== WebSocket.OPEN) {
      return reject(Error(`socket closed (${method})`));
    }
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
  return {call, evaluate, isOpen: () => socket.readyState === WebSocket.OPEN, close: () => socket.close()};
}

async function launch(exe, data, output, name, extraArgs = []) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHROMINIMUM_')));
  env.CHROMINIMUM_DATA_DIR = data;
  const portFile = path.join(data, 'profile-smoke', 'DevToolsActivePort');
  if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  const smokePath = path.join(data, 'smoke.log');
  const logStart = fs.existsSync(smokePath) ? fs.readFileSync(smokePath, 'utf8').length : 0;

  const child = spawn(exe, ['--smoke-test', '--test-cdp', '--test-tabs', '--test-menu', ...extraArgs], {env, stdio: 'ignore'});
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
  let seq = 0;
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

async function main() {
  const [exe, output] = process.argv.slice(2).map(p => path.resolve(p));
  assert(exe && output, 'Usage: <exe> <new-output-dir>');
  fs.mkdirSync(output);

  let requests = {};
  const server = http.createServer((req, res) => {
    requests[req.url] = (requests[req.url] || 0) + 1;
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
    if (req.url === '/') {
      res.end(`<!doctype html><title>Home</title><style>a{display:block;margin:10px;font:20px sans-serif;width:240px;height:34px}</style>
        <a id="one" href="/one">One</a><a id="two" href="/two">Two</a><a id="three" href="/three">Three</a>`);
    } else if (req.url === '/one') {
      res.end(`<!doctype html><title>One</title><style>a{display:block;margin:10px;font:20px sans-serif;width:240px;height:34px}</style>
        <a id="four" href="/four">Four</a>`);
    } else {
      res.end(`<!doctype html><title>Page ${req.url}</title><h1>${req.url}</h1>`);
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-tab-mgmt-'));
  const results = {};

  try {
    // Phase 1: live pinning, group clamping, move, context menu items & actions, and saving session.
    {
      const p = await launch(exe, data, output, 'phase1');
      try {
      const home = await p.open('about:blank');
      await p.until('about:blank ready', async () => await home.evaluate("location.href==='about:blank'&&document.readyState==='complete'"));
      await home.call('Page.navigate', {url: `${base}/`});
      await p.until('home ready', async () => await home.evaluate(`location.href===${JSON.stringify(`${base}/`)}&&document.readyState==='complete'&&!!document.getElementById('three')`));
      await delay(300);

      for (const id of ['one', 'two', 'three']) {
        const before = p.count('tab_created');
        await p.middleClick(home, id);
        await p.until(`tab ${id}`, async () => p.count('tab_created') > before);
      }
      const one = await p.open(`${base}/one`);
      await p.open(`${base}/two`);
      const three = await p.open(`${base}/three`);
      await p.until('three ready', async () => await three.evaluate("document.readyState==='complete'"));

      // Context menu on normal tab 0 (/): all items enabled.
      await p.probe(home, 'ctx_menu:0');
      const menuNormal = p.last('tabs_ctx_menu');
      assert(menuNormal.includes('1:true:Новая вкладка справа'), menuNormal);
      assert(menuNormal.includes('2:true:Обновить'), menuNormal);
      assert(menuNormal.includes('3:true:Дублировать'), menuNormal);
      assert(menuNormal.includes('4:true:Закрепить вкладку'), menuNormal);
      assert(menuNormal.includes('5:true:Выключить звук вкладки'), menuNormal);
      assert(menuNormal.includes('6:true:Закрыть вкладку'), menuNormal);
      assert(menuNormal.includes('7:true:Закрыть другие вкладки'), menuNormal);
      assert(menuNormal.includes('8:true:Закрыть вкладки справа'), menuNormal);

      // Pin tab 2 (/two) via context menu, then pin tab 3 (/three).
      await p.probe(home, 'ctx:2:4');
      let list = await p.probe(home, 'list');
      assert.match(list, /count=4;.*pinned=1; order=P:.*\/two,N:.*\/,N:.*\/one,N:.*\/three/);

      await p.probe(home, 'pin:3');
      list = await p.probe(home, 'list');
      assert.match(list, /count=4;.*pinned=2; order=P:.*\/two,P:.*\/three,N:.*\/,N:.*\/one/);

      await p.probe(home, 'ctx_menu:0');
      const menuPinned = p.last('tabs_ctx_menu');
      assert(menuPinned.includes('4:true:Открепить вкладку'), menuPinned);

      // Reorder within groups and verify group-boundary clamping.
      await p.probe(home, 'move:0:1');
      list = await p.probe(home, 'list');
      assert.match(list, /order=P:.*\/three,P:.*\/two,N:.*\/,N:.*\/one/);

      await p.probe(home, 'move:0:3');
      list = await p.probe(home, 'list');
      assert.match(list, /order=P:.*\/two,P:.*\/three,N:.*\/,N:.*\/one/, 'pinned tab must clamp inside pinned group');

      await p.probe(home, 'move:3:0');
      list = await p.probe(home, 'list');
      assert.match(list, /order=P:.*\/two,P:.*\/three,N:.*\/one,N:.*\/$/, 'normal tab must clamp inside normal group');

      // New tab to the right of index 2 (/one) -> inserted at index 3 as about:blank.
      let beforeCreated = p.count('tab_created');
      await p.probe(home, 'ctx:2:1');
      await p.until('blank created', async () => p.count('tab_created') > beforeCreated);
      const blank = await p.open('about:blank');
      await p.until('blank active', async () => await blank.evaluate("location.href==='about:blank'"));
      list = await p.probe(blank, 'list');
      assert.match(list, /count=5; active=Some\(3\);.*order=P:.*\/two,P:.*\/three,N:.*\/one,N:about:blank,N:.*\/$/);

      await p.probe(blank, 'ctx_menu:3');
      const menuBlank = p.last('tabs_ctx_menu');
      assert(menuBlank.includes('2:false:Обновить'), menuBlank);
      assert(menuBlank.includes('3:false:Дублировать'), menuBlank);

      let beforeClosed = p.count('tab_closed');
      await p.probe(blank, 'close:3');
      await p.until('blank closed', async () => p.count('tab_closed') > beforeClosed);
      blank.close();

      // Duplicate /one (index 2) -> opens copy at index 3.
      beforeCreated = p.count('tab_created');
      await p.probe(home, 'ctx:2:3');
      await p.until('duplicate created', async () => p.count('tab_created') > beforeCreated);
      await p.until('duplicate loaded', async () => (await p.pages()).filter(pg => pg.url === `${base}/one`).length === 2);
      list = await p.probe(home, 'list');
      assert.match(list, /count=5;.*order=P:.*\/two,P:.*\/three,N:.*\/one,N:.*\/one,N:.*\/$/);

      // Mute / unmute tab 2 (/one).
      await p.probe(home, 'activate:2');
      await p.until('/one active', async () => await one.evaluate("document.visibilityState==='visible'"));
      await p.probe(one, 'ctx:2:5');
      assert.match(p.last('tab_muted'), /muted=true/);
      await p.probe(one, 'ctx_menu:2');
      assert(p.last('tabs_ctx_menu').includes('5:true:Включить звук вкладки'));
      // Chrome unmutes on navigation; the tab must stay muted in the background too.
      await p.probe(one, 'activate:4');
      await p.until('/ active', async () => await home.evaluate("document.visibilityState==='visible'"));
      const oneLoads = requests['/one'];
      await one.call('Page.reload');
      await p.until('/one reloaded', async () => requests['/one'] > oneLoads && await one.evaluate("document.readyState==='complete'").catch(() => false));
      await delay(500);
      await p.probe(home, 'ctx_menu:2');
      assert(p.last('tabs_ctx_menu').includes('5:true:Включить звук вкладки'), 'mute must survive a background navigation');
      await p.probe(home, 'activate:2');
      await p.until('/one active again', async () => await one.evaluate("document.visibilityState==='visible'"));
      await p.probe(one, 'ctx:2:5');
      assert.match(p.last('tab_muted'), /muted=false/);

      // Close tabs to the right of index 2 (/one): closes duplicate /one and /.
      beforeClosed = p.count('tab_closed');
      await p.probe(one, 'ctx:2:8');
      await p.until('right closed', async () => p.count('tab_closed') >= beforeClosed + 2);
      list = await p.probe(one, 'list');
      assert.match(list, /count=3;.*pinned=2; order=P:.*\/two,P:.*\/three,N:.*\/one/);

      // Open /four from /one, then test "Close other tabs" on /one -> pinned tabs stay, /four closes.
      beforeCreated = p.count('tab_created');
      await p.middleClick(one, 'four');
      await p.until('/four created', async () => p.count('tab_created') > beforeCreated);
      await p.open(`${base}/four`);
      beforeClosed = p.count('tab_closed');
      await p.probe(one, 'ctx:2:7');
      await p.until('other normal tab closed', async () => p.count('tab_closed') > beforeClosed);
      list = await p.probe(one, 'list');
      assert.match(list, /count=3;.*pinned=2; order=P:.*\/two,P:.*\/three,N:.*\/one/);

      // Closing a pinned tab via context menu works normally.
      beforeClosed = p.count('tab_closed');
      await p.probe(one, 'ctx:0:6');
      await p.until('pinned tab closed', async () => p.count('tab_closed') > beforeClosed);
      list = await p.probe(one, 'list');
      assert.match(list, /count=2;.*pinned=1; order=P:.*\/three,N:.*\/one/);

      // Unpin /three, pin /one -> [P:/one, N:/three]. Then enable startup_mode=last.
      await p.probe(one, 'unpin:0');
      await p.probe(one, 'pin:1');
      list = await p.probe(one, 'list');
      assert.match(list, /count=2;.*pinned=1; order=P:.*\/one,N:.*\/three/);

      await p.menuSettings(one);
      const settings = await p.open('chrome://settings/chrominimum');
      await p.until('settings ready', async () => await settings.evaluate(`(()=>{${DEEP}return !!deep('settings-chrominimum-page')?.shadowRoot?.querySelector('#startupMode')})()`));
      const beforeApi = p.count('settings_api; call=startup');
      await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('cr-radio-button[name="last"]').click()})()`);
      await p.until('startup=last saved', async () => p.count('settings_api; call=startup') > beforeApi);
      await p.probe(settings, 'activate:1');
      await p.until('/three active', async () => await three.evaluate("document.visibilityState==='visible'"));
      await p.finish(three);
      results.phase1 = {list};
      } finally { p.cleanup(); }
    }

    // Phase 2: relaunch without --url -> pinned /one is deferred (0 HTTP fetches), /three is live;
    // closing /three must preserve the pinned slot without sharing /three's browsing context.
    const sessionBefore = fs.readFileSync(path.join(data, 'last-session'), 'utf8');
    assert(sessionBefore.includes(`pin=${base}/one`), sessionBefore);
    assert(sessionBefore.includes(`tab=${base}/three`), sessionBefore);
    assert(sessionBefore.includes('active=1'), sessionBefore);

    for (const [phase, command] of [['phase2', 'close:1'], ['others', 'ctx:0:7'], ['right', 'ctx:0:8']]) {
      requests = {};
      if (phase !== 'phase2') fs.writeFileSync(path.join(data, 'last-session'), sessionBefore);
      const p = await launch(exe, data, output, phase);
      try {
      const three = await p.open(`${base}/three`);
      await p.until('/three loaded', async () => await three.evaluate("document.readyState==='complete'"));
      await delay(400);
      assert.equal(requests['/one'] || 0, 0, 'deferred pinned tab must not fetch before activation');
      assert((requests['/three'] || 0) >= 1);

      const listInitial = await p.probe(three, 'list');
      assert.match(listInitial, /count=2; active=Some\(1\); strip_visible=true; live=1; deferred=1; pinned=1; order=P:.*\/one,N:.*\/three/);

      // Deferred pinned tab context menu: reload/duplicate/unpin/close enabled, mute disabled.
      await p.probe(three, 'ctx_menu:0');
      const menuDeferred = p.last('tabs_ctx_menu');
      assert(menuDeferred.includes('2:true:Обновить'), menuDeferred);
      assert(menuDeferred.includes('3:true:Дублировать'), menuDeferred);
      assert(menuDeferred.includes('4:true:Открепить вкладку'), menuDeferred);
      assert(menuDeferred.includes('5:false:Выключить звук вкладки'), menuDeferred);

      await three.evaluate("sessionStorage.setItem('only-three','private-to-three')");
      await p.probe(three, 'ctx:1:5');
      assert.match(p.last('tab_muted'), /muted=true/);
      const beforeClosed = p.count('tab_closed');
      await p.probe(three, command);
      await p.until('old tab closed', async () => p.count('tab_closed') > beforeClosed);
      const one = await p.open(`${base}/one`);
      await p.until('/one active', async () => await one.evaluate("!document.hidden && document.readyState==='complete'"));
      const listAfter = await p.probe(one, 'list');
      assert.match(listAfter, /count=1; active=Some\(0\); strip_visible=true; live=1; deferred=0; pinned=1; order=P:.*\/one/);
      const {entries} = await one.call('Page.getNavigationHistory');
      await p.probe(one, 'ctx_menu:0');
      const isolated = {
        storage: await one.evaluate("sessionStorage.getItem('only-three')"),
        previousTabInHistory: entries.some(e => e.url === `${base}/three`),
        muted: p.last('tabs_ctx_menu').includes('5:true:Включить звук вкладки'),
      };
      console.log(phase, isolated);
      assert.deepEqual(isolated, {storage:null, previousTabInHistory:false, muted:false});
      assert.equal(requests['/one'], 1);

      await p.finish(one);
      const sessionPinnedOnly = fs.readFileSync(path.join(data, 'last-session'), 'utf8');
      assert(sessionPinnedOnly.includes('active=0'), sessionPinnedOnly);
      assert(sessionPinnedOnly.includes(`pin=${base}/one`), 'pinned-only session must be saved');
      assert(!sessionPinnedOnly.includes('tab='), sessionPinnedOnly);
      results[phase] = {listInitial, listAfter, isolated};
      } finally { p.cleanup(); }
    }

    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify({passed: true, results}, null, 2));
    console.log('tab-management: passed');
  } finally {
    server.closeAllConnections();
    server.close();
    try { fs.rmSync(data, {recursive: true, force: true}); } catch {}
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });
