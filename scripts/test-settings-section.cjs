// Shell settings as a section of chrome://settings (D052, patch 0019), with a
// disposable profile and a loopback fixture: the menu opens
// chrome://settings/chrominimum as a tab, the section is the first menu item
// and shows the core's state, the prewarm switch round-trips through the
// core API, asking again reuses the tab, and a web page is refused by the API.
// Usage: <exe> <new-output-dir>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const http = require('node:http');
const {spawn} = require('node:child_process');
const assert = require('node:assert/strict');
const {observeChild, requireRunning, waitForExit} = require('./diagnose-media.cjs');
const delay = ms => new Promise(r => setTimeout(r, ms));
const SECTION = 'chrome://settings/chrominimum';

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((r, j) => { socket.onopen = r; socket.onerror = j; });
  let serial = 0; const pending = new Map();
  socket.onmessage = e => { const m = JSON.parse(e.data); const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.reject(Error(JSON.stringify(m.error))) : p.resolve(m.result); } };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial, t = setTimeout(() => { pending.delete(id); reject(Error(`timeout ${method}`)); }, 15000);
    pending.set(id, {resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); }});
    socket.send(JSON.stringify({id, method, params}));
  });
  const evaluate = async expression => {
    const r = await call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  return {call, evaluate, close: () => socket.close()};
}

// Finds an element through open shadow roots (settings-ui nests them).
const DEEP = `const deep=(sel,root=document)=>{const f=root.querySelector(sel);if(f)return f;for(const e of root.querySelectorAll('*'))if(e.shadowRoot){const r=deep(sel,e.shadowRoot);if(r)return r}return null};`;

