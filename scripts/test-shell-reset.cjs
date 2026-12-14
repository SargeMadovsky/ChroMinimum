// End-to-end test for Shell Settings Reset (D064): confirmation dialog,
// Cancel safety, atomic removal of shell-settings / last-session / window-size,
// immediate in-memory cache reset, Chromium profile preservation, and
// persistence after clean window close + restart.
// Usage: node scripts/test-shell-reset.cjs <exe> <new-output-dir>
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

  for (let i = 0; !fs.existsSync(portFile) && i < 1200; i++) {
    requireRunning(state);
    await delay(100);
  }
  const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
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
  const open = async targetUrl => {
    const target = await until(`page ${targetUrl}`, async () => (await pages()).find(p => p.url === targetUrl || p.url.startsWith(targetUrl)));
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
  return {until, open, probe, menuSettings, count, last, finish, cleanup};
}

async function openAndWaitSettings(p, page) {
  await p.menuSettings(page);
  const settings = await p.open('chrome://settings/chrominimum');
  await p.until('shellResetSection ready', async () => await settings.evaluate(`(()=>{${DEEP}const sr=deep('settings-chrominimum-page')?.shadowRoot;return !!(sr&&sr.querySelector('#shellResetOpen')&&sr.querySelector('#version')?.textContent?.trim())})()`));
  return settings;
}

async function waitNotBusy(p, settings, selector) {
  await p.until(`idle for ${selector}`, async () => await settings.evaluate(`(()=>{${DEEP}const sr=deep('settings-chrominimum-page')?.shadowRoot;const el=sr?.querySelector(${JSON.stringify(selector)});return !!(el&&!el.disabled&&!el.hasAttribute('disabled'))})()`));
}

async function readSettingsUi(settings) {
  return settings.evaluate(`(()=>{${DEEP}const sr=deep('settings-chrominimum-page').shadowRoot;
    const d=sr.querySelector('#shellResetDialog');
    return {
      startupMode: sr.querySelector('#startupMode').selected,
      startupUrlCount: sr.querySelectorAll('.startup-url-row').length,
      searchDefault: sr.querySelector('#searchDefault').selected,
      uiLocale: sr.querySelector('#uiLocale').selected,
      newTabPosition: sr.querySelector('#newTabPosition').selected,
      dialogOpen: !!(d&&d.open),
      resetStatus: sr.querySelector('#shellResetStatus').textContent.trim(),
    };
  })()`);
}

