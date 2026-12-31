// node scripts/test-local-protection.cjs <exe> <new-output-dir> [--settings|--updates]
// Only --updates opts in to real list downloads in the test profile.
// The fixture switch only adds reserved localhost names in a disposable smoke
// profile. Never navigate to a URL from a threat feed. Do not publish raw logs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {observeChild, requireRunning, waitForExit, waitForTestPort} = require('./diagnose-media.cjs');

const warning = 'chrominimum://blocked/';
// Check against independently declared URLs, including absence of query data.
const feeds = [
  'https://hole.cert.pl/domains/v2/domains.txt',
  'https://malware-filter.gitlab.io/urlhaus-filter/urlhaus-filter-domains-online.txt',
  'https://malware-filter.gitlab.io/phishing-filter/phishing-filter.txt',
  'https://ublockorigin.github.io/uAssets/filters/badware.txt',
  'https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/wildcard/tif.medium-onlydomains.txt',
];
const feedHosts = feeds.map(url => new URL(url).hostname);
const denied = host => /(^|\.)(blocked|xn--bcher-kva)\.localhost\.?$/i.test(host);
const report = {checks: [], requests: [], runs: [], passed: false};
const url = (host, route) => `http://${host}:${server.address().port}${route}`;
const blocked = route => url('blocked.localhost', route);
const home = () => url('127.0.0.1', '/origin');
const server = http.createServer((req, res) => {
  const host = req.headers.host.split(':')[0];
  const route = new URL(req.url, 'http://127.0.0.1').pathname;
  const blockedPath = host === 'blocked-path.localhost' && route === '/bad';
  report.requests.push({host, route, method: req.method, blockedPath});
  res.setHeader('Cache-Control', 'no-store');
  if (route === '/favicon.ico') return res.writeHead(204).end();
  if (['/r302', '/r307'].includes(route)) {
    return res.writeHead(Number(route.slice(2)), {Location: blocked('/destination' + route)}).end();
  }
  res.writeHead(200, {'Content-Type': 'text/html;charset=utf-8'});
  res.end(`<!doctype html><title>Local fixture</title><h1>Loopback</h1>
    <form method="post" action="${blocked('/post')}"><input name="field" value="secret-fixture"></form>`);
});

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let serial = 0;
  const pending = new Map();
  socket.onclose = () => { for (const complete of pending.values()) complete({error: true}); };
  socket.onmessage = event => {
    const reply = JSON.parse(event.data);
    pending.get(reply.id)?.(reply);
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timeout = setTimeout(() => { pending.delete(id); reject(Error('Timeout ' + method)); }, 10000);
    pending.set(id, reply => {
      clearTimeout(timeout);
      pending.delete(id);
      if (reply.error || reply.result?.exceptionDetails) reject(Error('Failed ' + method));
      else resolve(reply.result);
    });
    socket.send(JSON.stringify({id, method, params}));
  });
  const evaluate = async expression => (await call('Runtime.evaluate',
    {expression, returnByValue: true, awaitPromise: true})).result.value;
  return {call, evaluate, close: () => socket.close()};
}

function network(file) {
  const {events, constants: {logEventTypes}} = JSON.parse(fs.readFileSync(file, 'utf8'));
  const hosts = {};
  const requests = new Set();
  const fetched = new Set();
  let safeBrowsing = 0, deniedJobs = 0, leaked = 0, privateHeaders = 0, unexpected = 0;
  for (const {type, params, source} of events) {
    if (type === logEventTypes.HTTP_TRANSACTION_SEND_REQUEST_HEADERS && requests.has(source.id)
        && params?.headers?.some(line => /^(cookie|authorization|referer):/i.test(line))) privateHeaders++;
    if (type !== logEventTypes.URL_REQUEST_START_JOB || !/^https?:/.test(params?.url)) continue;
    const {hostname} = new URL(params.url);
    if (denied(hostname)) deniedJobs++;
    if (hostname === '127.0.0.1' || /\.localhost\.?$/.test(hostname)) continue;
    hosts[hostname] = (hosts[hostname] || 0) + 1;
    if (feedHosts.includes(hostname)) {
      requests.add(source.id);
      if (params.method !== 'GET' || !feeds.includes(params.url)) unexpected++;
      else fetched.add(params.url);
    }
    if (/safebrowsing|^sb-ssl\./.test(hostname)) safeBrowsing++;
    if (/secret-fixture|blocked\.localhost/i.test(params.url)) leaked++;
  }
  return {hosts, safeBrowsing, deniedJobs, leaked, privateHeaders, unexpected, feeds: fetched.size};
}

