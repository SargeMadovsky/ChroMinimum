'use strict';
// Alternating top-level origins in a regular browser. Count what crossed the
// network separately from script execution and cosmetic rules in the page.
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');

const perPage = 30;
const lanes = 4;
const names = ['cm-control-script.js','admanager.js'];

function fixture(first,nonce,next) {
  return '<!doctype html><meta charset="utf-8"><title>CM load</title>'+
    '<h1>CM load</h1><div class="cm-control-slot">Control</div>'+
    '<div class="ad_banner">Banner</div><output></output><script>('+
    exercise.toString()+')('+JSON.stringify({first,nonce,next,perPage,lanes,names})+')</script>';
}

// Runs inside each fresh document. Resource errors and execution are independent.
async function exercise({first,nonce,next,perPage,lanes,names}) {
  const output = document.querySelector('output');
  const visible = el=>el.getClientRects().length>0;
  const script = (name,n,i)=>new Promise(resolve=>{
    const el = document.createElement('script');
    el.onload = el.onerror = event=>{ el.remove(); resolve(Number(event.type==='load')); };
    el.src = '/'+name+'?id='+nonce+'&round='+n+'&lane='+i;
    document.head.append(el);
  });
  for (let n=first;n<first+perPage;n++) {
    globalThis.executed = [0,0];
    const before = performance.now();
    const added = document.createElement('div');
    added.textContent = 'Dynamic banner';
    added.className = 'ad_banner';
    document.body.append(added);
    const loaded = await Promise.all(names.map(async name=>{
      const hits = await Promise.all(Array.from({length:lanes},(_,i)=>script(name,n,i)));
      return hits.reduce((sum,v)=>sum+v,0);
    }));
    const ms = Math.round((performance.now()-before)*10)/10;
    // Give uBO time to apply its cosmetic selectors to the new document.
    await new Promise(resolve=>setTimeout(resolve,n===first?500:80));
    const props = [n,...loaded,...globalThis.executed,
      Number(visible(document.querySelector('.cm-control-slot'))),
      Number(visible(document.querySelector('.ad_banner'))),Number(visible(added)),ms];
    output.value = 'Round '+(n+1);
    added.remove();
    performance.clearResourceTimings();
    const response = await fetch('/report/'+nonce+'/'+props.join('/'),{method:'POST'});
    if (!response.ok) throw Error('Fixture rejected round '+n);
  }
  if (next) location.replace(next);
  else document.title = 'CM load complete';
}

