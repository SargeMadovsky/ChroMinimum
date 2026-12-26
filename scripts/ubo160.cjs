// Test the real, unmodified MV2 package through CM's smoke profile only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const http = require('node:http');
const {randomInt} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');

const rules = [
  '/cm-lab-deny.js$script,domain=127.0.0.1',
  '/cm-lab-deny-data$xhr,domain=127.0.0.1',
  '127.0.0.1##.cm-lab-promoted',
  '127.0.0.1##+js(set, cmLabPolicy, true)',
  '127.0.0.1##+js(json-prune, cmLabDrop, cmLabKeep)',
  '127.0.0.1###gate:remove-class(cm-gated)',
  '/cm-lab-query$removeparam=cmTracking,domain=127.0.0.1',
  "/cm-lab-policy$domain=127.0.0.1,csp=img-src 'none'",
].join('\n');
const assets = ['allow.js','deny.js','allow-data','deny-data'];
function fixture(phase) {
  const early = phase.startsWith('head-') ? `<script>
window.cmLabPolicy = false;
window.cmHead = {flag:window.cmLabPolicy,
  parsed:JSON.parse('{"cmLabKeep":1,"cmLabDrop":2}')};
</script>` : '';
  return `<!doctype html><html lang="en"><meta charset="utf-8">
${early}<title>Local extensions test</title>
<style>
body{margin:0;background:#f3f6fa;color:#1c3043;font:18px/1.55 "Segoe UI",sans-serif}
main{max-width:750px;margin:7vh auto;padding:0 30px}
header{color:#486288;text-transform:uppercase;letter-spacing:2px;font-size:14px;font-weight:600}
h1{font-size:38px;line-height:1.25;letter-spacing:-1px;margin:10px 0 28px}
article{padding:18px 24px;margin:12px 0;border-radius:12px;background:white}
section{padding:10px 0;display:flex;justify-content:space-between;border-bottom:1px solid #e1e7ef}
section:last-child{border:0}
.cm-lab-promoted{color:#873319;background:#ffe1cc}
strong{color:#00655e}code{font-size:15px}b{font-weight:600}
</style>
<main><header>ChroMinimum &nbsp; / &nbsp; CEF 160 &nbsp; / &nbsp; ${phase}</header>
<h1>Local extension test</h1>
<article class="cm-lab-allowed"><strong>Control element</strong> &nbsp; Visible on every page</article>
<article class="cm-lab-promoted"><b>Cosmetic filter target</b> &nbsp; Visible before filtering</article>
<article>
<section>Script <code id="js"></code></section>
<section>Fetch <code id="xhr"></code></section>
<section>Page flag <code id="flag"></code></section>
<section>JSON properties <code id="keys"></code></section>
<section id="gate" class="cm-gated">Target class <code id="state"></code></section>
<section id="sibling" class="cm-gated">Control class <code>cm-gated</code></section>
</article></main>
<script>
window.cmLabPolicy = false;
window.initialPolicy = window.cmLabPolicy;
window.executed = [];
</script>
<script src="/cm-lab-allow.js?p=${phase}"></script>
<script src="/cm-lab-deny.js?p=${phase}"></script>
<script>
const write = (id, value) => document.getElementById(id).textContent = value;
function show() {
  write('state', document.getElementById('gate').classList.contains('cm-gated') ? 'cm-gated' : 'removed');
  write('flag', String(window.cmLabPolicy));
}
new MutationObserver(show).observe(document.getElementById('gate'), {attributes:true});
addEventListener('load', async () => {
  const replies = await Promise.all(['allow','deny'].map(key =>
    fetch('/cm-lab-'+key+'-data?p=${phase}', {cache:'no-store'})
      .then(r => r.text()).catch(e => e.name)));
  window.cmLabPolicy = false;
  window.parsed = JSON.parse('{"cmLabKeep":1,"cmLabDrop":2}');
  window.unmatched = JSON.parse('{"cmLabDrop":2}');
  write('keys', Object.keys(window.parsed).join(' / '));
  write('js', window.executed.join(' / '));
  write('xhr', replies.join(' / '));
  show();
  window.replies = replies;
  if ('${phase}'.startsWith('boot-')) {
    setTimeout(() => {
      const row = (${readPage.toString()})();
      fetch('/report?p=${phase}&v='+encodeURIComponent(JSON.stringify(row)));
    },800);
  }
});
</script></html>`;
}