function safeBrowsingPref(output) {
  const values = {};
  for (const relative of ['Default/Preferences', 'Default/Secure Preferences', 'Preferences']) {
    const file = path.join(output, 'profile-smoke', relative);
    if (!fs.existsSync(file)) continue;
    const prefs = JSON.parse(fs.readFileSync(file, 'utf8'));
    const enabled = prefs.safebrowsing?.enabled ?? prefs['safebrowsing.enabled'];
    values[relative] = typeof enabled === 'boolean' ? enabled : null;
  }
  return values;
}

async function run(exe, output, name, initial, test) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(CHROMINIMUM_|GOOGLE_API_KEY$|GOOGLE_DEFAULT_CLIENT_)/i.test(key)));
  env.CHROMINIMUM_DATA_DIR = output;
  const portFile = path.join(output, 'profile-smoke', 'DevToolsActivePort');
  if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  const args = ['--smoke-test', '--test-cdp', '--test-net-log', '--test-local-protection', '--test-local-protection-port=' + server.address().port,
    '--url=' + initial];
  const child = spawn(exe, args, {env, stdio: 'ignore'});
  const state = observeChild(child);
  const info = {name};
  report.runs.push(info);
  const until = async (label, probe, ms = 12000) => {
    const deadline = Date.now() + ms;
    do {
      requireRunning(state);
      const value = await probe().catch(() => false);
      if (value) return value;
      await delay(75);
    } while (Date.now() < deadline);
    throw Error('Timeout ' + name + ': ' + label);
  };
  let client;
  try {
    const port = await waitForTestPort(child, state, portFile, 30000);
    const address = '127.0.0.1:' + port;
    const target = await until('initial page', async () => {
      const pages = await (await fetch('http://' + address + '/json/list', {
        redirect: 'error', signal: AbortSignal.timeout(2000),
      })).json();
      return pages.find(p => p.type === 'page' && [initial, warning].includes(p.url));
    });
    assert(target.webSocketDebuggerUrl.startsWith('ws://' + address + '/devtools/page/'));
    client = await connect(target.webSocketDebuggerUrl);
    const {call, evaluate} = client;
    const ready = url => until(url, () => evaluate(
      `location.href === ${JSON.stringify(url)} && document.readyState === "complete"`));
    const visit = async url => { await call('Page.navigate', {url}); await ready(url); };
    const screenshot = async file => {
      const shot = await call('Page.captureScreenshot', {format: 'png'});
      fs.writeFileSync(path.join(output, file + '.png'), Buffer.from(shot.data, 'base64'));
    };
    const log = () => fs.readFileSync(path.join(output, 'smoke.log'), 'utf8');
    try {
      // DevTools can attach before the network service sends the very first
      // loopback request. Start the navigation assertions after that load.
      if (name === 'offline') {
        await until('initial loopback commit', async () =>
          log().split(/\r?\n/).includes('main_frame_url=' + initial), 60000);
      }
      await test({call, evaluate, ready, visit, screenshot, until, info, log});
    } catch (error) {
      await screenshot(name + '-failure').catch(() => {});
      throw error;
    }
  } finally {
    if (client) {
      await client.call('Page.close').catch(() => {});
      client.close();
    }
    try { info.exit = await waitForExit(state, 18000); }
    catch (error) { if (!state.finished) child.kill(); throw error; }
    const archive = file => {
      const dest = path.join(output, name + '-' + file);
      fs.renameSync(path.join(output, file), dest);
      return dest;
    };
    const log = fs.readFileSync(archive('smoke.log'), 'utf8');
    info.shutdown = log.includes('shutdown_complete');
    info.fetches = (log.match(/local_protection_fetch/g) || []).length;
    info.ready = (log.match(/local_protection_ready/g) || []).length;
    info.blocked = (log.match(/local_protection_blocked/g) || []).length;
    info.safeBrowsingEnabled = safeBrowsingPref(output);
    info.net = network(archive('netlog.json'));
    console.log(name, JSON.stringify(info));
    assert(info.exit === 0 && info.shutdown, 'unclean shutdown');
    assert(!report.requests.some(r => denied(r.host) || r.blockedPath), 'blocked request reached server');
    assert.equal(info.net.safeBrowsing, 0, 'online Safe Browsing request');
    assert.equal(info.net.deniedJobs, 0, 'blocked domain reached the request layer');
    assert.equal(info.net.leaked, 0, 'fixture marker in external URL');
    assert.equal(info.net.privateHeaders, 0, 'unexpected private headers sent to a source');
    assert.equal(info.net.unexpected, 0, 'unapproved source request');
    if (name === 'offline' || name === 'revoked') {
      assert.equal(info.fetches, 0, 'update started without consent');
      assert.equal(info.net.feeds, 0, 'feed request without consent');
    }
  }
}

