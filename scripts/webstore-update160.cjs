'use strict';

// All launches use a new test profile created by test-extensions160.cjs.
// Only the first launch of the upgrade case uses the separate fixture binary.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {once} = require('node:events');
const {setTimeout:delay} = require('node:timers/promises');
const store = require('./webstore-install160.cjs');
const {previousTampermonkey,nativeUI} = require('./signed-install160.cjs');
const {withWindow} = require('./ubo-toolbar160.cjs');
const integrity = require('./extension-integrity160.cjs');
const writes = require('./extension-writes160.cjs');
const {tm} = nativeUI;

async function installPrevious(env) {
  // A test-only --apps-gallery-download-url provides the original, signed
  // older package. Use the real CWS listing, permission dialog and installer.
  const {archive,id,version} = env.mode==='webstore-rights'
    ? require('./webstore-rights160.cjs').fixture(env)
    : {archive:fs.readFileSync(previousTampermonkey(env)),id:tm.id,version:'5.4.1'};
  const record = env.ctx.record;
  record.fixtureDownloads = 0;
  const server = http.createServer((req,res)=>{
    if (req.method!=='GET' || !['/'+id+'.crx','/'+id+'.crx?authuser=0'].includes(req.url) ||
        req.headers.host!=='127.0.0.1:29167' || record.fixtureDownloads) {
      res.writeHead(404);
      return res.end();
    }
    record.fixtureDownloads++;
    res.writeHead(200,{'Content-Type':'application/x-chrome-extension',
      'Content-Length':archive.length,'Cache-Control':'no-store'});
    res.end(archive);
  });
  server.listen(29167,'127.0.0.1');
  await once(server,'listening');
  try {
    const item = await store.install(env);
    assert.equal(record.fixtureDownloads,1);
    assert.equal(item.id,id);
    assert.equal(item.version,version);
    return item;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

// Check the exact package parameters without retaining URLs, tokens or cookies.
// The component updater uses the same server, including POST requests.
function network(log) {
  const result = integrity.network(log);
  result.queries = [];
  for (const {type,params} of log.events) {
    if (type!==log.constants.logEventTypes.URL_REQUEST_START_JOB || !params?.url ||
        !/^https?:\/\//.test(params.url)) continue;
    const {origin,pathname,searchParams} = new URL(params.url);
    if (origin!=='https://clients2.google.com' || pathname!=='/service/update2/crx') continue;
    const x = searchParams.getAll('x');
    if (x.length===0) continue;
    const query = new URLSearchParams(x[0]);
    result.queries.push({method:params.method,
      fields:[...searchParams.keys()].sort(),keys:[...query.keys()].sort(),
      id:query.get('id'),version:query.get('v')});
  }
  return result;
}

async function phase(launch,label,expected,step) {
  let record;
  await launch(async env=>{
    record = env.ctx.record;
    record.phase = label;
    await env.ctx.webui();
    await step(env);
  },{network});
  const evidence = record.network;
  assert(evidence.loopback>0,'Missing network control');
  assert.equal(evidence.signatureFetches,0,'Unrequested signature fetch');
  assert.equal(evidence.unknownUpdates,0,'Unidentified update job');
  assert.equal(evidence.packageUpdates,expected.length,'Unexpected extension request');
  // Registry order is not part of the automatic update contract.
  const byId = (a,b)=>a.id.localeCompare(b.id);
  assert.deepEqual([...evidence.queries].sort(byId),expected.map(({id,version})=>({
    method:'GET',fields:['acceptformat','prodversion','response','x'],keys:['id','uc','v'],id,version,
  })).sort(byId));
}

async function inspect(env,item,disabled=false) {
  const {ctx} = env;
  assert.equal(await ctx.api('getProfileConfiguration().then(p=>p.inDeveloperMode)'),false);
  const items = await ctx.items();
  assert.equal(items.length,1);
  const [{id,name,version,state,location}] = items;
  const view = {id,name,version,state,location};
  (ctx.record.snapshots ||= []).push(view);
  assert.deepEqual(view,{id:item.id,name:item.name,version:item.version,
    state:disabled?'DISABLED':'ENABLED',location:'FROM_STORE'});
  return view;
}

async function check(env,native,item,label,accept,timeout) {
  await nativeUI.command(env,native,item,'storeCheck',label+'-menu');
  const prompt = await nativeUI.dialog(env,native,label+'-check');
  for (const word of [item.name,item.id,item.version,'Chrome']) assert(prompt.text.includes(word),prompt.text);
  assert.match(prompt.text,/Проверить обновление|Check for update/i);
  assert(prompt.buttons.some(b=>['Проверить','Check'].includes(b)));
  await prompt.click(accept?'check':'cancel');
  if (accept) return nativeUI.dialog(env,native,label+'-result',false,timeout);
}

async function storageMarker(ctx,set) {
  // Only this test extension and this temporary profile are touched.
  const worker = await ctx.target(t=>t.type==='service_worker' &&
    t.url==='chrome-extension://'+tm.id+'/background.js','Tampermonkey service worker');
  if (set) await worker.evaluate('chrome.storage.local.set({cmUpdateTest:"preserved"})');
  const value = await worker.evaluate('chrome.storage.local.get("cmUpdateTest").then(x=>x.cmUpdateTest)');
  assert.equal(value,'preserved');
  ctx.record.storageMarker = true;
}

async function restricted(env,item) {
  await inspect(env,item,true);
  const disk = writes.saved(env.data,item.id);
  (env.ctx.record.saved ||= []).push(disk);
  assert.deepEqual(disk,{version:item.version,hosts:true,scripts:false,disabled:true});
}

async function restrict(launch,old) {
  await phase(launch,'restrict',[],async env=>{
    const {ctx,out,waitFor} = env;
    await inspect(env,old);
    await storageMarker(ctx,true);
    await withWindow(ctx,out,async native=>{
      await nativeUI.selectManager(ctx,native,waitFor);
      const scripts = yes=>waitFor(async()=>
        (await ctx.items())[0]?.userScripts?.isActive===yes &&
        writes.saved(env.data,old.id)?.scripts===yes,'user scripts in memory and on disk '+yes);
      await nativeUI.command(env,native,old,'scripts','grant-scripts','allow');
      await scripts(true);
      await nativeUI.command(env,native,old,'scripts','revoke-scripts');
      await scripts(false);
      await ctx.go(ctx.origin+'/manage');
      await nativeUI.command(env,native,old,'click','restrict-hosts');
      await ctx.webui();
      assert.equal((await writes.live(ctx,old.id)).hosts,'ON_CLICK');
      await nativeUI.command(env,native,old,'disable','disable');
      await waitFor(async()=>writes.saved(env.data,old.id)?.disabled,'saved disabled state');
    });
    await restricted(env,old);
  });
}

async function upgrade(launch,old,updated) {
  for (const action of ['decline','write-error','accept']) {
    await phase(launch,action,[old],async env=>{
      const {ctx,out} = env;
      await restricted(env,old);
      await withWindow(ctx,out,async native=>{
        const review = await check(env,native,old,action,true);
        for (const word of [tm.name,tm.id,old.version,tm.version,'userScripts','<all_urls>','downloads']) {
          assert(review.text.includes(word),review.text);
        }
        assert(review.buttons.some(b=>['Обновить','Update'].includes(b)));
        await restricted(env,old);
        if (action==='decline') return review.click('cancel');
        if (action==='write-error') {
          const fault = await writes.deny(env,'store-update',old,async()=>{
            await review.click('update');
            const warning = await nativeUI.dialog(env,native,'update-failed');
            assert.match(warning.text,/save|запис|сохран|свободное место|доступ к профилю|profile access/i);
            await warning.click('dismiss');
            await restricted(env,old);
          });
          assert.deepEqual(fault.before,fault.disk);
          return;
        }
        await review.click('update');
        const done = await nativeUI.dialog(env,native,'updated');
        assert.match(done.text,/Расширение обновлено|Extension updated/i);
        await done.click('dismiss');
      });
      await restricted(env,action==='accept'?updated:old);
    });
  }
}

async function restore(launch,updated) {
  await phase(launch,'restore',[],async env=>{
    const {ctx,out,waitFor} = env;
    await restricted(env,updated);
    await withWindow(ctx,out,native=>nativeUI.command(env,native,updated,'enable','re-enable'));
    await waitFor(async()=>(await ctx.items())[0]?.state==='ENABLED','enabled updated extension');
    await inspect(env,updated);
    assert.deepEqual(await writes.live(ctx,tm.id),{version:tm.version,state:'ENABLED',
      hosts:'ON_CLICK',scripts:false,files:false,incognito:false});
    await storageMarker(ctx,false);
  });
}

// A stationary pointer over the toolbar can keep its tooltip open after
// dismissing a dialog. A menu, prompt or any other window still fails.
function closed(state) {
  return state.children.length===0 && state.menus.every(({items})=>
    items.length===1 && items[0].type==='ControlType.ToolTip' &&
    ['Расширения','Extensions'].includes(items[0].name));
}

async function manual(launch,item,current) {
  await phase(launch,'cancel',[],async env=>{
    const {ctx,out} = env;
    await inspect(env,item);
    await withWindow(ctx,out,async native=>{
      await check(env,native,item,'cancel',false);
      await delay(1200);
      await env.waitFor(async()=>closed(await native('menus','cancel-closed')),
        'all extension windows closed after cancellation',8000);
    });
    await inspect(env,item);
  });
  if (!current) {
    const updated = {...item,version:tm.version};
    await restrict(launch,item);
    await upgrade(launch,item,updated);
    await restore(launch,updated);
    item = updated;
  }
  await phase(launch,'current',[item],async env=>{
    const {ctx,out} = env;
    await inspect(env,item);
    await withWindow(ctx,out,async native=>{
      // Tampermonkey may open a changelog tab in the shell on restart.
      await nativeUI.selectManager(env.ctx,native,env.waitFor);
      const result = await check(env,native,item,'current',true);
      assert.match(result.text,/Обновлений нет|No updates/i);
      await result.click('dismiss');
    });
    await inspect(env,item);
  });
  await phase(launch,'restart',[],env=>store.restarted(env,item));
}

async function automaticSetting(env,native,frame,enabled,choice) {
  const {ctx,waitFor,data} = env;
  // The immediate revocation exercises the 5 s grace period. Avoid a second
  // focus transition or rendering screenshots while that timer is running.
  const immediate = frame==='auto-revoke-before-check';
  if (!immediate) {
    await ctx.page.call('Page.bringToFront');
    await delay(500);
  }
  await native('extensions');
  const name = ctx.record.locale==='ru'?'Автоматически обновлять расширения':'Update extensions automatically';
  const control = result=>result.menus.flatMap(m=>m.items).find(i=>i.name===name && i.enabled);
  const visible = await waitFor(async()=>control(await native('menus')),'automatic updates menu item');
  const toggle = immediate?visible:control(await native('menus',frame+'-menu'));
  assert(toggle);
  if (toggle.toggle!==undefined) assert.equal(toggle.toggle,enabled?'On':'Off');
  const preferences = path.join(data,'profile-smoke','Default','Preferences');
  const saved = ()=>JSON.parse(fs.readFileSync(preferences,'utf8')).chrominimum?.store_auto_update===true;
  assert.equal(saved(),enabled,'Stored consent before '+frame);
  if (choice) {
    const reply = await native('store-auto',undefined,name);
    assert(!reply.menuClosed);
    if (!enabled) {
      const prompt = await nativeUI.dialog(env,native,frame+'-opt-in');
      for (const word of ['ID','Chrome']) assert(prompt.text.includes(word),prompt.text);
      assert.match(prompt.text,/включить автообновления|enable automatic updates/i);
      assert.match(prompt.text,/отключённые|disabled/i);
      assert.match(prompt.text,/раз в сутки|once a day/i);
      await prompt.click(choice,frame==='auto-allow-once'?150:750);
    }
  } else {
    await native('key',undefined,27);
  }
  await waitFor(async()=>closed(await native('menus')),'auto update menu closed');
  const expected = choice ? choice==='store-auto' : enabled;
  await waitFor(()=>saved()===expected,'saved automatic updates preference');
  (ctx.record.consent ||= []).push({frame,before:enabled,after:expected,atMs:Math.round(performance.now())});
}

async function automatic(launch,old) {
  const updated = {...old,version:tm.version};
  await restrict(launch,old);
  await phase(launch,'auto-cancel',[],async env=>{
    await restricted(env,old);
    await withWindow(env.ctx,env.out,async native=>{
      await automaticSetting(env,native,'auto-cancel',false,'cancel');
      await automaticSetting(env,native,'auto-allow-once',false,'store-auto');
      await automaticSetting(env,native,'auto-revoke-before-check',true,'off');
    });
    await delay(6500);
    await restricted(env,old);
  });
  await phase(launch,'auto-update',[old],async env=>{
    const {ctx,out,waitFor} = env;
    await restricted(env,old);
    await withWindow(ctx,out,async native=>{
      await automaticSetting(env,native,'auto-allow',false,'store-auto');
      await waitFor(async()=>(await ctx.items()).some(i=>i.id===old.id && i.version===updated.version),
        'automatic store update',45000);
      await restricted(env,updated);
      await delay(1000);
      assert(closed(await native('menus','auto-finished')));
    });
  });
  let profile;
  await phase(launch,'auto-restart',[],async env=>{
    await restricted(env,updated);
    await delay(6500);
    await withWindow(env.ctx,env.out,native=>automaticSetting(env,native,'auto-saved',true));
    profile = env.data;
  });

  // The browser is closed. Backdate only this disposable profile's last
  // check to exercise the daily timer without changing the system clock.
  assert(/^cm-ext160-[\w-]{6}$/.test(path.basename(profile)));
  assert.equal(path.dirname(profile),fs.realpathSync.native(require('node:os').tmpdir()));
  const prefs = path.join(profile,'profile-smoke','Default','Preferences');
  assert.equal(fs.realpathSync.native(prefs),prefs);
  const original = fs.readFileSync(prefs,'utf8');
  const settings = JSON.parse(original).chrominimum;
  assert.equal(settings.store_auto_update,true);
  const stamp = settings.store_last_check;
  assert.match(stamp,/^\d{16,18}$/);
  const key = '"store_last_check":'+JSON.stringify(stamp);
  assert.equal(original.split(key).length,2);
  const previous = String(BigInt(stamp)-25n*3600n*1000000n);
  fs.writeFileSync(prefs,original.replace(key,'"store_last_check":'+JSON.stringify(previous)));

  await phase(launch,'auto-due',[updated],async env=>{
    await restricted(env,updated);
    await env.waitFor(()=>BigInt(JSON.parse(fs.readFileSync(prefs,'utf8'))
      .chrominimum.store_last_check)>=BigInt(stamp),'new daily timestamp',30000);
    await delay(6500);
    await withWindow(env.ctx,env.out,native=>automaticSetting(env,native,'auto-off',true,'off'));
    await restricted(env,updated);
  });
  await phase(launch,'auto-revoked',[],async env=>{
    await withWindow(env.ctx,env.out,native=>automaticSetting(env,native,'auto-revoked',false));
    await delay(6500);
    await restricted(env,updated);
  });
  await restore(launch,updated);
}

async function selected(launch,old) {
  let other;
  await launch(async env=>{
    const out = path.join(env.out,'peer');
    fs.mkdirSync(out);
    other = await store.install({...env,out,peer:old});
  },{network:integrity.network});
  const updated = {...old,version:tm.version};
  const pair = async ({ctx},expected)=>{
    const list = await ctx.items();
    assert.equal(list.length,2);
    const snapshot = [expected,other].map(item=>{
      const {id,name,version,state,location} = list.find(i=>i.id===item.id);
      return {id,name,version,state,location};
    });
    (ctx.record.snapshots ||= []).push(snapshot);
    assert.deepEqual(snapshot,[expected,other]);
  };
  // Check the current package first. The other one has an update pending.
  // Each launch must contain exactly one request with its selected ID.
  await phase(launch,'select-current',[other],async env=>{
    await pair(env,old);
    await withWindow(env.ctx,env.out,async native=>{
      const result = await check(env,native,other,'select-current',true);
      assert.match(result.text,/Обновлений нет|No updates/i);
      assert(result.text.includes(other.name));
      await result.click('dismiss');
    });
    await pair(env,old);
  });
  await phase(launch,'select-older',[old],async env=>{
    await pair(env,old);
    await withWindow(env.ctx,env.out,async native=>{
      const review = await check(env,native,old,'select-older',true);
      for (const word of [old.id,old.version,updated.version,'userScripts']) {
        assert(review.text.includes(word),review.text);
      }
      await review.click('update');
      const result = await nativeUI.dialog(env,native,'select-updated');
      assert.match(result.text,/Расширение обновлено|Extension updated/i);
      assert(result.text.includes(updated.name));
      await result.click('dismiss');
    });
    await pair(env,updated);
  });
  await phase(launch,'pair-restart',[],env=>pair(env,updated));
  await phase(launch,'pair-opt-in',[updated,other],async env=>{
    await pair(env,updated);
    await withWindow(env.ctx,env.out,async native=>{
      await automaticSetting(env,native,'pair-auto-on',false,'store-auto');
      await delay(12000);
      await automaticSetting(env,native,'pair-auto-off',true,'off');
    });
    await pair(env,updated);
  });
  await phase(launch,'pair-off',[],async env=>{
    await delay(6500);
    await pair(env,updated);
  });
}

module.exports = async function checkStore(launch,mode) {
  let installed;
  const current = mode==='webstore-current';
  await launch(async env=>{
    installed = await (current ? store.install(env) : installPrevious(env));
  },{network:integrity.network});
  if (mode==='webstore-fixture') return;
  if (mode==='webstore-auto') return automatic(launch,installed);
  if (mode==='webstore-selected') return selected(launch,installed);
  if (mode==='webstore-rights') return require('./webstore-rights160.cjs').exercise(
    launch,installed,{phase,inspect,check,automaticSetting,closed});
  await manual(launch,installed,current);
};
