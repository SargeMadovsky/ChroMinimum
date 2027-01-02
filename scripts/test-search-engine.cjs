// End-to-end test for address bar search engines, aliases, D050 prompt, custom
// templates, and shell-settings persistence (D059) using a disposable TEMP data
// dir and loopback HTTP server (zero external network traffic).
// Usage: node scripts/test-search-engine.cjs <exe> <new-output-dir>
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
    ['--smoke-test', '--test-cdp', '--test-tabs', '--test-address-input', '--test-menu', `--url=${url}`],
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
    await until(`probe ${command}`, async () => count('tabs_probe') > before, 5000);
    return last('tabs_probe');
  };
  const addressCmd = async (page, cmd) => {
    await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test address ${cmd}#${++seq}`)}`);
    await delay(250);
  };
  const reportAddress = async page => {
    const before = count('address_field');
    await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test address report#${++seq}`)}`);
    await until('address_field', () => count('address_field') > before, 5000);
    return last('address_field');
  };
  const reportSwitcher = async page => {
    const before = count('search_switcher;');
    await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test address search-switcher-report#${++seq}`)}`);
    await until('search_switcher', () => count('search_switcher;') > before, 5000);
    return last('search_switcher;');
  };
  const switcherMenu = async page => {
    const before = count('search_switcher_menu;');
    await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test address search-switcher-menu#${++seq}`)}`);
    await until('search_switcher_menu', () => count('search_switcher_menu;') > before, 5000);
    return last('search_switcher_menu;');
  };
  const submitAddress = async (page, text) => {
    await addressCmd(page, 'focus');
    await addressCmd(page, `type:${text}`);
    await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test address enter#${++seq}`)}`);
  };
  const menuSettings = async page => {
    const before = count('menu_command');
    for (let i = 0; ; i++) {
      await page.evaluate(`document.title=${JSON.stringify(`ChroMinimum test menu run:32#${++seq}`)}`);
      try { await until('menu command', async () => count('menu_command') > before, 3000); break; }
      catch (e) { if (i === 3) throw e; }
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
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const s of sockets) s.close();
    if (!state.finished) { try { child.kill(); } catch {} }
    state.detach();
    if (fs.existsSync(smokePath)) {
      try { fs.writeFileSync(path.join(output, `smoke-${phaseName}.log`), log().join('\n') + '\n'); } catch {}
    }
  };
  return {pages, until, open, probe, addressCmd, reportAddress, reportSwitcher, switcherMenu, submitAddress, menuSettings, log, count, last, finish, dispose};
}