async function navigation({ready, visit, call, evaluate, screenshot, until, log}) {
  await ready(home());
  for (const [name, dest, action] of [
    ['direct', blocked('/direct?secret-fixture=1')],
    ['exact-path', url('blocked-path.localhost', '/bad')],
    ['path-with-query', url('blocked-path.localhost', '/bad?test')],
    ['subdomain', url('second.blocked.localhost', '/sub')],
    ['idn', url('bücher.localhost', '/idn')],
    ['mixed-case', url('BLocKEd.LOCALHOST', '/mixed')],
    ['redirect', url('127.0.0.1', '/r302')],
    ['post', null, 'document.forms[0].submit()'],
    ['307-post', null, 'document.forms[0].action="/r307";document.forms[0].submit()'],
    ['script', null, `location.assign("${blocked('/script')}")`],
    ['https', blocked('/tls').replace('http:', 'https:')],
    ['trailing-dot', url('blocked.localhost.', '/dot')],
  ]) {
    if (action) await evaluate(action + ';true');
    else await call('Page.navigate', {url: dest});
    await ready(warning);
    assert(['Переход заблокирован', 'Navigation blocked'].includes(
      await evaluate('document.querySelector("h1")?.textContent.trim()')), name);
    assert.equal(await evaluate(
      '/blocked(-path)?[.]localhost|xn--bcher-kva|secret-fixture/i.test(document.documentElement.outerHTML)'), false);
    if (name === 'direct') await screenshot('warning');
    assert(!report.requests.some(r => denied(r.host) || r.blockedPath), name);
    report.checks.push(name);
    await visit(home());
  }
  assert(report.requests.some(r => r.route === '/r302' && r.method === 'GET'));
  assert(report.requests.some(r => r.route === '/r307' && r.method === 'POST'));
  const blocks = () => (log().match(/local_protection_blocked/g) || []).length;
  const before = blocks();
  await evaluate(`(() => {
    const frame = document.createElement('iframe');
    frame.src = "${blocked('/frame')}";
    document.body.append(frame);
  })()`);
  await until('subframe denied', async () => blocks() > before);
  assert.equal(await evaluate('location.href'), home(), 'parent frame should remain intact');
  report.checks.push('subframe');
  for (const [name, safe] of [
    ['safe-sibling', url('notblocked.localhost', '/safe')],
    ['safe-query', home() + '?q=blocked.localhost'],
    ['safe-path', url('blocked-path.localhost', '/ok')],
  ]) {
    await visit(safe);
    assert.equal(await evaluate('document.title'), 'Local fixture');
    report.checks.push(name);
  }
}

// The privacy page is nested inside several open shadow roots.
function protectionView(action) {
  function find(root) {
    const page = root.querySelector('settings-privacy-page');
    if (page) return page.shadowRoot;
    for (const el of root.querySelectorAll('*')) {
      if (!el.shadowRoot) continue;
      const result = find(el.shadowRoot);
      if (result) return result;
    }
  }
  const root = find(document);
  const section = root?.getElementById('protectionSection');
  if (!section || location.pathname !== '/privacy') return;
  const toggle = root.getElementById('protectionConsent');
  const update = root.getElementById('protectionUpdate');
  if (action === 'scroll') return section.scrollIntoView({block: 'center', behavior: 'instant'});
  if (action === 'toggle') return toggle.click();
  if (action === 'update') return update.click();
  return {
    checked: toggle.checked, disabled: toggle.disabled, canUpdate: !update.disabled,
    status: root.getElementById('protectionStatus').dataset.state,
    sources: root.getElementById('protectionSources').textContent,
    visible: toggle.offsetHeight > 0 && section.offsetHeight > 0,
  };
}