async function main() {
  const [exe, output] = process.argv.slice(2,4).map(p => path.resolve(p));
  const checkToolbar = process.argv.slice(4).includes('--check-redesign-toolbar');
  const lab = process.argv.slice(4).includes('--extensions-lab');
  assert(!lab || checkToolbar,'--extensions-lab requires --check-redesign-toolbar');
  assert(exe && output, 'Usage: <exe> <new-output-dir>');
  fs.mkdirSync(output);
  const results = {};
  const record = (name, value) => { results[name] = value; console.log(name, JSON.stringify(value)); };
  const server = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end('<!doctype html><title>Section fixture</title>fixture');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-section-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHROMINIMUM_')));
  env.CHROMINIMUM_DATA_DIR = data;
  if (lab) env.CHROMINIMUM_MV2_LAB_ROOT = data;
  const child = spawn(exe, ['--smoke-test', '--test-cdp', '--test-tabs', '--test-menu', `--url=${base}`], {env, stdio: 'ignore'});
  const state = observeChild(child);
  const portFile = path.join(data, 'profile-smoke', 'DevToolsActivePort');
  const log = () => fs.existsSync(path.join(data, 'smoke.log')) ? fs.readFileSync(path.join(data, 'smoke.log'), 'utf8').split(/\r?\n/) : [];
  const count = prefix => log().filter(l => l.startsWith(prefix)).length;
  const sockets = [];
  try {
    for (let i = 0; !fs.existsSync(portFile) && i < 1200; i++) { requireRunning(state); await delay(100); }
    const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
    const pages = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter(p => p.type === 'page');
    const until = async (what, test, ms = 20000) => {
      for (let t = 0; t < ms; t += 100) { requireRunning(state); const v = await test().catch(() => false); if (v) return v; await delay(100); }
      throw Error(`timed out: ${what}`);
    };
    const open = async url => { const s = await connect((await until(`page ${url}`, async () => (await pages()).find(p => p.url.startsWith(url)))).webSocketDebuggerUrl); sockets.push(s); return s; };
    const main = await open(base);
    await until('fixture ready', async () => await main.evaluate("document.readyState==='complete'"));
    await delay(500);
    let n = 0;
    const title = (page, text) => page.evaluate(`document.title=${JSON.stringify(`${text}#${++n}`)}`);
    const menuSettings = async page => {
      const before = count('menu_command');
      // A title hook right after load can be lost; retry.
      for (let i = 0; ; i++) {
        await title(page, 'ChroMinimum test menu run:32');
        try { await until('menu command', async () => count('menu_command') > before, 3000); break; } catch (e) { if (i === 3) throw e; }
      }
    };

    // 1. The menu opens the section as a foreground tab.
    await menuSettings(main);
    const section = await open(SECTION);
    const view = async () => section.evaluate(`(()=>{${DEEP}const p=deep('settings-chrominimum-page');const r=p?.shadowRoot;
      const menu=deep('settings-menu')?.shadowRoot?.querySelector('#menu');const first=menu?.querySelector('a.cr-nav-menu-item:not([hidden])');
      return {visible:document.visibilityState,version:r?.querySelector('#version')?.textContent??'',
        updatesCheckAbsent:!r?.querySelector('#updatesCheck'),prewarm:!!r?.querySelector('#prewarm'),
        prewarmDisabled:r?.querySelector('#prewarm')?.disabled,firstMenu:first?.id,selected:first?.hasAttribute('selected'),
        logo:first?.querySelector('img')?.complete&&first.querySelector('img').naturalWidth}})()`);
    let lastView;
    const shown = await until('section rendered', async () => { const v = lastView = await view().catch(e => String(e)); return v.version && v.updatesCheckAbsent && v; }).catch(e => { throw Error(`${e.message}: ${JSON.stringify(lastView)}`); });
    record('section', {...shown, tabEvents: count('settings_section_tab'), main: await main.evaluate('document.visibilityState')});
    assert.equal(shown.visible, 'visible');
    assert.equal(shown.firstMenu, 'chrominimum', 'the shell section is the first menu item');
    assert.equal(shown.selected, true);
    assert(shown.logo > 0, 'the menu item shows the product logo');
    assert.equal(results.section.main, 'hidden', 'the section is a tab of this window');
    assert.equal(results.section.tabEvents, 1);

    if (checkToolbar) {
      const live = await section.evaluate(`(()=>{${DEEP}
        const el=deep('settings-chrominimum-page').shadowRoot.querySelector('#liveAnnouncer');
        return el && [el.getAttribute('role'),el.getAttribute('aria-live')];
      })()`);
      assert.deepEqual(live,['status','polite'],'expected redesign settings patch 0035');
      const {withWindow,inside} = require('./ubo-toolbar160.cjs');
      const ctx = {pid:child.pid,record:{}};
      await withWindow(ctx,output,async native=>{
        const state = await native('probe','settings-toolbar');
        assert.equal(state.extensions.length,Number(lab));
        if (lab) {
          const button = state.extensions[0];
          inside(state.work,button.bounds,'extensions menu');
          assert(button.enabled && button.bounds[0]>=state.address[0]+state.address[2]);
        }
        record('redesign',{live,lab,address:state.address,extensions:state.extensions.length});
      });
    }

    // 2. The prewarm switch round-trips through the core when available.
    if (shown.prewarmDisabled === false) {
      const before = count('settings_api; call=prewarm');
      await section.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('#prewarm').click()})()`);
      await until('prewarm saved', async () => count('settings_api; call=prewarm') > before);
      record('prewarm', log().filter(l => l.startsWith('settings_api; call=prewarm')).at(-1));
      assert.match(results.prewarm, /saved=true/);
    } else {
      record('prewarm', 'unavailable (no launcher)');
    }

    // 3. Asking again reuses the tab.
    await section.evaluate(`document.title='ChroMinimum test tabs activate:0#${++n}'`);
    let lastFixtureState;
    await until('fixture visible', async () => {
      try {
        lastFixtureState = await main.evaluate('document.visibilityState');
        return lastFixtureState === 'visible';
      } catch (e) {
        lastFixtureState = String(e);
        return false;
      }
    }).catch(async error => {
      const detail = async socket => ({
        view: await socket.evaluate('({url:location.href,visibility:document.visibilityState,focus:document.hasFocus()})').catch(String),
        window: await socket.call('Browser.getWindowForTarget').catch(String),
      });
      record('activation_timeout', {lastFixtureState, main: await detail(main),
        settings: await detail(section), activations: count('tab_activated')});
      throw error;
    });
    await menuSettings(main);
    await until('section shown again', async () => (await view()).visible === 'visible');
    record('reused', {sections: (await pages()).filter(p => p.url.startsWith('chrome://settings')).length});
    assert.equal(results.reused.sections, 1, 'one settings tab');

    // 4. A web page cannot use the API (CORS and the core's initiator check).
    const refused = count('settings_api_refused');
    const web = await main.evaluate(`fetch('chrominimum://settings/api/state',{method:'POST'}).then(r=>'status '+r.status,e=>'error '+e.name)`);
    await delay(500);
    record('web_call', {result: web, refusedLogged: count('settings_api_refused') - refused});
    assert.match(web, /^error|^status 403/);

    // 5. Sidebar menu hides inapplicable Chrome/Google/AI sections (D057).
    const menuItems = await section.evaluate(`(()=>{${DEEP}
      const menu=deep('settings-menu')?.shadowRoot?.querySelector('#menu');
      return Array.from(menu?.querySelectorAll('a.cr-nav-menu-item')??[]).map(a=>({id:a.id,hidden:a.hidden}));
    })()`);
    const byId = Object.fromEntries(menuItems.map(i => [i.id, i.hidden]));
    for (const id of ['chrominimum', 'autofill', 'privacy', 'performance', 'appearance', 'languages', 'downloads', 'accessibility', 'system', 'reset', 'extensionsLink']) {
      assert.equal(byId[id], false, `menu item ${id} should be visible`);
    }
    for (const id of ['people', 'ai', 'search', 'defaultBrowser', 'onStartup', 'about-menu']) {
      assert.equal(byId[id], true, `menu item ${id} should be hidden`);
    }
    record('menu_visibility', byId);

    // 6. Bare chrome://settings/ resolves to ChroMinimum without errors.
    await section.call('Page.navigate', {url: 'chrome://settings/'});
    const rootShown = await until('bare chrome://settings/', async () => {
      const v = await view().catch(() => null);
      return v && v.version && v.selected ? v : false;
    });
    record('bare_root', {selected: rootShown.selected, firstMenu: rootShown.firstMenu});

    // 7. Inapplicable and Google/AI controls inside kept sections are hidden.
    const checkPage = async (url, label, expr) => {
      await section.call('Page.navigate', {url});
      const res = await until(label, async () => {
        const v = await section.evaluate(`(()=>{${DEEP}${expr}})()`).catch(() => null);
        return v || false;
      });
      record(label, res);
      return res;
    };

    const appearance = await checkPage('chrome://settings/appearance', 'appearance', `
      const p=deep('settings-appearance-page')?.shadowRoot;
      if(!p||!p.querySelector('#defaultFontSize'))return null;
      return {
        toolbarHidden: p.querySelector('#toolbarRow')?.hidden===true,
        tabStripHidden: p.querySelector('#tabStripPosition')?.closest('.cr-row')?.hidden===true,
        fontVisible: p.querySelector('#defaultFontSize')?.hidden===false,
        zoomVisible: p.querySelector('#zoomLevel')?.closest('.cr-row')?.hidden===false,
      };
    `);
    assert.deepEqual(appearance, {toolbarHidden: true, tabStripHidden: true, fontVisible: true, zoomVisible: true});

    const system = await checkPage('chrome://settings/system', 'system', `
      const p=deep('settings-system-page')?.shadowRoot;
      if(!p||!p.querySelector('#hardwareAcceleration'))return null;
      return {
        bgHidden: p.querySelector('settings-toggle-button[pref-key="background_mode.enabled"]')?.hidden===true,
        hwVisible: p.querySelector('#hardwareAcceleration')?.hidden===false,
        proxyVisible: p.querySelector('#proxy')?.hidden===false,
      };
    `);
    assert.deepEqual(system, {bgHidden: true, hwVisible: true, proxyVisible: true});

    const autofill = await checkPage('chrome://settings/autofill', 'autofill', `
      const p=deep('settings-autofill-page')?.shadowRoot;
      if(!p||!p.querySelector('#passwordManagerButton'))return null;
      return {
        walletHidden: p.querySelector('#googleWalletButton')?.hidden===true,
        accountHidden: p.querySelector('#googleAccountButton')?.hidden===true,
        passwordsVisible: p.querySelector('#passwordManagerButton')?.hidden===false,
      };
    `);
    assert.deepEqual(autofill, {walletHidden: true, accountHidden: true, passwordsVisible: true});

    const languages = await checkPage('chrome://settings/languages', 'languages', `
      const idx=deep('settings-languages-page-index')?.shadowRoot;
      const lp=idx?.querySelector('#languages')?.shadowRoot;
      if(!idx||!lp||!lp.querySelector('#addLanguages'))return null;
      return {
        translateHidden: idx.querySelector('#translate')?.hidden===true,
        languagesVisible: idx.querySelector('#languages')?.hidden===false,
        uiLangHidden: lp.querySelector('#uiLanguageItem')?.closest('cr-checkbox')?.hidden ?? lp.querySelector('#uiLanguageItem')?.hidden ?? true,
      };
    `);
    assert.equal(languages.translateHidden, true);
    assert.equal(languages.languagesVisible, true);

    const performance = await checkPage('chrome://settings/performance', 'performance', `
      const p=deep('settings-performance-page')?.shadowRoot;
      if(!p||!p.querySelector('#exceptionList'))return null;
      return {
        interventionHidden: p.querySelector('#performanceInterventionToggleButton')?.hidden===true,
        discardRingHidden: p.querySelector('#discardRingTreatmentToggleButton')?.hidden===true,
        exceptionsVisible: p.querySelector('#exceptionList')?.hidden===false,
      };
    `);
    assert.deepEqual(performance, {interventionHidden: true, discardRingHidden: true, exceptionsVisible: true});
  } finally {
    for (const s of sockets) { try { await s.call('Page.close'); } catch {} s.close(); }
    try { await waitForExit(state, 20000); } catch { child.kill(); }
    state.detach();
    for (const f of ['smoke.log', 'cef.log']) if (fs.existsSync(path.join(data, f))) fs.copyFileSync(path.join(data, f), path.join(output, f));
    record('shutdown', log().includes('shutdown_complete'));
    server.close();
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(results, null, 2));
  }
  assert(results.shutdown, 'clean shutdown');
  console.log('settings-section: passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
