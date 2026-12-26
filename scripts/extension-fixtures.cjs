// Generated extensions talk only to their own content script on the loopback test page.
const fs = require('node:fs');
const path = require('node:path');

function content() {
  const name = /^\/check\/([^/]+)$/.exec(location.pathname)?.[1];
  if (!name) return;
  const {id} = chrome.runtime;
  const mv = chrome.runtime.getManifest().manifest_version;
  const root = document.documentElement;
  const css = getComputedStyle(root).getPropertyValue('--cm-probe-css').trim();
  chrome.runtime.sendMessage({name}, response => {
    const error = chrome.runtime.lastError?.message;
    root.dataset.probe = JSON.stringify({mv, id, name, css, ...(error ? {error} : response)});
  });
}

function background() {
  // Callback forms also work on MV2. Keep event registration synchronous on MV3.
  const call = start => new Promise((resolve, reject) => start(value => {
    const error = chrome.runtime.lastError;
    if (error) reject(new Error(error.message));
    else resolve(value);
  }));
  const mv = chrome.runtime.getManifest().manifest_version;
  const cancel = request => ({cancel: new URL(request.url).pathname === '/blocked'});
  if (mv === 2) {
    chrome.webRequest.onBeforeRequest.addListener(cancel,
      {urls: ['http://127.0.0.1/*'], types: ['xmlhttprequest']}, ['blocking']);
  }
  async function inspect(sender) {
    const windowId = sender.tab.windowId;
    const tabs = await call(done => chrome.tabs.query({windowId}, done));
    const win = await call(done => chrome.windows.get(windowId, done));
    const {visits} = await call(done => chrome.storage.local.get({visits: 0}, done));
    await call(done => chrome.storage.local.set({visits: visits + 1}, done));
    const enabled = mv === 2 ? chrome.webRequest.onBeforeRequest.hasListener(cancel)
      : (await call(done => chrome.declarativeNetRequest.getEnabledRulesets(done))).includes('local');
    return {
      visits: visits + 1, tab: tabs.some(t => t.id === sender.tab.id), window: win.id === windowId,
      background: typeof document === 'undefined' ? 'worker' : 'page',
      network: enabled && (mv === 2 ? 'webRequestBlocking' : 'declarativeNetRequest'),
    };
  }
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0) return;
    const url = new URL(sender.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
        url.pathname !== '/check/' + message.name) return;
    inspect(sender).then(reply, error => reply({error: error.message}));
    return true;
  });
}

function view() {
  const mv = chrome.runtime.getManifest().manifest_version;
  const view = location.pathname.slice(1, -5);
  document.documentElement.dataset.probe = JSON.stringify({mv, id: chrome.runtime.id, view});
}

module.exports = function fixtures(root) {
  const result = {};
  const hosts = ['http://127.0.0.1/*'];
  const action = {default_popup: 'popup.html'};
  for (const mv of [2, 3]) {
    const key = 'mv' + mv;
    const dir = path.resolve(root, key);
    fs.mkdirSync(dir);
    result[key] = dir;
    const write = (name, data) => fs.writeFileSync(path.join(dir, name),
      (typeof data === 'string' ? data : JSON.stringify(data, null, 2)) + '\n', {flag: 'wx'});
    const manifest = {
      name: 'CM ' + key, version: '1.0', manifest_version: mv, options_page: 'options.html',
      content_scripts: [{matches: hosts, css: ['content.css'], js: ['content.js']}],
      permissions: ['storage'],
    };
    if (mv === 2) {
      manifest.browser_action = action;
      manifest.permissions.push(...hosts, 'webRequest', 'webRequestBlocking');
      manifest.background = {page: 'background.html', persistent: true};
      write('background.html', '<!doctype html><script src="background.js"></script>');
    } else {
      manifest.action = action;
      manifest.host_permissions = hosts;
      manifest.permissions.push('scripting', 'userScripts', 'declarativeNetRequestWithHostAccess');
      manifest.background = {service_worker: 'background.js'};
      manifest.declarative_net_request = {
        rule_resources: [{id: 'local', enabled: true, path: 'rules.json'}],
      };
      write('rules.json', [{id: 1, action: {type: 'block'}, condition: {
        regexFilter: '^http://127\\.0\\.0\\.1(:[0-9]+)?/blocked$', resourceTypes: ['xmlhttprequest'],
      }}]);
    }
    write('manifest.json', manifest);
    write('content.css', ':root { --cm-probe-css: ' + key + ' !important; }');
    for (const fn of [content, background, view]) write(fn.name + '.js', '(' + fn + ')();');
    for (const name of ['options', 'popup']) {
      write(name + '.html', '<!doctype html><title>CM ' + key + ' ' + name +
        '</title><body>CM ' + key + ' ' + name + '<script src="view.js"></script>');
    }
  }
  return result;
};