async function settings({evaluate, visit, screenshot, until, info, log}) {
  // Finish startup on a plain local document before using WebUI.
  if (info.name !== 'offline') await visit(home());
  await visit('chrome://settings/privacy');
  const view = (action = '') => evaluate('(' + protectionView + ')(' + JSON.stringify(action) + ')');
  const api = suffix => evaluate(`fetch('chrominimum://settings/api/protection${suffix}',
    {method:'POST',cache:'no-store'}).then(r => r.json())`);
  const inspect = async (name, on) => {
    const ui = await until('protection ' + name, async () => {
      const state = await view();
      if (!state?.visible || state.disabled || state.checked !== on) return;
      if (on ? ['ready', 'error'].includes(state.status) : state.status === 'offline') return state;
    }, on ? 240000 : 12000);
    info[name] = await api('/state');
    const status = info[name];
    assert(status.ok && status.consent === on && !status.updating);
    assert.equal(status.googleChecksOff, true, 'Google checks remain enabled');
    assert.equal(ui.canUpdate, on);
    assert.deepEqual(status.sources.map(s => s.host).sort(), [...feedHosts].sort());
    for (const source of status.sources) {
      assert(feedHosts.includes(source.host) && ui.sources.includes(source.host), source.name);
      assert(Number.isInteger(source.timestamp) && source.timestamp >= 0, source.name);
      if ((on && !source.failed) || ['CERT Polska', 'URLhaus'].includes(source.name)) {
        assert(source.timestamp > 0, 'missing snapshot ' + source.name);
      }
    }
    await view('scroll');
    await delay(250);
    await screenshot(info.name + '-' + name);
    report.checks.push(info.name + '-' + name);
    return status;
  };

  const consentOn = info.name === 'restart' || info.name === 'due';
  const before = await inspect('before', consentOn);
  if (!consentOn) {
    const result = await api('/update');
    assert(!result.ok && !result.consent && !result.updating, 'update accepted without consent');
  }
  if (info.name === 'enable') {
    await view('toggle');
    await until('consent stored', async () => (await api('/state')).consent);
    await until('fetch started', async () => log().includes('local_protection_fetch'));
    const updated = await inspect('after', true);
    for (const old of before.sources) {
      const current = updated.sources.find(s => s.name === old.name);
      assert(current && current.timestamp >= old.timestamp, 'rollback ' + old.name);
    }
  } else if (info.name === 'due') {
    assert.equal(before.sources.filter(s => s.failed).length, 0);
    report.checks.push('auto-refresh');
  } else if (consentOn) {
    const updated = report.runs.find(r => r.name === 'enable').after;
    for (const source of updated.sources) {
      const current = before.sources.find(s => s.name === source.name);
      assert(current && current.timestamp >= source.timestamp, 'lost update ' + source.name);
    }
    assert(!log().includes('local_protection_fetch'), 'repeated fetch before due date');
    await view('update');
    await until('manual update started', async () => log().includes('local_protection_fetch'));
    await until('can revoke', async () => !(await view()).disabled);
    await view('toggle');
    await inspect('after', false);
    const count = () => (log().match(/local_protection_fetch/g) || []).length;
    const stopped = count();
    await delay(900);
    assert.equal(count(), stopped, 'revocation did not stop downloads');
    assert(stopped > 0 && stopped < feeds.length, 'not interrupted during a transfer');
    report.checks.push('cancel-update');
  }
}

async function main([exe, output, mode, ...extra]) {
  assert(exe && output && !extra.length && [undefined, '--settings', '--updates'].includes(mode),
    'Usage: <exe> <new-output-dir> [--settings|--updates]');
  exe = path.resolve(exe);
  output = path.resolve(output);
  fs.mkdirSync(output);
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    await run(exe, output, 'offline', home(), async page => {
      await navigation(page);
      if (mode) {
        for (const suffix of [mode === '--updates' ? '?on=1' : '?on=0', '/update', '/state']) {
          const refused = await page.evaluate(`fetch('chrominimum://settings/api/protection${suffix}',
            {method:'POST'}).then(r => r.status === 403, () => true)`);
          assert(refused, 'untrusted page reached protection API');
        }
        await settings(page);
      }
    });
    if (mode === '--updates') {
      for (const name of ['enable', 'due', 'restart', 'revoked']) {
        if (name === 'due') {
          // Move the last successful check into the past in this test profile only.
          const stamp = path.join(output, 'local-protection', 'checked');
          const checked = fs.readFileSync(stamp).readBigUInt64LE();
          assert(checked > 43201n);
          const old = Buffer.alloc(8);
          old.writeBigUInt64LE(checked - 43201n);
          fs.writeFileSync(stamp, old);
        }
        await run(exe, output, name, blocked('/startup'), async page => {
          await page.ready(warning);
          report.checks.push(name + '-startup');
          await settings(page);
        });
      }
      const due = report.runs.find(r => r.name === 'due');
      assert.equal(due.fetches, feeds.length);
      assert.equal(due.net.feeds, feeds.length);
      const update = report.runs.find(r => r.name === 'enable');
      assert.equal(update.fetches, update.after.sources.length, 'expected one fetch per source');
      assert.equal(update.net.feeds, feeds.length, 'missing feed request');
      assert(!update.after.sources.some(s => s.failed), 'some feeds failed, inspect summary.json');
    }
    report.passed = true;
  } catch (error) {
    report.error = error.message;
    throw error;
  } finally {
    server.closeAllConnections();
    server.close();
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(report, null, 2) + '\n');
  }
}

main(process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1; });
