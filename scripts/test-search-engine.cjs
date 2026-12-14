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

  for (let i = 0; !fs.existsSync(portFile) && i < 1200; i++) {
    requireRunning(state);
    await delay(100);
  }
  const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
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
  const dispose = () => {
    for (const s of sockets) s.close();
    if (!state.finished) { try { child.kill(); } catch {} }
    state.detach();
    if (fs.existsSync(smokePath)) {
      try { fs.writeFileSync(path.join(output, `smoke-${phaseName}.log`), log().join('\n') + '\n'); } catch {}
    }
  };
  return {pages, until, open, probe, submitAddress, menuSettings, log, count, last, finish, dispose};
}

async function main() {
  const [exe, output] = process.argv.slice(2).map(p => path.resolve(p));
  assert(exe && output, 'Usage: <exe> <new-output-dir>');
  fs.mkdirSync(output);

  const hits = {search: [], direct: []};
  const server = await listenSafe((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/search') hits.search.push(u.searchParams.get('q') ?? '');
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
    // Phase 1 & 2: D050 default=none redirect, custom engine validation, alias search,
    // single-word search vs explicit host, and clean shutdown.
    const p1 = await launchPhase(exe, data, output, 'phase1', `${base}/`);
    phases.push(p1);
    const main = await p1.open(`${base}/`);
    await p1.until('fixture ready', async () => await main.evaluate("document.readyState==='complete'"));
    await delay(400);

    // 1. Bare single-word search with no default opens settings with prompt and zero leaked queries.
    const reqBefore = p1.count('search_engine_required');
    await p1.submitAddress(main, 'погода');
    await p1.until('search_engine_required', () => p1.count('search_engine_required') > reqBefore);
    assert.equal(hits.search.length, 0, 'must not send query before search engine is selected');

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
    results.phase1 = {searchUi, leakedQueries: hits.search.length};

    const fillAndAdd = async (name, keyword, template) => {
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

    // 2. Reject invalid scheme and duplicate alias.
    const badScheme = await fillAndAdd('BadJs', 'bj', 'javascript:{query}');
    assert(badScheme.includes('ok=false') && badScheme.includes('reason=invalid_url'), badScheme);
    const dupAlias = await fillAndAdd('DupG', 'g', `${base}/dup?q={query}`);
    assert(dupAlias.includes('ok=false') && dupAlias.includes('reason=duplicate_keyword'), dupAlias);

    // 3. Add valid local custom engine.
    const added = await fillAndAdd('LocalSearch', 'loc', `${base}/search?q={query}`);
    assert(added.includes('ok=true'), added);
    await p1.until('custom-1 shown', async () => await settings.evaluate(`(()=>{${DEEP}
      return !!deep('settings-chrominimum-page')?.shadowRoot?.querySelector('cr-radio-button[name="custom-1"]');
    })()`));

    // 4. Keyword alias works immediately even when default is still 'none'.
    await p1.probe(settings, 'activate:0');
    assert.match(await p1.probe(main, 'list'), /active=Some\(0\)/);
    await p1.submitAddress(main, 'loc привет мир');
    await p1.until('alias search url', async () => await main.evaluate(
      `location.href===${JSON.stringify(`${base}/search?q=%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82%20%D0%BC%D0%B8%D1%80`)}&&document.readyState==='complete'`
    ));

    // 5. Select custom-1 as default -> banner disappears, single-word & '?' queries work, localhost:port stays direct.
    await p1.probe(main, 'activate:1');
    assert.match(await p1.probe(settings, 'list'), /active=Some\(1\)/);
    const defBefore = p1.count('settings_api; call=search_default');
    await settings.evaluate(`(()=>{${DEEP}deep('settings-chrominimum-page').shadowRoot.querySelector('cr-radio-button[name="custom-1"]').click()})()`);
    await p1.until('search_default saved', () => p1.count('settings_api; call=search_default') > defBefore);
    assert(p1.last('settings_api; call=search_default').includes('id=custom-1; saved=true'));
    await p1.until('prompt hidden', async () => await settings.evaluate(`(()=>{${DEEP}return !deep('settings-chrominimum-page').shadowRoot.querySelector('#searchPrompt');})()`));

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
    results.phase2 = {
      searches: [...hits.search],
      directHosts: [...hits.direct],
    };
    assert.deepEqual(hits.search, ['привет мир', 'погода', 'localhost']);
    assert(hits.direct.includes(`localhost:${port}`));
    await p1.finish(main);

    // Phase 3: Persistence across restart, switching to duckduckgo, removing custom-1.
    const p2 = await launchPhase(exe, data, output, 'phase2', `${base}/`);
    phases.push(p2);
    const main2 = await p2.open(`${base}/`);
    await p2.until('phase2 ready', async () => await main2.evaluate("document.readyState==='complete'"));
    await delay(400);

    await p2.submitAddress(main2, 'after restart');
    await p2.until('persisted search', async () => await main2.evaluate(
      `location.href===${JSON.stringify(`${base}/search?q=after%20restart`)}&&document.readyState==='complete'`
    ));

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
  } finally {
    for (const p of phases) p.dispose();
    server.close();
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify({passed: Boolean(results.phase3), results}, null, 2));
  }
  console.log('search-engine: passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