exports.prepare = async function prepare(out,minutes) {
  assert(Number.isInteger(minutes) && minutes>=1 && minutes<=240);
  const nonce = randomUUID();
  const rounds = minutes*60;
  const sites = ['127.0.0.1','127.0.0.2'];
  const servers = sites.map((ip,side)=>http.createServer((req,res)=>{
    if (req.url==='/favicon.ico') return res.writeHead(204).end();
    if (error || !req.url.includes(nonce)) return res.writeHead(404).end();
    try {
      assert.equal(req.headers.host,ip+':'+servers[side].address().port);
      assert.equal(req.socket.remoteAddress.startsWith('127.'),true);
      assert.equal(side,Math.floor(rows.length/perPage)%2);
      res.setHeader('Cache-Control','no-store');
      const n = rows.length;
      if (n%perPage===0 && req.url==='/load/'+nonce+'/'+n) {
        assert.equal(req.method,'GET');
        assert.equal(pages,n/perPage);
        pages++;
        if (!n) started = last = performance.now();
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
        return res.end(fixture(n,nonce,n+perPage===rounds?null:url(n+perPage)));
      }
      assert.equal(pages,Math.floor(n/perPage)+1);
      const urlInfo = new URL(req.url,'http://'+req.headers.host);
      const kind = names.indexOf(urlInfo.pathname.slice(1));
      if (kind>=0) {
        assert.equal(req.method,'GET');
        const params = urlInfo.searchParams;
        assert.equal(params.get('id'),nonce);
        assert.equal(params.get('round'),String(n));
        const lane = Number(params.get('lane'));
        assert(Number.isInteger(lane) && lane>=0 && lane<lanes);
        assert(!seen[kind].has(lane),'Unexpected repeated network request');
        seen[kind].add(lane);
        res.writeHead(200,{'Content-Type':'text/javascript'});
        return res.end('globalThis.executed['+kind+']++;');
      }
      assert.equal(req.method,'POST');
      const prefix = '/report/'+nonce+'/';
      assert(req.url.startsWith(prefix));
      const values = req.url.slice(prefix.length).split('/').map(Number);
      const ms = values.pop();
      const expected = side?0:lanes;
      const hits = seen.map(s=>s.size);
      const elapsed = Math.round(performance.now()-started);
      const row = {round:n,side,elapsed,ms,hits,reported:values};
      fs.appendFileSync(path.join(out,'rounds.jsonl'),JSON.stringify(row)+'\n');
      assert(Number.isFinite(ms) && ms>=0);
      assert.deepEqual(hits,[lanes,expected],'Server counts for round '+n);
      assert.deepEqual(values,[n,lanes,expected,lanes,expected,1,1-side,1-side],
        'Page execution or visibility for round '+n);
      seen.forEach(s=>s.clear());
      rows.push(row);
      last = performance.now();
      const wait = Math.max(0,started+rows.length*1000-last);
      setTimeout(()=>{
        res.writeHead(204).end();
        if (rows.length===rounds) finished = performance.now();
      },wait);
    } catch (failure) {
      error = failure;
      res.writeHead(500).end();
    }
  }));
  const seen = [new Set(),new Set()];
  let error,started,last,finished,pages=0;
  const rows = [];
  const url = n=>'http://'+sites[Math.floor(n/perPage)%2]+':'+
    servers[Math.floor(n/perPage)%2].address().port+'/load/'+nonce+'/'+n;
  const close = ()=>servers.forEach(server=>{
    server.close();
    server.closeAllConnections();
  });
  try {
    for (const [i,server] of servers.entries()) {
      server.listen(0,sites[i]);
      await once(server,'listening');
    }
  } catch (e) {
    close();
    throw e;
  }
  return {
    url:url(0),close,
    async verify(start,record,sampler) {
      while (!sampler.ready() || !finished) {
        if (error) throw error;
        const now = performance.now();
        assert(now-(last||start)<20000,'No progress at round '+rows.length);
        assert(now-start<(rounds+120)*1000,'Workload missed its deadline');
        await delay(100);
      }
      if (error) throw error;
      assert.equal(rows.length,rounds);
      assert.equal(pages,rounds/perPage);
      const sorted = rows.map(r=>r.ms).sort((a,b)=>a-b);
      const summary = record.load = {minutes,rounds,pages,
        seconds:Math.round((finished-started)/100)/10,
        allowed:rounds*lanes*1.5,blocked:rounds*lanes/2,
        p50:sorted[Math.ceil(rounds*0.5)-1],p95:sorted[Math.ceil(rounds*0.95)-1],
        maximum:sorted.at(-1)};
      assert(summary.seconds>=rounds);
      console.log(JSON.stringify(summary));
    },
  };
};