function serve(hits,reports,modifiers) {
  return http.createServer((req,res) => {
    const {pathname,searchParams} = new URL(req.url,'http://127.0.0.1/');
    const phase = searchParams.get('p');
    const send = (type,text) => {
      res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'});
      res.end(text);
    };
    if (pathname === '/') return send('text/html','<!doctype html><title>Local extensions test</title>');
    if (phase && /^[a-z-]+$/.test(phase)) {
      if (pathname === '/probe') return send('text/html',fixture(phase));
      if (pathname === '/cm-lab-policy') {
        // No CSP in the response or in the markup.
        return send('text/html',`<!doctype html><title>Response policy</title>
          <script>
          document.addEventListener('securitypolicyviolation',e=>window.directive=e.effectiveDirective);
          const img = new Image();
          img.onload=()=>window.pixel='loaded';
          img.onerror=()=>window.pixel='error';
          img.src='/pixel?p=${phase}';
          fetch('/cm-lab-query?p=${phase}&cmTracking=discard&cmContent=keep')
            .then(r=>r.text()).then(v=>window.queryReply=v);
          </script>`);
      }
      if (pathname === '/pixel') {
        modifiers.push({phase,pixel:true});
        return send('image/svg+xml','<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
      }
      if (pathname === '/cm-lab-query') {
        modifiers.push({phase,tracking:searchParams.get('cmTracking'),content:searchParams.get('cmContent')});
        return send('text/plain','received');
      }
      if (pathname === '/report' && phase.startsWith('boot-') && !reports.has(phase)) {
        reports.set(phase,searchParams.get('v'));
        return send('text/plain','ok');
      }
      for (const asset of assets) {
        if (pathname !== '/cm-lab-' + asset) continue;
        hits.push({phase,asset});
        const key = asset.startsWith('deny') ? 'deny' : 'allow';
        if (asset.endsWith('.js')) return send('application/javascript','window.executed.push("'+key+'")');
        return send('text/plain',key);
      }
    }
    res.writeHead(404).end();
  });
}

function readPage() {
  const inspect = selector => {
    const el = document.querySelector(selector);
    return {display:getComputedStyle(el).display,rects:el.getClientRects().length};
  };
  return {
    executed:window.executed, replies:window.replies,
    target:inspect('.cm-lab-promoted'), control:inspect('.cm-lab-allowed'),
    initial:window.initialPolicy, late:window.cmLabPolicy, head:window.cmHead,
    parsed:window.parsed, unmatched:window.unmatched,
    gated:document.querySelector('#gate').classList.contains('cm-gated'),
    sibling:document.querySelector('#sibling').classList.contains('cm-gated'),
  };
}
function assertPage(row,filtered) {
  assert.deepEqual(row.received,assets.filter(a=>!filtered || a.startsWith('allow')).sort());
  if (row.failures) {
    assert.deepEqual(row.failures.map(f=>f.asset).sort(),filtered ? ['deny-data','deny.js'] : []);
    for (const f of row.failures) assert.equal(f.error,'net::ERR_BLOCKED_BY_CLIENT');
  }
  assert.deepEqual(row.executed,filtered ? ['allow'] : ['allow','deny']);
  assert.deepEqual(row.replies,['allow',filtered ? 'TypeError' : 'deny']);
  assert.deepEqual(row.target,filtered ? {display:'none',rects:0} : {display:'block',rects:1});
  assert.deepEqual(row.control,{display:'block',rects:1});
  assert.equal(row.late,filtered,'set at load');
  assert.deepEqual(row.parsed,filtered ? {cmLabKeep:1} : {cmLabKeep:1,cmLabDrop:2});
  assert.deepEqual(row.unmatched,{cmLabDrop:2});
  assert.equal(row.gated,!filtered);
  assert.equal(row.sibling,true);
  assert.equal(row.initial,filtered,'set at first inline script');
  if (row.phase.startsWith('head-')) {
    assert.deepEqual(row.head,{flag:filtered,parsed:row.parsed},'both scriptlets before the first script in head');
  }
}

// No writes to extension storage or to the background's internal objects.
// Enter rules through the built-in editor and let uBO save them itself.
module.exports = async function ubo({run,waitFor,results,data,out,packages,log,mode}) {
  const dir = path.join(data,'ubo-1.78.2');
  const prepare = (action,folder) => execFileSync('python',['-B',
    path.join(__dirname,'prepare-extensions160.py'),packages,action,folder],{windowsHide:true});
  prepare('--stage-ubo',dir);
  results.mode = mode;
  results.rules = rules.split('\n');
  const hits = results.http = [];
  const reports = new Map();
  const checks = [];
  function checkAfterAll(phase,test) {
    checks.push(() => {
      try { test(); } catch (e) {
        (results.failedChecks ||= []).push({phase,message:e.message});
      }
    });
  }
  const server = serve(hits,reports,results.modifiers = []);
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(randomInt(18000,28000),'127.0.0.1',resolve);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  let id;
  const base = () => 'chrome-extension://' + id + '/';
  const launch = (enabled,step,startup,preview) => run(origin,step,{
    startup,preview,
    network({constants,events}) {
      const counts = new Map();
      let loopback = 0;
      for (const {type,params} of events) {
        if (type !== constants.logEventTypes.URL_REQUEST_START_JOB || !params?.url) continue;
        if (!/^https?:\/\//.test(params.url)) continue;
        const {hostname} = new URL(params.url);
        if (['127.0.0.1','localhost'].includes(hostname)) loopback++;
        else counts.set(hostname,(counts.get(hostname) || 0)+1);
      }
      return {loopback,externalJobs:Object.fromEntries(counts)};
    },
    beforeLaunch(env,record) {
      prepare('--check-ubo',dir);
      record.pinnedPackage = true;
      record.optIn = enabled;
      if (enabled) env.CHROMINIMUM_MV2_LAB_ROOT = data;
    },
    afterExit(record) {
      // CEF truncates its log on restart. Preserve each process locally and
      // export counts only. A timer releasing a parser is not a successful ACK.
      const cef = path.join(data,'cef.log');
      if (!fs.existsSync(cef)) return;
      const lines = fs.readFileSync(cef,'utf8').split(/\r?\n/);
      fs.copyFileSync(cef,path.join(data,'cef-'+results.runs.length+'.log'),fs.constants.COPYFILE_EXCL);
      const count = str=>lines.filter(l=>l.includes('[CM uBO lab] '+str)).length;
      const life = record.lifecycle = {
        deferred:count('navigation deferred'),resumed:count('navigation resumed'),
        timeouts:count('extension startup timeout'),acks:count('parser ack'),
        parserTimeouts:count('parser timeout'),
        infoTimeouts:lines.filter(l=>/browser_info_manager\.cc.*time.?out/i.test(l)).length,
      };
      log(life);
      const phase = 'lifecycle-'+results.runs.length;
      checkAfterAll(phase,()=>{
        assert.equal(life.timeouts,0);
        assert.equal(life.parserTimeouts,0);
        assert.equal(life.deferred,life.resumed);
        if (!record.optIn) assert.equal(life.acks+life.deferred,0);
      });
    },
  });
  async function boot(phase,enabled,filtered) {
    // The very first navigation is the probe. No CDP, dashboard, warm-up
    // page or extension API call. The smoke window closes on its own.
    await launch(enabled,async ({record,pid})=>{
      record.startup = phase;
      const reply = await waitFor(()=>reports.get(phase),'startup report',20000);
      const row = {phase,received:hits.filter(h=>h.phase===phase).map(h=>h.asset).sort(),
        ...JSON.parse(reply)};
      record.pages = [row];
      log(row);
      if (process.argv.slice(6).includes('--measure')) {
        record.sample = JSON.parse(execFileSync('python',['-B',path.join(__dirname,'sample-ubo160.py'),
          String(pid)],{encoding:'utf8',windowsHide:true,timeout:15000}));
        log(record.sample);
      }
    },'/probe?p='+phase);
    const row = results.runs.at(-1).pages[0];
    assert.deepEqual(row.received,hits.filter(h=>h.phase===phase).map(h=>h.asset).sort());
    checkAfterAll(phase,()=>assertPage(row,filtered));
  }
  async function capture(page,name) {
    const {data} = await page.call('Page.captureScreenshot',{format:'png'},15000);
    fs.writeFileSync(path.join(out,name+'.png'),Buffer.from(data,'base64'));
  }
  async function visit(ctx,phase,filtered,host=origin) {
    const {go,page,record} = ctx;
    const failures = [];
    const requests = new Map();
    const stop = page.observe((method,p) => {
      if (method === 'Network.requestWillBeSent' && p.request.url.startsWith(host+'/cm-lab-')) {
        requests.set(p.requestId,new URL(p.request.url).pathname.slice(8));
      }
      if (method === 'Network.loadingFailed' && requests.has(p.requestId)) {
        failures.push({asset:requests.get(p.requestId),error:p.errorText,reason:p.blockedReason});
      }
    });
    await page.call('Network.enable');
    try {
      await go(host + '/probe?p=' + phase);
      await waitFor(()=>page.evaluate('!!window.replies'),'fixture '+phase,15000);
      if (filtered) {
        await waitFor(()=>page.evaluate('document.querySelector(".cm-lab-promoted").getClientRects().length===0 && '+
          '!document.querySelector("#gate").classList.contains("cm-gated")'),'cosmetic and class',5000).catch(()=>{});
      }
      await delay(300);
      const row = {phase,received:hits.filter(h=>h.phase===phase).map(h=>h.asset).sort(),
        failures,...await page.evaluate('('+readPage.toString()+')()')};
      (record.pages ||= []).push(row);
      log(row);
      await capture(page,phase);
      checkAfterAll(phase,()=>assertPage(row,filtered));
    } finally {
      stop();
      await page.call('Network.disable');
    }
  }
  async function rejected(ctx,folder) {
    const item = await ctx.install(folder);
    assert.equal(item,undefined,'Unexpected MV2 acceptance');
    assert.match(ctx.record.install.at(-1).result,/unsupported manifest version/i);
  }
  async function modifiers(ctx,phase,filtered) {
    const {page,record} = ctx;
    await ctx.go(origin+'/cm-lab-policy?p='+phase);
    await waitFor(()=>page.evaluate('window.pixel && window.queryReply==="received" && '+
      '(window.pixel==="loaded" || window.directive)'),'response policy',7000).catch(()=>{});
    const reply = await page.evaluate('({pixel:window.pixel,directive:window.directive||null,query:window.queryReply})');
    const received = results.modifiers.filter(m=>m.phase===phase);
    (record.policy ||= []).push({phase,...reply,received});
    log(record.policy.at(-1));
    checkAfterAll(phase+'-modifiers',()=>{
      assert.deepEqual(received.filter(m=>!m.pixel),[
        {phase,tracking:filtered ? null : 'discard',content:'keep'},
      ]);
      assert.equal(received.filter(m=>m.pixel).length,filtered ? 0 : 1);
      assert.equal(reply.query,'received');
      assert.equal(reply.pixel,filtered ? 'error' : 'loaded');
      assert.equal(reply.directive,filtered ? 'img-src' : null);
    });
  }
  function tokens(ctx) {
    const rows = JSON.parse(execFileSync('pwsh.exe',['-NoProfile','-NonInteractive','-File',
      path.join(__dirname,'inspect-test-process-tokens.ps1'),'-RootProcessId',String(ctx.pid)],
    {encoding:'utf8',windowsHide:true,timeout:30000}));
    const network = rows.filter(t=>t.Subtype==='network.mojom.NetworkService');
    const renderers = rows.filter(t=>t.Role==='renderer');
    ctx.record.tokens = [...network,...renderers].map(({Pid,...rest})=>rest);
    log(ctx.record.tokens);
    assert(network.length && network.every(t=>t.AppContainer===1 && t.IntegrityRid<=4096 &&
      t.SandboxType==='network' && !t.Error),'Network sandbox');
    assert(renderers.length && renderers.every(t=>t.Restricted && t.IntegrityRid<=4096 &&
      !t.Error),'Renderer restrictions');
  }
  async function inspect(ctx) {
    await ctx.webui();
    const info = await ctx.page.evaluate('chrome.developerPrivate.getExtensionInfo("'+id+'").then(x=>({' +
      'state:x.state,reasons:x.disableReasons,views:x.views.map(v=>v.type),' +
      'manifest:x.manifestErrors.map(e=>e.message),runtime:x.runtimeErrors.map(e=>e.message)}))');
    (ctx.record.observations ||= []).push(info);
    log(info);
    assert.deepEqual(info.runtime,[]);
    if (info.state==='ENABLED') assert(info.views.includes('EXTENSION_BACKGROUND_PAGE'));
    if (info.state==='DISABLED') assert(!info.views.includes('EXTENSION_BACKGROUND_PAGE'));
    return info;
  }
  async function background(ctx) {
    const bg = await ctx.target(t=>t.type==='background_page' && t.url===base()+'background.html','uBO background');
    const state = ctx.record.background = await bg.evaluate(`new Promise(resolve=>{
      const m=chrome.runtime.getManifest();
      chrome.permissions.getAll(p=>resolve({name:m.name,version:m.version,mv:m.manifest_version,
        id:chrome.runtime.id,permissions:p.permissions,origins:p.origins,
        blockingListener:chrome.webRequest.onBeforeRequest.hasListeners()}));
    })`);
    log(state);
    assert.equal(state.mv,2);
    assert.equal(state.version,'1.78.2');
    assert.equal(state.id,id);
    assert(state.permissions.includes('webRequestBlocking') && state.permissions.includes('storage'));
    assert(state.origins.includes('<all_urls>'));
    // On a fresh install the page may exist before uBO has connected its
    // message handlers. Never delay either restart probe on this condition.
    const start = performance.now();
    const snapshot = () => bg.evaluate(`({
      document:document.readyState, init:!!self.µBlock, ready:self.µBlock?.readyToFilter,
      lists:self.µBlock?.selectedFilterLists?.length,
      listener:chrome.webRequest.onBeforeRequest.hasListeners()
    })`);
    await waitFor(async()=>{
      ctx.record.initialized = await snapshot();
      return ctx.record.initialized.ready && ctx.record.initialized.listener;
    },'uBO filter engine and blocking listener',60000);
    ctx.record.initialized.waitMs = Math.round(performance.now()-start);
    log(ctx.record.initialized);
    return bg;
  }
  async function settings(ctx,bg,edit) {
    const {page,go,record} = ctx;
    await go(base()+'dashboard.html#settings.html');
    const read = (expr) => page.evaluate('((d)=>'+expr+')(document.querySelector("#iframe").contentDocument)');
    const checked = name=>'d.querySelector(\'[data-setting-name="'+name+'"]\').checked';
    const storage = () => bg.evaluate('new Promise(r=>chrome.storage.local.get(["showIconBadge"],x=>r(x)))');
    await waitFor(()=>read('!document.body.classList.contains("notReady") && '+checked('collapseBlocked')),
      'dashboard settings',45000);
    const before = await read(checked('showIconBadge'));
    const config = record.config = {before};
    assert.equal(before,edit);
    if (edit) {
      await read('d.querySelector(\'[data-setting-name="showIconBadge"]\').click()');
      await waitFor(async()=>(await storage()).showIconBadge===false,'storage write',12000);
    }
    config.badge = await read(checked('showIconBadge'));
    config.storage = await storage();
    assert.equal(config.badge,false);
    assert.equal(config.storage.showIconBadge,false);
    await capture(page,edit?'settings':'settings-restart');
    await page.evaluate('document.querySelector(\'button[data-pane="1p-filters.html"]\').click()');
    const editor = 'd.querySelector("#userFilters .CodeMirror").CodeMirror';
    await waitFor(()=>read('d.querySelector("#enableMyFilters input").checked && !!'+editor),'My filters',15000);
    config.trusted = await read('d.querySelector("#trustMyFilters input").checked');
    assert.equal(config.trusted,false);
    const value = ()=>read(editor+'.getValue().trim()');
    if (edit) {
      assert.equal(await value(),'');
      await read(editor+'.setValue('+JSON.stringify(rules+'\n')+')');
      await waitFor(()=>read('!d.querySelector("#userFiltersApply").disabled'),'Apply changes active');
      await read('d.querySelector("#userFiltersApply").click()');
      await waitFor(()=>read('d.querySelector("#userFiltersApply").disabled'),'Apply changes saved',15000);
    }
    config.filters = await value();
    log(config);
    assert.equal(config.filters,rules);
    await capture(page,edit?'filters':'filters-restart');
  }

  async function installUbo(ctx) {
    const item = await ctx.install(dir);
    assert.equal(item?.state,'ENABLED');
    assert.equal(item.name,'uBlock Origin');
    id = item.id;
    const bg = await background(ctx);
    await ctx.go(base()+'dashboard.html#settings.html');
    await waitFor(()=>ctx.page.evaluate('!document.body.classList.contains("notReady") && '+
      '!!document.querySelector("#iframe").contentDocument.querySelector("#storageUsed")'),'uBO ready',45000);
    return bg;
  }
  async function toggleSite(ctx,bg,turnOff) {
    // Use uBO's own in-tab panel format. This does not exercise the toolbar.
    const state = {turnOff};
    (ctx.record.siteSwitch ||= []).push(state);
    const tab = await bg.evaluate('new Promise(resolve=>chrome.tabs.query({},tabs=>{' +
      'const t=tabs.find(t=>t.url==='+JSON.stringify(await ctx.page.evaluate('location.href'))+');' +
      'resolve(t&&{id:t.id,win:t.windowId})}))');
    assert(Number.isInteger(tab?.id));
    const panelUrl = base()+'popup-fenix.html?tabId='+tab.id+'&intab=1';
    const created = await bg.evaluate('new Promise(resolve=>chrome.tabs.create({active:true,url:'+
      JSON.stringify(panelUrl)+'},t=>resolve({win:t?.windowId,error:chrome.runtime.lastError?.message})))');
    assert(!created.error && Number.isInteger(created.win), created.error);
    state.separateWindow = created.win!==tab.win;
    const panel = await ctx.target(t=>t.type==='page' && t.url===panelUrl,'in-tab site panel');
    const stored = () => bg.evaluate('new Promise(resolve=>chrome.storage.local.get("netWhitelist",x=>'+
      'resolve(Array.isArray(x.netWhitelist)&&x.netWhitelist.includes("127.0.0.1"))))');
    try {
      await panel.call('Page.bringToFront');
      // The hostname contains a soft hyphen between its subdomain and domain.
      const name = 'Array.from(document.querySelectorAll("#hostname > span"),' +
        'part=>part.textContent).join("").trim()';
      state.hostname = await waitFor(async()=>{
        const host = await panel.evaluate(name);
        return host==='127.0.0.1' && host;
      },'site panel hostname',15000);
      const point = await waitFor(()=>panel.evaluate(`(()=>{
        const button = document.querySelector('#switch');
        if (!button || document.body.classList.contains('loading') ||
            getComputedStyle(document.body).opacity!=='1') return null;
        const rect = button.getBoundingClientRect();
        const x = rect.x+rect.width/2, y = rect.y+rect.height/2;
        return button.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
      })()`),'visible site switch',10000);
      state.visible = true;
      state.counter = await panel.evaluate(`document.querySelector(
        '[data-i18n^="popupBlockedOnThisPage"] + span')?.textContent.trim()`);
      state.offBefore = await panel.evaluate('document.body.classList.contains("off")');
      state.allowedBefore = await stored();
      assert.equal(state.offBefore,!turnOff);
      assert.equal(state.allowedBefore,!turnOff);
      await capture(panel,turnOff?'panel-blocking':'panel-allowed');
      for (const type of ['mousePressed','mouseReleased']) {
        await panel.call('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
      }
      await waitFor(async()=>(await stored())===turnOff,'persisted trusted site',12000);
      state.offAfter = await panel.evaluate('document.body.classList.contains("off")');
      state.allowedAfter = await stored();
      log(state);
      assert.equal(state.offAfter,turnOff);
      assert.equal(state.allowedAfter,turnOff);
    } catch (e) {
      await capture(panel,'panel-error').catch(()=>{});
      throw e;
    } finally {
      await panel.call('Page.close',{},3000).catch(()=>{});
      await ctx.page.call('Page.bringToFront');
    }
  }
  async function runCases() {
    if (mode==='ubo-demo') {
      await launch(true,async ctx=>{
        await ctx.webui();
        await installUbo(ctx);
        await capture(ctx.page,'dashboard');
      });
      // The preview has the ordinary 30-second smoke timeout and no DevTools.
      await launch(true,null,null,base()+'dashboard.html#settings.html');
      return;
    }
    const {mv2} = require('./extension-fixtures.cjs')(data);
    await launch(mode!=='ubo-off',async ctx=>{
      await visit(ctx,'baseline',false);
      await modifiers(ctx,'baseline',false);
      await ctx.webui();
      await rejected(ctx,mv2);
      if (mode!=='ubo') {
        await rejected(ctx,dir);
        await visit(ctx,'rejected',false);
        tokens(ctx);
        return;
      }
      const elsewhere = path.join(data,'other-path');
      prepare('--stage-ubo',elsewhere);
      await rejected(ctx,elsewhere);
      const bg = await installUbo(ctx);
      await visit(ctx,'defaults',false);
      await settings(ctx,bg,true);
      await delay(1500);
      await visit(ctx,'filtered',true);
      ctx.record.listenerReady = await bg.evaluate('chrome.webRequest.onBeforeRequest.hasListeners()');
      assert(ctx.record.listenerReady);
      await modifiers(ctx,'filtered',true);
      tokens(ctx);
      await visit(ctx,'other-host',false,origin.replace('127.0.0.1','localhost'));
      assert.equal((await inspect(ctx)).state,'ENABLED');
    });
    if (mode!=='ubo') {
      await boot('boot-rejected',mode!=='ubo-off',false);
      return;
    }
    await launch(true,async ctx=>{
      // No dashboard or background connection until the fresh page was checked.
      await visit(ctx,'restart',true);
      await modifiers(ctx,'restart',true);
      const bg = await background(ctx);
      await settings(ctx,bg,false);
      await visit(ctx,'after-restart',true);
      if (process.argv.slice(6).includes('--extended')) {
        const other = origin.replace('127.0.0.1','localhost');
        for (const token of ['a','b','c']) {
          await visit(ctx,'head-other-'+token,false,other);
          await visit(ctx,'head-target-'+token,true);
        }
        await toggleSite(ctx,bg,true);
        await visit(ctx,'site-allowed',false);
        await modifiers(ctx,'site-allowed',false);
        await toggleSite(ctx,bg,false);
        await visit(ctx,'site-restored',true);
        await modifiers(ctx,'site-restored',true);
      }
      assert.equal((await inspect(ctx)).state,'ENABLED');
    });
    await boot('boot-active',true,true);
    await launch(false,async ctx=>{
      await visit(ctx,'opt-out',false);
      const item = await inspect(ctx);
      assert.equal(item.state,'DISABLED');
      assert.equal(item.reasons.unsupportedManifestVersion,true);
    });
    await launch(true,async ctx=>{
      assert.equal((await inspect(ctx)).state,'ENABLED');
      await visit(ctx,'opt-in-again',true);
      await ctx.webui();
      await ctx.page.evaluate('chrome.management.setEnabled("'+id+'",false)');
      await waitFor(async()=>(await ctx.items()).find(x=>x.id===id)?.state==='DISABLED','disable');
      await visit(ctx,'disabled',false);
      await modifiers(ctx,'disabled',false);
    });
    await launch(true,async ctx=>{
      await visit(ctx,'disabled-restart',false);
      const item = await inspect(ctx);
      assert.equal(item.state,'DISABLED');
      assert.equal(item.reasons.unsupportedManifestVersion,false);
    });
    await boot('boot-disabled',true,false);
  }
  try {
    await runCases();
  } finally {
    server.closeAllConnections();
    server.close();
    // Keep every probe strict but still run the restart/disable cases when a
    // page differs. A broken expectation makes the entire trial fail.
    for (const check of checks) check();
    if (results.failedChecks) log(results.failedChecks);
  }
  assert.deepEqual(results.failedChecks || [],[]);
};
