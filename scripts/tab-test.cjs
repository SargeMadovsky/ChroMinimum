// Shared by the multi-phase tab and settings tests. Only reconnecting
// documents may need retries during navigation.
const http = require('node:http');
const assert = require('node:assert/strict');
const {waitForExit} = require('./diagnose-media.cjs');
const {setTimeout: delay} = require('node:timers/promises');

class Disconnected extends Error {
  constructor() { super('CDP connection closed'); }
}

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

async function connect(url, retryNavigation = false) {
  const socket = new WebSocket(url);
  await new Promise((r, j) => { socket.onopen = r; socket.onerror = j; });
  let serial = 0;
  const pending = new Map();
  socket.onclose = () => {
    for (const p of pending.values()) p.reject(new Disconnected());
    pending.clear();
  };
  socket.onmessage = e => {
    const m = JSON.parse(e.data);
    const p = pending.get(m.id);
    if (p) {
      pending.delete(m.id);
      m.error ? p.reject(Error(JSON.stringify(m.error))) : p.resolve(m.result);
    }
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) return reject(new Disconnected());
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
        if (!retryNavigation || !transient.test(err.message) || i > 40) throw err;
        await delay(100);
      }
    }
  };
  return {call, evaluate, isOpen: () => socket.readyState === WebSocket.OPEN, close: () => socket.close()};
}

// Closing a tab can disconnect its socket before Runtime.evaluate replies.
// Require a fresh log entry for this exact command and a native close event.
async function probeTab(page, command, sequence, log, until) {
  const records = () => log().filter(Boolean);
  const offset = records().length;
  const closing = /^close:\d+$/.test(command);
  try {
    await page.evaluate('document.title=' + JSON.stringify('ChroMinimum test tabs ' + command + '#' + sequence));
  } catch (err) {
    if (!closing || !(err instanceof Disconnected)) throw err;
  }
  return until('probe ' + command, async () => {
    const lines = records().slice(offset);
    const result = lines.find(s => s.startsWith('tabs_probe; ' + command + ';'));
    if (closing && !lines.some(s => s.startsWith('tab_closed;'))) return;
    return result;
  }, 5000);
}

// The window can tear down its debugging socket before acknowledging the
// title change. The native command, exit code and shutdown marker are required.
async function finishWindow(page, sequence, state, log, name) {
  const closeCount = () => log().filter(s => s.startsWith('tabs_probe; close_window;')).length;
  const before = closeCount();
  try {
    await page.evaluate(`document.title="ChroMinimum test tabs close_window#${sequence}"`);
  } catch (error) {
    if (!(error instanceof Disconnected)) throw error;
  }
  assert.equal(await waitForExit(state, 20000), 0, name);
  assert.equal(closeCount(), before + 1, name);
  assert(log().includes('shutdown_complete'), `${name}: missing shutdown_complete`);
}

module.exports = {connect, finishWindow, listenSafe, probeTab};