async function main() {
  const [exe, output] = process.argv.slice(2).map(p => path.resolve(p));
  assert(exe && output, 'Usage: <exe> <new-output-dir>');
  fs.mkdirSync(output);

  const hits = {search: [], alt: [], direct: []};
  const server = await listenSafe((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/search') hits.search.push(u.searchParams.get('q') ?? '');
    if (u.pathname === '/alt') hits.alt.push(u.searchParams.get('q') ?? '');
    if (u.pathname === '/direct') hits.direct.push(req.headers.host ?? '');
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end(`<!doctype html><title>${u.pathname}</title><main>${u.pathname}${u.search}</main>`);
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-search-'));
  const results = {};
  const phases = [];

  try {
    // Phase 1 & 2: inline picker without a default, custom engine validation, alias search,
    // single-word search vs explicit host, and clean shutdown.
    const p1 = await launchPhase(exe, data, output, 'phase1', `${base}/`);
    phases.push(p1);
    const main = await p1.open(`${base}/`);
    // The initial about:blank can already be "complete" before the URL commits.
    await p1.until('fixture ready', async () => p1.count('main_frame_loaded; status=200') > 0 &&
      await main.evaluate(`location.href===${JSON.stringify(base + '/')} && document.readyState==='complete' && !!document.querySelector('main')`));

    const initialSwitcher = await p1.reportSwitcher(main);
    assert(
      initialSwitcher.includes('visible=0; text=? \u25BE; override=none; default=none; lock=1'),
      `expected switcher hidden and lock visible on loaded URL: ${initialSwitcher}`,
    );
    await p1.addressCmd(main, 'focus');
    await p1.addressCmd(main, 'type:');
    const clearedSwitcher = await p1.reportSwitcher(main);
    assert(
      clearedSwitcher.includes('visible=1; text=? \u25BE; override=none; default=none; lock=0'),
      `expected switcher visible and lock hidden when URL is cleared: ${clearedSwitcher}`,
    );
    await p1.addressCmd(main, 'type:example.com');
    const urlTypedSwitcher = await p1.reportSwitcher(main);
    assert(
      urlTypedSwitcher.includes('visible=0;') && urlTypedSwitcher.includes('lock=1'),
      `expected switcher hidden and lock visible on typed URL: ${urlTypedSwitcher}`,
    );
    await p1.addressCmd(main, 'type:погода');
    const queryTypedSwitcher = await p1.reportSwitcher(main);
    assert(
      queryTypedSwitcher.includes('visible=1;') && queryTypedSwitcher.includes('lock=0'),
      `expected switcher visible and lock hidden on search text: ${queryTypedSwitcher}`,
    );
    await p1.addressCmd(main, 'escape');
    const escRestoredSwitcher = await p1.reportSwitcher(main);
    assert(
      escRestoredSwitcher.includes('visible=0;') && escRestoredSwitcher.includes('lock=1'),
      `expected switcher hidden and lock visible after Esc restore: ${escRestoredSwitcher}`,
    );

    // 1. Bare single-word search with no default keeps the current tab + text and offers inline picker.
    const reqBefore = p1.count('search_engine_required');
    const menuBefore = p1.count('search_picker_menu');
    await p1.submitAddress(main, 'погода');
    await p1.until('search_engine_required', () => p1.count('search_engine_required') > reqBefore);
    await p1.until('search_picker_menu', () => p1.count('search_picker_menu') > menuBefore);
    const pickerMenu = p1.last('search_picker_menu');
    for (const label of ['Google (g)', 'Yandex (y)', 'Bing (b)', 'DuckDuckGo (ddg)']) {
      assert(pickerMenu.includes(label), `missing ${label} in ${pickerMenu}`);
    }
    // 199: settings item label check (D067 calls it "Параметры поиска…" / "Search settings…")
    assert(/(Параметры поиска…|Search settings…)/.test(pickerMenu), pickerMenu);
    assert.match(await p1.probe(main, 'list'), /count=1; active=Some\(0\)/);
    assert.equal(hits.search.length, 0, 'must not send query before search engine is selected');
    const keptAfterPrompt = await p1.reportAddress(main);
    assert(keptAfterPrompt.includes('text=погода'), `expected typed text to remain: ${keptAfterPrompt}`);

    // 1b. Cancelling the picker keeps both the typed text and the current tab.
    const cancelBefore = p1.count('search_picker_cancelled');
    await p1.addressCmd(main, 'search-cancel');
    await p1.until('search_picker_cancelled', () => p1.count('search_picker_cancelled') > cancelBefore);
    assert.match(await p1.probe(main, 'list'), /count=1; active=Some\(0\)/);
    assert.equal(hits.search.length, 0, 'cancel must not leak query');
    const keptAfterCancel = await p1.reportAddress(main);
    assert(keptAfterCancel.includes('text=погода'), `expected typed text after cancel: ${keptAfterCancel}`);

    // 1c. Re-submitting and opening settings from the picker opens #searchPrompt and preserves the draft on tab 0.
    const req2 = p1.count('search_engine_required');
    await p1.submitAddress(main, 'погода');
    await p1.until('second search_engine_required', () => p1.count('search_engine_required') > req2);
    const settingsOpenBefore = p1.count('search_picker_settings');
    await p1.addressCmd(main, 'search-settings');
    await p1.until('search_picker_settings', () => p1.count('search_picker_settings') > settingsOpenBefore);

    const settings = await p1.open('chrome://settings/chrominimum');
    const searchUi = await p1.until('search UI rendered', async () => await settings.evaluate(`(()=>{${DEEP}
      const p=deep('settings-chrominimum-page')?.shadowRoot;
      const g=p?.querySelector('#searchDefault');
      const items=Array.from(g?.querySelectorAll('cr-radio-button')||[]).map(b=>b.name);
      return items.includes('duckduckgo') && {
        prompt: !!p?.querySelector('#searchPrompt'),
        selected: g?.selected,
        items,
      };
    })()`));
    assert.equal(searchUi.prompt, true, 'searchPrompt banner must be visible');
    assert.equal(searchUi.selected, 'none', 'default search engine must be none');
    for (const id of ['none', 'google', 'yandex', 'bing', 'duckduckgo']) {
      assert(searchUi.items.includes(id), `missing search engine ${id}`);
    }

    // Switching back to tab 0 restores its unsent typed draft.
    await p1.probe(settings, 'activate:0');
    assert.match(await p1.probe(main, 'list'), /active=Some\(0\)/);
    const draftAfterSwitch = await p1.reportAddress(main);
    assert(draftAfterSwitch.includes('text=погода'), `expected draft restored on tab 0: ${draftAfterSwitch}`);
    await p1.probe(main, 'activate:1');
    assert.match(await p1.probe(settings, 'list'), /active=Some\(1\)/);

    results.phase1 = {searchUi, pickerMenu, draftPreserved: true, leakedQueries: hits.search.length};

    const fillAndAdd = async (name, keyword, template) => {
      await p1.until('search form ready', async () => await settings.evaluate(`(()=>{${DEEP}
        return deep('settings-chrominimum-page')?.shadowRoot?.querySelector('#searchAddButton')?.disabled === false;
      })()`));
      const before = p1.count('settings_api; call=search_add');
      await settings.evaluate(`(()=>{${DEEP}
        const p=deep('settings-chrominimum-page')?.shadowRoot;
        const set=(sel,val)=>{const el=p.querySelector(sel);el.value=val;el.dispatchEvent(new CustomEvent('value-changed',{detail:{value:val},bubbles:true,composed:true}));};
        set('#searchNameInput',${JSON.stringify(name)});
        set('#searchKeywordInput',${JSON.stringify(keyword)});
        set('#searchUrlInput',${JSON.stringify(template)});
        p.querySelector('#searchAddButton').click();
      })()`);
      await p1.until('search_add api', () => p1.count('settings_api; call=search_add') > before);
      return p1.last('settings_api; call=search_add');
    };

    // 2. Reject invalid scheme, empty host and duplicate alias.
    const badScheme = await fillAndAdd('BadJs', 'bj', 'javascript:{query}');
    assert(badScheme.includes('ok=false') && badScheme.includes('reason=invalid_url'), badScheme);
    const noHost = await fillAndAdd('BadHost', 'bh', 'https://:8080/?q={query}');
    assert(noHost.includes('ok=false') && noHost.includes('reason=invalid_url'), noHost);
    const dupAlias = await fillAndAdd('DupG', 'g', `${base}/dup?q={query}`);
    assert(dupAlias.includes('ok=false') && dupAlias.includes('reason=duplicate_keyword'), dupAlias);

    // 3. Add valid local custom engines (custom-1 primary, custom-2 alternate for switcher testing).
    const added = await fillAndAdd('LocalSearch', 'loc', `${base}/search?q={query}`);
    assert(added.includes('ok=true'), added);
    await p1.until('custom-1 shown', async () => await settings.evaluate(`(()=>{${DEEP}
      return !!deep('settings-chrominimum-page')?.shadowRoot?.querySelector('cr-radio-button[name="custom-1"]');
    })()`));
    const added2 = await fillAndAdd('AltSearch', 'alt', `${base}/alt?q={query}`);
    assert(added2.includes('ok=true'), added2);
    await p1.until('custom-2 shown', async () => await settings.evaluate(`(()=>{${DEEP}
      return !!deep('settings-chrominimum-page')?.shadowRoot?.querySelector('cr-radio-button[name="custom-2"]');
    })()`));

    // Exercise long fields and more than 32 engines without changing later fixtures.
    const bulk = await settings.evaluate(`(async () => {
      const post = (path, body) => fetch('chrominimum://settings/api/' + path, {method:'POST', body});
      const name = 'Long'.repeat(24);
      const template = ${JSON.stringify(base)} + '/search?' + 'x'.repeat(2300) + '&q={query}';
      for (let i=3; i<=34; i++) {
        const body = [name + i, 'longkeywordlongkeyword' + i, template].join(String.fromCharCode(10));
        await post('search-add', body);
      }
      const rejected = await post('search-add', 'x'.repeat(8193));
      const state = await (await post('state')).json();
      const last = state.searchEngines.find(e => e.id === 'custom-34');
      for (let i=34; i>=3; i--) await post('search-remove?id=custom-' + i);
      return [last?.name === name + 34, rejected.status];
    })()`);
    assert.deepEqual(bulk, [true, 413]);

    // 4. Keyword alias works immediately even when default is still 'none'.
    await p1.probe(settings, 'activate:0');
    assert.match(await p1.probe(main, 'list'), /active=Some\(0\)/);
    await p1.submitAddress(main, 'loc привет мир');
    await p1.until('alias search url', async () => await main.evaluate(
      `location.href===${JSON.stringify(`${base}/search?q=%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82%20%D0%BC%D0%B8%D1%80`)}&&document.readyState==='complete'`
    ));

    // 5. Select custom-1 from the inline picker on tab 0: immediately searches on tab 0, saves default, and hides banner.
    const reqInline = p1.count('search_engine_required');
    await p1.submitAddress(main, 'запрос из пикера');
    await p1.until('inline picker requested', () => p1.count('search_engine_required') > reqInline);
    const pickBefore = p1.count('search_picker_selected');
    await p1.addressCmd(main, 'search-pick:custom-1');
    await p1.until('search_picker_selected', () => p1.count('search_picker_selected') > pickBefore);
    assert(p1.last('search_picker_selected').includes('id=custom-1; saved=true'));
    await p1.until('inline picker search url', async () => await main.evaluate(
      `location.href===${JSON.stringify(`${base}/search?q=%D0%B7%D0%B0%D0%BF%D1%80%D0%BE%D1%81%20%D0%B8%D0%B7%20%D0%BF%D0%B8%D0%BA%D0%B5%D1%80%D0%B0`)}&&document.readyState==='complete'`
    ));

    await p1.probe(main, 'activate:1');
    assert.match(await p1.probe(settings, 'list'), /active=Some\(1\)/);
    await p1.until('default selected and prompt hidden', async () => await settings.evaluate(`(()=>{${DEEP}
      const r=deep('settings-chrominimum-page')?.shadowRoot;
      return r?.querySelector('#searchDefault')?.selected==='custom-1'&&!r?.querySelector('#searchPrompt');
    })()`));

    await p1.probe(settings, 'activate:0');
    assert.match(await p1.probe(main, 'list'), /active=Some\(0\)/);
    await p1.submitAddress(main, 'погода');
    await p1.until('single-word search', async () => await main.evaluate(
      `location.href===${JSON.stringify(`${base}/search?q=%D0%BF%D0%BE%D0%B3%D0%BE%D0%B4%D0%B0`)}&&document.readyState==='complete'`
    ));

    await p1.submitAddress(main, '? localhost');
    await p1.until('forced search', async () => await main.evaluate(
      `location.href===${JSON.stringify(`${base}/search?q=localhost`)}&&document.readyState==='complete'`
    ));

    await p1.submitAddress(main, `localhost:${port}/direct`);
    await p1.until('direct localhost', async () => await main.evaluate(
      `location.href===${JSON.stringify(`http://localhost:${port}/direct`)}&&document.readyState==='complete'`
    ));

    // 6. Address bar search switcher ("This time, search with:") is hidden on explicit URLs
    // and shown on cleared/empty/search input or active override, mutually exclusive with the lock.
    const swOnPage = await p1.reportSwitcher(main);
    assert(swOnPage.includes('visible=0; text=L \u25BE; override=none; default=custom-1; lock=1'), swOnPage);
    await p1.addressCmd(main, 'focus');
    await p1.addressCmd(main, 'type:');
    const swOnCleared = await p1.reportSwitcher(main);
    assert(swOnCleared.includes('visible=1; text=L \u25BE; override=none; default=custom-1; lock=0'), swOnCleared);
    const swMenu = await p1.switcherMenu(main);
    assert(/(В этот раз искать в:|This time, search with:)/.test(swMenu), swMenu);
    assert(/LocalSearch \(loc\) — (по умолчанию|default)/.test(swMenu), swMenu);
    assert(swMenu.includes('AltSearch (alt)'), swMenu);

    // 6a. Picking another engine keeps cleared address ready for typing and highlights override; Esc restores URL and hides switcher.
    const onceBefore = p1.count('search_switcher_selected');
    await p1.addressCmd(main, 'search-switcher-pick:custom-2');
    await p1.until('switcher once', () => p1.count('search_switcher_selected') > onceBefore);
    assert(p1.last('search_switcher_selected').includes('mode=once; id=custom-2'));
    const swOverride = await p1.reportSwitcher(main);
    assert(swOverride.includes('visible=1; text=A \u25BE; override=custom-2; default=custom-1; lock=0'), swOverride);
    const addrCleared = await p1.reportAddress(main);
    assert(addrCleared.includes('focused=1; text=;'), `expected cleared address ready for search: ${addrCleared}`);

    await p1.addressCmd(main, 'escape');
    const swAfterEsc = await p1.reportSwitcher(main);
    assert(swAfterEsc.includes('visible=0; text=L \u25BE; override=none; default=custom-1; lock=1'), swAfterEsc);
    const addrRestored = await p1.reportAddress(main);
    assert(addrRestored.includes(`http://localhost:${port}/direct`), addrRestored);

    // 6b. Selecting an override while a draft is already typed shows switcher, hides lock, preserves the draft, searches once via custom-2, and restores lock after navigation.
    await p1.addressCmd(main, 'focus');
    await p1.addressCmd(main, 'type:разовый поиск');
    const swBeforeOnce = await p1.reportSwitcher(main);
    assert(swBeforeOnce.includes('visible=1; text=L \u25BE; override=none; default=custom-1; lock=0'), swBeforeOnce);
    const once2 = p1.count('search_switcher_selected');
    await p1.addressCmd(main, 'search-switcher-pick:custom-2');
    await p1.until('switcher once 2', () => p1.count('search_switcher_selected') > once2);
    const keptDraftBeforeSearch = await p1.reportAddress(main);
    assert(keptDraftBeforeSearch.includes('text=разовый поиск'), keptDraftBeforeSearch);
    await p1.addressCmd(main, 'enter');
    await p1.until('alt search url', async () => await main.evaluate(
      `location.href===${JSON.stringify(`${base}/alt?q=%D1%80%D0%B0%D0%B7%D0%BE%D0%B2%D1%8B%D0%B9%20%D0%BF%D0%BE%D0%B8%D1%81%D0%BA`)}&&document.readyState==='complete'`
    ));
    const swAfterOnce = await p1.reportSwitcher(main);
    assert(swAfterOnce.includes('visible=0; text=L \u25BE; override=none; default=custom-1; lock=1'), swAfterOnce);

    // Next bare search still uses the untouched default engine (custom-1).
    await p1.submitAddress(main, 'после разового');
    await p1.until('default after once', async () => await main.evaluate(
      `location.href===${JSON.stringify(`${base}/search?q=%D0%BF%D0%BE%D1%81%D0%BB%D0%B5%20%D1%80%D0%B0%D0%B7%D0%BE%D0%B2%D0%BE%D0%B3%D0%BE`)}&&document.readyState==='complete'`
    ));

    results.phase2 = {
      searches: [...hits.search],
      altSearches: [...hits.alt],
      directHosts: [...hits.direct],
    };
    assert.deepEqual(hits.search, ['привет мир', 'запрос из пикера', 'погода', 'localhost', 'после разового']);
    assert.deepEqual(hits.alt, ['разовый поиск']);
    assert(hits.direct.includes(`localhost:${port}`));
    await p1.finish(main);

    // Phase 3: Persistence across restart, switching to duckduckgo, removing custom-1.
    const p2 = await launchPhase(exe, data, output, 'phase2', `${base}/`);
    phases.push(p2);
    const main2 = await p2.open(`${base}/`);
    await p2.until('phase2 ready', async () => p2.count('main_frame_loaded; status=200') > 0 &&
      await main2.evaluate(`location.href===${JSON.stringify(base + '/')} && document.readyState==='complete' && !!document.querySelector('main')`));

    await p2.submitAddress(main2, 'after restart');
    await p2.until('persisted search', async () => await main2.evaluate(
      `location.href===${JSON.stringify(`${base}/search?q=after%20restart`)}&&document.readyState==='complete'`
    ));

    // Leave a one-off selection on this tab, then remove the provider
    // from the settings tab and reuse its ID before returning.
    await p2.addressCmd(main2, 'search-switcher-pick:custom-2');
    assert.match(await p2.reportSwitcher(main2), /override=custom-2;/);
    await p2.menuSettings(main2);
    const settings2 = await p2.open('chrome://settings/chrominimum');
    await p2.until('settings2 rendered', async () => await settings2.evaluate(`(()=>{${DEEP}
      return deep('settings-chrominimum-page')?.shadowRoot?.querySelector('#searchDefault')?.selected==='custom-1';
    })()`));

    const ddgBefore = p2.count('settings_api; call=search_default');
    await settings2.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('cr-radio-button[name="duckduckgo"]').click()})()`);
    await p2.until('duckduckgo saved', () => p2.count('settings_api; call=search_default') > ddgBefore);
    assert(p2.last('settings_api; call=search_default').includes('id=duckduckgo; saved=true'));
    await p2.until('remove button ready', async () => await settings2.evaluate(`(()=>{${DEEP}
      const r=deep('settings-chrominimum-page')?.shadowRoot;
      return r?.querySelector('#searchDefault')?.selected==='duckduckgo'&&!r?.querySelector('.search-engine-remove[data-id="custom-1"]')?.disabled;
    })()`));

    const replacement = await settings2.evaluate(`(async () => {
      const post = (path, body) => fetch('chrominimum://settings/api/' + path, {method: 'POST', body});
      await post('search-remove?id=custom-2');
      const added = await (await post('search-add', 'Replacement\\nnew\\n' + ${JSON.stringify(base)} + '/new?q={query}')).json();
      return added.searchEngines.find(e => e.id === 'custom-2')?.name;
    })()`);
    assert.equal(replacement, 'Replacement');
    await p2.probe(settings2, 'activate:0');
    assert.match(await p2.reportSwitcher(main2), /override=none; default=duckduckgo/);
    await p2.probe(main2, 'activate:1');

    const remBefore = p2.count('settings_api; call=search_remove');
    await settings2.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('.search-engine-remove[data-id="custom-1"]').click()})()`);
    await p2.until('custom removed', () => p2.count('settings_api; call=search_remove') > remBefore);
    assert(p2.last('settings_api; call=search_remove').includes('id=custom-1; removed=true'));

    await p2.until('custom removed from UI', async () => await settings2.evaluate(`(()=>{${DEEP}
      return !deep('settings-chrominimum-page')?.shadowRoot?.querySelector('cr-radio-button[name="custom-1"]');
    })()`));
    await p2.finish(settings2);

    const diskSettings = fs.readFileSync(path.join(data, 'shell-settings'), 'utf8');
    assert(diskSettings.includes('search_default=duckduckgo'), diskSettings);
    assert(!diskSettings.includes('custom-1'), diskSettings);
    results.phase3 = {persisted: true, diskSettings: diskSettings.trim()};

    // Phase 4: On a fresh profile (default=none) and blank new page (about:blank),
    // the switcher is immediately visible and picking an engine sets it as default.
    const dataFresh = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-search-fresh-'));
    try {
      const p3 = await launchPhase(exe, dataFresh, output, 'phase3', 'about:blank');
      phases.push(p3);
      const main3 = await p3.open('about:blank');
      await p3.until('phase3 ready', async () => await main3.evaluate("document.readyState==='complete'"));
      await delay(400);
      const swBlankBefore = await p3.reportSwitcher(main3);
      assert(swBlankBefore.includes('visible=1; text=? \u25BE; override=none; default=none; lock=0'), swBlankBefore);
      const firstPickBefore = p3.count('search_switcher_selected');
      await p3.addressCmd(main3, 'search-switcher-pick:yandex');
      await p3.until('switcher first pick', () => p3.count('search_switcher_selected') > firstPickBefore);
      assert(p3.last('search_switcher_selected').includes('mode=first; id=yandex; saved=true'));
      const swFresh = await p3.reportSwitcher(main3);
      assert(swFresh.includes('visible=1; text=Я \u25BE; override=none; default=yandex; lock=0'), swFresh);
      await p3.finish(main3);
      const freshSettings = fs.readFileSync(path.join(dataFresh, 'shell-settings'), 'utf8');
      assert(freshSettings.includes('search_default=yandex'), freshSettings);
      results.phase4 = {firstSwitcherDefault: 'yandex'};
    } finally {
      try { fs.rmSync(dataFresh, {recursive: true, force: true}); } catch {}
    }
  } finally {
    for (const p of phases) p.dispose();
    server.close();
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify({passed: Boolean(results.phase4), results}, null, 2));
    try { fs.rmSync(data, {recursive: true, force: true}); } catch {}
  }
  console.log('search-engine: passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
