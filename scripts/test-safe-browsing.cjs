// Windows CEF 160. Run via test-safe-browsing.ps1. The API key never enters
// this helper. Do not capture NetLog, command lines or raw WebUI responses.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');

const stores = ['UrlSoceng', 'UrlMalware', 'UrlUws', 'UrlBilling',
  'UrlMalBin', 'ChromeExtMalware', 'UrlCsdDownloadAllowlist'];
const origin = 'https://testsafebrowsing.appspot.com/';
const pages = ['phishing', 'malware', 'unwanted', 'trick_to_bill'];
const diagnostics = 'chrome://safe-browsing/';

async function connect(profile) {
  const file = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 200 && !fs.existsSync(file); i++) await delay(100);
  const [port, browser] = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
  assert(/^\d+$/.test(port) && Number(port) <= 65535 && browser.startsWith('/devtools/browser/'));
  const address = '127.0.0.1:' + port;
  const get = async endpoint => (await fetch('http://' + address + '/json/' + endpoint, {
    redirect: 'error', signal: AbortSignal.timeout(3000),
  })).json();
  assert((await get('version')).webSocketDebuggerUrl === 'ws://' + address + browser);
  let tab;
  for (let i = 0; i < 100 && !tab; i++) {
    tab = (await get('list')).find(t => t.type === 'page' && t.url === 'about:blank');
    if (!tab) await delay(100);
  }
  assert(tab?.webSocketDebuggerUrl.startsWith('ws://' + address + '/devtools/page/'));
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let serial = 0;
  const pending = new Map();
  socket.onmessage = event => {
    const m = JSON.parse(event.data);
    const reply = pending.get(m.id);
    if (reply) { pending.delete(m.id); reply(m); }
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timeout = setTimeout(() => { pending.delete(id); reject(Error('Timeout ' + method)); }, 20000);
    pending.set(id, m => {
      clearTimeout(timeout);
      if (m.error || m.result?.exceptionDetails) reject(Error('Failed ' + method));
      else resolve(m.result);
    });
    socket.send(JSON.stringify({id, method, params}));
  });
  const evaluate = async expression => (await call('Runtime.evaluate',
    {expression, returnByValue: true, awaitPromise: true})).result.value;
  return {socket, call, evaluate};
}

async function until(label, timeout, probe, interval = 150) {
  const end = Date.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await delay(interval);
  } while (Date.now() < end);
  throw Error('Timeout waiting for ' + label);
}

// Executed only in the built-in diagnostic page. Omit list versions, hashes,
// sample URLs, log messages and every other field outside the numeric allowlist.
async function readDatabase(names) {
  if (location.href !== 'chrome://safe-browsing/' || document.readyState !== 'complete') return;
  const {sendWithPromise} = await import('chrome://resources/js/cr.js');
  const data = await sendWithPromise('getDatabaseManagerInfo');
  const get = label => data.includes(label) ? data[data.indexOf(label) + 1] : null;
  const http = get('Last update network status code');
  const bytes = get('Database size (in bytes)');
  if (!Number.isInteger(bytes)) return;
  const lists = {};
  for (const name of names) {
    if (!data.includes(name)) continue;
    const info = get(name);
    const read = prefix => {
      const value = info.find(v => v.startsWith(prefix));
      return value ? Number(value.slice(prefix.length).replace(/[^0-9-]/g, '')) : null;
    };
    lists[name] = {
      status: read('Update status: '),
      bytes: read('Size (in bytes): '),
      checks: read('Number of database checks: '),
      prefixes: info.filter(s => s.includes(' prefixes of size '))
        .reduce((n, s) => n + Number(s.split(' prefixes of size ')[0].replace(/\D/g, '')), 0),
    };
  }
  return {http: Number.isInteger(http) ? http : null, bytes, lists};
}

function inspectPage(url) {
  const data = window.loadTimeDataRaw;
  return {
    loaded: document.readyState === 'complete',
    clean: location.href === url && !!document.querySelector('a[href*="phishing.html"]'),
    warning: data?.type === 'SAFEBROWSING',
    ssl: data?.type === 'SSL',
    phishing: data?.phishing === true,
    billing: data?.billing === true,
    message: !!document.querySelector('#main-message')?.offsetHeight,
    back: !!document.querySelector('#primary-button')?.offsetHeight,
  };
}

// Count SHOW from the local v4 database, not TLS errors or simulated pages.
async function counters(call) {
  const data = {};
  for (const query of ['SafeBrowsing.V4', 'interstitial.']) {
    const {histograms} = await call('Browser.getHistograms', {query});
    for (const {name, buckets} of histograms) {
      if (/^(?:SafeBrowsing\.V4(?:(?:Update|GetHash)(?:\.Network)?|StoreRead|StoreWrite)\.Result|interstitial\.(?:phishing|malware|harmful|billing)\.decision\.from_device_v4)$/.test(name)) {
        data[name] = Object.fromEntries(buckets.map(b => [b.low, b.count]));
      }
    }
  }
  return data;
}

