// End-to-end test for Windows default browser section, Default Apps dry-run API,
// and single-instance relaunch opening an external link as a foreground tab in
// the existing tabbed window (D060). Uses a disposable TEMP data dir and a
// loopback HTTP fixture.
// Usage: node scripts/test-default-browser.cjs <exe> <new-output-dir>
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {observeChild, requireRunning, waitForExit} = require('./diagnose-media.cjs');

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
  return {call, evaluate, close: () => socket.close()};
}

async function main() {
  const [exe, output] = process.argv.slice(2).map(p => path.resolve(p));
  assert(exe && output, 'Usage: <exe> <new-output-dir>');
  fs.mkdirSync(output);

  const server = await listenSafe((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end(`<!doctype html><title>${u.pathname}</title><main>${u.pathname}</main>`);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-default-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHROMINIMUM_')));
  env.CHROMINIMUM_DATA_DIR = data;

  const portFile = path.join(data, 'profile-smoke', 'DevToolsActivePort');
  const smokePath = path.join(data, 'smoke.log');
  const sockets = [];
  const children = [];
  const results = {};

  const child = spawn(
    exe,
    ['--smoke-test', '--test-cdp', '--test-tabs', '--test-menu', `--url=${base}/`],
    {env, stdio: 'ignore'}
  );
  const state = observeChild(child);
  children.push({child, state});

  const log = () => fs.existsSync(smokePath) ? fs.readFileSync(smokePath, 'utf8').split(/\r?\n/) : [];
  const count = prefix => log().filter(l => l.startsWith(prefix)).length;
  const last = prefix => log().filter(l => l.startsWith(prefix)).at(-1);

  const until = async (what, test, ms = 20000) => {
    for (let t = 0; t < ms; t += 100) {
      requireRunning(state);
      try {
        const v = await test();
        if (v) return v;
      } catch {}
      await delay(100);
    }
    throw Error(`timed out: ${what}`);
  };

  let seq = 0;
  const probe = async (page, command) => {
    const before = count('tabs_probe');
    await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test tabs ${command}#${++seq}`)}`);
    await until(`probe ${command}`, () => count('tabs_probe') > before, 5000);
    return last('tabs_probe');
  };
  const menuSettings = async page => {
    const before = count('menu_command');
    for (let i = 0; ; i++) {
      await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test menu run:32#${++seq}`)}`);
      try { await until('menu command', () => count('menu_command') > before, 3000); break; }
      catch (e) { if (i === 3) throw e; }
    }
  };

  const dispose = () => {
    for (const s of sockets) { try { s.close(); } catch {} }
    for (const entry of children) {
      if (!entry.state.finished) { try { entry.child.kill(); } catch {} }
      entry.state.detach();
    }
    if (fs.existsSync(smokePath)) {
      try { fs.copyFileSync(smokePath, path.join(output, 'smoke.log')); } catch {}
    }
  };

  try {
    for (let i = 0; !fs.existsSync(portFile) && i < 1200; i++) {
      requireRunning(state);
      await delay(100);
    }
    const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
    const pages = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter(p => p.type === 'page');
    const open = async targetUrl => {
      const target = await until(`page ${targetUrl}`, async () => (await pages()).find(p => p.url === targetUrl || p.url.startsWith(targetUrl)));
      const s = await connect(target.webSocketDebuggerUrl);
      sockets.push(s);
      return s;
    };

    const main = await open(`${base}/`);
    await until('fixture ready', async () => await main.evaluate("document.readyState==='complete'"));
    await delay(400);

    // 1. Open settings section and inspect default-browser card.
    await menuSettings(main);
    const settings = await open('chrome://settings/chrominimum');
    const sectionUi = await until('default browser section', async () => await settings.evaluate(`(()=>{${DEEP}
      const root=deep('settings-chrominimum-page')?.shadowRoot;
      const section=root?.querySelector('#defaultBrowserSection');
      const label=root?.querySelector('#defaultBrowserLabel')?.textContent?.trim()??'';
      const hint=root?.querySelector('#defaultBrowserHint')?.textContent?.trim()??'';
      const btn=root?.querySelector('#defaultBrowserOpen');
      return !!section && label.length>0 && label!=='…' && !btn?.disabled && {status:section.id,label,hint,disabled:!!btn?.disabled};
    })()`));
    assert.equal(sectionUi.disabled, false, 'default browser button must be enabled on Windows');
    assert(sectionUi.hint.length > 0, 'default browser hint must be non-empty');
    results.sectionUi = sectionUi;

    // 2. Click "Открыть приложения по умолчанию" (smoke dry-run avoids launching Windows Settings UI).
    const openBefore = count('settings_api; call=default_browser_open');
    await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#defaultBrowserOpen').click()})()`);
    await until('default_browser_open logged', () => count('settings_api; call=default_browser_open') > openBefore);
    const openLine = last('settings_api; call=default_browser_open');
    assert(openLine.includes('opened=true; dry_run=true; uri=ms-settings:defaultapps'), openLine);
    results.openCall = openLine;

    // 3. Relaunch with an external URL while running -> opens foreground tab in existing window.
    const tabCreatedBefore = count('tab_created;');
    const relaunch = spawn(exe, ['--smoke-test', `--url=${base}/relaunch-link`], {env, stdio: 'ignore'});
    const relaunchState = observeChild(relaunch);
    children.push({child: relaunch, state: relaunchState});
    assert.equal(await waitForExit(relaunchState, 20000), 0, 'relaunch process must exit cleanly after handoff');

    await until('app_relaunch_tab', () => count('app_relaunch_tab') >= 1);
    await until('tab_created for relaunch', () => count('tab_created;') > tabCreatedBefore);
    assert.equal(count('toolbar_created'), 1, 'relaunch must reuse the existing tabbed window');
    const createdLine = last('tab_created;');
    assert.equal(createdLine, 'tab_created; background=false; count=3', createdLine);

    const relaunchTab = await open(`${base}/relaunch-link`);
    await until('relaunch url loaded', async () => await relaunchTab.evaluate("document.readyState==='complete'"));
    const stripAfter = await probe(relaunchTab, 'list');
    assert.match(stripAfter, /count=3; active=Some\(2\); strip_visible=true; live=3; deferred=0/);
    results.relaunch = {createdLine, stripAfter};

    // 4. Close cleanly.
    await probe(relaunchTab, 'close_window');
    assert.equal(await waitForExit(state, 20000), 0);
    assert(log().includes('shutdown_complete'), 'missing shutdown_complete');
    results.shutdown = true;
  } finally {
    dispose();
    server.close();
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify({passed: Boolean(results.shutdown), results}, null, 2));
  }
  console.log('default-browser: passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