async function main() {
  const [exe, output] = process.argv.slice(2).map(p => path.resolve(p));
  assert(exe && output, 'Usage: <exe> <new-output-dir>');
  fs.mkdirSync(output);

  const server = await listenSafe((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
    res.end(`<!doctype html><title>${req.url}</title><h1>${req.url}</h1>`);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-shell-reset-'));
  const profileDir = path.join(data, 'profile-smoke');
  fs.mkdirSync(profileDir, {recursive: true});
  const keepMarker = path.join(profileDir, 'keep-marker.txt');
  fs.writeFileSync(keepMarker, 'chromium-profile-intact');
  const windowSizePath = path.join(data, 'window-size');
  fs.writeFileSync(windowSizePath, '900 620 normal\n');
  const settingsPath = path.join(data, 'shell-settings');
  const sessionPath = path.join(data, 'last-session');
  const results = {};

  try {
    // Phase 1: customize all shell settings, verify Cancel preserves everything, then Confirm reset.
    {
      const p = await launch(exe, data, output, 'phase1', `${base}/p1`);
      try {
        const p1 = await p.open(`${base}/p1`);
        await p.until('/p1 ready', async () => await p1.evaluate("document.readyState==='complete'"));

        let beforeCreated = p.count('tab_created');
        await p.probe(p1, 'new');
        await p.until('p2 created', async () => p.count('tab_created') > beforeCreated);
        const p2 = await p.open('about:blank');
        await p2.call('Page.navigate', {url: `${base}/p2`});
        await p.until('/p2 loaded', async () => await p2.evaluate(`location.href===${JSON.stringify(`${base}/p2`)}&&document.readyState==='complete'`));

        await p.probe(p2, 'activate:0');
        await p.until('/p1 active', async () => await p1.evaluate("document.visibilityState==='visible'"));

        const settings = await openAndWaitSettings(p, p1);

        await waitNotBusy(p, settings, '#startupMode cr-radio-button[name="urls"]');
        const bStartup = p.count('settings_api; call=startup');
        await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#startupMode cr-radio-button[name="urls"]').click()})()`);
        await p.until('startup=urls', async () => p.count('settings_api; call=startup') > bStartup);

        await p.until('startupUrlInput rendered', async () => await settings.evaluate(`(()=>{${DEEP}return !!deep('settings-chrominimum-page').shadowRoot.querySelector('#startupUrlInput')})()`));
        await waitNotBusy(p, settings, '#startupUrlAdd');
        const bUrls = p.count('settings_api; call=startup_urls');
        await settings.evaluate(`(()=>{${DEEP}const sr=deep('settings-chrominimum-page').shadowRoot;
          const inp=sr.querySelector('#startupUrlInput');
          inp.value=${JSON.stringify(`${base}/p2`)};
          inp.dispatchEvent(new CustomEvent('value-changed',{detail:{value:inp.value},bubbles:true,composed:true}));
          sr.querySelector('#startupUrlAdd').click();
        })()`);
        await p.until('startup-urls saved', async () => p.count('settings_api; call=startup_urls') > bUrls);

        await waitNotBusy(p, settings, '#searchDefault cr-radio-button[name="duckduckgo"]');
        const bSearch = p.count('settings_api; call=search_default');
        await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#searchDefault cr-radio-button[name="duckduckgo"]').click()})()`);
        await p.until('search_default saved', async () => p.count('settings_api; call=search_default') > bSearch);

        await waitNotBusy(p, settings, '#newTabPosition cr-radio-button[name="after_active"]');
        const bTabPos = p.count('settings_api; call=new_tab_position');
        await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#newTabPosition cr-radio-button[name="after_active"]').click()})()`);
        await p.until('new_tab_position saved', async () => p.count('settings_api; call=new_tab_position') > bTabPos);

        await waitNotBusy(p, settings, '#uiLocale cr-radio-button[name="en-US"]');
        const bLocale = p.count('settings_api; call=ui_locale');
        await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#uiLocale cr-radio-button[name="en-US"]').click()})()`);
        await p.until('ui_locale saved', async () => p.count('settings_api; call=ui_locale') > bLocale);
        await waitNotBusy(p, settings, '#shellResetOpen');

        // Seed last-session after startup_mode leaves LastSession so reset clears all three files.
        fs.writeFileSync(sessionPath, 'version=1\nactive=0\ntab=https://example.com/\tEx\n');
        const configuredFile = fs.readFileSync(settingsPath, 'utf8');
        assert(configuredFile.includes('startup_mode=urls'), configuredFile);
        assert(configuredFile.includes('search_default=duckduckgo'), configuredFile);
        assert(configuredFile.includes('new_tab_position=after_active'), configuredFile);
        assert(configuredFile.includes('ui_locale=en-US'), configuredFile);

        // Open dialog and click Cancel -> nothing must be reset.
        await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#shellResetOpen').click()})()`);
        await p.until('dialog opened', async () => (await readSettingsUi(settings)).dialogOpen === true);
        await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#shellResetCancel').click()})()`);
        const afterCancel = await p.until('dialog closed on cancel', async () => {
          const ui = await readSettingsUi(settings);
          return ui.dialogOpen === false ? ui : null;
        });
        assert.equal(afterCancel.startupMode, 'urls');
        assert.equal(afterCancel.searchDefault, 'duckduckgo');
        assert.equal(afterCancel.uiLocale, 'en-US');
        assert.equal(afterCancel.newTabPosition, 'after_active');
        assert(fs.existsSync(settingsPath), 'Cancel must keep shell-settings');
        assert(fs.existsSync(sessionPath), 'Cancel must keep last-session');
        assert(fs.existsSync(windowSizePath), 'Cancel must keep window-size');

        // Re-open dialog and click Confirm -> all shell files removed, caches & UI reset.
        const bReset = p.count('settings_api; call=shell_reset');
        await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#shellResetOpen').click()})()`);
        await p.until('dialog reopened', async () => (await readSettingsUi(settings)).dialogOpen === true);
        await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#shellResetConfirm').click()})()`);
        await p.until('shell_reset api logged', async () => p.count('settings_api; call=shell_reset') > bReset);

        const afterReset = await p.until('ui reflected reset', async () => {
          const ui = await readSettingsUi(settings);
          return !ui.dialogOpen && ui.startupMode === 'blank' && ui.resetStatus.length > 0 ? ui : null;
        });
        assert.equal(afterReset.startupUrlCount, 0);
        assert.equal(afterReset.searchDefault, 'none');
        assert.equal(afterReset.uiLocale, 'auto');
        assert.equal(afterReset.newTabPosition, 'end');
        assert(!fs.existsSync(settingsPath), 'shell-settings must be removed');
        assert(!fs.existsSync(sessionPath), 'last-session must be removed');
        assert(!fs.existsSync(windowSizePath), 'window-size must be removed');
        assert.equal(fs.readFileSync(keepMarker, 'utf8'), 'chromium-profile-intact');

        // Close settings (index 2 because it opened while 'end' was active before customization).
        const beforeClosed = p.count('tab_closed');
        await p.probe(settings, 'close:2');
        await p.until('settings closed', async () => p.count('tab_closed') > beforeClosed);
        settings.close();

        await p.probe(p1, 'activate:0');
        await p.until('/p1 active after reset', async () => await p1.evaluate("document.visibilityState==='visible'"));
        beforeCreated = p.count('tab_created');
        await p.probe(p1, 'new');
        await p.until('blank created after reset', async () => p.count('tab_created') > beforeCreated);
        const blank = await p.open('about:blank');
        await p.until('blank active after reset', async () => await blank.evaluate("location.href==='about:blank'&&document.visibilityState==='visible'"));
        const orderAfterReset = await p.probe(blank, 'list');
        assert.match(orderAfterReset, /count=3; active=Some\(2\);.*order=N:.*\/p1,N:.*\/p2,N:about:blank/);

        await p.finish(blank);
        assert(!fs.existsSync(windowSizePath), 'window-size must stay absent after closing window following reset');
        results.phase1 = {afterCancel, afterReset, orderAfterReset};
      } finally {
        p.cleanup();
      }
    }

    // Phase 2: relaunch with same data dir -> defaults remain, Chromium profile intact.
    {
      const p = await launch(exe, data, output, 'phase2', `${base}/p1`);
      try {
        const p1 = await p.open(`${base}/p1`);
        await p.until('/p1 ready phase2', async () => await p1.evaluate("document.readyState==='complete'"));
        const settings = await openAndWaitSettings(p, p1);
        const phase2Ui = await readSettingsUi(settings);
        assert.equal(phase2Ui.startupMode, 'blank');
        assert.equal(phase2Ui.searchDefault, 'none');
        assert.equal(phase2Ui.uiLocale, 'auto');
        assert.equal(phase2Ui.newTabPosition, 'end');
        assert.equal(fs.readFileSync(keepMarker, 'utf8'), 'chromium-profile-intact');
        await p.finish(settings);
        results.phase2 = {phase2Ui};
      } finally {
        p.cleanup();
      }
    }

    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify({passed: true, results}, null, 2));
    console.log('shell-reset: passed');
  } finally {
    server.closeAllConnections();
    server.close();
    try { fs.rmSync(data, {recursive: true, force: true}); } catch {}
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });
