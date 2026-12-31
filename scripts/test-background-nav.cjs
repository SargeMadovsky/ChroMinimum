// Hold the TLS handshake until the address bar belongs to a different tab.
// Only loopback, using the existing --test-address-input resolver mapping.
const fs = require('node:fs'), path = require('node:path'), net = require('node:net');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');
const {observeChild, requireRunning, waitForTestPort} = require('./diagnose-media.cjs');
const {connect, finishWindow, listenSafe} = require('./tab-test.cjs');

async function main() {
  const [exe, out] = process.argv.slice(2).map(p => path.resolve(p));
  fs.mkdirSync(out);
  const profile = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ChroMinimum-nav-'));
  const fixture = await listenSafe((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end('<!doctype html><title>Page</title>');
  });
  const base = 'http://127.0.0.1:' + fixture.address().port;
  const held = new Set(), hits = [];
  let release = false;
  const rejectTLS = s => s.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  const server = net.createServer(s => {
    s.on('error', () => {});
    s.on('close', () => held.delete(s));
    s.once('data', buf => {
      if (buf[0] === 22) {
        if (release) rejectTLS(s);
        else held.add(s);
        return;
      }
      hits.push(buf.toString().split(' ')[1]);
      s.end('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n<title>Retry</title>');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const target = 'fallback.example:' + server.address().port + '/hidden';
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHROMINIMUM_')));
  env.CHROMINIMUM_DATA_DIR = profile;
  const child = spawn(exe, ['--smoke-test', '--test-cdp', '--test-address-input', '--test-tabs', '--url=' + base + '/a'], {env, stdio:'ignore'});
  const state = observeChild(child);
  const log = () => fs.readFileSync(path.join(profile, 'smoke.log'), 'utf8').split(/\r?\n/);
  const sockets = [];
  const until = async (name, test, ms = 20000) => {
    for (let t = 0; t < ms; t += 75) {
      requireRunning(state);
      const hit = await test();
      if (hit) return hit;
      await delay(75);
    }
    throw Error(name + ' ' + JSON.stringify({hits, log:log().slice(-10)}));
  };
  try {
    const port = await waitForTestPort(child, state, path.join(profile, 'profile-smoke/DevToolsActivePort'));
    const page = async url => {
      const desc = await until(url, async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(p => p.type === 'page' && p.url === url));
      const p = await connect(desc.webSocketDebuggerUrl, true);
      sockets.push(p);
      await until('loaded', () => p.evaluate("document.readyState==='complete' && document.visibilityState==='visible'"));
      return p;
    };
    let seq = 0;
    const command = async (p, cmd) => {
      await p.evaluate('document.title=' + JSON.stringify('ChroMinimum test ' + cmd + '#' + ++seq));
      await delay(160);
    };
    await until('first page', async () => log().includes('main_frame_url=' + base + '/a'), 60000);
    const p = await page(base + '/a');
    await command(p, 'address focus');
    await command(p, 'address type:' + target);
    // CDP waits for a pending navigation before evaluating more JS. Queue
    // the click in the old document first, while its context is still active.
    await p.evaluate("setTimeout(() => { document.title='ChroMinimum test tabs new#50' }, 1200); true");
    await command(p, 'address enter');
    await until('TLS client hello', async () => held.size);
    await until('new tab command', async () => log().some(l => l.startsWith('tabs_probe; new;')));
    const other = await page('about:blank');
    await command(other, 'tabs list');
    assert(log().some(l => l.includes('tabs_probe; list; count=2; active=Some(1)')));
    await command(other, 'address type:keep my text');
    release = true;
    for (const s of held) rejectTLS(s);
    await until('background HTTP retry', async () => hits.includes('/hidden'));
    await until('background commit', () => p.evaluate("document.readyState==='complete' && location.href===" + JSON.stringify('http://' + target)));
    assert.equal(await p.evaluate("document.visibilityState"), 'hidden');
    await command(other, 'address report');
    assert(log().some(l => l.includes('text=keep my text;')));
    assert.equal(hits.filter(h => h === '/hidden').length, 1);
    assert.equal(log().filter(l => l.startsWith('address_http_fallback;')).length, 1);
    console.log('One retry in hidden tab, foreground draft intact');
    await command(other, 'tabs activate:0');
    await until('visible', () => p.evaluate("document.visibilityState==='visible'"));
    for (const url of ['about:blank', base + '/b']) {
      await p.call('Page.navigate', {url});
      await until('commit ' + url, () => p.evaluate("location.href===" + JSON.stringify(url) + " && document.readyState==='complete'"));
    }
    const history = await p.call('Page.getNavigationHistory');
    assert.deepEqual(history.entries.slice(-3).map(e => e.url), ['http://' + target, 'about:blank', base + '/b']);
    for (const [key, url] of [['back','http://' + target], ['forward',base + '/b']]) {
      await command(p, 'address alt-' + key);
      await until('alt-' + key, () => p.evaluate("location.href===" + JSON.stringify(url) + " && document.readyState==='complete'"));
    }
    console.log('Alt+Left and Alt+Right skipped about:blank');
    await finishWindow(p, ++seq, state, log, 'background-nav');
  } finally {
    for (const p of sockets) p.close();
    if (!state.finished) child.kill();
    state.detach();
    fixture.closeAllConnections();
    fixture.close();
    for (const s of held) s.destroy();
    server.close();
    if (fs.existsSync(path.join(profile, 'smoke.log'))) {
      fs.copyFileSync(path.join(profile, 'smoke.log'), path.join(out, 'smoke.log'));
    }
    if (state.code === 0) {
      await fs.promises.rm(profile, {recursive:true, force:true, maxRetries:10, retryDelay:200});
    }
  }
}
main().catch(e => {console.error(e); process.exitCode = 1;});
