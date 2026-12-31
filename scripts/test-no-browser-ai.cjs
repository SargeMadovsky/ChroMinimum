// Usage: node scripts/test-no-browser-ai.cjs <exe> <new-output-dir> [--control]
// A fresh profile and a trusted loopback origin. Never ask for a model or a download.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {observeChild, requireRunning, waitForTestPort, waitForExit} = require('./diagnose-media.cjs');

const apiNames = [
  'LanguageModel', 'LanguageModelParams', 'LanguageModelToolCall', 'LanguageModelToolSuccess',
  'LanguageModelToolError', 'Summarizer', 'Writer', 'Rewriter', 'Proofreader',
  'Translator', 'LanguageDetector', 'SemanticEmbedder', 'DecisionModel', 'ai', 'translation',
];

// The same JavaScript runs as page code and in a real dedicated worker.
function probe(names) {
  const exposed = names.filter(name => name in globalThis);
  for (const name of ['ai', 'translation']) if (name in navigator) exposed.push('navigator.' + name);
  return {
    scope: globalThis.constructor.name, origin: location.origin, secure: isSecureContext,
    js: [2, 3, 4].map(n => n * n).reduce((a, b) => a + b), exposed,
    // CreateMonitor is a progress event target in M160 with no model creation API.
    createMonitor: typeof globalThis.CreateMonitor,
  };
}

function serve(req, res) {
  const run = `(${probe.toString()})(${JSON.stringify(apiNames)})`;
  res.setHeader('Cache-Control', 'no-store');
  if (req.url === '/worker.js') {
    res.setHeader('Content-Type', 'text/javascript');
    return res.end(`postMessage(${run});`);
  }
  if (req.url !== '/') return res.writeHead(404).end();
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><script>
    const page = ${run};
    const worker = new Worker('/worker.js');
    worker.onmessage = e => {
      window.cmProbe = {window: page, worker: e.data};
      worker.terminate();
      document.title = 'CM probe complete';
    };
    worker.onerror = e => { window.cmProbe = {error: e.message}; document.title = 'CM probe complete'; };
  </script>`);
}

async function inspectPage(port, origin, state) {
  let target;
  const deadline = Date.now() + 15000;
  while (!target && Date.now() < deadline) {
    requireRunning(state);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, {signal: AbortSignal.timeout(1500)});
      target = (await res.json()).find(t => t.type === 'page' && t.url === origin + '/'
        && t.title === 'CM probe complete');
    } catch { /* The debugging port can appear before the endpoint is ready. */ }
    if (!target) await delay(100);
  }
  assert(target, 'Loopback page and worker did not finish');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('CDP read timeout')), 5000);
      socket.onerror = () => reject(Error('CDP connection failed'));
      socket.onclose = () => reject(Error('CDP closed before returning results'));
      socket.onopen = () => socket.send(JSON.stringify({
        id: 1, method: 'Runtime.evaluate', params: {expression: 'window.cmProbe', returnByValue: true},
      }));
      socket.onmessage = e => {
        const msg = JSON.parse(e.data);
        if (msg.id !== 1) return;
        const error = msg.error || msg.result.exceptionDetails;
        if (error) reject(Error(JSON.stringify(error)));
        else resolve(msg.result.result.value);
      };
    });
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

function inspectProfile(profile) {
  const file = path.join(profile, 'Default', 'Secure Preferences');
  const extensions = JSON.parse(fs.readFileSync(file, 'utf8')).extensions.settings;
  const pdf = extensions.mhjfbmdgcfjbbpaeojofohoefgiehjai;
  const gemini = Object.keys(extensions).filter(id =>
    ['admccjkmockfdflocgggjfgdacdodkdf', 'oljbkhokcbpaencibijkoolhipplkeoc'].includes(id)
    || path.basename(extensions[id].path || '') === 'glic_extension');
  const folders = ['OnDeviceHeadSuggestModel', 'OptimizationGuideModelsManifest', 'OptGuidePredictionModels'];
  const present = fs.readdirSync(profile, {withFileTypes: true}).filter(x => x.isDirectory()).map(x => x.name);
  return {gemini, pdf: pdf?.location === 5 && path.basename(pdf.path || '') === 'pdf',
          folders: Object.fromEntries(folders.map(k => [k, present.includes(k)]))};
}

async function main() {
  const [binary, dest, ...options] = process.argv.slice(2);
  assert(binary && dest && (!options.length || (options.length === 1 && options[0] === '--control')),
    'Usage: <exe> <new-output-dir> [--control]');
  const exe = path.resolve(binary), out = path.resolve(dest), control = options.length === 1;
  assert(fs.statSync(exe).isFile());
  fs.mkdirSync(out);
  const data = fs.mkdtempSync(path.join(out, 'data-')), profile = path.join(data, 'profile-smoke');
  const report = {exe, control, profile, apiNames, passed: false};
  let pageServed = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/') res.once('finish', () => { pageServed = true; });
    serve(req, res);
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CHROMINIMUM_/i.test(k)));
    env.CHROMINIMUM_DATA_DIR = data;
    const child = spawn(exe, ['--smoke-test', '--test-cdp', '--url=' + origin + '/'], {env, stdio: 'ignore'});
    const state = observeChild(child);
    report.pid = child.pid;
    try {
      const port = await waitForTestPort(child, state, path.join(profile, 'DevToolsActivePort'), 30000);
      // The debugging port is available before the network service. The
      // worker's own deadline should start once its document was sent.
      const deadline = Date.now() + 30000;
      while (!pageServed && Date.now() < deadline) {
        requireRunning(state);
        await delay(100);
      }
      assert(pageServed, 'Loopback document was not served');
      report.contexts = await inspectPage(port, origin, state);
    } finally {
      // Normal smoke mode closes itself after 30 s, allowing component registration.
      report.exit = await waitForExit(state, 55000);
      assert.equal(report.exit, 0);
      report.shutdown = fs.readFileSync(path.join(data, 'smoke.log'), 'utf8').includes('shutdown_complete');
      assert(report.shutdown, 'Unclean shutdown');
      report.components = inspectProfile(profile);
    }
    assert(report.components.pdf, 'Missing built-in PDF viewer');
    assert.equal(report.components.gemini.length > 0, control, 'Unexpected Gemini registration');
    if (!control) assert.deepEqual(
      Object.entries(report.components.folders).filter(([,present])=>present), [],
      'A model directory appeared on a fresh default profile');
    assert(!report.contexts.error, report.contexts.error);
    for (const [name, scope] of [['window', 'Window'], ['worker', 'DedicatedWorkerGlobalScope']]) {
      const values = report.contexts[name];
      assert.equal(values.scope, scope);
      assert.equal(values.origin, origin);
      assert.equal(values.secure, true);
      assert.equal(values.js, 29);
      if (!control) assert.deepEqual(values.exposed, [], name + ' exposes AI APIs');
    }
    if (control) assert(report.contexts.window.exposed.length, 'No AI APIs on the control page');
    report.passed = true;
  } catch (error) {
    report.error = error.message;
    throw error;
  } finally {
    server.closeAllConnections();
    server.close();
    fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
    console.log(JSON.stringify(report));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
