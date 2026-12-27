// Shell settings as a section of chrome://settings (D052, patch 0019), with a
// disposable profile and a loopback fixture: the menu opens
// chrome://settings/chrominimum as a tab, the section is the first menu item
// and shows the core's state. Check both moved controls on direct loads and
// in-tab navigation, tab reuse, and the settings API's origin and route guards.
// Usage: <exe> <new-output-dir> [--check-redesign-toolbar [--extensions-lab]] [--test-launcher]
//        [--check-extensions-link [--ru]] (also checks the native command with --extensions-lab)
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const http = require('node:http');
const {spawn, spawnSync} = require('node:child_process');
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

// Runs in WebUI. Chromium can keep inactive pages in the DOM, so check the
// owning shadow roots of *all visible* controls, including any duplicate rows.
function placementView(deep) {
  const controls = {}, hidden = {};
  function visit(root) {
    for (const el of root.querySelectorAll('#prewarm, #prewarmLabel, #protectionSection, #protectionConsent')) {
      if (el.offsetHeight && el.checkVisibility({visibilityProperty: true})) {
        (controls[el.id] ??= []).push(root.host?.localName ?? 'document');
      } else {
        hidden[el.id] = {height: el.offsetHeight, visibility: getComputedStyle(el).visibility,
          page: root.host?.localName, document: document.visibilityState, focus: document.hasFocus(),
          animations: document.getAnimations().map(a => a.playState)};
      }
    }
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot);
  }
  visit(document);
  const performance = deep('settings-performance-page')?.shadowRoot;
  const prewarm = performance?.querySelector('#prewarm');
  const privacy = deep('settings-privacy-page')?.shadowRoot;
  const consent = privacy?.querySelector('#protectionConsent');
  return {
    path: location.pathname, ready: document.readyState === 'complete', controls, hidden,
    version: !!deep('settings-chrominimum-page')?.shadowRoot?.querySelector('#version')?.offsetHeight,
    security: !!deep('settings-security-page')?.shadowRoot,
    prewarm: prewarm && {checked: prewarm.checked, disabled: prewarm.disabled,
      label: !!performance.querySelector('#prewarmLabel')?.textContent.trim()},
    protection: consent && {checked: consent.checked, disabled: consent.disabled,
      status: privacy.querySelector('#protectionStatus')?.dataset.state,
      updateDisabled: privacy.querySelector('#protectionUpdate')?.disabled},
  };
}

