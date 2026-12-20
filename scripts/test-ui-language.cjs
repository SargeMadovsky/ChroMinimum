// End-to-end test for synchronized EN/RU shell and Chromium UI language
// selection, .pak availability, and shell-settings persistence (D062).
// Uses a disposable TEMP data dir and a loopback HTTP fixture.
// Usage: node scripts/test-ui-language.cjs <exe> <new-output-dir>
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
  return {call, evaluate, close: () => socket.close()};
}

async function launchPhase(exe, data, output, phaseName, url) {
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
  const sockets = [];

  const log = () => fs.existsSync(smokePath) ? fs.readFileSync(smokePath, 'utf8').slice(logStart).split(/\r?\n/) : [];
  const count = prefix => log().filter(l => l.startsWith(prefix)).length;
  const last = prefix => log().filter(l => l.startsWith(prefix)).at(-1);

  const port = await waitForTestPort(child, state, portFile);
  const pages = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter(p => p.type === 'page');
  const until = async (what, test, ms = 20000) => {
    for (let t = 0; t < ms; t += 100) {
      requireRunning(state);
      try {
        const v = await test();
        if (v) return v;
      } catch {}
      await delay(100);
    }
    throw Error(`${phaseName}: timed out: ${what}`);
  };
  const open = async targetUrl => {
    const target = await until(`page ${targetUrl}`, async () => (await pages()).find(p => p.url === targetUrl || p.url.startsWith(targetUrl)));
    const s = await connect(target.webSocketDebuggerUrl);
    sockets.push(s);
    return s;
  };
  let seq = 0;
  const probe = async (page, command) => {
    const before = count('tabs_probe');
    await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test tabs ${command}#${++seq}`)}`);
    await until(`probe ${command}`, () => count('tabs_probe') > before, 5000);
    return last('tabs_probe');
  };
  const menu = async (page, command) => {
    const before = count('menu_');
    for (let i = 0; ; i++) {
      await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test menu ${command}#${++seq}`)}`);
      try {
        await until(`menu ${command}`, () => count('menu_') > before, 3000);
        return last('menu_');
      } catch (e) {
        if (i === 3) throw e;
      }
    }
  };
  const menuItems = async page => Object.fromEntries(
    (await menu(page, 'items')).replace(/^menu_items; /, '').split('|').map(s => {
      const [id, enabled, checked, ...label] = s.split(':');
      return [id, {enabled: enabled === '1', checked: checked === '1', label: label.join(':')}];
    })
  );
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const s of sockets) { try { s.close(); } catch {} }
    if (!state.finished) { try { child.kill(); } catch {} }
    state.detach();
    if (fs.existsSync(smokePath)) {
      try { fs.writeFileSync(path.join(output, `smoke-${phaseName}.log`), log().join('\n') + '\n'); } catch {}
    }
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
  return {until, open, probe, menu, menuItems, count, last, log, finish, dispose};
}