// Chrome Web Store Tampermonkey. Four ordinary shutdowns divide the workload
// into runs below the smoke-process time limit. The fixture only matches the
// runner's loopback site and waits for both GM.setValue and GM.getValue.
exports.exerciseScripts = async function exerciseScripts({
  minutes,id,origin,run,results,visit,userScripts,waitFor,out,finish,log,
}) {
  const rounds = minutes*60/4;
  const series = results.scriptLoad = [];
  let counter = 1; // The accepted script ran once during installation.
  assert(results.runs[0].inDashboard && results.runs[0].confirmScriptWrite);
  for (let batch=0;batch<4;batch++) {
    await run(origin,async ctx=>{
      await ctx.webui();
      const item = (await ctx.items()).find(x=>x.id===id);
      assert.equal(item?.location,'FROM_STORE');
      assert.equal(item.version,'5.5.1');
      assert.equal(item.state,'ENABLED');
      assert.equal(item.userScripts.isActive,batch===0);
      if (batch) {
        await visit(ctx,'/check/disabled-start-'+batch,null);
        await userScripts(ctx,id,true,waitFor,out);
      }
      const row = {first:counter+1,ms:[]};
      series.push(row);
      const start = performance.now();
      let paused = 0;
      for (let i=0;i<rounds;i++) {
        if (i===rounds/2) {
          const idle = performance.now();
          await ctx.go(origin+'/outside');
          await delay(45000);
          row.workerPresent = (await ctx.list()).some(t=>t.type==='service_worker' &&
            t.url.startsWith('chrome-extension://'+id+'/'));
          paused = performance.now()-idle;
          row.pauseMs = Math.round(paused);
        }
        const before = performance.now();
        const target = '/check/load-'+(++counter);
        await visit(ctx,target,String(counter));
        row.ms.push(Math.round(performance.now()-before));
        assert.equal(results.http.filter(x=>x===target).length,1);
        await delay(Math.max(0,start+(i+1)*1000+paused-performance.now()));
      }
      row.seconds = Math.round((performance.now()-start-paused)/100)/10;
      assert(row.seconds>=rounds);
      row.last = counter;
      await ctx.webui();
      await userScripts(ctx,id,false,waitFor,out);
      await visit(ctx,'/check/disabled-end-'+batch,null);
      log({batch,first:row.first,last:row.last,seconds:row.seconds,workerPresent:row.workerPresent});
    });
  }
  assert.equal(results.http.filter(p=>p.startsWith('/check/load-')).length,minutes*60);
  assert.equal(counter,minutes*60+1);
  await run(origin,async ctx=>{
    await visit(ctx,'/check/disabled-final',null);
    await finish(ctx,String(counter+1));
  });
};

// Only for the runner's one disposable Tampermonkey 5.5.1 script. No script
// source, extension storage keys, or other values leave the worker context.
async function observeCounter(mode) {
  if (chrome.runtime.id!=='dhdgffkkebhmkfjojejmpbldmpobfkfo' ||
      chrome.runtime.getManifest().version!=='5.5.1') throw Error('Unexpected store fixture');
  const local = chrome.storage.local;
  const keys = (await local.getKeys()).filter(k=>k.startsWith('!extdb.@st#'));
  if (keys.length!==1) throw Error('Expected one test script storage entry');
  const [key] = keys;
  const value = entry=>({n1:1,n2:2})[entry?.value?.data?.runs];
  const read = async()=>value((await local.get(key))[key]);
  const marker = 'cmLoadTestWrite';
  const first = await read();
  if (mode==='after') return {first,control:(await local.get(marker))[marker]??null};
  // This control uses the extension storage API directly. It does not
  // replace or write any of the extension's own keys.
  if (Object.hasOwn(await local.get(marker),marker)) throw Error('Reused test profile');
  await local.set({[marker]:2});
  const control = (await local.get(marker))[marker];
  if (mode==='wait') {
    // Subscribe before the second read so that an intervening write is seen.
    await new Promise((resolve,reject)=>{
      const timeout = setTimeout(()=>finish(Error('Missing storage change')),4000);
      function finish(error) {
        clearTimeout(timeout);
        local.onChanged.removeListener(changed);
        if (error) reject(error);
        else resolve();
      }
      function changed(changes) {
        if (value(changes[key]?.newValue)===2) finish();
      }
      local.onChanged.addListener(changed);
      read().then(v=>{if (v===2) finish();},finish);
    });
  }
  return {first,control,last:await read()};
}

exports.scriptStorage = async function scriptStorage(worker,mode) {
  const values = await worker.evaluate('('+observeCounter.toString()+')('+JSON.stringify(mode)+')',6000);
  assert([1,2].includes(values.first),'Expected a fixture counter');
  if (mode!=='after') {
    assert.equal(values.control,2);
    assert([1,2].includes(values.last));
    if (mode==='wait') assert.equal(values.last,2);
  }
  return values;
};
