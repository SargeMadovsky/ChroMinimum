// Tabs of one window (D051) with a disposable profile and a loopback
// fixture: background tabs by middle click, switching and closing through the
// strip buttons' delegates (smoke hook, same posted path as a click), and the
// primary tab closing while others remain, and the downloads list as a tab
// (Ctrl+J through the window's accelerator; asking again reuses it). Usage: <exe> <new-output-dir> [--require-background-web]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const http = require('node:http');
const {spawn} = require('node:child_process');
const assert = require('node:assert/strict');
const {observeChild, requireRunning, waitForExit, waitForTestPort} = require('./diagnose-media.cjs');
const delay = ms => new Promise(r => setTimeout(r, ms));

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

async function main() {
  const [exe, output] = process.argv.slice(2).map(p => path.resolve(p));
  assert(exe && output, 'Usage: <exe> <new-output-dir> [--require-background-web]');
  fs.mkdirSync(output);
  const results = {};
  const record = (name, value) => { results[name] = value; console.log(name, JSON.stringify(value)); };
  const server = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    if (req.url === '/') return res.end(`<!doctype html><title>Tabs fixture</title>
      <style>a{display:block;margin:12px;font:20px sans-serif;width:320px;height:36px}</style>
      <a id="one" href="/one">One</a><a id="two" href="/two">Two</a>`);
    res.end(`<!doctype html><title>${req.url}</title>${req.url}`);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-tabs-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHROMINIMUM_')));
  env.CHROMINIMUM_DATA_DIR = data;
  const child = spawn(exe, ['--smoke-test', '--test-cdp', '--test-tabs', '--test-chrome-downloads', `--url=${base}/`], {env, stdio: 'ignore'});
  const state = observeChild(child);
  const portFile = path.join(data, 'profile-smoke', 'DevToolsActivePort');
  const log = () => fs.existsSync(path.join(data, 'smoke.log')) ? fs.readFileSync(path.join(data, 'smoke.log'), 'utf8').split(/\r?\n/) : [];
  const count = prefix => log().filter(l => l.startsWith(prefix)).length;
  const last = prefix => log().filter(l => l.startsWith(prefix)).at(-1);
  const tabs = {};
  let n = 0;
  try {
    const port = await waitForTestPort(child, state, portFile);
    const pages = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter(p => p.type === 'page');
    const until = async (what, test, ms = 20000) => {
      for (let t = 0; t < ms; t += 100) { requireRunning(state); const v = await test(); if (v) return v; await delay(100); }
      throw Error(`timed out: ${what}`);
    };
    const page = async url => until(`page ${url}`, async () => (await pages()).find(p => p.url === url));
    const open = async url => { tabs[url] ??= await connect((await page(url)).webSocketDebuggerUrl); return tabs[url]; };
    const visibility = async url => (await open(url)).evaluate('document.visibilityState');
    const main = await open(`${base}/`);
    await until('fixture ready', async () => await main.evaluate("document.readyState==='complete'&&!!document.getElementById('two')").catch(() => false));
    // The shell reads commands from the active tab's title (smoke hook).
    const probe = async command => {
      const before = count('tabs_probe');
      for (const t of Object.values(tabs)) {
        if (await t.evaluate('document.visibilityState').catch(() => '') !== 'visible') continue;
        await t.evaluate(`document.title=${JSON.stringify(`ChroMinimum test tabs ${command}#${++n}`)}`);
        break;
      }
      await until(`probe ${command}`, async () => count('tabs_probe') > before, 5000);
      return last('tabs_probe');
    };
    const middle = async id => {
      await main.evaluate("if (!window.__l) { window.__l = 1; window.__downs = 0; addEventListener('mousedown', () => window.__downs++, true); } true");
      const box = await main.evaluate(`(()=>{const r=document.getElementById('${id}').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
      const e = {x: box[0], y: box[1], button: 'middle', clickCount: 1};
      const before = await main.evaluate('window.__downs');
      for (let a = 0; a < 5; a++) {
        await main.call('Page.bringToFront');
        await until('fixture visible and focused before middle click', () =>
          main.evaluate("document.visibilityState==='visible' && document.hasFocus()"), 5000);
        await main.call('Input.dispatchMouseEvent', {type: 'mouseMoved', x: e.x, y: e.y});
        await main.call('Input.dispatchMouseEvent', {type: 'mousePressed', ...e});
        await main.call('Input.dispatchMouseEvent', {type: 'mouseReleased', ...e});
        for (let t = 0; t < 10; t++) { if (await main.evaluate('window.__downs') > before) return; await delay(100); }
      }
      throw Error(`middle click ${id} not delivered`);
    };
    for (const id of ['one', 'two']) {
      const c = count('tab_created');
      await middle(id);
      await until(`tab ${id}`, async () => count('tab_created') > c);
      const childTab = await open(`${base}/${id}`);
      await until(`document ${id} loaded`, () => childTab.evaluate("document.readyState==='complete'"));
      const initial = await childTab.evaluate('({length: history.length, opener: window.opener === null, hidden: document.hidden})');
      assert.deepEqual(initial, {length: 1, opener: true, hidden: true});
    }
    record('direct_background_tabs', count('tab_background_web'));
    if (process.argv.includes('--require-background-web')) {
      assert.equal(results.direct_background_tabs, 2, 'both HTTP links must use CEF patch 0029');
    }
    record('three_tabs', await probe('list'));
    assert.match(results.three_tabs, /count=3; active=Some\(0\); strip_visible=true/);

    await probe('activate:1');
    await until('one visible', async () => await visibility(`${base}/one`) === 'visible');
    record('switch_to_one', {main: await visibility(`${base}/`), strip: await probe('list')});
    assert.equal(results.switch_to_one.main, 'hidden');
    assert.match(results.switch_to_one.strip, /active=Some\(1\)/);

    await probe('activate:2');
    await until('two visible', async () => await visibility(`${base}/two`) === 'visible');
    record('switch_to_two', {one: await visibility(`${base}/one`)});
    assert.equal(results.switch_to_two.one, 'hidden');

    // The primary tab closes while others remain: the window stays.
    let c = count('tab_closed');
    await probe('close:0');
    await until('primary closed', async () => count('tab_closed') > c);
    tabs[`${base}/`].close(); delete tabs[`${base}/`];
    await delay(500);
    record('after_primary_closed', {pages: (await pages()).map(p => p.url), strip: await probe('list')});
    assert.match(results.after_primary_closed.strip, /count=2/);

    // Closing the active tab shows its neighbour; the strip stays (title bar, D055).
    c = count('tab_closed');
    await probe('close:1');
    await until('active closed', async () => count('tab_closed') > c);
    tabs[`${base}/two`].close(); delete tabs[`${base}/two`];
    await until('one visible again', async () => await visibility(`${base}/one`) === 'visible');
    record('last_tab', await probe('list'));
    assert.match(results.last_tab, /count=1; active=Some\(0\); strip_visible=true/);

    // The downloads list opens as a foreground tab; asking again shows it.
    const shortcut = async () => {
      const handled = count('downloads_shortcut_handled');
      await (await open(`${base}/one`)).evaluate(`document.title=${JSON.stringify(`ChroMinimum test downloads shortcut`)}`);
      await until('shortcut', async () => count('downloads_shortcut_handled') > handled, 5000);
      await (await open(`${base}/one`)).evaluate(`document.title='One'`);
    };
    await shortcut();
    const downloads = await open('chrome://downloads/');
    await until('downloads visible', async () => await downloads.evaluate('document.visibilityState') === 'visible');
    const strip = await until('downloads tab', async () => { const s = await probe('list').catch(() => ''); return /count=2; active=Some\(1\)/.test(s) && s; });
    record('downloads_tab', {strip, one: await visibility(`${base}/one`)});
    assert.equal(results.downloads_tab.one, 'hidden');
    await probe('activate:0');
    await until('one visible again', async () => await visibility(`${base}/one`) === 'visible');
    await shortcut();
    await until('downloads shown again', async () => await downloads.evaluate('document.visibilityState') === 'visible');
    record('downloads_reused', {pages: (await pages()).filter(p => p.url.startsWith('chrome://downloads')).length, strip: await probe('list')});
    assert.equal(results.downloads_reused.pages, 1, 'one downloads tab');
    assert.match(results.downloads_reused.strip, /count=2; active=Some\(1\)/);
  } finally {
    const rest = Object.values(tabs);
    for (const t of rest) { try { await t.call('Page.close'); } catch {} t.close(); }
    try { await waitForExit(state, 20000); } catch { child.kill(); }
    state.detach();
    for (const f of ['smoke.log', 'cef.log']) if (fs.existsSync(path.join(data, f))) fs.copyFileSync(path.join(data, f), path.join(output, f));
    record('shutdown', log().includes('shutdown_complete'));
    server.close();
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(results, null, 2));
    if (results.shutdown) fs.rmSync(data, {recursive: true, force: true, maxRetries: 3});
  }
  assert(results.shutdown, 'clean shutdown');
  console.log('tabs: passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