async function main() {
  const [exe, output] = process.argv.slice(2).map(p => path.resolve(p));
  assert(exe && output, 'Usage: <exe> <new-output-dir>');
  fs.mkdirSync(output);

  const server = await listenSafe((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end('<!doctype html><title>Locale fixture</title>fixture');
  });
  const base = `http://127.0.0.1:${server.address().port}/`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-locale-'));
  const phases = [];
  const results = {};

  try {
    // Phase 1: default auto resolves to ru -> inspect Russian UI -> switch to en-US.
    const p1 = await launchPhase(exe, data, output, 'phase1', base);
    phases.push(p1);
    const main1 = await p1.open(base);
    await p1.until('fixture 1 ready', async () => await main1.evaluate("document.readyState==='complete'"));
    await delay(400);

    const localeLine1 = p1.last('ui_locale_active=');
    assert.equal(localeLine1, 'ui_locale_active=ru; ui_locale_pref=auto', localeLine1);
    const items1 = await p1.menuItems(main1);
    assert.equal(items1['12'].label, 'Сбросить масштаб (100%)');
    assert.equal(items1['13'].label, 'Без звука');
    assert.equal(items1['30'].label, 'История');
    assert.equal(items1['32'].label, 'Настройки');
    assert.equal(items1['2'].label, 'О программе');

    await p1.menu(main1, 'run:32');
    const settings1 = await p1.open('chrome://settings/chrominimum');
    const ui1 = await p1.until('language section rendered (ru)', async () => await settings1.evaluate(`(()=>{${DEEP}
      const root=deep('settings-chrominimum-page')?.shadowRoot;
      const section=root?.querySelector('#languageSection');
      const group=root?.querySelector('#uiLocale');
      const ruBtn=group?.querySelector('cr-radio-button[name="ru"]');
      const enBtn=group?.querySelector('cr-radio-button[name="en-US"]');
      return group?.selected && !enBtn?.disabled && !ruBtn?.disabled && {
        title: section?.pageTitle ?? section?.getAttribute('page-title'),
        selected: group.selected,
        ruDisabled: !!ruBtn?.disabled,
        enDisabled: !!enBtn?.disabled,
        restartHint: !!root?.querySelector('#uiLocaleRestartHint'),
      };
    })()`));
    assert.equal(ui1.title, 'Язык интерфейса');
    assert.equal(ui1.selected, 'auto');
    assert.equal(ui1.ruDisabled, false);
    assert.equal(ui1.enDisabled, false);
    assert.equal(ui1.restartHint, false);

    const apiBefore1 = p1.count('settings_api; call=ui_locale');
    await settings1.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#uiLocale cr-radio-button[name="en-US"]').click()})()`);
    await p1.until('ui_locale=en-US saved', () => p1.count('settings_api; call=ui_locale') > apiBefore1);
    assert(p1.last('settings_api; call=ui_locale').includes('pref=en-US; saved=true'));
    await p1.until('restart hint shown (p1)', async () => await settings1.evaluate(`(()=>{${DEEP}
      return !!deep('settings-chrominimum-page')?.shadowRoot?.querySelector('#uiLocaleRestartHint');
    })()`));
    await p1.finish(settings1);
    const saved1 = fs.readFileSync(path.join(data, 'shell-settings'), 'utf8');
    assert(saved1.includes('ui_locale=en-US'), saved1);
    results.phase1 = {localeLine1, ui1};

    // Phase 2: relaunch loads en-US for both Chromium & Rust shell -> switch back to auto.
    const p2 = await launchPhase(exe, data, output, 'phase2', base);
    phases.push(p2);
    const main2 = await p2.open(base);
    await p2.until('fixture 2 ready', async () => await main2.evaluate("document.readyState==='complete'"));
    await delay(400);

    const localeLine2 = p2.last('ui_locale_active=');
    assert.equal(localeLine2, 'ui_locale_active=en-US; ui_locale_pref=en-US', localeLine2);
    const items2 = await p2.menuItems(main2);
    assert.equal(items2['12'].label, 'Reset zoom (100%)');
    assert.equal(items2['13'].label, 'Mute');
    assert.equal(items2['30'].label, 'History');
    assert.equal(items2['32'].label, 'Settings');
    assert.equal(items2['2'].label, 'About');

    await p2.menu(main2, 'run:32');
    const settings2 = await p2.open('chrome://settings/chrominimum');
    const ui2 = await p2.until('language section rendered (en-US)', async () => await settings2.evaluate(`(()=>{${DEEP}
      const root=deep('settings-chrominimum-page')?.shadowRoot;
      const section=root?.querySelector('#languageSection');
      const group=root?.querySelector('#uiLocale');
      return group?.selected==='en-US' && {
        htmlLang: document.documentElement.lang,
        title: section?.pageTitle ?? section?.getAttribute('page-title'),
        selected: group.selected,
        restartHint: !!root?.querySelector('#uiLocaleRestartHint'),
      };
    })()`));
    assert(ui2.htmlLang.toLowerCase().startsWith('en'), ui2.htmlLang);
    assert.equal(ui2.title, 'Interface language');
    assert.equal(ui2.selected, 'en-US');
    assert.equal(ui2.restartHint, false);

    const apiBefore2 = p2.count('settings_api; call=ui_locale');
    await settings2.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#uiLocale cr-radio-button[name="auto"]').click()})()`);
    await p2.until('ui_locale=auto saved', () => p2.count('settings_api; call=ui_locale') > apiBefore2);
    assert(p2.last('settings_api; call=ui_locale').includes('pref=auto; saved=true'));
    await p2.until('restart hint shown (p2)', async () => await settings2.evaluate(`(()=>{${DEEP}
      return !!deep('settings-chrominimum-page')?.shadowRoot?.querySelector('#uiLocaleRestartHint');
    })()`));
    await p2.finish(settings2);
    const saved2 = fs.readFileSync(path.join(data, 'shell-settings'), 'utf8');
    assert(!saved2.includes('ui_locale=en-US'), saved2);
    results.phase2 = {localeLine2, ui2};

    // Phase 3: relaunch returns to Russian under auto.
    const p3 = await launchPhase(exe, data, output, 'phase3', base);
    phases.push(p3);
    const main3 = await p3.open(base);
    await p3.until('fixture 3 ready', async () => await main3.evaluate("document.readyState==='complete'"));
    await delay(400);

    const localeLine3 = p3.last('ui_locale_active=');
    assert.equal(localeLine3, 'ui_locale_active=ru; ui_locale_pref=auto', localeLine3);
    const items3 = await p3.menuItems(main3);
    assert.equal(items3['32'].label, 'Настройки');
    await p3.finish(main3);
    results.phase3 = {localeLine3};
  } finally {
    for (const p of phases) p.dispose();
    server.close();
    try { fs.rmSync(data, {recursive: true, force: true}); } catch {}
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify({passed: Boolean(results.phase3), results}, null, 2));
  }
  console.log('ui-language: passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