const reasons = ['phishing', 'malware', 'harmful', 'billing'];
async function visitTests({call, evaluate}, save) {
  const results = [];
  for (const name of ['clean', ...pages]) {
    const url = name === 'clean' ? origin : origin + 's/' + name + '.html';
    const nav = await call('Page.navigate', {url});
    const state = await until(name, 15000, async () => {
      const view = await evaluate('(' + inspectPage + ')(' + JSON.stringify(url) + ')').catch(() => null);
      return view?.loaded && (view.clean || view.message) && view;
    });
    const blocked = nav.errorText === 'net::ERR_BLOCKED_BY_CLIENT';
    results.push({name, blocked, ...state});
    save(results);
    // Never bypass a warning. Leave before going to the next test page.
    await call('Page.navigate', {url: 'about:blank'});
    await until('blank page', 5000, () => evaluate("location.href==='about:blank'").catch(() => false));
  }
}

function verify(report) {
  const {start, update, tests, counters: metrics} = report;
  assert.equal(start.bytes, 0, 'A clean profile is required');
  assert.equal(start.http, null);
  const count = (name, code) => metrics[name]?.[code] ?? 0;
  if (report.mode === 'control') {
    assert.equal(update.http, 400, 'Unexpected response with placeholder');
    assert.equal(update.bytes, 0);
    assert.equal(count('SafeBrowsing.V4Update.Network.Result', 400), 1);
    return;
  }
  assert(['packaged', 'project'].includes(report.mode));
  assert.equal(update.http, 200);
  assert(update.bytes > 0);
  assert.equal(count('SafeBrowsing.V4Update.Network.Result', 200), 1);
  assert.equal(count('SafeBrowsing.V4Update.Result', 0), 1);
  assert.equal(count('SafeBrowsing.V4Update.Result', 1), 0);
  assert.equal(count('SafeBrowsing.V4StoreWrite.Result', 0), stores.length);
  for (const name of stores) {
    const entry = update.lists[name];
    assert(entry?.status === 0 && entry.bytes > 0 && entry.prefixes > 0, 'Incomplete list: ' + name);
  }
  assert.deepEqual(tests.map(t => t.name), ['clean', ...pages]);
  assert(tests[0].clean && !tests[0].blocked && !tests[0].ssl && !tests[0].warning);
  for (const [index, name] of reasons.entries()) {
    const t = tests[index + 1];
    assert(t.blocked && t.warning && !t.ssl && t.message && t.back, 'Missing warning: ' + name);
    assert.equal(t.phishing, name === 'phishing');
    assert.equal(t.billing, name === 'billing');
    assert.equal(count('interstitial.' + name + '.decision.from_device_v4', 0), 1);
  }
  assert(count('SafeBrowsing.V4GetHash.Network.Result', 200) > 0);
  assert(count('SafeBrowsing.V4GetHash.Result', 0) > 0);
}

async function main([work, output, mode]) {
  assert(['packaged', 'project', 'control'].includes(mode), 'Use test-safe-browsing.ps1');
  const file = path.join(output, 'summary.json');
  assert(!fs.existsSync(file));
  const started = Date.now();
  const client = await connect(path.join(work, 'profile-smoke'));
  const {call, socket, evaluate} = client;
  const report = {mode};
  const save = () => fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
  try {
    await call('Page.navigate', {url: diagnostics});
    const read = () => evaluate('(' + readDatabase + ')(' + JSON.stringify(stores) + ')');
    report.start = await until('database manager', 15000, () => read().catch(() => null));
    save();
    // Default Chromium delay is 60-300 s. Never force a second request.
    report.update = await until('first database update', 420000, async () => {
      const snapshot = await read();
      if (!snapshot?.http) return;
      if (snapshot.http === 200 && !stores.every(name => snapshot.lists[name]?.status === 0)) return;
      return snapshot;
    }, 5000);
    report.observedMs = Date.now() - started;
    console.log('HTTP', report.update.http, 'database bytes', report.update.bytes);
    report.counters = await counters(call);
    save();
    if (mode !== 'control' && report.update.http === 200 && report.update.bytes > 0) {
      await visitTests(client, tests => { report.tests = tests; save(); });
      report.counters = await counters(call);
      save();
    }
    verify(report);
  } finally {
    // The target may be gone before replying.
    call('Page.close').catch(() => {});
    await delay(250);
    socket.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(() => process.exit(0), e => {
    // Never print arbitrary error text from the browser.
    console.error('Safe Browsing probe failed:', e.code === 'ERR_ASSERTION' ? 'check failed' : 'diagnostic unavailable');
    process.exit(1);
  });
}

module.exports = {verify};
