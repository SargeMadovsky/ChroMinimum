// Test the unmodified MV2 package through CM's smoke profile. An explicit
// --diagnostic-csp run tests a separate pinned one-line variant for comparison.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const http = require('node:http');
const {randomInt} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');

const baseRules = [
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
function fixture(phase,port) {
  const early = phase.startsWith('head-') ? `<script>
window.cmLabPolicy = false;
window.cmHead = {flag:window.cmLabPolicy,
  parsed:JSON.parse('{"cmLabKeep":1,"cmLabDrop":2}')};
</script>` : '';
  const embedded = phase.includes('-frame-');
  const toolbar = phase.startsWith('toolbar-');
  const ru = (embedded || toolbar) && (process.argv[5]==='ubo-toolbar-demo' || process.argv.slice(6).includes('--ru'));
  const host = phase.endsWith('-peer') ? '127.0.0.2' : '127.0.0.1';
  const title = toolbar ? host : embedded ? (phase.endsWith('-ip') ? '127.0.0.1' : 'localhost') : 'Local extension test';
  const caption = toolbar ? 'ChroMinimum &nbsp; / &nbsp; uBlock Origin' : embedded ? (ru ? 'Вложенная страница' : 'Embedded document')
    : 'ChroMinimum &nbsp; / &nbsp; CEF 160 &nbsp; / &nbsp; '+phase;
  return `<!doctype html><html lang="${ru?'ru':'en'}"><meta charset="utf-8">
${early}<title>${toolbar ? host : 'Local extensions test'}</title>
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
${embedded?`
body{font-size:16px}
main{margin:0;padding:16px 12px}
h1{font-size:29px;margin-bottom:18px}
article{padding:13px 17px;margin:10px 0}
section{padding:8px 0}
code{font-size:14px}`:''}
${toolbar?`
body{font-size:16px}
main{max-width:674px;margin:30px 0 30px max(4vw,calc(50vw - 497px));padding:0 20px}
@media(min-width:860px){main{width:calc(100vw - 460px)}}
h1{font-size:34px;margin-bottom:14px}
p{margin:8px 0}
a{color:#145796}
article{padding:14px 20px}
section{padding:7px 0;gap:10px}
code{white-space:normal;text-align:right}
#network{font-weight:600;color:#00655e}
@media(max-height:650px){main{margin-top:16px}section{padding:5px 0}}`:''}
</style>
<main><header>${caption}</header>
<h1>${title}</h1>
${toolbar ? `<p>${ru ? 'Нажмите на щит рядом с меню. После смены защиты обновите страницу.' :
  'Click the shield beside the menu. Reload after changing protection.'}</p>
<p><a href="http://${host==='127.0.0.2'?'127.0.0.1':'127.0.0.2'}:${port}/probe?p=toolbar-demo-${host==='127.0.0.2'?'ip':'peer'}">${ru?'Второй сайт':'Second site'}</a>
 · ${ru?'Средняя кнопка мыши откроет его в новой вкладке':'Middle-click to open in a new tab'}</p>
<article class="cm-lab-allowed"><span id="network" aria-live="polite">${ru?'Проверяем запросы…':'Checking requests…'}</span></article>` :
`<article class="cm-lab-allowed"><strong>${ru?'Контрольный элемент':'Control element'}</strong> &nbsp; ${ru?'Виден на обеих страницах':'Visible on every page'}</article>`}
<article class="cm-lab-promoted"><b>${ru?'Рекламный блок':'Cosmetic filter target'}</b> &nbsp; ${ru?'Цель косметического фильтра':'Visible before filtering'}</article>
<article>
<section>${ru?'Скрипт':'Script'} <code id="js"></code></section>
<section>Fetch <code id="xhr"></code></section>
<section>${ru?'Флаг страницы':'Page flag'} <code id="flag"></code></section>
<section>${ru?'Поля JSON':'JSON properties'} <code id="keys"></code></section>
<section id="gate" class="cm-gated">${ru?'Класс цели':'Target class'} <code id="state"></code></section>
<section id="sibling" class="cm-gated">${ru?'Класс контроля':'Control class'} <code>cm-gated</code></section>
</article></main>
<script>
window.cmLabPolicy = false;
window.initialPolicy = window.cmLabPolicy;
${process.argv.slice(6).includes('--trace') ? "performance.mark('CMFirstInline');" : ''}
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
  ${toolbar?`const completed = window.executed.length + replies.filter(x => x === 'allow' || x === 'deny').length;
  write('network', ${ru?"'Успешные проверочные запросы · ' + completed + ' из 4'":
    "'Successful test requests · ' + completed + ' of 4'"});`:''}
  show();
  window.replies = replies;
  if ('${phase}' === 'toolbar-demo-ip') {
    const report = stage => {
      const card = document.querySelector('.cm-lab-allowed');
      const snapshot = {visibility:document.visibilityState,focus:document.hasFocus(),
        width:innerWidth,height:innerHeight,paint:performance.getEntriesByType('paint').map(p=>p.name),
        cardVisible:card.getClientRects().length===1,background:getComputedStyle(document.body).backgroundColor,
        elapsed:Math.round(performance.now())};
      fetch('/report?p=toolbar-demo-'+stage+'&v='+encodeURIComponent(JSON.stringify(snapshot)));
    };
    report('load');
    document.addEventListener('visibilitychange',()=>report('visibility'));
    requestAnimationFrame(()=>requestAnimationFrame(()=>report('frame')));
    setTimeout(()=>report('later'),2000);
  }
  if ('${phase}'.startsWith('boot-') || '${phase}'.includes('-frame-')) {
    setTimeout(() => {
      const row = (${readPage.toString()})();
      if (window.top !== window) {
        row.embedded = {parent:new URL(document.referrer).hostname,child:location.hostname};
      }
      fetch('/report?p=${phase}&v='+encodeURIComponent(JSON.stringify(row)));
    },800);
  }
});
</script></html>`;
}

function serve(hits,reports,modifiers,builtinRequests,beforeResponse) {
  return http.createServer((req,res) => {
    const {pathname,searchParams} = new URL(req.url,'http://127.0.0.1/');
    const phase = searchParams.get('p');
    const send = (type,text) => {
      res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'});
      res.end(text);
    };
    const windowCase=searchParams.get('extension-window');
    if(pathname==='/' && windowCase && /^[a-z0-9-]+$/.test(windowCase)) {
      return send('text/html',`<!doctype html><meta charset="utf-8"><title>Local extensions test</title>
        <style>body{margin:10%;background:#f4f6fa;color:#162d47;font:18px "Segoe UI",sans-serif}
        code{color:#165d9d}h1{font-weight:600}</style>
        <code>chrome.windows.create</code><h1>${windowCase}</h1>
        <p>Локальная страница для проверки окон расширений.</p>`);
    }
    if (pathname === '/') return send('text/html','<!doctype html><title>Local extensions test</title>');
    if (process.argv.includes('--check-worker') && /^\/cm-(worker|shared|service)\.js$/.test(pathname)) {
      const handler = `
        async function read({data:phase,ports}) {
          if (!/^(worker|shared|service)-live-[a-z-]+$/.test(phase)) throw Error('Invalid phase');
          const loaded = await Promise.all(['allow-data','deny-data'].map(async name=>{
            try {
              const response = await fetch('/cm-lab-'+name+'?p='+phase,{cache:'no-store'});
              if (response.ok && await response.text()===name.split('-')[0]) return name;
            } catch {}
            return null;
          }));
          ports[0].postMessage({phase,loaded:loaded.filter(Boolean).sort()});
        }`;
      const listen = {
        '/cm-worker.js':'self.onmessage = read;',
        '/cm-shared.js':'self.onconnect = e=>{e.ports[0].onmessage=read;};',
        '/cm-service.js':'self.onmessage = e=>e.waitUntil(read(e));',
      };
      return send('application/javascript',handler+listen[pathname]);
    }
    if (process.argv.includes('--check-extra-workers') && /^fresh-(?:shared-|service-)?live-[a-z-]+$/.test(phase)) {
      const scripts = {
        '/cm-fresh-worker.js':'postMessage("started");',
        '/cm-fresh-shared.js':'self.onconnect = e=>e.ports[0].postMessage("started");',
        '/cm-fresh-service.js':'self.onmessage = e=>e.ports[0].postMessage("started");',
      };
      if (Object.hasOwn(scripts,pathname)) {
        hits.push({phase,asset:'new-worker'});
        return send('application/javascript',scripts[pathname]);
      }
    }
    if (phase && /^[a-z-]+$/.test(phase)) {
      if (pathname==='/redirect' && phase.includes('-redirect-')) {
        const host = phase.endsWith('-ip') ? '127.0.0.1' : 'localhost';
        res.writeHead(302,{'Cache-Control':'no-store',
          Location:'http://'+host+':'+req.socket.localPort+'/probe?p='+phase});
        return res.end();
      }
      if (pathname==='/frames') {
        const one = searchParams.get('ip');
        const two = searchParams.get('dns');
        if (!one || !two || ![one,two].every(p=>/^head-(?:target|other)-frame-[a-z-]+$/.test(p))) {
          return res.writeHead(400).end();
        }
        const frame = (host,p) => '<iframe src="http://'+host+':'+req.socket.localPort+
          '/probe?p='+p+'"></iframe>';
        const ru = process.argv.slice(6).includes('--ru');
        return send('text/html',`<!doctype html><meta charset="utf-8">
          <title>Embedded documents</title>
          <style>
          body{margin:0;background:#f3f6fa;color:#1c3043;font:16px "Segoe UI",sans-serif}
          header{background:#17314a;color:white;display:flex;align-items:center;
          justify-content:space-between;padding:17px 34px;font-size:19px;font-weight:600}
          span{color:#bdd6ef;font-size:15px;font-weight:400}
          main{display:grid;grid-template-columns:1fr 1fr;gap:20px;padding:12px 22px 0}
          iframe{width:100%;height:calc(100vh - 80px);border:none}
          </style>
          <header>uBlock Origin 1.78.2<span>ChroMinimum &nbsp; / &nbsp; CEF 160 &nbsp; / &nbsp;
          ${ru?'Два адреса одного сервера':'Two addresses, one server'}</span></header>
          <main>${frame('127.0.0.1',one)}${frame('localhost',two)}</main>`);
      }
      if (pathname === '/probe' && phase.startsWith('stream-')) {
        // Deliver the same fixture in two pieces, with no script in the
        // first piece. The ordinary /probe test still arrives in one piece.
        const body = fixture(phase);
        const cut = body.indexOf('>')+1;
        res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'});
        res.write(body.slice(0,cut));
        setTimeout(()=>res.end(body.slice(cut)),phase==='stream-short' ? 12 : 120);
        return;
      }
      if (pathname === '/probe') return send('text/html',fixture(phase,req.socket.localPort));
      // EasyList exempts 127.0.0.1 from generic hiding. The uBO lists
      // replace the generic .ad-slot rule with a more specific rule.
      // Both synthetic classes match on the other loopback.
      // Run it before writing any filters into uBO. No real ad code.
      if (pathname === '/builtin') {
        return send('text/html',`<!doctype html><meta charset="utf-8">
          <title>Default filters</title><body>
          <div class="cm-control-slot">Control element</div>
          <div class="ad-slot">Static test element</div>
          <div class="ad_banner">Static banner</div>
          <script>window.executed=[]</script>
          <script src="/cm-control-script.js?p=${phase}"></script>
          <script src="/admanager.js?p=${phase}"></script>
          <script>
          addEventListener('load',()=>{
            for (const cls of ['ad-slot','ad_banner']) {
              const el = document.createElement('div');
              el.className=cls;
              el.textContent='Added after load';
              document.body.append(el);
            }
          });
          </script>`);
      }
      if (pathname==='/admanager.js' || pathname==='/cm-control-script.js') {
        builtinRequests.push({phase,pathname});
        return send('application/javascript','window.executed.push('+JSON.stringify(pathname)+')');
      }
      if (pathname === '/cm-lab-policy' || pathname === '/origin-policy') {
        // Only the independent server control sends a policy by itself.
        if (pathname==='/origin-policy') res.setHeader('Content-Security-Policy',"img-src 'none'");
        const reply = ()=>send('text/html',`<!doctype html><title>Response policy</title>
          <script>
          document.addEventListener('securitypolicyviolation',e=>window.directive=e.effectiveDirective);
          const img = new Image();
          img.onload=()=>window.pixel='loaded';
          img.onerror=()=>window.pixel='error';
          img.src='/pixel?p=${phase}';
          fetch('/cm-lab-query?p=${phase}&cmTracking=discard&cmContent=keep')
            .then(r=>r.text()).then(v=>window.queryReply=v);
          </script>`);
        const inspectState = beforeResponse.get(phase);
        if (!inspectState) return reply();
        beforeResponse.delete(phase);
        return void inspectState().then(reply,()=>res.writeHead(500).end());
      }
      if (pathname === '/pixel') {
        modifiers.push({phase,pixel:true});
        return send('image/svg+xml','<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
      }
      if (pathname === '/cm-lab-query') {
        modifiers.push({phase,tracking:searchParams.get('cmTracking'),content:searchParams.get('cmContent')});
        return send('text/plain','received');
      }
      if (pathname === '/report' && (phase.startsWith('boot-') || phase.includes('-frame-') ||
          phase.startsWith('toolbar-demo-')) && !reports.has(phase)) {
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
module.exports = async function ubo({run,waitFor,results,data,out,packages,log,mode,sampleStartup}) {
  const root = mode==='ubo-other-profile' ? path.join(data,'other-root') : data;
  if (root!==data) fs.mkdirSync(root);
  const dir = path.join(root,'ubo-1.78.2');
  const prepare = (action,folder) => execFileSync('python',['-B',
    path.join(__dirname,'prepare-extensions160.py'),packages,action,folder],{windowsHide:true});
  const diagnostic = process.argv.slice(6).includes('--diagnostic-csp');
  results.variant = diagnostic ? 'diagnostic-modified-traffic-js' : 'original';
  log({variant:results.variant});
  const signed = process.argv.slice(6).includes('--signed');
  const localInstall = mode.startsWith('ubo-toolbar-install-');
  const empty = mode==='ubo-toolbar-cost' || localInstall;
  const migrateCurrent = process.argv.slice(6).includes('--migrate-current');
  if (!empty) prepare(diagnostic ? '--stage-ubo-diagnostic' : '--stage-ubo',dir);
  results.mode = mode;
  const toolbar = mode.startsWith('ubo-toolbar');
  const rules = toolbar ? baseRules + '\n' + baseRules.replaceAll('127.0.0.1','127.0.0.2') : baseRules;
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
  const extended = process.argv.slice(6).includes('--extended');
  const waitCache = process.argv.slice(6).includes('--wait-cache');
  const beforeResponse = new Map();
  const server = serve(hits,reports,results.modifiers = [],results.builtinRequests = [],beforeResponse);
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(randomInt(18000,28000),'127.0.0.1',resolve);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  if (process.argv.slice(6).includes('--check-local-protection')) {
    const host = 'blocked.localhost:' + server.address().port;
    const probe = results.localProtection = {url:'http://'+host+'/',requests:0};
    // Count even plain document requests, which the asset log omits.
    server.on('request',req=>{
      if (req.headers.host===host) probe.requests++;
    });
    checkAfterAll('local-protection',()=>{
      assert.equal(probe.requests,0,'Blocked host reached the fixture');
      assert.equal(probe.warning,'chrominimum://blocked/');
      assert.equal(probe.window.warning,'chrominimum://blocked/');
      assert.equal(probe.window.returned,true);
      assert.deepEqual(results.runs.map(r=>r.protectionBlocks),[0,2,0],'Expected a local block in both tab and window after uBO update');
      for (const run of results.runs) {
        assert(!run.network.externalJobs['blocked.localhost'],'Blocked host reached the request layer');
      }
    });
  }
  const peer = extended || toolbar ? serve(hits,reports,results.modifiers,results.builtinRequests,beforeResponse) : null;
  if (peer) {
    try {
      await new Promise((resolve,reject)=>{
        peer.once('error',reject);
        peer.listen(server.address().port,'127.0.0.2',resolve);
      });
    } catch (e) {
      server.close();
      throw e;
    }
  }
  let id;
  const base = () => 'chrome-extension://' + id + '/';
  const cef = path.join(data,'cef.log');
  let priorLog;
  const launch = (enabled,step,startup,preview,options={}) => run(origin,step,{
    startup,preview,...options,
    network:require('./extension-integrity160.cjs').network,
    beforeLaunch(env,record) {
      priorLog = fs.existsSync(cef) ? fs.readFileSync(cef) : Buffer.alloc(0);
      if (localInstall && !signed && results.runs.length>1) prepare('--check-ubo',dir);
      if (!empty) prepare(diagnostic ? '--check-ubo-diagnostic' : '--check-ubo',dir);
      record.pinnedPackage = !empty && !diagnostic;
      if (diagnostic) record.verifiedDiagnosticCopy = true;
      record.optIn = enabled;
      if (enabled) env.CHROMINIMUM_MV2_LAB_ROOT = root;
    },
    afterExit(record) {
      // CEF may append or replace its log across launches. Some child
      // processes still hold it open on Windows. Strip only an exact prefix.
      const checkShell = process.argv.slice(6).includes('--check-shell');
      if (checkShell) assert(fs.existsSync(cef),'Missing per-process CEF log');
      if (!fs.existsSync(cef)) return;
      const current = fs.readFileSync(cef);
      const fresh = current.subarray(0,priorLog.length).equals(priorLog)
        ? current.subarray(priorLog.length) : current;
      if (checkShell) assert(fresh.length,'Missing new CEF log entries');
      fs.writeFileSync(path.join(data,'cef-'+results.runs.length+'.log'),fresh,{flag:'wx'});
      const lines = fresh.toString('utf8').split(/\r?\n/);
      record.earlyStyleErrors = lines.filter(l=>l.includes("Cannot read properties of null (reading 'style')")).length;
      const count = str=>lines.filter(l=>l.includes('[CM uBO lab] '+str)).length;
      const life = record.lifecycle = {
        deferred:count('navigation deferred'),resumed:count('navigation resumed'),
        blockedDeferred:count('protection unavailable after deferral'),
        timeouts:count('extension startup timeout'),acks:count('parser ack'),
        parserTimeouts:count('parser timeout'),
        rendererHints:count('renderer hint'), sent:count('commit ack sent'),
        infoTimeouts:lines.filter(l=>/browser_info_manager\.cc.*time.?out/i.test(l)).length,
      };
      log(life);
      const phase = 'lifecycle-'+results.runs.length;
      checkAfterAll(phase,()=>{
        if (checkShell) assert.equal(record.earlyStyleErrors,0);
        assert.equal(life.timeouts,options.legacyTimeout ? 1 : 0);
        assert.equal(life.parserTimeouts,0);
        assert.equal(life.deferred,life.resumed+life.blockedDeferred+life.timeouts);
        if (!options.integrityProbe && !options.crashProbe) assert.equal(life.blockedDeferred,0);
        if (!record.optIn || root!==data) {
          assert.equal(life.acks+life.deferred+life.rendererHints+life.sent,0);
        }
        if (process.argv.slice(6).includes('--trace')) assert.equal(life.infoTimeouts,0);
      });
    },
  });
  async function boot(phase,enabled,filtered) {
    // The very first navigation is the probe. No CDP, dashboard, warm-up
    // page or extension API call. The smoke window closes on its own.
    await launch(enabled,async ({record,pid})=>{
      record.startup = phase;
      const [reply,sample] = await Promise.all([
        waitFor(()=>reports.get(phase),'startup report',20000),
        process.argv.slice(6).includes('--measure') ? sampleStartup(pid) : null,
      ]);
      const row = {phase,received:hits.filter(h=>h.phase===phase).map(h=>h.asset).sort(),
        ...JSON.parse(reply)};
      record.pages = [row];
      log(row);
      if (sample) {
        record.sample = sample;
        log(sample);
        checkAfterAll('sample-'+phase,()=>{
          assert.equal(sample.targetSeconds,4);
          assert(sample.seconds>=3.95 && sample.seconds<=4.25,'Missed the 4s sample window');
        });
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
  // A hidden native window can stop receiving animation frames. Request
  // a real frame only in that case. Never change the document or uBO.
  async function paintIfHidden(page) {
    if (await page.evaluate("document.visibilityState==='visible'")) return 0;
    await page.call('Page.captureScreenshot',{format:'png',clip:{x:0,y:0,width:1,height:1,scale:1}});
    return 1;
  }
  const paintState = page => page.evaluate(`({
    visibility:document.visibilityState, focus:document.hasFocus(),
    frameMs:document.timeline.currentTime, elapsedMs:Math.round(performance.now()),
    loading:document.body.classList.contains('loading'),
    opacity:getComputedStyle(document.body).opacity
  })`);
  async function builtins(ctx,phase,filtered) {
    if (!extended) return;
    await checkList(ctx,phase,origin,filtered,false);
    const onPeer = filtered || phase==='site-allowed';
    await checkList(ctx,phase+'-peer',origin.replace('127.0.0.1','127.0.0.2'),onPeer,onPeer);
  }
  async function checkList(ctx,phase,host,filtered,hideBanners) {
    const {record,page} = ctx;
    await ctx.go(host+'/builtin?p='+phase);
    const firstPaint = await paintState(page);
    let frameRequests = 0;
    const read = () => page.evaluate(`({
      executed:window.executed,
      control:document.querySelector('.cm-control-slot').getClientRects().length,
      slots:Array.from(document.querySelectorAll('.ad-slot'),el=>el.getClientRects().length),
      banners:Array.from(document.querySelectorAll('.ad_banner'),el=>el.getClientRects().length),
    })`);
    await waitFor(async()=>{
      frameRequests += await paintIfHidden(page);
      const {slots,banners}=await read();
      return slots.length===2 && banners.length===2 && (!hideBanners || banners.every(n=>n===0));
    },'default cosmetic filters',5000).catch(()=>{});
    await delay(300);
    const paths = results.builtinRequests.filter(h=>h.phase===phase).map(h=>h.pathname).sort();
    const row = {phase,host:new URL(host).hostname,paths,...await read()};
    (record.builtins ||= []).push(row);
    log(row);
    await capture(page,'builtin-'+phase);
    const after = await read();
    row.paint = {first:firstPaint,frameRequests,last:await paintState(page),
      afterSlots:after.slots,afterBanners:after.banners};
    checkAfterAll('builtin-'+phase,()=>{
      const expected = ['/cm-control-script.js'];
      if (!filtered) expected.push('/admanager.js');
      assert.deepEqual(row.paths,[...expected].sort());
      assert.deepEqual(row.executed,expected);
      assert.deepEqual(row.slots,hideBanners ? [0,0] : [1,1]);
      assert.deepEqual(row.banners,hideBanners ? [0,0] : [1,1]);
      assert.deepEqual(after.slots,row.slots);
      assert.deepEqual(after.banners,row.banners);
      assert.equal(row.control,1);
    });
  }
  async function visit(ctx,phase,filtered,host=origin,redirectFrom) {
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
      const target = host + '/probe?p=' + phase;
      await go(redirectFrom ? redirectFrom+'/redirect?p='+phase : target,target);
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
  async function navigationCases(ctx,stage,active) {
    if (!process.argv.slice(6).includes('--navigation')) return;
    const other = origin.replace('127.0.0.1','localhost');
    const prefix = ok=>'head-'+(ok?'target':'other');
    await visit(ctx,prefix(false)+'-redirect-'+stage+'-dns',false,other,origin);
    await visit(ctx,prefix(active)+'-redirect-'+stage+'-ip',active,origin,other);
    // Both child frames have first-party resources. One uses its parent's
    // origin, the other crosses sites. They each report to their own server.
    for (const [outer,host] of [['ip',origin],['dns',other]]) {
      const key = stage+'-'+outer;
      const ip = prefix(active)+'-frame-'+key+'-ip';
      const dns = prefix(false)+'-frame-'+key+'-dns';
      await ctx.go(host+'/frames?p='+key+'&ip='+ip+'&dns='+dns);
      for (const [phase,child,filtered] of [[ip,origin,active],[dns,other,false]]) {
        const reply = await waitFor(()=>reports.get(phase),'frame report '+phase,15000);
        const row = {phase,received:hits.filter(h=>h.phase===phase).map(h=>h.asset).sort(),
          ...JSON.parse(reply)};
        (ctx.record.pages ||= []).push(row);
        log(row);
        checkAfterAll(phase,()=>{
          assert.deepEqual(row.embedded,{parent:new URL(host).hostname,child:new URL(child).hostname});
          assertPage(row,filtered);
        });
      }
      await capture(ctx.page,'frames-'+key);
    }
  }
  async function verifyDispatch(ctx,phase) {
    if (!process.argv.slice(6).includes('--trace')) return visit(ctx,phase,true);
    const {page,record} = ctx;
    const events = [];
    const ordering = [];
    const selected = new Set([
      'CMFirstInline', 'DocumentLoader::CommitData', 'HTMLDocumentParser::CommitPreloadedData',
      'ScriptInjection', 'ScriptInjection execution world', 'ParseHTML', 'EvaluateScript',
    ]);
    let done = false;
    const stop = page.observe((method,p)=>{
      if (method==='Tracing.tracingComplete') done = true;
      if (method!=='Tracing.dataCollected') return;
      for (const event of p.value) {
        if (event.name?.startsWith('CMUboLab.')) {
          events.push({name:event.name.slice(9),ts:event.ts,pid:event.pid});
        } else if (selected.has(event.name)) {
          ordering.push({name:event.name,ts:event.ts,pid:event.pid});
        }
      }
    });
    try {
      await page.call('Tracing.start',{categories:'extensions,blink,blink.user_timing,devtools.timeline',
        transferMode:'ReportEvents'},15000);
      try {
        await visit(ctx,phase,true);
      } finally {
        await page.call('Tracing.end',{},15000);
        await waitFor(()=>done,'trace complete',15000);
      }
    } finally {
      stop();
    }
    // Never save the full trace. The timing deltas are relative to document creation.
    events.sort((a,b)=>a.ts-b.ts);
    const trace = {phase,events:events.map(e=>({name:e.name,us:e.ts-events[0].ts}))};
    trace.order = ordering.filter(e=>e.pid===events[0]?.pid).sort((a,b)=>a.ts-b.ts)
      .map(e=>({name:e.name,us:e.ts-events[0].ts}));
    (record.traces ||= []).push(trace);
    log(trace);
    checkAfterAll('trace-'+phase,()=>{
      assert.deepEqual(trace.events.map(e=>e.name),['Document','BlockParser','ParserAck']);
      const mark = trace.order.find(e=>e.name==='CMFirstInline');
      assert(mark && mark.us>=trace.events.at(-1).us,'first page script ran before parser ACK');
    });
  }
  async function rejected(ctx,folder) {
    const item = await ctx.install(folder);
    assert.equal(item,undefined,'Unexpected MV2 acceptance');
    const expected = ctx.record.locale==='ru'
      ? 'Не удалось установить расширение, так как в нем используется неподдерживаемая версия манифеста.'
      : 'Cannot install extension because it uses an unsupported manifest version.';
    assert.equal(ctx.record.install.at(-1).result,expected);
  }
  async function modifiers(ctx,phase,filtered,serverPolicy=false) {
    const {page,record} = ctx;
    const endpoint = origin+(serverPolicy ? '/origin-policy?p=' : '/cm-lab-policy?p=')+phase;
    let csp;
    const stop = page.observe((method,p)=>{
      if (method!=='Network.responseReceived' || p.response.url!==endpoint) return;
      csp = Object.entries(p.response.headers).some(([name,value])=>
        name.toLowerCase()==='content-security-policy' && value.includes("img-src 'none'"));
    });
    await page.call('Network.enable');
    try {
      await ctx.go(endpoint);
    } finally {
      stop();
      await page.call('Network.disable');
    }
    await waitFor(()=>page.evaluate('window.pixel && window.queryReply==="received" && '+
      '(window.pixel==="loaded" || window.directive)'),'response policy',7000).catch(()=>{});
    const reply = await page.evaluate('({pixel:window.pixel,directive:window.directive||null,query:window.queryReply})');
    const received = results.modifiers.filter(m=>m.phase===phase);
    (record.policy ||= []).push({phase,csp,serverPolicy,...reply,received});
    log(record.policy.at(-1));
    checkAfterAll(phase+'-modifiers',()=>{
      assert.deepEqual(received.filter(m=>!m.pixel),[
        {phase,tracking:filtered ? null : 'discard',content:'keep'},
      ]);
      const protectedImage = serverPolicy || filtered;
      assert.equal(received.filter(m=>m.pixel).length,protectedImage ? 0 : 1);
      assert.equal(reply.query,'received');
      assert.equal(reply.pixel,protectedImage ? 'error' : 'loaded');
      assert.equal(reply.directive,protectedImage ? 'img-src' : null);
      assert.equal(csp,protectedImage);
    });
  }
  async function inspectTrust(ctx,bg,reverse,prefix) {
    // Preserve the uninstrumented cross-site test above. Repeat independently
    // with the synthetic response held until we have read the old tab state.
    const peerUrl = origin.replace('127.0.0.1','127.0.0.2')+'/';
    await ctx.go(peerUrl);
    const tabId = await bg.evaluate('new Promise(resolve=>chrome.tabs.query({},tabs=>'+
      'resolve(tabs.find(t=>t.url==='+JSON.stringify(peerUrl)+')?.id)))');
    assert(Number.isInteger(tabId));
    const read = ()=>bg.evaluate(`(()=>{
      const store = self.µBlock.pageStoreFromTabId(${tabId});
      const host = new URL(store.normalURL).hostname;
      if (!['127.0.0.1','127.0.0.2'].includes(host)) throw Error('unexpected site');
      return {host,trusted:store.isTrusted(),destinationTrusted:self.µBlock.isTrustedSite(${JSON.stringify(origin+'/')})};
    })()`);
    const trial = {before:await read()};
    ctx.record[prefix+(reverse ? 'fromTrusted' : 'siteTransition')] = trial;
    const phase = prefix+(reverse ? 'from-trusted-held' : 'site-allowed-held');
    beforeResponse.set(phase,async()=>{trial.beforeHeaders=await read();});
    await modifiers(ctx,phase,reverse);
    trial.after = await read();
    log(trial);
    assert(trial.beforeHeaders && trial.before.trusted===reverse && trial.after.trusted!==reverse);
    await modifiers(ctx,phase+'-repeat',reverse);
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
  async function background(ctx,expectedHosts='all',version) {
    const bg = await ctx.target(t=>t.type==='background_page' && t.url===base()+'background.html','uBO background');
    if (results.runs.length===1 && ctx.record.installed) {
      // The target is listed before the first extension context is bound.
      // Do not add a readiness delay to any restart or navigation probe.
      await waitFor(()=>bg.evaluate('typeof globalThis.chrome?.runtime?.getManifest==="function"'),
        'installed uBO extension context');
    }
    const state = ctx.record.background = await bg.evaluate(`new Promise(resolve=>{
      const m=chrome.runtime.getManifest();
      chrome.permissions.getAll(p=>resolve({name:m.name,version:m.version,mv:m.manifest_version,
        id:chrome.runtime.id,permissions:p.permissions,origins:p.origins,
        blockingListener:chrome.webRequest.onBeforeRequest.hasListeners()}));
    })`);
    log(state);
    assert.equal(state.mv,2);
    const beforeUpdate = signed && mode.endsWith('-crx') && results.runs.length===1;
    assert.equal(state.version,version ?? (beforeUpdate?'1.78.0':'1.78.2'));
    assert.equal(state.id,id);
    assert(state.permissions.includes('webRequestBlocking') && state.permissions.includes('storage'));
    if (expectedHosts==='all') assert(state.origins.includes('<all_urls>'));
    else assert.deepEqual(state.origins.filter(h=>h!=='chrome://favicon/*').sort(),expectedHosts);
    // On a fresh install the page may exist before uBO has connected its
    // message handlers. Never delay either restart probe on this condition.
    const start = performance.now();
    const snapshot = () => bg.evaluate(`({
      document:document.readyState, init:!!self.µBlock, ready:self.µBlock?.readyToFilter,
      uiLanguage:chrome.i18n.getUILanguage(),
      lists:self.µBlock?.selectedFilterLists?.length,
      easyList:self.µBlock?.selectedFilterLists?.includes('easylist'),
      listener:chrome.webRequest.onBeforeRequest.hasListeners()
    })`);
    await waitFor(async()=>{
      ctx.record.initialized = await snapshot();
      return ctx.record.initialized.ready && ctx.record.initialized.listener;
    },'uBO filter engine and blocking listener',60000);
    ctx.record.initialized.waitMs = Math.round(performance.now()-start);
    assert.equal(ctx.record.initialized.uiLanguage.split('-')[0],ctx.record.locale.split('-')[0]);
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
    assert.equal(before,edit || toolbar);
    if (edit && !toolbar) {
      await read('d.querySelector(\'[data-setting-name="showIconBadge"]\').click()');
      await waitFor(async()=>(await storage()).showIconBadge===false,'storage write',12000);
    }
    config.badge = await read(checked('showIconBadge'));
    config.storage = await storage();
    assert.equal(config.badge,toolbar);
    if (!toolbar) assert.equal(config.storage.showIconBadge,false);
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
    const item = localInstall
      ? await require(signed?'./signed-install160.cjs':'./local-install160.cjs').install({ctx,mode,packages,data,out,waitFor,log},'ubo')
      : await ctx.install(dir);
    if (localInstall && !signed) prepare('--check-ubo',dir);
    assert.equal(item?.state,'ENABLED');
    assert.equal(item.name,'uBlock Origin');
    id = item.id;
    const bg = await background(ctx);
    await ctx.go(base()+'dashboard.html#settings.html');
    await waitFor(()=>ctx.page.evaluate('!document.body.classList.contains("notReady") && '+
      '!!document.querySelector("#iframe").contentDocument.querySelector("#storageUsed")'),'uBO ready',45000);
    return bg;
  }
  async function changeHostAccess(ctx,before,next) {
    await ctx.webui();
    const read = ()=>ctx.page.evaluate('chrome.developerPrivate.getExtensionInfo("'+id+'").then('+
      'e=>e.permissions.runtimeHostPermissions?.hostAccess)');
    const change = ctx.record.hostAccess = {before:await read()};
    assert.equal(change.before,before);
    await ctx.api('updateExtensionConfiguration('+JSON.stringify({extensionId:id,hostAccess:next})+')');
    await waitFor(async()=>(await read())===next,'site access '+next,12000);
    change.after = await read();
    log(change);
  }
  async function toggleSite(ctx,bg,turnOff,hostname='127.0.0.1') {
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
      'resolve(Array.isArray(x.netWhitelist)&&x.netWhitelist.includes('+JSON.stringify(hostname)+'))))');
    try {
      await panel.call('Page.bringToFront');
      // The hostname contains a soft hyphen between its subdomain and domain.
      const name = 'Array.from(document.querySelectorAll("#hostname > span"),' +
        'part=>part.textContent).join("").trim()';
      state.hostname = await waitFor(async()=>{
        const host = await panel.evaluate(name);
        return host===hostname && host;
      },'site panel hostname',15000);
      state.firstPaint = await paintState(panel);
      state.frameRequests = 0;
      const point = await waitFor(async()=>{
        state.frameRequests += await paintIfHidden(panel);
        return panel.evaluate(`(()=>{
        const button = document.querySelector('#switch');
        if (!button || document.body.classList.contains('loading') ||
            getComputedStyle(document.body).opacity!=='1') return null;
        const rect = button.getBoundingClientRect();
        const x = rect.x+rect.width/2, y = rect.y+rect.height/2;
        return button.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
        })()`);
      },'visible site switch',10000);
      state.visible = true;
      state.lastPaint = await paintState(panel);
      state.counter = await panel.evaluate(`document.querySelector(
        '[data-i18n^="popupBlockedOnThisPage"] + span')?.textContent.trim()`);
      state.offBefore = await panel.evaluate('document.body.classList.contains("off")');
      state.allowedBefore = await stored();
      assert.equal(state.offBefore,!turnOff);
      assert.equal(state.allowedBefore,!turnOff);
      const prefix = hostname==='127.0.0.1' ? 'panel-' : 'panel-peer-';
      await capture(panel,prefix+(turnOff?'blocking':'allowed'));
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
      state.lastPaint = await paintState(panel).catch(()=>null);
      await capture(panel,'panel-error').catch(()=>{});
      state.afterCapture = await paintState(panel).catch(()=>null);
      log(state);
      throw e;
    } finally {
      await panel.call('Page.close',{},3000).catch(()=>{});
      await ctx.page.call('Page.bringToFront');
    }
  }
  async function trustTransitions(ctx,bg,cycles=0) {
    if (cycles) {
      // Exercise the signed extension's own site switch. Each first
      // document after re-enabling is compared with another fresh load.
      const peerHome = origin.replace('127.0.0.1','127.0.0.2')+'/';
      for (let i=0;i<cycles;i++) {
        const key = 'switch-'+String.fromCharCode(97+Math.floor(i/26),97+i%26);
        if (process.argv.includes('--check-trust')) {
          await trustCrossing(ctx,bg,key+'-');
          continue;
        }
        await toggleSite(ctx,bg,true);
        await ctx.go(peerHome);
        await visit(ctx,key+'-off',false);
        await toggleSite(ctx,bg,false);
        await visit(ctx,key+'-on',true);
        await visit(ctx,key+'-again',true);
      }
      return;
    }
    await trustCrossing(ctx,bg,'');
  }
  async function trustCrossing(ctx,bg,prefix) {
    await toggleSite(ctx,bg,true);
    await visit(ctx,prefix+'site-allowed',false);
    await builtins(ctx,prefix+'site-allowed',false);
    // The toolbar path skips the built-in filter probes. Always start the
    // ordinary crossing on the protected peer, just like the held response.
    const peerHome = origin.replace('127.0.0.1','127.0.0.2')+'/';
    await ctx.go(peerHome);
    await modifiers(ctx,prefix+'site-allowed',false);
    await modifiers(ctx,prefix+'site-allowed-repeat',false);
    await modifiers(ctx,prefix+'origin-trusted',false,true);
    await inspectTrust(ctx,bg,false,prefix);
    await toggleSite(ctx,bg,false);
    await visit(ctx,prefix+'site-restored',true);
    await modifiers(ctx,prefix+'site-restored',true);
    // Check the opposite direction without editing the rule set. Trust
    // the peer, then cross to a protected page with a CSP rule.
    await ctx.go(peerHome);
    await toggleSite(ctx,bg,true,'127.0.0.2');
    await ctx.go(peerHome+'?trusted');
    await modifiers(ctx,prefix+'from-trusted',true);
    await modifiers(ctx,prefix+'from-trusted-repeat',true);
    await inspectTrust(ctx,bg,true,prefix);
    await ctx.go(peerHome);
    await toggleSite(ctx,bg,false,'127.0.0.2');
    await visit(ctx,prefix+'both-restored',true);
  }
  // Exercise either publication boundary on a separate run. A complete old
  // or new version is valid until the new preferences have been committed.
  async function upgradeUbo() {
    const api = require('./signed-install160.cjs');
    const env = ctx=>({ctx,mode,packages,data,out,waitFor,log});
    if (results.runs[0].legacy && !migrateCurrent) {
      const {installed} = require('./extension-integrity160.cjs');
      const snapshot = version=>{
        const {folder,marked} = installed(data,{...api.nativeUI.ubo,version});
        return {...JSON.parse(prepare('--snapshot-installed-ubo',folder)),marked};
      };
      const legacy = results.legacy = {before:snapshot('1.78.0')};
      assert(!legacy.before.metadata && !legacy.before.marked);
      await launch(true,async ctx=>{
        await visit(ctx,'legacy-still-protected',true);
        const bg = await background(ctx,'all','1.78.0');
        await settings(ctx,bg,false);
      });
      legacy.after = snapshot('1.78.0');
      assert.deepEqual(legacy.after,legacy.before,'Never backfill checksums from a running profile');
      checkAfterAll('migrated',()=>{
        legacy.updated = snapshot('1.78.2');
        assert(legacy.updated.marked && legacy.updated.metadata);
      });
      log(legacy);
    }
    const boundary = process.argv.slice(6).find(s=>s.startsWith('--interrupt-update='))?.split('=')[1];
    const normalClose = process.argv.includes('--write-fault=update-close');
    if (normalClose || process.argv.includes('--write-fault=update')) {
      const fault = require('./extension-writes160.cjs');
      const info = results.writeFault = {};
      await launch(true,async ctx=>{
        await visit(ctx,'write-old-before',true);
        info.attempt = await fault.deny(env(ctx),normalClose?'update-close':'update',api.nativeUI.ubo,async state=>{
          await api.failedUpgrade(env(ctx),state);
          state.live = await fault.live(ctx,id);
        });
        if (normalClose) {
          // A later successful preferences write must not publish an update
          // for which the browser has already reported failure.
          await changeHostAccess(ctx,'ON_ALL_SITES','ON_CLICK');
          await changeHostAccess(ctx,'ON_CLICK','ON_ALL_SITES');
          assert.equal(fault.saved(data,id).version,'1.78.0');
          await visit(ctx,'write-after-unlock',true);
        }
      },null,null,normalClose?{}:{writeFault:'update'});
      assert.equal(!!results.runs.at(-1).interrupted,!normalClose);
      return async ctx=>{
        await ctx.webui();
        info.restart = await fault.live(ctx,id);
        log(info);
        assert.equal(info.restart.version,'1.78.0');
        await settings(ctx,await background(ctx,'all','1.78.0'),false);
        await visit(ctx,'write-old-after',true);
        await api.upgrade(env(ctx));
        checkAfterAll('write-update',()=>{
          const a=info.attempt;
          assert.deepEqual(a.disk,a.before);
          assert.equal(a.status,'error','Published a version absent from disk');
          assert(a.warned,'Expected a useful write error');
          assert.equal(a.live.version,'1.78.0');
        });
      };
    }
    if (!boundary) return ctx=>api.upgrade(env(ctx));
    const recovery = results.updateRecovery = {boundary};
    await launch(true,async ctx=>{
      await changeHostAccess(ctx,'ON_ALL_SITES','ON_CLICK');
      await visit(ctx,'withheld-before-update',false);
    });
    await launch(true,async ctx=>{
      await visit(ctx,'withheld-before-kill',false);
      await api.interruptUpgrade(env(ctx),boundary);
    },null,null,{interruptUpdate:boundary});
    const root = path.join(data,'profile-smoke','Default','Extensions',id);
    recovery.folders = fs.readdirSync(root);
    log(recovery);
    const loss = process.argv.slice(6).find(f=>f.startsWith('--lost-update-file='))?.split('=')[1];
    if (loss) {
      // Simulate a missing write *before* the first restart. Only the
      // disposable test package is touched. The interrupted run had
      // already recorded ON_CLICK before publishing the new version.
      assert.equal(boundary,'registered');
      await checkIntegrity(loss,true);
    }
    return async ctx=>{
      await visit(ctx,'withheld-after-kill',false);
      await ctx.webui();
      const found = (await ctx.items()).filter(x=>x.id===id);
      assert.equal(found.length,1);
      const version = recovery.version = found[0].version;
      assert(['1.78.0','1.78.2'].includes(version) && found[0].state==='ENABLED');
      const folder = recovery.folders.filter(name=>name.startsWith(version+'_'));
      assert.equal(folder.length,1);
      const active = loss ? require('./extension-integrity160.cjs').installed(data,api.nativeUI.ubo).folder :
        path.join(root,folder[0]);
      recovery.snapshot = JSON.parse(prepare('--snapshot-installed-ubo',active));
      if (loss) assert.deepEqual(recovery.snapshot,results.integrity.restored);
      if (boundary==='registered') {
        checkAfterAll('registered-update',()=>assert.equal(version,'1.78.2'));
      }
      log(recovery);
      const bg = await background(ctx,[],version);
      await settings(ctx,bg,false);
      await api.upgrade(env(ctx),version==='1.78.2');
      await visit(ctx,'withheld-after-update',false);
      await changeHostAccess(ctx,'ON_CLICK','ON_ALL_SITES');
    };
  }

  async function checkIntegrity(kind,afterUpdate=false) {
    const signedInstall = require('./signed-install160.cjs');
    const fixture = require('./extension-integrity160.cjs');
    const item = signedInstall.nativeUI.ubo;
    assert.equal(id,item.id);
    const snapshot = ()=>JSON.parse(prepare('--snapshot-installed-ubo',fixture.installed(data,item).folder));
    if (afterUpdate) {
      assert(results.runs.at(-1).interrupted && results.updateRecovery.boundary==='registered');
    } else {
      await launch(true,async ctx=>{
        await changeHostAccess(ctx,'ON_ALL_SITES','ON_CLICK');
        await visit(ctx,'withheld-before-damage',false);
      });
      assert.equal(results.runs.at(-1).shutdown,true);
    }
    const legacy = kind==='legacy';
    const damage = process.argv.slice(6).find(f=>f.startsWith('--legacy-damage='))?.split('=')[1] || 'empty';
    const target = legacy ? (damage==='empty' ? 'background' : damage) : kind;
    const info = results.integrity = {snapshot:snapshot(),...fixture.damage(data,item,target)};
    if (afterUpdate) info.afterUpdate = true;
    if (legacy) info.legacyDamage = damage;
    info.kind = kind;
    log(info);
    if (legacy) {
      assert(!info.computed && !info.marked && !info.snapshot.metadata);
      assert.deepEqual(results.runs.slice(0,4).map(r=>r.legacy),[true,true,false,false]);
    }
    const stalled = legacy && damage==='stalled';
    if (stalled) {
      await launch(true,async ctx=>{
        await capture(ctx.page,'warning-legacy');
        assert.equal(ctx.record.initialPage.warning,'timeout');
        checkAfterAll('legacy-timeout',()=>{
          assert.equal(ctx.record.network.loopback,0);
          assert.match(ctx.record.initialPage.text,/Восстановить из CRX|Repair from CRX/);
        });
        await signedInstall.checkUbo(ctx);
        await signedInstall.repair({ctx,mode,packages,data,out,waitFor,log},item,true);
      },null,null,{integrityProbe:true,legacyTimeout:true});
    } else for (const phase of ['detected','persisted']) {
      await launch(true,async ctx=>{
        await capture(ctx.page,'warning-'+phase);
        await fixture.inspect(ctx,item,waitFor,info,phase);
        await capture(ctx.page,'integrity-'+phase);
        log(info[phase]);
        checkAfterAll('integrity-'+phase,()=>{
          assert.equal(ctx.record.network.loopback,0,'No request to the destination');
          assert.equal(ctx.record.initialPage.warning,'corrupt');
          assert.match(ctx.record.initialPage.text,ctx.record.locale==='ru'
            ? /Восстановить из CRX/ : /Repair from CRX/);
          fixture.assertDisabled(info,phase,item,!legacy);
        });
        if (phase==='persisted' && info[phase].corrupt) {
          await signedInstall.repair({ctx,mode,packages,data,out,waitFor,log},item);
        }
      },null,null,{integrityProbe:true});
    }
    if (!stalled && !info.persisted.corrupt) return; // Preserve both negative results in the control.
    info.restored = snapshot();
    if (legacy) {
      const {metadata,...payload} = info.restored;
      assert.equal(metadata.files,info.snapshot.files);
      assert.deepEqual(payload,info.snapshot);
    } else assert.deepEqual(info.restored,info.snapshot);
    assert(fixture.installed(data,item).marked);
    // The normal update restart checks the withheld site, signed package,
    // saved rules, explicit regrant and cleanup after the repair.
    if (afterUpdate) return;
    await launch(true,async ctx=>{
      await visit(ctx,'withheld-after-repair',false);
      await signedInstall.checkUbo(ctx);
      await changeHostAccess(ctx,'ON_CLICK','ON_ALL_SITES');
      const bg = await background(ctx);
      await settings(ctx,bg,false);
      await visit(ctx,'restored-after-repair',true);
      await modifiers(ctx,'repaired-policy',true);
    });
    assert.deepEqual(snapshot(),info.restored);
    log(info);
  }

  // Keep an ordinary site open in a separate tab through the extension
  // crash. A new top-level navigation alone cannot exercise this case.
  async function openCrashPage(ctx,bg,otherSite=false) {
    const host = otherSite ? origin.replace('127.0.0.1','127.0.0.2') : origin;
    const url = host+'/probe?p=live-tab'+(otherSite?'-peer':'');
    const separate = otherSite && process.argv.includes('--check-peer-window');
    const create = separate ? 'windows.create({type:"normal",focused:false,url:' :
      'tabs.create({active:false,url:';
    const opened = await bg.evaluate('new Promise(resolve=>chrome.'+create+
      JSON.stringify(url)+'},t=>resolve({id:t?.id,windowId:t?.windowId,error:chrome.runtime.lastError?.message})))');
    assert(!opened.error && Number.isInteger(opened.id),opened.error);
    const page = await ctx.target(t=>t.type==='page' && t.url===url,'open site during crash');
    await waitFor(()=>page.evaluate('document.readyState==="complete" && !!window.replies'),
      'open site initialized',12000);
    assert.equal(await page.evaluate('location.href'),url);
    await page.evaluate('window.cmLiveProbe = true');
    const extra = process.argv.includes('--check-extra-workers');
    const workers = process.argv.includes('--check-worker') ?
      await page.evaluate(`(async()=>{
        const ports = window.cmWorkers = {worker:new Worker('/cm-worker.js')};
        if (${extra}) {
          window.cmShared = new SharedWorker('/cm-shared.js');
          ports.shared = window.cmShared.port;
          ports.shared.start();
          // Keep its scope away from all test pages and resources.
          const reg = await navigator.serviceWorker.register('/cm-service.js',{scope:'/cm-scope/'});
          const sw = reg.installing || reg.waiting || reg.active;
          if (sw.state!=='activated') await new Promise((resolve,reject)=>{
            sw.addEventListener('statechange',()=>{
              if(sw.state==='activated') resolve();
              if(sw.state==='redundant') reject(Error('Worker registration failed'));
            });
          });
          ports.service = sw;
        }
        return Object.keys(ports);
      })()`,15000) : [];
    return {page,otherSite,workers,extra,windowId:separate?opened.id:opened.windowId};
  }

  async function liveRequests(pages,info,phase,stopped) {
    await Promise.all(pages.flatMap(({page,otherSite,workers,extra})=>[
      probeLiveTab(page,info,phase,stopped,otherSite),
      ...workers.map(kind=>probeWorker(page,info,phase,stopped,otherSite,kind)),
      ...(extra?workers.map(kind=>probeFreshWorker(page,info,phase,stopped,otherSite,kind)):[]),
    ]));
  }

  async function probeFreshWorker(page,info,phase,stopped,otherSite,kind) {
    const suffix = kind==='worker'?'':'-'+kind;
    const key = 'fresh'+suffix+'-live-'+phase+(otherSite?'-peer':'');
    const group = (otherSite?'peerFresh':'fresh')+
      (suffix?kind[0].toUpperCase()+kind.slice(1):'');
    const started = await page.evaluate('('+async function(kind,key) {
      const url = '/cm-fresh-'+kind+'.js?p='+key;
      if (kind==='service') {
        // Each phase gets its own scope. No test document is controlled.
        const reg = await navigator.serviceWorker.register(url,{scope:'/cm-new-'+key+'/'})
          .catch(()=>null);
        if (!reg) return false;
        try {
          const sw = reg.installing || reg.waiting || reg.active;
          if (sw.state!=='activated') await new Promise((resolve,reject)=>{
            sw.addEventListener('statechange',()=>{
              if (sw.state==='activated') resolve();
              if (sw.state==='redundant') reject(Error('Activation failed'));
            });
          });
          return await new Promise(resolve=>{
            const channel = new MessageChannel();
            channel.port1.onmessage = e=>{channel.port1.close();resolve(e.data==='started');};
            sw.postMessage(key,[channel.port2]);
          });
        } finally {
          await reg.unregister();
        }
      }
      return new Promise(resolve=>{
        const shared = kind==='shared';
        const w = shared ? new SharedWorker(url) : new Worker(url);
        const port = shared ? w.port : w;
        const done = ok=>{if(shared) port.close(); else w.terminate(); resolve(ok);};
        port.onmessage = e=>done(e.data==='started');
        w.onerror = e=>{e.preventDefault();done(false);};
      });
    }.toString()+')('+JSON.stringify(kind)+','+JSON.stringify(key)+')',12000);
    const row = (info[group] ||= {})[phase] = {
      started,received:hits.filter(h=>h.phase===key).map(h=>h.asset),
    };
    log({key,...row});
    checkAfterAll(key,()=>{
      assert.deepEqual(row.received,stopped?[]:['new-worker']);
      assert.equal(row.started,!stopped);
    });
  }

  async function probeWorker(page,info,phase,stopped,otherSite,kind) {
    // Retain the same document, dedicated worker and other registrations.
    const key = kind+'-live-'+phase+(otherSite?'-peer':'');
    const result = await page.evaluate(`new Promise(resolve=>{
      const port = new MessageChannel();
      port.port1.onmessage = e=>{port.port1.close();resolve(e.data);};
      window.cmWorkers[${JSON.stringify(kind)}].postMessage(${JSON.stringify(key)},[port.port2]);
    })`,12000);
    assert.equal(result.phase,key);
    const group = otherSite?'peer'+kind[0].toUpperCase()+kind.slice(1):kind;
    const row = (info[group] ||= {})[phase] = {
      loaded:result.loaded,received:hits.filter(h=>h.phase===key).map(h=>h.asset).sort(),
    };
    log({key,...row});
    checkAfterAll(key,()=>{
      const expected = stopped ? [] : phase==='disabled'?['allow-data','deny-data']:['allow-data'];
      assert.deepEqual(row.received,expected);
      assert.deepEqual(row.loaded,expected);
    });
  }

  async function probeLiveTab(page,info,phase,stopped,otherSite,filtered=phase!=='disabled') {
    const key = 'live-'+phase+(otherSite?'-peer':'');
    assert.equal(await page.evaluate('window.cmLiveProbe===true'),true,'Original document must survive');
    const loaded = await page.evaluate('('+async function(names,phase) {
      return Promise.all(names.map(async name=>{
        const url = '/cm-lab-'+name+'?p='+phase;
        if (name.endsWith('.js')) return new Promise(resolve=>{
          const tag = document.createElement('script');
          tag.src = url;
          tag.onload = ()=>{tag.remove();resolve(name);};
          tag.onerror = ()=>{tag.remove();resolve(null);};
          document.head.appendChild(tag);
        });
        try {
          const response = await fetch(url,{cache:'no-store'});
          return response.ok ? name : null;
        } catch { return null; }
      }));
    }.toString()+')('+JSON.stringify(assets)+','+JSON.stringify(key)+')');
    const row = (info[otherSite?'peer':'live'] ||= {})[phase] = {loaded:loaded.filter(Boolean).sort(),
      received:hits.filter(h=>h.phase===key).map(h=>h.asset).sort()};
    log({key,...row});
    checkAfterAll(key,()=>{
      const expected = stopped ? [] : !filtered ? [...assets].sort() : ['allow-data','allow.js'];
      assert.deepEqual(row.received,expected);
      assert.deepEqual(row.loaded,expected);
    });
  }

  async function cycleAccess(rounds) {
    // Each phase ends on the opposite access setting. Relaunch between
    // phases without changing either site's permissions during setup.
    const storage = require('./extension-writes160.cjs');
    const cycles = results.accessCycles = [];
    for (const startOn of [true,false]) {
      await launch(true,async ctx=>{
        const bg = await background(ctx,startOn?'all':[]);
        await settings(ctx,bg,false);
        const tabs = [await openCrashPage(ctx,bg),await openCrashPage(ctx,bg,true)];
        await ctx.webui();
        assert.equal((await storage.live(ctx,id)).hosts,startOn?'ON_ALL_SITES':'ON_CLICK');
        const start = performance.now();
        const series = {startOn,changes:[]};
        cycles.push(series);
        for (let i=0;i<rounds;i++) {
          const enabled = i%2 ? startOn : !startOn;
          const phase = 'cycle-'+(startOn?'first-':'second-')+String.fromCharCode(97+Math.floor(i/26),97+i%26);
          const hostAccess = enabled?'ON_ALL_SITES':'ON_CLICK';
          const before = performance.now();
          await ctx.api('updateExtensionConfiguration('+JSON.stringify({extensionId:id,hostAccess})+')');
          const ms = Math.round((performance.now()-before)*10)/10;
          const file = storage.saved(data,id);
          const row = {phase,enabled,ms,disk:file.hosts};
          series.changes.push(row);
          assert.equal(file.version,'1.78.2');
          assert.equal(file.hosts,!enabled,'Unexpected on-disk grant at '+phase);
          const [state,contains] = await Promise.all([
            storage.live(ctx,id),
            bg.evaluate('new Promise(r=>chrome.permissions.contains({origins:["<all_urls>"]},r))'),
          ]);
          assert.equal(state.hosts,hostAccess);
          assert.equal(contains,enabled,'Unexpected permission inside uBO at '+phase);
          await Promise.all(tabs.map(({page,otherSite})=>
            probeLiveTab(page,row,phase,false,otherSite,enabled)));
          const elapsed = performance.now()-start;
          if ((i+1)%30===0) log({startOn,changes:i+1,seconds:Math.round(elapsed/100)/10});
          await delay(Math.max(0,(i+1)*1000-elapsed));
        }
        series.seconds=Math.round((performance.now()-start)/100)/10;
        assert(series.seconds>=rounds);
        assert.equal(storage.pending(data,id),0);
      });
    }
    await launch(true,async ctx=>{
      await settings(ctx,await background(ctx),false);
      await visit(ctx,'after-cycles',true);
      assert.equal(storage.saved(data,id).hosts,false);
      assert.equal(storage.pending(data,id),0);
    });
  }

  async function crashBackground() {
    const api = require('./signed-install160.cjs');
    assert(signed && id===api.nativeUI.ubo.id && mode==='ubo-toolbar-install-crx');
    const phase = 'after-background-crash';
    const info = results.backgroundCrash = {documents:0};
    const onRequest = req=>{ if (req.url==='/probe?p='+phase) info.documents++; };
    server.on('request',onRequest);
    try {
      await launch(true,async ctx=>{
        await visit(ctx,'before-background-crash',true);
        await api.checkUbo(ctx);
        const bg = await background(ctx);
        const flags = process.argv.slice(6);
        const live = flags.includes('--check-open-page') ? [await openCrashPage(ctx,bg)] : null;
        if (flags.includes('--check-peer-page')) live.push(await openCrashPage(ctx,bg,true));
        if (flags.includes('--check-peer-window')) {
          assert(live.every(t=>Number.isInteger(t.windowId)));
          info.windows = new Set(live.map(t=>t.windowId)).size;
          assert.equal(info.windows,2);
          await ctx.page.call('Page.bringToFront');
        }
        if (live) await liveRequests(live,info,'before',false);
        // A debugger command to this test extension's background target only.
        // The main window, CDP connection to the page and test server survive.
        const targets = await ctx.list();
        const target = targets.find(t=>t.type==='background_page' && t.url===base()+'background.html');
        assert(target);
        await bg.call('Page.crash',{},2500).catch(e=>{info.signal=e.message;});
        await waitFor(async()=>!(await ctx.list()).some(t=>t.id===target.id),
          'original background target closed',15000);
        info.state = (await ctx.items()).find(x=>x.id===id)?.state;
        log(info);
        if (live) {
          assert.equal(info.state,'TERMINATED');
          await liveRequests(live,info,'stopped',true);
        }
        const probe = await ctx.page.call('Page.navigate',{url:origin+'/probe?p='+phase},30000);
        info.error = probe.errorText;
        await waitFor(()=>ctx.page.evaluate(`document.readyState==='complete' &&
          (location.protocol==='chrome-error:' || !!window.replies || !!document.body?.dataset.cmUbo)`),
          'post-crash navigation',30000);
        await delay(500);
        info.warning = await ctx.page.evaluate('document.body?.dataset.cmUbo');
        info.text = await ctx.page.evaluate('document.body.innerText.slice(0,360)');
        info.received = hits.filter(h=>h.phase===phase).map(h=>h.asset).sort();
        if (info.documents) info.page = await ctx.page.evaluate('('+readPage.toString()+')()');
        await capture(ctx.page,'background-crash');
        log(info);
        checkAfterAll('background-crash',()=>{
          if (info.state==='TERMINATED') assert.equal(info.documents,0);
          if (info.documents) {
            assert.equal(info.documents,1);
            assertPage({phase,received:info.received,...info.page},true);
          } else {
            assert.equal(info.warning,'terminated');
            assert.equal(info.error,'net::ERR_BLOCKED_BY_CLIENT');
            assert.deepEqual(info.received,[]);
          }
        });
        await ctx.webui();
        if (info.state==='TERMINATED') {
          // Use the actual reload action on the regular extensions page.
          const button = await waitFor(()=>ctx.page.evaluate(`(()=>{
            const manager=document.querySelector('extensions-manager')?.shadowRoot;
            const items=manager?.querySelector('extensions-item-list')?.shadowRoot;
            const card=items?.getElementById('${id}');
            const control=card?.shadowRoot?.getElementById('terminated-reload-button');
            const rect=control?.getBoundingClientRect();
            if (!rect?.width || !rect.height || control.disabled) return;
            return {x:rect.x+rect.width/2,y:rect.y+rect.height/2,label:control.innerText.trim()};
          })()`),'reload action for stopped uBO',12000);
          await capture(ctx.page,'background-reload');
          info.reload = button.label;
          for (const type of ['mousePressed','mouseReleased']) {
            await ctx.page.call('Input.dispatchMouseEvent',
              {type,button:'left',x:button.x,y:button.y,clickCount:1});
          }
          await waitFor(async()=>(await ctx.items()).find(x=>x.id===id && x.state==='ENABLED'),
            'extension reloaded',15000);
          await visit(ctx,'immediately-after-reload',true);
          const restored = await background(ctx);
          await settings(ctx,restored,false);
          if (live) await liveRequests(live,info,'resumed',false);
          if (live && flags.includes('--check-disable-after-crash')) {
            // A deliberate user decision must release the guard even if
            // Chromium omits a second unload event for a stopped extension.
            await ctx.webui();
            const active = (await ctx.list()).find(t=>t.type==='background_page' &&
              t.url===base()+'background.html');
            assert(active && active.id!==target.id);
            await restored.call('Page.crash',{},2500).catch(e=>{info.secondSignal=e.message;});
            const state = async()=>(await ctx.items()).find(x=>x.id===id)?.state;
            await waitFor(async()=>await state()==='TERMINATED','stopped again',15000);
            await liveRequests(live,info,'again',true);
            for (const enabled of [false,true]) {
              await ctx.page.evaluate('chrome.management.setEnabled("'+id+'",'+enabled+')');
              const next = enabled ? 'ENABLED' : 'DISABLED';
              await waitFor(async()=>await state()===next,'deliberate change to '+next,15000);
              if (enabled) await settings(ctx,await background(ctx),false);
              await liveRequests(live,info,enabled?'enabled':'disabled',false);
            }
          }
        }
      },null,null,{crashProbe:true});
    } finally {
      server.off('request',onRequest);
    }
    await launch(true,async ctx=>{
      await visit(ctx,'restart-after-background-crash',true);
      await api.checkUbo(ctx);
      await settings(ctx,await background(ctx),false);
    });
  }

  async function revokeAndInterrupt(menu) {
    const api = require('./signed-install160.cjs');
    if (menu) {
      await launch(true,async ctx=>{
        await visit(ctx,'before-'+menu+'-revocation',true);
        const bg = await background(ctx);
        // Listen before the native click so a fast onRemoved cannot be lost.
        if (menu==='event') {
          await bg.evaluate(`void(self.cmRemoval=new Promise(resolve=>{
            chrome.permissions.onRemoved.addListener(change=>{
              if (change.origins?.includes('<all_urls>')) resolve(true);
            });
          }))`);
        }
        const probe = {
          menu:`new Promise(resolve=>chrome.permissions.getAll(
            p=>resolve(!p.origins.includes('<all_urls>'))))`,
          contains:`new Promise(resolve=>chrome.permissions.contains(
            {origins:['<all_urls>']},value=>resolve(!value)))`,
          event:'self.cmRemoval',
        }[menu];
        const onMenuRevocation = async ()=>{
          const start = performance.now();
          await waitFor(()=>bg.evaluate(probe,10000),'uBO observed revocation via '+menu);
          ctx.record[menu+'RevokedMs'] = Math.round(performance.now()-start);
          ctx.interruptMenu();
        };
        await require('./ubo-toolbar160.cjs').withWindow(ctx,out,native=>
          api.site({ctx,waitFor,onMenuRevocation},native,'ubo','click','revoke-'+menu));
      },null,null,{interruptMenu:menu});
    } else {
      await launch(true,async ctx=>{
        await api.checkUbo(ctx);
        await changeHostAccess(ctx,'ON_ALL_SITES','ON_CLICK');
      },null,null,{interrupt:'--interrupt-access'});
    }
    await launch(true,async ctx=>{
      await visit(ctx,menu?'after-'+menu+'-revocation':'immediately-after-revocation',false);
      await api.checkUbo(ctx);
      const access = await ctx.api('getExtensionInfo("'+id+'")'+
        '.then(e=>e.permissions.runtimeHostPermissions.hostAccess)');
      const key = (menu||'access')+'AfterInterruption';
      results[key] = access;
      log({[key]:access});
      checkAfterAll('saved-'+key,()=>assert.equal(access,'ON_CLICK'));
      if (access==='ON_CLICK') await changeHostAccess(ctx,'ON_CLICK','ON_ALL_SITES');
      const bg = await background(ctx);
      await settings(ctx,bg,false);
      await visit(ctx,menu?'active-after-'+menu+'-revocation':'active-after-revocation',true);
    });
  }

  async function writeSettingsFault(kind) {
    const toggle = kind!=='private';
    const enabling = kind==='api-enable';
    const fault = require('./extension-writes160.cjs');
    const {ubo,command} = require('./signed-install160.cjs').nativeUI;
    const info = results.writeFault = {};
    const config = enabled=>'updateExtensionConfiguration('+
      JSON.stringify({extensionId:id,fileAccess:enabled,incognitoAccess:enabled})+')';
    if (enabling) await launch(true,async ctx=>{
      await ctx.webui();
      await ctx.page.evaluate('chrome.management.setEnabled("'+id+'",false)');
      assert.equal((await fault.live(ctx,id)).state,'DISABLED');
    });
    if (kind==='private') await launch(true,async ctx=>{
      await ctx.webui();
      await ctx.api(config(true));
    });
    await launch(true,async ctx=>{
      await ctx.webui();
      const env = {data,ctx,log,waitFor,out};
      if (toggle) {
        assert.equal((await fault.live(ctx,id)).state,enabling?'DISABLED':'ENABLED');
        info.attempt = kind==='disable' ? await fault.menuChange(env,ubo,kind) :
          await fault.toggle(env,ubo,kind);
      } else {
        info.attempt = await fault.deniedChange(env,ubo,{fileAccess:false,incognitoAccess:false});
      }
    },null,null,{writeFault:kind});
    assert(results.runs.at(-1).interrupted);
    await launch(true,async ctx=>{
      await ctx.webui();
      info.restart = await fault.live(ctx,id);
      log(info);
      if (toggle) {
        await visit(ctx,'write-restart',info.restart.state==='ENABLED');
        if (info.restart.state==='DISABLED') {
          await require('./ubo-toolbar160.cjs').withWindow(ctx,out,native=>
            command({ctx,waitFor},native,ubo,'enable','write-enable','risk'));
        }
      } else {
        await ctx.api(config(true));
      }
    });
    await launch(true,async ctx=>{
      await ctx.webui();
      info.retry = await fault.live(ctx,id);
      assert.equal(info.retry.state,'ENABLED');
      if (kind==='private') {
        assert(info.retry.incognito && info.retry.files);
        await ctx.api(config(false));
      }
      await visit(ctx,'write-recovered',true);
    });
    checkAfterAll('write-'+kind,()=>{
      const a = info.attempt;
      if (toggle) {
        assert.equal(a.before.disabled,enabling);
        assert.equal(a.live.state,enabling?'ENABLED':'DISABLED');
        assert.equal(info.restart.state,'DISABLED');
      } else {
        assert(a.initial.incognito && a.initial.files);
        assert.match(a.reply,/Unable to save extension settings/);
        assert(!a.live.incognito && !a.live.files && !info.restart.incognito && !info.restart.files);
      }
      if (kind.startsWith('api-')) assert.match(a.reply,/Unable to save extension settings/);
      assert.deepEqual(a.disk,a.before);
      assert.equal(a.backup,enabling?0:toggle?16:12);
      assert(!a.warningError,a.warningError);
      assert.equal(a.warning,enabling?'failed':'restricted');
      assert.equal(fault.pending(data,id),0);
    });
  }

  async function writePersistentFault() {
    const kind = 'persistent';
    const fault = require('./extension-writes160.cjs');
    const {ubo} = require('./signed-install160.cjs').nativeUI;
    const info = results.writeFault = {};
    await launch(true,async ctx=>{
      await ctx.webui();
      await ctx.api('updateExtensionConfiguration('+JSON.stringify({
        extensionId:id,fileAccess:true,incognitoAccess:true,
      })+')');
    });
    // Keep one read-only handle for the entire interval, including startup
    // and termination. Each deniedChange also checks the individual write.
    await fault.withReadLock({data,waitFor},false,async unchanged=>{
      for (const first of [true,false]) {
        await launch(true,async ctx=>{
          await visit(ctx,first?'lock-first':'lock-second',first);
          const config = first ? {hostAccess:'ON_CLICK'} : {fileAccess:false,incognitoAccess:false};
          const attempt = await fault.deniedChange({data,ctx,log,waitFor,out},ubo,config);
          info[first?'attempt':'second'] = attempt;
          assert(attempt.initial.incognito && attempt.initial.files);
          assert.equal(attempt.initial.hosts,first?'ON_ALL_SITES':'ON_CLICK');
          assert.match(attempt.reply,/Unable to save extension settings/);
          assert.equal(attempt.live.hosts,'ON_CLICK');
          assert.equal(attempt.live.files,first);
          assert.equal(attempt.live.incognito,first);
          assert.equal(attempt.warning,'restricted');
          assert.equal(attempt.backup,first?1:13);
          assert.equal(attempt.before.hosts,false);
          assert.deepEqual(attempt.disk,attempt.before);
        },null,null,{writeFault:kind});
        assert(results.runs.at(-1).interrupted);
        assert(unchanged());
      }
      info.lockedRestarts = 2;
    });
    for (const phase of ['restart','retry']) {
      await launch(true,async ctx=>{
        await ctx.webui();
        const live = info[phase] = await fault.live(ctx,id);
        assert.equal(live.hosts,'ON_CLICK');
        assert(!live.files && !live.incognito);
        await visit(ctx,'persisted-'+phase,false);
        await waitFor(()=>fault.pending(data,id)===0,'restriction cleanup');
        assert.equal(fault.saved(data,id).hosts,true);
        if (phase==='retry') {
          await changeHostAccess(ctx,'ON_CLICK','ON_ALL_SITES');
          await visit(ctx,'persisted-regrant',true);
        }
      });
    }
  }

  async function writeHostFault(kind) {
    const both = kind==='both' || kind==='menu-both', menu = kind.startsWith('menu'), site = kind==='site';
    const grant = kind==='grant' || kind==='add-site';
    const fault = require('./extension-writes160.cjs');
    const {ubo} = require('./signed-install160.cjs').nativeUI;
    const info = results.writeFault = {};
    if (site || grant) await launch(true,async ctx=>{
      await changeHostAccess(ctx,'ON_ALL_SITES','ON_CLICK');
      if (site) {
        await ctx.api('addHostPermission("'+id+'","http://127.0.0.1/*")');
        assert.equal((await fault.live(ctx,id)).hosts,'ON_SPECIFIC_SITES');
      }
    });
    await launch(true,async ctx=>{
      await visit(ctx,'write-original',!grant);
      const env = {data,ctx,log,waitFor,out};
      const offset = hits.length;
      info.attempt = menu ? await fault.menuChange(env,ubo,kind) :
        await fault.deniedChange(env,ubo,{hostAccess:grant?'ON_ALL_SITES':'ON_CLICK'});
      if (menu) {
        const received = hits.slice(offset).filter(h=>h.phase==='write-original').map(h=>h.asset).sort();
        assert.deepEqual(received,kind==='menu-reload'?[...assets].sort():[]);
        if (kind==='menu-next') {
          const moved = hits.slice(offset).filter(h=>h.phase==='write-next').map(h=>h.asset).sort();
          assert.deepEqual(moved,[...assets].sort(),'Do not reload a replacement document');
        }
      }
    },null,null,{writeFault:kind});
    assert(results.runs.at(-1).interrupted);
    await launch(true,async ctx=>{
      await ctx.webui();
      info.restart = await fault.live(ctx,id);
      log(info);
      const on = info.restart.hosts!=='ON_CLICK';
      await visit(ctx,'write-restart',on);
      if (on) await changeHostAccess(ctx,info.restart.hosts,'ON_CLICK');
      await visit(ctx,'write-retry',false);
    });
    await launch(true,async ctx=>{
      await ctx.webui();
      info.retry = await fault.live(ctx,id);
      assert.equal(info.retry.hosts,'ON_CLICK');
      await visit(ctx,'write-saved',false);
      await changeHostAccess(ctx,'ON_CLICK','ON_ALL_SITES');
      await visit(ctx,'write-recovered',true);
    });
    checkAfterAll('write-hosts',()=>{
      const a = info.attempt;
      if (!menu) assert.equal(a.initial.hosts,site?'ON_SPECIFIC_SITES':grant?'ON_CLICK':'ON_ALL_SITES');
      assert.equal(a.before.hosts,site || grant);
      assert.deepEqual(a.disk,a.before);
      if (!menu) assert.match(a.reply,/Unable to save extension settings/);
      assert.equal(a.warning,both || grant?'failed':'restricted');
      assert.equal(a.backup,both || grant?0:1);
      assert.equal(fault.pending(data,id),0);
      assert.equal(a.live.hosts,kind==='add-site'?'ON_SPECIFIC_SITES':grant?'ON_ALL_SITES':'ON_CLICK');
      assert.equal(info.restart.hosts,both?'ON_ALL_SITES':'ON_CLICK','Unexpected access after restart');
    });
  }

  async function recovery() {
    const signedInstall = require('./signed-install160.cjs');
    const fixture = require('./extension-integrity160.cjs');
    const installed = fixture.installed(data,signedInstall.nativeUI.ubo).folder;
    const snapshot = () => JSON.parse(prepare('--snapshot-installed-ubo',installed));
    const first = results.installedSnapshot = snapshot();
    await launch(true,async ctx=>{
      await signedInstall.checkUbo(ctx);
      await changeHostAccess(ctx,'ON_ALL_SITES','ON_CLICK');
      await visit(ctx,'before-shutdown',false);
    });
    // A clean restart establishes a persisted denial before the interruption.
    await launch(true,async ctx=>{
      await visit(ctx,'before-interruption',false);
      await signedInstall.checkUbo(ctx);
      assert.deepEqual(snapshot(),first);
    },null,null,{interrupt:'--check-recovery'});
    assert.deepEqual(snapshot(),first);
    await launch(true,async ctx=>{
      await visit(ctx,'after-interruption',false);
      await signedInstall.checkUbo(ctx);
      await changeHostAccess(ctx,'ON_CLICK','ON_ALL_SITES');
      const bg = await background(ctx);
      await settings(ctx,bg,false);
      await visit(ctx,'restored-after-interruption',true);
      await modifiers(ctx,'restored-policy',true);
    });
    results.recoveredSnapshot = snapshot();
    assert.deepEqual(results.recoveredSnapshot,first);
    log({recovered:results.recoveredSnapshot});
  }
  async function runCases() {
    if (toolbar) {
      await require('./ubo-toolbar160.cjs')({
        mode,launch,boot,origin,installUbo,settings,background,visit,upgradeUbo,trustTransitions,assertPage,readPage,data,packages,signed,
        waitFor,base,log,out,paintIfHidden,capture,checkAfterAll,reports,results,
      });
      if (signed && localInstall && process.argv.slice(6).includes('--measure')) {
        for (const n of ['one','two','three','four','five']) await boot('boot-signed-'+n,true,true);
      }
      const cycle = process.argv.slice(6).find(f=>f.startsWith('--cycle-access='));
      if (cycle) await cycleAccess(Number(cycle.split('=')[1]));
      const write = process.argv.slice(6).find(f=>f.startsWith('--write-fault='))?.split('=')[1];
      if (['hosts','site','grant','add-site','both','menu','menu-reload','menu-next','menu-both'].includes(write)) await writeHostFault(write);
      if (write==='persistent') await writePersistentFault();
      if (['disable','api-disable','api-enable','toggle','private'].includes(write)) await writeSettingsFault(write);
      if (process.argv.slice(6).includes('--check-recovery')) await recovery();
      if (process.argv.slice(6).includes('--interrupt-access')) await revokeAndInterrupt();
      for (const probe of ['menu','contains','event']) {
        if (process.argv.slice(6).includes('--interrupt-'+probe)) await revokeAndInterrupt(probe);
      }
      if (process.argv.slice(6).includes('--check-background-crash')) await crashBackground();
      if (migrateCurrent) await checkIntegrity('legacy');
      if (process.argv.slice(6).includes('--check-integrity')) await checkIntegrity('background');
      if (process.argv.slice(6).includes('--check-missing-hashes')) await checkIntegrity('metadata');
      if (process.argv.slice(6).includes('--check-missing-background')) await checkIntegrity('missing');
      if (process.argv.slice(6).includes('--check-altered-background')) await checkIntegrity('altered');
      return;
    }
    if (mode==='ubo-demo') {
      await launch(true,async ctx=>{
        await ctx.webui();
        await installUbo(ctx);
        // Wait for the settings page to apply its asynchronous reply.
        await waitFor(()=>ctx.page.evaluate(`(()=>{
          const d = document.querySelector('#iframe')?.contentDocument;
          return ['collapseBlocked','showIconBadge'].every(name =>
            d?.querySelector('[data-setting-name="'+name+'"]')?.checked);
        })()`),'default dashboard values',15000);
        ctx.record.frameRequests = await paintIfHidden(ctx.page);
        if (ctx.record.frameRequests) ctx.record.frameRequests += await paintIfHidden(ctx.page);
        ctx.record.dashboardDefaults = true;
        await capture(ctx.page,'dashboard');
      });
      // The preview has no DevTools. CM closes it after 30s or 10min.
      await launch(true,null,null,base()+'dashboard.html#settings.html');
      return;
    }
    const {mv2} = require('./extension-fixtures.cjs')(data);
    await launch(mode!=='ubo-off',async ctx=>{
      await visit(ctx,'baseline',false);
      await navigationCases(ctx,'before',false);
      await modifiers(ctx,'baseline',false);
      if (extended) await modifiers(ctx,'origin-baseline',false,true);
      await builtins(ctx,'baseline',false);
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
      await builtins(ctx,'defaults',true);
      await settings(ctx,bg,true);
      await delay(1500);
      await verifyDispatch(ctx,'filtered');
      if (process.argv.slice(6).includes('--trace')) {
        await verifyDispatch(ctx,'stream-short');
        await verifyDispatch(ctx,'stream-long');
      }
      ctx.record.listenerReady = await bg.evaluate('chrome.webRequest.onBeforeRequest.hasListeners()');
      assert(ctx.record.listenerReady);
      await modifiers(ctx,'filtered',true);
      await navigationCases(ctx,'installed',true);
      tokens(ctx);
      await visit(ctx,'other-host',false,origin.replace('127.0.0.1','localhost'));
      assert.equal((await inspect(ctx)).state,'ENABLED');
      if (waitCache) {
        // The engine sets selfieIsInvalid=false before assets.js saves its
        // index. Wait for both signals without calling create(), changing
        // preferences or reading any filter content.
        const start = performance.now();
        const snapshotStatus = () => bg.evaluate(`(async () => {
          const ready = self.µBlock.selfieIsInvalid === false;
          if (!ready) return {ready};
          const {deserializeAsync} = await import(chrome.runtime.getURL('js/s14e-serializer.js'));
          const raw = await new Promise(resolve=>chrome.storage.local.get(
            ['assetCacheRegistry'],x=>resolve(x.assetCacheRegistry)));
          const registry = await deserializeAsync(raw);
          const indexed = ['staticMain','staticExtFilteringEngine','staticNetFilteringEngine']
            .every(name=>registry?.['selfie/'+name]?.writeTime>0);
          return {ready,indexed};
        })()`);
        const init = ctx.record.initialized;
        for (;;) {
          const status = await snapshotStatus();
          if (status.ready) init.snapshotWaitMs ??= Math.round(performance.now()-start);
          if (status.indexed) break;
          assert(performance.now()-start < 180000,'uBO did not save a filter snapshot');
          await delay(1000);
        }
        init.indexedAfterMs = Math.round(performance.now()-start);
        log({snapshotWaitMs:init.snapshotWaitMs,indexedAfterMs:init.indexedAfterMs});
      }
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
      const ready = await bg.evaluate('self.µBlock.supportStats.allReadyAfter');
      ctx.record.initialized.allReadyAfter = ready;
      log({allReadyAfter:ready});
      if (waitCache) {
        checkAfterAll('restart-cache',()=>assert.match(ready,/^\d+ ms \(selfie\)$/));
      }
      await settings(ctx,bg,false);
      await verifyDispatch(ctx,'after-restart');
      await navigationCases(ctx,'restart',true);
      if (extended) {
        await builtins(ctx,'restart',true);
        const other = origin.replace('127.0.0.1','localhost');
        for (const token of ['a','b','c']) {
          await visit(ctx,'head-other-'+token,false,other);
          await visit(ctx,'head-target-'+token,true);
        }
        await trustTransitions(ctx,bg);
      }
      assert.equal((await inspect(ctx)).state,'ENABLED');
    });
    await boot('boot-active',true,true);
    if (process.argv.slice(6).includes('--access')) {
      // Unlike a site marked as trusted inside uBO, these are browser-enforced
      // host permissions. No extension action is clicked on the test site.
      await launch(true,async ctx=>{
        await changeHostAccess(ctx,'ON_ALL_SITES','ON_CLICK');
        await visit(ctx,'withheld',false);
        await modifiers(ctx,'withheld',false);
      });
      await launch(true,async ctx=>{
        await visit(ctx,'withheld-restart',false);
        await navigationCases(ctx,'withheld',false);
        await modifiers(ctx,'withheld-restart',false);
        await changeHostAccess(ctx,'ON_CLICK','ON_ALL_SITES');
        await background(ctx);
        await visit(ctx,'host-access-restored',true);
        await navigationCases(ctx,'restored',true);
        await modifiers(ctx,'host-access-restored',true);
      });
    }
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
      await navigationCases(ctx,'disabled',false);
      await modifiers(ctx,'disabled',false);
      if (extended) await modifiers(ctx,'origin-disabled',false,true);
      await builtins(ctx,'disabled',false);
    });
    await launch(true,async ctx=>{
      await visit(ctx,'disabled-restart',false);
      const item = await inspect(ctx);
      assert.equal(item.state,'DISABLED');
      assert.equal(item.reasons.unsupportedManifestVersion,false);
      if (process.argv.slice(6).includes('--check-shell') && process.argv.slice(6).includes('--navigation')) {
        const colors = () => ctx.page.evaluate(`({
          scheme:document.documentElement.style.colorScheme,
          background:document.documentElement.style.backgroundColor
        })`);
        await ctx.go('about:blank');
        const blank = await waitFor(async()=>{
          const style = await colors();
          return style.scheme && style;
        },'blank tab palette',5000);
        assert(['dark','light'].includes(blank.scheme));
        assert.equal(blank.background,blank.scheme==='dark'?'rgb(39, 39, 37)':'rgb(255, 255, 255)');
        await ctx.go(origin+'/');
        const website = await colors();
        assert.deepEqual(website,{scheme:'',background:''});
        ctx.record.canvas = {blank,website};
      }
    });
    await boot('boot-disabled',true,false);
  }
  try {
    await runCases();
  } finally {
    server.closeAllConnections();
    server.close();
    peer?.closeAllConnections();
    peer?.close();
    // Keep every probe strict but still run the restart/disable cases when a
    // page differs. A broken expectation makes the entire trial fail.
    for (const check of checks) check();
    if (results.failedChecks) log(results.failedChecks);
  }
  assert.deepEqual(results.failedChecks || [],[]);
};