async function main() {
  const [exe, output] = process.argv.slice(2,4).map(p => path.resolve(p));
  const checkToolbar = process.argv.slice(4).includes('--check-redesign-toolbar');
  const lab = process.argv.slice(4).includes('--extensions-lab');
  const checkLinks = process.argv.slice(4).includes('--check-extensions-link');
  const ru = process.argv.slice(4).includes('--ru');
  const testLauncher = process.argv.slice(4).includes('--test-launcher');
  assert(!lab || checkToolbar,'--extensions-lab requires --check-redesign-toolbar');
  assert(exe && output, 'Usage: <exe> <new-output-dir>');
  fs.mkdirSync(output);
  const results = {};
  const record = (name, value) => { results[name] = value; console.log(name, JSON.stringify(value)); };
  const server = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end('<!doctype html><title>Section fixture</title>fixture');
  });
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-section-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHROMINIMUM_')));
  env.CHROMINIMUM_DATA_DIR = data;
  if (lab) env.CHROMINIMUM_MV2_LAB_ROOT = data;
  const smokeValue = (subkey, command = 'query') => spawnSync(
    path.join(process.env.SystemRoot, 'System32', 'reg.exe'),
    [command, `HKCU\\Software\\ChroMinimum\\SmokeTest\\${subkey}`, '/v', 'ChroMinimum Prewarm',
      ...(command === 'delete' ? ['/f'] : [])], {windowsHide:true, encoding: 'utf8'});
  if (testLauncher) {
    // Same isolated Run target as test-settings-window.cjs. Do not overwrite
    // pre-existing smoke values or launch anything on login.
    assert.equal(process.platform, 'win32');
    for (const subkey of ['Run', 'StartupApproved']) {
      assert.equal(smokeValue(subkey).status, 1, `expected unused smoke value in ${subkey}`);
    }
    env.CHROMINIMUM_LAUNCHER = path.join(data, 'launcher', 'chrominimum.exe');
  }
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const child = spawn(exe, ['--smoke-test', '--test-cdp', '--test-tabs', '--test-menu',
    ...(checkLinks ? [`--test-cef-locale=${ru ? 'ru' : 'en-US'}`] : []), `--url=${base}`], {env, stdio: 'ignore'});
  const state = observeChild(child);
  const portFile = path.join(data, 'profile-smoke', 'DevToolsActivePort');
  const log = () => fs.existsSync(path.join(data, 'smoke.log')) ? fs.readFileSync(path.join(data, 'smoke.log'), 'utf8').split(/\r?\n/) : [];
  const count = prefix => log().filter(l => l.startsWith(prefix)).length;
  const sockets = [];
  let section;
  const capture = async name => {
    const shot = await section.call('Page.captureScreenshot', {format: 'png'});
    fs.writeFileSync(path.join(output, `placement-${name}.png`), Buffer.from(shot.data, 'base64'));
  };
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
    const clickLink = async (page, selector) => {
      const point = await page.evaluate(`(()=>{${DEEP}
        const a=deep('${selector}');
        a.scrollIntoView({block:'center',behavior:'instant'});
        const b=a.getBoundingClientRect(), x=b.x+b.width/2, y=b.y+b.height/2;
        return a.contains(a.getRootNode().elementFromPoint(x,y)) && {x,y};
      })()`);
      assert(point, 'link must be clickable');
      for (const type of ['mousePressed','mouseReleased']) {
        await page.call('Input.dispatchMouseEvent', {type,...point,button:'left',clickCount:1});
      }
    };
    if (checkLinks) {
      await main.evaluate(`document.body.innerHTML='<a target="_blank" href="chrome://extensions/">Extensions</a>'`);
      await clickLink(main, 'a');
      await delay(500);
      assert.deepEqual((await pages()).map(p => p.url), [base], 'site must not open chrome://extensions');
    }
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
    section = await open(SECTION);
    const view = async () => section.evaluate(`(()=>{${DEEP}const p=deep('settings-chrominimum-page');const r=p?.shadowRoot;
      const menu=deep('settings-menu')?.shadowRoot?.querySelector('#menu');const first=menu?.querySelector('a.cr-nav-menu-item:not([hidden])');
      return {visible:document.visibilityState,version:r?.querySelector('#version')?.textContent??'',
        updatesCheckAbsent:!r?.querySelector('#updatesCheck'),firstMenu:first?.id,selected:first?.hasAttribute('selected'),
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

    // 2. Check the first render, cached sections and history navigation.
    const inspect = () => section.evaluate(`(()=>{${DEEP}return (${placementView})(deep)})()`);
    const placement = async (page, label, checked = false) => {
      const performance = page === 'performance', privacy = page === 'privacy';
      const expected = performance ? {
        prewarm: ['settings-performance-page'], prewarmLabel: ['settings-performance-page'],
      } : privacy ? {
        protectionSection: ['settings-privacy-page'], protectionConsent: ['settings-privacy-page'],
      } : {};
      let last;
      const probe = async () => {
        last = await inspect();
        assert(last.ready && last.path === '/' + page);
        if (page === 'chrominimum') assert(last.version);
        if (page === 'security') assert(last.security);
        assert.deepEqual(last.controls, expected);
        if (performance) assert.deepEqual(last.prewarm, {checked, disabled: !testLauncher, label: true});
        if (privacy) assert.deepEqual(last.protection,
          {checked: false, disabled: false, status: 'offline', updateDisabled: true});
        return last;
      };
      await until(label, probe).catch(error => {
        throw Error(`${error.message}: ${JSON.stringify(last)}`);
      });
      // Recheck after the route animation and deferred WebUI render.
      await delay(300);
      record(label, await probe());
    };
    const screenshot = async page => {
      const target = {chrominimum: '#version', performance: '#prewarmLabel', privacy: '#protectionSection'}[page];
      await section.evaluate(`(()=>{${DEEP}deep('settings-${page}-page').shadowRoot
        .querySelector('${target}').scrollIntoView({block:'center',behavior:'instant'})})()`);
      await delay(150);
      await capture(page);
    };
    const select = page => section.evaluate(`(()=>{${DEEP}deep('settings-menu').shadowRoot
      .querySelector('#menu #${page}').click()})()`);
    const checkRefused = async (page, path) => {
      assert.equal(await section.evaluate('location.pathname'), '/' + page);
      const before = count('settings_api_refused');
      const status = await section.evaluate(`fetch('chrominimum://settings/api/${path}',
        {method:'POST',cache:'no-store'}).then(r=>r.status, e=>e.name)`);
      // A CORS rejection can hide the HTTP status. Require an explicit
      // denial from the core even in that case.
      await until('core refused ' + path, async () => count('settings_api_refused') > before);
      const event = log().filter(l => l.startsWith('settings_api_refused')).at(-1);
      record(`refused_${page}_${path}`, {status, event});
      assert([403, 'TypeError'].includes(status));
      assert.match(event, /\bstatus=403\b/);
      assert(event.includes('main_frame=true') && event.includes('initiator=chrome://settings'));
    };
    await placement('chrominimum', 'initial');
    await screenshot('chrominimum');
    for (const path of ['protection/state', 'protection/update', 'protection?on=0', 'prewarm?on=1']) {
      await checkRefused('chrominimum', path);
    }
    await select('performance');
    await placement('performance', 'menu_performance');
    await screenshot('performance');
    await checkRefused('performance', 'protection/update');
    const togglePrewarm = async checked => {
      const before = count('settings_api; call=prewarm');
      await section.evaluate(`(()=>{${DEEP}deep('settings-performance-page').shadowRoot.querySelector('#prewarm').click()})()`);
      await until('prewarm saved', async () => count('settings_api; call=prewarm') > before);
      const event = log().filter(l => l.startsWith('settings_api; call=prewarm')).at(-1);
      assert.equal(event, `settings_api; call=prewarm; on=${checked}; saved=true`);
      await placement('performance', 'prewarm_' + checked, checked);
      const saved = await section.evaluate(`fetch('chrominimum://settings/api/state',
        {method:'POST',cache:'no-store'}).then(r=>r.json()).then(s=>[s.prewarmAvailable,s.prewarmOn])`);
      assert.deepEqual(saved, [true, checked]);
      assert.equal(smokeValue('Run').status, checked ? 0 : 1);
    };
    if (testLauncher) await togglePrewarm(true);
    await select('privacy');
    await placement('privacy', 'menu_privacy');
    await screenshot('privacy');
    await section.evaluate('history.back()');
    await placement('performance', 'back_performance', testLauncher);
    if (testLauncher) await togglePrewarm(false);
    record('prewarm', testLauncher ? 'on and off' : 'unavailable (no launcher)');
    await section.evaluate('history.forward()');
    await placement('privacy', 'forward_privacy');
    await checkRefused('privacy', 'prewarm?on=1');
    await select('chrominimum');
    await placement('chrominimum', 'return_chrominimum');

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
    await placement('appearance', 'direct_appearance');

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
    await placement('performance', 'direct_performance');
    for (const page of ['privacy', 'security', 'chrominimum']) {
      await section.call('Page.navigate', {url: 'chrome://settings/' + page});
      await placement(page, 'direct_' + page);
      if (page === 'security') await checkRefused(page, 'protection/update');
    }
    assert.equal(count('local_protection_fetch'), 0, 'lists fetched without consent');

    if (checkLinks) {
      const url = 'chrome://extensions/';
      const checkManager = async (manager, label) => {
        await until(label, () => manager.evaluate(`location.href === '${url}' && !document.hidden &&
          !!document.querySelector('extensions-manager')?.offsetHeight && !!chrome.developerPrivate`));
        assert.equal(await section.evaluate('location.href'), SECTION);
        assert(await section.evaluate('document.hidden'));
        const targets = (await pages()).filter(p => p.url === url);
        assert.equal(targets.length, 1);
        record(label, targets[0].url);
      };
      await clickLink(section, '#extensionsLink');
      const manager = await open(url);
      await checkManager(manager, 'settings_link');
      await title(manager, 'ChroMinimum test tabs activate:1');
      await until('return to settings', () => section.evaluate('!document.hidden'));
      await clickLink(section, '#extensionsLink');
      await checkManager(manager, 'settings_link_reused');
      if (lab) {
        await manager.call('Page.close');
        manager.close();
        sockets.splice(sockets.indexOf(manager), 1);
        await until('manager closed', async () => !(await pages()).some(p => p.url === url));
        const {withWindow} = require('./ubo-toolbar160.cjs');
        await withWindow({pid:child.pid,record:{}}, output, async native => {
          const showMenu = async frame => {
            await native('extensions');
            await delay(300);
            const commands = await until('extensions menu', async () => {
              const {menus} = await native('menus', frame);
              const items = menus.flatMap(m => m.items).filter(i => i.enabled && i.type === 'ControlType.MenuItem');
              return items.length && items.map(i => i.name);
            });
            assert.deepEqual(commands, ru
              ? ['Управление расширениями','Установить из CRX…','Выбрать папку и CRX…']
              : ['Manage extensions','Install from CRX…','Choose folder and CRX…']);
            record(frame, commands);
          };
          await showMenu('extensions-menu');
          await native('open-manager');
          const fromMenu = await open(url);
          await checkManager(fromMenu, 'native_manager');
          assert.equal((await native('probe', 'manager-open')).location, url);
          await title(fromMenu, 'ChroMinimum test tabs activate:0');
          await until('return to fixture', () => main.evaluate('!document.hidden'));
          await showMenu('extensions-again');
          await native('key', undefined, 36); // Home
          await delay(100);
          await native('key', undefined, 13);
          await checkManager(fromMenu, 'native_manager_reused');
          assert(await main.evaluate('document.hidden'));
          assert.equal((await native('probe', 'manager-reused')).location, url);
        });
      }
    }
  } catch (error) {
    record('error', error.message);
    if (section) await capture('failure').catch(() => {});
    throw error;
  } finally {
    for (const s of sockets) { try { await s.call('Page.close'); } catch {} s.close(); }
    try { await waitForExit(state, 20000); } catch { child.kill(); }
    state.detach();
    if (testLauncher) {
      // Only recover our own value on a failed run, never delete a whole key.
      const run = smokeValue('Run');
      const suffix = `\\${path.basename(data)}\\launcher\\chrominimum.exe" --prewarm`;
      if (run.status === 0 && run.stdout.trimEnd().endsWith(suffix)) smokeValue('Run', 'delete');
      record('smoke_value_absent', smokeValue('Run').status === 1);
    }
    for (const f of ['smoke.log', 'cef.log']) if (fs.existsSync(path.join(data, f))) fs.copyFileSync(path.join(data, f), path.join(output, f));
    record('shutdown', log().includes('shutdown_complete'));
    server.close();
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(results, null, 2));
  }
  assert(results.shutdown, 'clean shutdown');
  if (testLauncher) assert(results.smoke_value_absent, 'smoke prewarm value was not cleared');
  console.log('settings-section: passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
